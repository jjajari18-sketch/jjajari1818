// SQLite 저장소 (Node 22.13+ 내장 node:sqlite, 별도 설치 없음)
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const now = () => new Date().toISOString();
// 맡은 뒤 이 시간(분) 안에 완료 보고가 없으면 다시 대기로 돌립니다.
const STALE_MINUTES = Number(process.env.AI_BRIDGE_STALE_MINUTES || 120);

export function openStore(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, last_addr TEXT
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_agent TEXT NOT NULL, to_agent TEXT NOT NULL,
      subject TEXT, body TEXT NOT NULL, reply_to INTEGER, task_id INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS message_reads (
      message_id INTEGER NOT NULL, agent TEXT NOT NULL, read_at TEXT NOT NULL,
      PRIMARY KEY (message_id, agent)
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_agent TEXT NOT NULL, to_agent TEXT NOT NULL,
      title TEXT NOT NULL, instructions TEXT NOT NULL, cwd TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      claimed_by TEXT, claimed_at TEXT, result TEXT, finished_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_msg_to ON messages(to_agent, id);
    CREATE INDEX IF NOT EXISTS idx_task_status ON tasks(status, to_agent, id);
  `);

  const q = {
    touch: db.prepare(`INSERT INTO agents(id, first_seen, last_seen, last_addr) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen, last_addr = excluded.last_addr`),
    agents: db.prepare('SELECT id, last_seen, last_addr FROM agents ORDER BY last_seen DESC'),
    insMsg: db.prepare(`INSERT INTO messages(from_agent, to_agent, subject, body, reply_to, task_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`),
    inbox: db.prepare(`SELECT m.id, m.from_agent AS "from", m.to_agent AS "to", m.subject, m.body, m.reply_to, m.task_id, m.created_at,
        (r.read_at IS NOT NULL) AS was_read
      FROM messages m LEFT JOIN message_reads r ON r.message_id = m.id AND r.agent = ?
      WHERE (m.to_agent = ? OR (m.to_agent = 'all' AND m.from_agent <> ?))
        AND (? = 0 OR r.read_at IS NULL)
      ORDER BY m.id ASC LIMIT ?`),
    markRead: db.prepare('INSERT OR IGNORE INTO message_reads(message_id, agent, read_at) VALUES (?, ?, ?)'),
    insTask: db.prepare(`INSERT INTO tasks(from_agent, to_agent, title, instructions, cwd, created_at) VALUES (?, ?, ?, ?, ?, ?)`),
    claim: db.prepare(`UPDATE tasks SET status = 'claimed', claimed_by = ?, claimed_at = ?, attempts = attempts + 1
      WHERE id = (SELECT id FROM tasks WHERE status = 'pending' AND (to_agent = ? OR (to_agent = 'any' AND from_agent <> ?))
                  ORDER BY id LIMIT 1)
      RETURNING *`),
    getTask: db.prepare('SELECT * FROM tasks WHERE id = ?'),
    finish: db.prepare(`UPDATE tasks SET status = ?, result = ?, finished_at = ?
      WHERE id = ? AND status = 'claimed' AND claimed_by = ?`),
    stale: db.prepare(`UPDATE tasks SET status = 'pending', claimed_by = NULL, claimed_at = NULL
      WHERE status = 'claimed' AND claimed_at < ? RETURNING id`),
  };

  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  const plain = (row) => (row ? { ...row } : null);

  return {
    touchAgent(id, addr) { const t = now(); q.touch.run(id, t, t, addr); },
    listAgents() { return q.agents.all().map(plain); },

    sendMessage({ from, to, subject = null, body, replyTo = null, taskId = null }) {
      return Number(q.insMsg.run(from, to, subject ?? null, body, replyTo ?? null, taskId ?? null, now()).lastInsertRowid);
    },

    readInbox(agent, { unreadOnly = true, markRead = true, limit = 20 } = {}) {
      return tx(() => {
        const rows = q.inbox.all(agent, agent, agent, unreadOnly ? 1 : 0, limit).map((r) => ({ ...r, was_read: !!r.was_read }));
        if (markRead) { const t = now(); for (const r of rows) q.markRead.run(r.id, agent, t); }
        return rows;
      });
    },

    createTask({ from, to, title, instructions, cwd = null }) {
      return Number(q.insTask.run(from, to, title, instructions, cwd ?? null, now()).lastInsertRowid);
    },

    claimTask(agent) { return tx(() => plain(q.claim.get(agent, now(), agent, agent))); },

    getTask(id) { return plain(q.getTask.get(id)); },

    listTasks({ status, agent, limit = 20 }) {
      const where = []; const args = [];
      if (status) { where.push('status = ?'); args.push(status); }
      if (agent) { where.push('(from_agent = ? OR to_agent = ? OR claimed_by = ?)'); args.push(agent, agent, agent); }
      const sql = `SELECT id, from_agent, to_agent, title, status, claimed_by, created_at, finished_at
        FROM tasks ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
      return db.prepare(sql).all(...args, limit).map(plain);
    },

    completeTask({ id, agent, status, result }) {
      return tx(() => {
        const t = q.getTask.get(id);
        if (!t) return { ok: false, error: '작업 없음' };
        if (t.status !== 'claimed' || t.claimed_by !== agent) {
          return { ok: false, error: `완료할 수 없음 (상태 ${t.status}, 맡은 에이전트 ${t.claimed_by || '-'})` };
        }
        q.finish.run(status, result, now(), id, agent);
        q.insMsg.run(agent, t.from_agent, `[작업 #${id} ${status === 'done' ? '완료' : '실패'}] ${t.title}`, result, null, id, now());
        return { ok: true, task_id: id, status };
      });
    },

    requeueStale() {
      const cutoff = new Date(Date.now() - STALE_MINUTES * 60_000).toISOString();
      return q.stale.all(cutoff).length;
    },
  };
}
