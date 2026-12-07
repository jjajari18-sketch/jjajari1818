// AI Bridge 파일 도구 서버 (각 PC에 하나씩)
// 다른 PC의 AI가 Tailscale 을 통해 이 PC의 파일을 찾고, 읽고, 만들고, 고칠 수 있게 합니다.
// 읽기/쓰기 범위는 fs-node.json 의 readRoots / writeRoots 로 제한됩니다.
// 덮어쓰기·수정·삭제 전에는 원본을 backups\ 에 자동 보관합니다.
//
// 실행: node fs-node.mjs [fs-node.json]
// MCP 주소: http://<이 PC Tailscale IP>:8791/mcp   인증: Authorization: Bearer <token>

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const cfgFile = path.resolve(process.argv[2] || path.join(here, 'fs-node.json'));
const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, ''));
const isWin = process.platform === 'win32';

const NAME = cfg.name || os.hostname();
const PORT = Number(cfg.port || 8791);
const HOSTS = [].concat(cfg.host || '127.0.0.1');
const TOKEN = String(cfg.token || '');
const BACKUP_DIR = path.resolve(here, cfg.backupDir || 'backups');
const MAX_READ = Number(cfg.maxReadBytes || 5 * 1024 * 1024);
if (TOKEN.length < 32) { console.error('[fs-node] token 이 없거나 32자 미만입니다.'); process.exit(1); }

const norm = (p) => { const r = path.resolve(p); return isWin ? r.toLowerCase() : r; };
const withSep = (p) => (p.endsWith(path.sep) ? p : p + path.sep);
const under = (p, roots) => { const n = norm(p); return roots.some((r) => { const nr = norm(r); return n === nr || n.startsWith(withSep(nr)); }); };

const readRoots = (cfg.readRoots || []).map((r) => path.resolve(r));
const writeRoots = (cfg.writeRoots || []).map((r) => path.resolve(r));
// 범위 안이라도 항상 막는 곳 (자격증명·시스템)
const denyRoots = [
  ...(cfg.denyPaths || []),
  BACKUP_DIR,
  path.join(os.homedir(), '.ssh'),
  ...(isWin ? ['C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData\\Microsoft', 'C:\\$Recycle.Bin', 'C:\\System Volume Information'] : []),
].map((r) => path.resolve(r));
const writeDenyOnly = new Set(isWin ? ['c:\\windows', 'c:\\program files', 'c:\\program files (x86)'] : []);
const SKIP_DIRS = new Set(['node_modules', '.git', '$recycle.bin', 'system volume information', '.pnpm-store', 'windowsapps']);
const SECRET_RE = /(^|[\\/])(\.env(\..*)?|id_rsa|id_ed25519|.*\.pem|.*\.key|credentials\.json|.*token.*\.php)$/i;

function checkRead(p) {
  const abs = path.resolve(p);
  if (!under(abs, readRoots) && !under(abs, writeRoots)) throw new Error(`읽기 범위 밖: ${abs}`);
  if (under(abs, denyRoots.filter((d) => !writeDenyOnly.has(norm(d))))) throw new Error(`막힌 경로: ${abs}`);
  if (SECRET_RE.test(abs)) throw new Error(`비밀정보 파일로 보여 막았습니다: ${abs}`);
  return abs;
}
function checkWrite(p) {
  const abs = path.resolve(p);
  if (!under(abs, writeRoots)) throw new Error(`쓰기 범위 밖: ${abs} (쓰기 가능: ${writeRoots.join(', ') || '없음'})`);
  if (under(abs, denyRoots)) throw new Error(`막힌 경로: ${abs}`);
  if (SECRET_RE.test(abs)) throw new Error(`비밀정보 파일로 보여 막았습니다: ${abs}`);
  return abs;
}

async function backup(abs, reason) {
  try { await fsp.access(abs); } catch { return null; }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rel = abs.replace(/^([A-Za-z]):/, '$1').replace(/^[\\/]+/, '');
  const dest = path.join(BACKUP_DIR, stamp + '_' + reason, rel);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.cp(abs, dest, { recursive: true });
  return dest;
}

function decode(buf, encoding) {
  if (encoding === 'base64') return buf.toString('base64');
  if (encoding === 'cp949') return new TextDecoder('euc-kr').decode(buf);
  if (encoding === 'auto') {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
    catch { return new TextDecoder('euc-kr').decode(buf); }
  }
  return buf.toString('utf8');
}

const out = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });
const wrap = (fn) => async (args) => { try { return out(await fn(args)); } catch (e) { return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: e.message }) }], isError: true }; } };

function globToRe(g) {
  return new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
}

async function walk(root, { maxDepth, onEntry, deadline, maxVisits }) {
  let visits = 0; let stopped = null;
  async function go(dir, depth) {
    if (stopped) return;
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (stopped) return;
      if (++visits > maxVisits) { stopped = `항목 ${maxVisits}개 초과`; return; }
      if (Date.now() > deadline) { stopped = '시간 초과'; return; }
      const full = path.join(dir, e.name);
      if (under(full, denyRoots)) continue;
      const r = await onEntry(full, e, depth);
      if (r === 'stop') { stopped = '결과 한도'; return; }
      if (e.isDirectory() && depth < maxDepth && !SKIP_DIRS.has(e.name.toLowerCase())) await go(full, depth + 1);
    }
  }
  await go(root, 1);
  return { visits, stopped };
}

function buildMcp() {
  const server = new McpServer({ name: `fs-${NAME}`, version: '1.0.0' }, {
    instructions: `"${NAME}" PC의 파일 도구입니다. 경로는 이 PC 기준 절대경로(예: D:\\상품분석\\a.csv)로 주세요. ` +
      `먼저 fs_info 로 읽기·쓰기 범위를 확인하세요. 수정 전 원본은 자동 백업됩니다.`,
  });

  server.registerTool('fs_info', { description: `Show this PC (${NAME}) name, drives and read/write roots. 이 PC 정보와 허용 범위.`, inputSchema: {} },
    wrap(async () => ({ pc: NAME, platform: process.platform, readRoots, writeRoots, backupDir: BACKUP_DIR })));

  server.registerTool('fs_list', {
    description: 'List a directory (depth 1-3). 폴더 목록.',
    inputSchema: { path: z.string(), depth: z.number().int().min(1).max(3).default(1), limit: z.number().int().min(1).max(2000).default(300) },
  }, wrap(async ({ path: p, depth, limit }) => {
    const abs = checkRead(p); const items = [];
    const r = await walk(abs, { maxDepth: depth, deadline: Date.now() + 15000, maxVisits: 20000, onEntry: async (full, e, d) => {
      let size, mtime; if (e.isFile()) { try { const s = await fsp.stat(full); size = s.size; mtime = s.mtime.toISOString(); } catch {} }
      items.push({ path: full, type: e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other', size, mtime, depth: d });
      return items.length >= limit ? 'stop' : undefined;
    } });
    return { path: abs, count: items.length, truncated: r.stopped, items };
  }));

  server.registerTool('fs_search', {
    description: 'Find files by name pattern (glob like *.xlsx) and/or text content under a folder. 파일 이름·내용 검색.',
    inputSchema: {
      path: z.string().describe('검색 시작 폴더, 예: D:\\'),
      name: z.string().optional().describe('파일 이름 패턴, 예: *상품*.xlsx'),
      content: z.string().optional().describe('파일 안에서 찾을 글자 (텍스트 파일만, 2MB 이하)'),
      max_depth: z.number().int().min(1).max(20).default(8),
      limit: z.number().int().min(1).max(500).default(100),
    },
  }, wrap(async ({ path: p, name, content, max_depth, limit }) => {
    const abs = checkRead(p); const re = name ? globToRe(name) : null; const hits = [];
    const r = await walk(abs, { maxDepth: max_depth, deadline: Date.now() + 30000, maxVisits: 300000, onEntry: async (full, e) => {
      if (!e.isFile()) return;
      if (re && !re.test(e.name)) return;
      if (content) {
        if (SECRET_RE.test(full)) return;
        try {
          const s = await fsp.stat(full); if (s.size > 2 * 1024 * 1024) return;
          const text = decode(await fsp.readFile(full), 'auto');
          const i = text.indexOf(content); if (i < 0) return;
          const line = text.slice(0, i).split('\n').length;
          hits.push({ path: full, line, snippet: text.slice(Math.max(0, i - 80), i + content.length + 80) });
        } catch { return; }
      } else hits.push({ path: full });
      return hits.length >= limit ? 'stop' : undefined;
    } });
    return { path: abs, count: hits.length, visited: r.visits, stopped: r.stopped, hits };
  }));

  server.registerTool('fs_read', {
    description: 'Read a file. Text by line range, or base64 for binary. encoding auto handles UTF-8 and CP949(EUC-KR). 파일 읽기.',
    inputSchema: {
      path: z.string(),
      encoding: z.enum(['auto', 'utf8', 'cp949', 'base64']).default('auto'),
      offset: z.number().int().min(1).default(1).describe('시작 줄 (텍스트)'),
      limit: z.number().int().min(1).max(20000).default(2000).describe('읽을 줄 수 (텍스트)'),
    },
  }, wrap(async ({ path: p, encoding, offset, limit }) => {
    const abs = checkRead(p); const s = await fsp.stat(abs);
    if (!s.isFile()) throw new Error('파일이 아닙니다');
    if (s.size > MAX_READ) throw new Error(`파일이 큽니다 (${s.size} bytes, 한도 ${MAX_READ})`);
    const buf = await fsp.readFile(abs);
    if (encoding === 'base64') return { path: abs, size: s.size, encoding, data: buf.toString('base64') };
    const lines = decode(buf, encoding).split('\n');
    return { path: abs, size: s.size, total_lines: lines.length, offset, text: lines.slice(offset - 1, offset - 1 + limit).join('\n') };
  }));

  server.registerTool('fs_write', {
    description: 'Create or overwrite a file (folders are created). Existing file is backed up first. 파일 만들기·덮어쓰기.',
    inputSchema: {
      path: z.string(), content: z.string(),
      encoding: z.enum(['utf8', 'utf8-bom', 'base64']).default('utf8'),
      overwrite: z.boolean().default(false).describe('이미 있으면 덮어쓸지'),
    },
  }, wrap(async ({ path: p, content, encoding, overwrite }) => {
    const abs = checkWrite(p);
    const exists = fs.existsSync(abs);
    if (exists && !overwrite) throw new Error('이미 있는 파일입니다. 덮어쓰려면 overwrite=true');
    const bak = exists ? await backup(abs, 'write') : null;
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    const data = encoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from((encoding === 'utf8-bom' ? '\uFEFF' : '') + content, 'utf8');
    await fsp.writeFile(abs, data);
    return { ok: true, path: abs, bytes: data.length, backup: bak };
  }));

  server.registerTool('fs_edit', {
    description: 'Replace exact text in a UTF-8 text file (old_text must appear exactly once unless replace_all). Backed up first. 파일 일부 수정.',
    inputSchema: { path: z.string(), old_text: z.string().min(1), new_text: z.string(), replace_all: z.boolean().default(false) },
  }, wrap(async ({ path: p, old_text, new_text, replace_all }) => {
    const abs = checkWrite(p);
    const raw = await fsp.readFile(abs, 'utf8');
    const bom = raw.startsWith('\uFEFF'); const text = bom ? raw.slice(1) : raw;
    const n = text.split(old_text).length - 1;
    if (n === 0) throw new Error('old_text 를 찾지 못했습니다');
    if (n > 1 && !replace_all) throw new Error(`old_text 가 ${n}번 나옵니다. 더 길게 주거나 replace_all=true`);
    const bak = await backup(abs, 'edit');
    const next = replace_all ? text.split(old_text).join(new_text) : text.replace(old_text, () => new_text);
    await fsp.writeFile(abs, (bom ? '\uFEFF' : '') + next, 'utf8');
    return { ok: true, path: abs, replaced: replace_all ? n : 1, backup: bak };
  }));

  server.registerTool('fs_move', {
    description: 'Move or rename a file/folder (both paths must be writable). 이동·이름 바꾸기.',
    inputSchema: { from: z.string(), to: z.string(), overwrite: z.boolean().default(false) },
  }, wrap(async ({ from, to, overwrite }) => {
    const a = checkWrite(from); const b = checkWrite(to);
    if (fs.existsSync(b)) { if (!overwrite) throw new Error('대상이 이미 있습니다'); await backup(b, 'move-overwrite'); await fsp.rm(b, { recursive: true, force: true }); }
    await fsp.mkdir(path.dirname(b), { recursive: true });
    await fsp.rename(a, b);
    return { ok: true, from: a, to: b };
  }));

  server.registerTool('fs_delete', {
    description: 'Delete a file or folder. It is moved to the backup folder, not destroyed. 삭제(백업 폴더로 이동).',
    inputSchema: { path: z.string() },
  }, wrap(async ({ path: p }) => {
    const abs = checkWrite(p);
    if (writeRoots.some((r) => norm(r) === norm(abs))) throw new Error('허용 범위의 최상위 폴더는 지울 수 없습니다');
    const bak = await backup(abs, 'delete');
    if (!bak) throw new Error('없는 경로입니다');
    await fsp.rm(abs, { recursive: true, force: true });
    return { ok: true, path: abs, backup: bak };
  }));

  return server;
}

function tokenOk(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers['authorization'] || '');
  if (!m) return false;
  const a = Buffer.from(m[1].trim()); const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const DIST = new Set(['fs-node.mjs', 'setup-fs-node.ps1', 'start-fs-node.bat', 'package.json', 'package-lock.json']);
const logFile = path.join(here, 'data', 'fs-node.log');
fs.mkdirSync(path.dirname(logFile), { recursive: true });
const audit = (line) => fs.appendFile(logFile, `${new Date().toISOString()} ${line}\n`, () => {});

const handler = async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, name: `fs-${NAME}` })); }
    if (!tokenOk(req)) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end('{"ok":false,"error":"unauthorized"}'); }
    // 다른 PC에 설치할 때 내려받는 파일 (토큰 필요, 정해진 파일만)
    if (url.pathname.startsWith('/dist/') && req.method === 'GET') {
      const f = decodeURIComponent(url.pathname.slice(6));
      if (!DIST.has(f)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(fs.readFileSync(path.join(here, f)));
    }
    if (url.pathname !== '/mcp') { res.writeHead(404); return res.end(); }
    if (req.method !== 'POST') { res.writeHead(405, { 'Content-Type': 'application/json' }); return res.end('{"jsonrpc":"2.0","error":{"code":-32000,"message":"Method not allowed"},"id":null}'); }
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 64 * 1024 * 1024) throw Object.assign(new Error('too large'), { status: 413 }); chunks.push(c); }
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    if (body?.method === 'tools/call') {
      const a = body.params?.arguments || {};
      audit(`${req.socket.remoteAddress} ${req.headers['x-agent-id'] || '-'} ${body.params?.name} ${a.path || a.from || ''}${a.to ? ' -> ' + a.to : ''}`);
    }
    const server = buildMcp();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    if (!res.headersSent) { res.writeHead(e.status || 500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: e.message })); }
  }
};

for (const h of HOSTS) {
  http.createServer(handler).listen(PORT, h, () => console.log(`[fs-node] ${NAME} http://${h}:${PORT}/mcp  read=${readRoots.join(';')}  write=${writeRoots.join(';')}`))
    .on('error', (e) => console.error(`[fs-node] ${h}:${PORT} 실패: ${e.message}`));
}
