// AI Bridge: 메인·서브 PC의 AI 도구(Claude Code, Codex, Antigravity)가
// 메시지와 작업을 주고받는 MCP 서버 (Streamable HTTP, SQLite 저장)
//
// 실행: node server.mjs            (설정: config.json, 없으면 환경변수)
// MCP 주소: http://<메인PC IP>:<port>/mcp
// 인증:     Authorization: Bearer <token>
// 내 이름:  X-Agent-Id: main-claude  (또는 주소 뒤 ?agent=main-claude)

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { openStore } from './store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

function loadConfig() {
  const file = process.env.AI_BRIDGE_CONFIG || path.join(here, 'config.json');
  let cfg = {};
  if (fs.existsSync(file)) cfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  return {
    host: process.env.AI_BRIDGE_HOST || cfg.host || '0.0.0.0',
    port: Number(process.env.AI_BRIDGE_PORT || cfg.port || 8790),
    token: process.env.AI_BRIDGE_TOKEN || cfg.token || '',
    db: path.resolve(here, process.env.AI_BRIDGE_DB || cfg.db || 'data/bridge.db'),
  };
}

const cfg = loadConfig();
if (!cfg.token || cfg.token.length < 32 || cfg.token.includes('여기에')) {
  console.error('[ai-bridge] 토큰이 없거나 32자 미만입니다. config.json 의 token 을 설정하세요.');
  console.error('  새 토큰 만들기: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
  process.exit(1);
}

const store = openStore(cfg.db);
const AGENT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function tokenOk(req) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return false;
  const a = Buffer.from(m[1].trim());
  const b = Buffer.from(cfg.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function agentOf(req, url) {
  const raw = String(req.headers['x-agent-id'] || url.searchParams.get('agent') || '').trim().toLowerCase();
  return AGENT_RE.test(raw) ? raw : null;
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve(undefined);
      try { resolve(JSON.parse(text)); } catch { reject(Object.assign(new Error('invalid json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

const ok = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });
const fail = (msg) => ({ content: [{ type: 'text', text: JSON.stringify({ ok: false, error: msg }) }], isError: true });

function buildMcp(me) {
  const server = new McpServer({ name: 'ai-bridge', version: '1.0.0' }, {
    instructions:
      `AI Bridge: 메인·서브 PC의 AI 도구들이 메시지와 작업을 주고받는 곳입니다. 당신의 이름은 "${me}" 입니다. ` +
      '다른 도구에게 일을 맡기려면 create_task, 짧은 연락은 send_message 를 쓰세요. ' +
      '작업을 시작할 때 read_inbox 와 claim_task 로 나에게 온 것을 확인하고, 끝나면 complete_task 로 결과를 남기세요.',
  });

  server.registerTool('whoami', {
    description: 'Show my agent id and the list of known agents (id, last seen time). 내 이름과 접속한 에이전트 목록.',
    inputSchema: {},
  }, async () => ok({ me, agents: store.listAgents() }));

  server.registerTool('send_message', {
    description: 'Send a short message to another agent (or "all"). 다른 에이전트에게 메시지 보내기.',
    inputSchema: {
      to: z.string().describe('받는 에이전트 id, 예: sub-codex, main-claude, 또는 all'),
      body: z.string().min(1).max(200000),
      subject: z.string().max(200).optional(),
      reply_to: z.number().int().optional().describe('답장할 메시지 id'),
    },
  }, async ({ to, body, subject, reply_to }) => {
    to = to.trim().toLowerCase();
    if (to !== 'all' && !AGENT_RE.test(to)) return fail('잘못된 받는 사람 id');
    const id = store.sendMessage({ from: me, to, subject, body, replyTo: reply_to });
    return ok({ ok: true, message_id: id });
  });

  server.registerTool('read_inbox', {
    description: 'Read messages sent to me (and to "all"). 받은 메시지 읽기.',
    inputSchema: {
      unread_only: z.boolean().default(true),
      mark_read: z.boolean().default(true),
      limit: z.number().int().min(1).max(100).default(20),
    },
  }, async ({ unread_only, mark_read, limit }) => ok({ messages: store.readInbox(me, { unreadOnly: unread_only, markRead: mark_read, limit }) }));

  server.registerTool('create_task', {
    description: 'Hand a task to another agent (or "any" = whoever claims first). The result comes back to my inbox when done. 다른 에이전트에게 작업 맡기기.',
    inputSchema: {
      to: z.string().describe('맡을 에이전트 id, 또는 any'),
      title: z.string().min(1).max(200),
      instructions: z.string().min(1).max(200000).describe('작업 내용. 상대는 내 대화 맥락을 모르므로 필요한 정보를 모두 적으세요.'),
      cwd: z.string().max(500).optional().describe('작업 폴더(상대 PC 기준 경로), 선택'),
    },
  }, async ({ to, title, instructions, cwd }) => {
    to = to.trim().toLowerCase();
    if (to !== 'any' && !AGENT_RE.test(to)) return fail('잘못된 대상 id');
    const id = store.createTask({ from: me, to, title, instructions, cwd });
    return ok({ ok: true, task_id: id, status: 'pending' });
  });

  server.registerTool('claim_task', {
    description: 'Take the oldest pending task addressed to me (or "any"). Only one agent can claim a task. 나에게 온 작업 하나 가져오기.',
    inputSchema: {},
  }, async () => {
    const task = store.claimTask(me);
    return ok(task ? { ok: true, task } : { ok: true, task: null, note: '대기 중인 작업 없음' });
  });

  server.registerTool('complete_task', {
    description: 'Finish a task I claimed, with the result. The creator gets the result in their inbox. 작업 완료/실패 보고.',
    inputSchema: {
      task_id: z.number().int(),
      status: z.enum(['done', 'failed']).default('done'),
      result: z.string().max(200000),
    },
  }, async ({ task_id, status, result }) => {
    const r = store.completeTask({ id: task_id, agent: me, status, result });
    return r.ok ? ok(r) : fail(r.error);
  });

  server.registerTool('get_task', {
    description: 'Look up one task (status, result). 작업 상태·결과 조회.',
    inputSchema: { task_id: z.number().int() },
  }, async ({ task_id }) => {
    const t = store.getTask(task_id);
    return t ? ok({ task: t }) : fail('작업 없음');
  });

  server.registerTool('list_tasks', {
    description: 'List recent tasks. 작업 목록.',
    inputSchema: {
      status: z.enum(['pending', 'claimed', 'done', 'failed']).optional(),
      mine: z.boolean().default(false).describe('true 면 내가 만들었거나 맡은 작업만'),
      limit: z.number().int().min(1).max(100).default(20),
    },
  }, async ({ status, mine, limit }) => ok({ tasks: store.listTasks({ status, agent: mine ? me : null, limit }) }));

  return server;
}

const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/health') return sendJson(res, 200, { ok: true, name: 'ai-bridge' });

    if (!tokenOk(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    const me = agentOf(req, url);
    if (!me) return sendJson(res, 400, { ok: false, error: 'X-Agent-Id 헤더(또는 ?agent=)가 필요합니다. 영문 소문자·숫자·-_. 만 허용' });
    store.touchAgent(me, req.socket.remoteAddress || '');

    if (url.pathname === '/mcp') {
      if (req.method !== 'POST') return sendJson(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
      const body = await readBody(req);
      const server = buildMcp(me);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { transport.close(); server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }

    // 자동 실행기(runner.mjs)용 간단 REST
    if (url.pathname === '/api/claim' && req.method === 'POST') {
      return sendJson(res, 200, { ok: true, task: store.claimTask(me) });
    }
    if (url.pathname === '/api/complete' && req.method === 'POST') {
      const b = (await readBody(req)) || {};
      const r = store.completeTask({ id: Number(b.task_id), agent: me, status: b.status === 'failed' ? 'failed' : 'done', result: String(b.result ?? '') });
      return sendJson(res, r.ok ? 200 : 409, r);
    }
    if (url.pathname === '/api/send' && req.method === 'POST') {
      const b = (await readBody(req)) || {};
      const to = String(b.to || '').toLowerCase();
      if (to !== 'all' && !AGENT_RE.test(to)) return sendJson(res, 400, { ok: false, error: 'bad to' });
      return sendJson(res, 200, { ok: true, message_id: store.sendMessage({ from: me, to, subject: b.subject, body: String(b.body || '') }) });
    }
    if (url.pathname === '/api/tasks' && req.method === 'POST') {
      const b = (await readBody(req)) || {};
      const to = String(b.to || '').toLowerCase();
      if ((to !== 'any' && !AGENT_RE.test(to)) || !b.title || !b.instructions) return sendJson(res, 400, { ok: false, error: 'to, title, instructions 필요' });
      return sendJson(res, 200, { ok: true, task_id: store.createTask({ from: me, to, title: String(b.title), instructions: String(b.instructions), cwd: b.cwd }) });
    }
    if (url.pathname === '/api/status' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, agents: store.listAgents(), tasks: store.listTasks({ limit: 30 }) });
    }
    sendJson(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    console.error('[ai-bridge]', e);
    if (!res.headersSent) sendJson(res, e.status || 500, { ok: false, error: e.message });
  }
});

httpServer.listen(cfg.port, cfg.host, () => {
  console.log(`[ai-bridge] listening on http://${cfg.host}:${cfg.port}/mcp  (db: ${cfg.db})`);
});

setInterval(() => store.requeueStale(), 60_000).unref();
