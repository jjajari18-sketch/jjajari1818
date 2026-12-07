// AI Bridge 자동 실행기
// 큐를 주기적으로 확인하다가 나에게 온 작업이 있으면 AI 도구를 무인 실행(claude -p, codex exec, agy -p)하고
// 결과를 complete 로 보고합니다. 도구가 MCP 로 직접 complete_task 를 불렀으면 그 결과를 그대로 둡니다.
//
// 실행: node runner.mjs runner.sub-antigravity.json

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const cfgPath = process.argv[2];
if (!cfgPath) { console.error('사용법: node runner.mjs <runner 설정 json>'); process.exit(1); }
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^﻿/, ''));
const {
  server,                 // 예: http://100.x.x.x:8790
  token,                  // 서버와 같은 토큰
  agent,                  // 예: sub-antigravity
  command,                // 예: "agy"
  args = [],              // "{prompt}" 자리에 프롬프트가 들어갑니다
  promptVia = 'stdin',    // "stdin": 프롬프트를 표준입력으로, "file": 파일로 저장하고 {prompt} 에 짧은 안내문
  defaultCwd = process.cwd(),
  pollSeconds = 15,
  timeoutMinutes = 30,
  maxResultChars = 100000,
} = cfg;
if (!server || !token || !agent || !command) { console.error('server, token, agent, command 는 필수입니다.'); process.exit(1); }

const headers = { Authorization: `Bearer ${token}`, 'X-Agent-Id': agent, 'Content-Type': 'application/json' };
const api = async (p, body, method = 'POST') => {
  const r = await fetch(new URL(p, server), { method, headers, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok && r.status !== 409) throw new Error(`${p} HTTP ${r.status} ${j.error || ''}`);
  return j;
};
const log = (...a) => console.log(new Date().toLocaleString('ko-KR'), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildPrompt(task) {
  return [
    `당신은 AI Bridge 의 "${agent}" 입니다. "${task.from_agent}" 가 작업 #${task.id} 을 맡겼습니다.`,
    '',
    `제목: ${task.title}`,
    '',
    task.instructions,
    '',
    '---',
    `끝나면 ai-bridge MCP 의 complete_task(task_id=${task.id}, status="done" 또는 "failed", result=결과 요약)를 호출하세요.`,
    'ai-bridge 도구를 쓸 수 없으면 마지막 답변에 결과를 적으면 됩니다.',
  ].join('\n');
}

const isWin = process.platform === 'win32';
// Windows 의 .cmd 실행 파일은 셸을 거쳐야 해서 인자를 직접 따옴표로 감쌉니다.
const quote = (x) => (isWin && /[\s"&|<>^]/.test(x) ? `"${x.replaceAll('"', '\\"')}"` : x);
const tasksDir = path.join(path.dirname(path.resolve(cfgPath)), 'tasks');

function runTool(task, cwd) {
  return new Promise((resolve) => {
    let prompt = buildPrompt(task);
    if (promptVia === 'file') {
      fs.mkdirSync(tasksDir, { recursive: true });
      const f = path.join(tasksDir, `task-${task.id}.md`);
      fs.writeFileSync(f, prompt, 'utf8');
      prompt = `AI Bridge 작업 #${task.id} 의 지시는 파일 ${f} 에 있습니다. 그 파일을 읽고 그대로 수행하세요.`;
    }
    const a = args.map((x) => quote(x.replaceAll('{prompt}', prompt)));
    const child = spawn(command, a, {
      cwd, shell: isWin, windowsHide: true,
      stdio: [promptVia === 'stdin' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    if (promptVia === 'stdin') { child.stdin.end(prompt); }
    const timer = setTimeout(() => { err += `\n[runner] ${timeoutMinutes}분 초과로 중단`; 
      if (isWin) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); else child.kill();
    }, timeoutMinutes * 60_000);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: err + String(e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

async function once() {
  const { task } = await api('/api/claim', {});
  if (!task) return false;
  log(`작업 #${task.id} 시작: ${task.title}`);
  const cwd = task.cwd && fs.existsSync(task.cwd) ? task.cwd : defaultCwd;
  const r = await runTool(task, cwd);
  const text = (r.out.trim() || r.err.trim() || '(출력 없음)').slice(-maxResultChars);
  const status = r.code === 0 ? 'done' : 'failed';
  const res = await api('/api/complete', { task_id: task.id, status, result: text });
  if (res.ok) log(`작업 #${task.id} ${status} (종료코드 ${r.code})`);
  else log(`작업 #${task.id}: 도구가 직접 보고함 (${res.error})`);
  return true;
}

log(`[runner] ${agent} → ${server}, 명령 ${command}, ${pollSeconds}초마다 확인`);
for (;;) {
  try {
    while (await once()) { /* 쌓인 작업 연속 처리 */ }
  } catch (e) {
    log('[runner] 오류:', e.message);
  }
  await sleep(pollSeconds * 1000);
}
