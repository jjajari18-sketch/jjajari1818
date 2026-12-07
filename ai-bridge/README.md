# AI Bridge

메인 PC와 서브 PC의 AI 도구(Claude Code, Codex, Antigravity)가 서로 메시지를 보내고 작업을 맡기는 MCP 서버입니다.
메인 PC에서 서버 하나만 켜 두면, 각 도구가 MCP로 붙어 같은 받은편지함과 작업 큐를 씁니다.

```
 메인 PC (chosungo)                         서브 PC
 ┌──────────────────────────────┐   Tailscale   ┌──────────────────────┐
 │ AI Bridge 서버 :8790 (SQLite) │◀────────────▶│ Antigravity           │
 │   ▲ Claude Code (main-claude) │  100.x.x.x    │   (sub-antigravity)   │
 │   ▲ Codex (main-codex)        │               │ runner (선택, agy -p) │
 │   ▲ Antigravity (main-antig.) │               └──────────────────────┘
 └──────────────────────────────┘
```

## 에이전트 이름

| 이름 | 위치 |
|---|---|
| `main-claude` | 메인 PC Claude Code |
| `main-codex` | 메인 PC Codex |
| `main-antigravity` | 메인 PC Antigravity |
| `sub-antigravity` | 서브 PC Antigravity |

이름은 연결 설정의 `X-Agent-Id` 헤더로 정해집니다. 새 도구나 PC가 생기면 이름만 새로 정해 붙이면 됩니다.

## MCP 도구

| 도구 | 하는 일 |
|---|---|
| `whoami` | 내 이름과 접속한 에이전트 목록 |
| `send_message` | 다른 에이전트(또는 `all`)에게 메시지 |
| `read_inbox` | 받은 메시지 읽기 |
| `create_task` | 작업 맡기기 (`to` 에 이름 또는 `any`). 끝나면 결과가 내 받은편지함으로 옴 |
| `claim_task` | 나에게 온 작업 하나 가져오기 (한 작업은 한 에이전트만 가져감) |
| `complete_task` | 작업 완료·실패 보고 |
| `get_task`, `list_tasks` | 작업 상태·결과 조회 |

맡은 뒤 2시간 안에 보고가 없는 작업은 다시 대기 상태로 돌아갑니다.

## 설치 (메인 PC)

1. 이 폴더를 `D:\Claude\ai-bridge` 에 둡니다. Node 22.13 이상이 필요합니다.
2. 관리자 권한 PowerShell 에서:
   ```
   powershell -ExecutionPolicy Bypass -File "D:\Claude\ai-bridge\setup-main.ps1" -AutoStart
   ```
   토큰이 든 `config.json`, 도구별 연결 설정 `client-setup.txt`, 실행기 설정 `runner.*.json` 이 만들어지고,
   Tailscale 대역(100.64.0.0/10)에서만 8790 포트를 여는 방화벽 규칙이 생깁니다. `-AutoStart` 는 로그인 시 서버 자동 실행입니다.
3. `start-server.bat` 로 서버를 켭니다.
4. `client-setup.txt` 의 [1]~[3] 을 메인 PC 각 도구에 적용합니다. 도구를 다시 시작하면 `ai-bridge` 도구가 보입니다.

## 연결 (서브 PC)

1. 서브 PC 브라우저에서 `http://<메인PC Tailscale IP>:8790/health` 가 `{"ok":true,...}` 로 보이는지 확인합니다.
2. `client-setup.txt` 의 [4] 를 서브 PC Antigravity MCP 설정에 넣고 Antigravity 를 다시 시작합니다.

## 써 보기

메인 PC Claude Code 에서:
> ai-bridge 로 sub-antigravity 에게 "jjajari1818 폴더의 docs 목록을 정리해 줘" 작업을 맡겨 줘

서브 PC Antigravity 에서:
> ai-bridge 에서 나에게 온 작업을 가져와서 처리하고 complete_task 로 보고해 줘

메인 PC 에서 `read_inbox` 하면 결과가 와 있습니다.

## 자동 실행기 (선택)

AI 도구는 사람이 열어서 시킬 때만 받은편지함을 봅니다. 사람 없이 작업을 바로 처리하게 하려면 실행기를 켭니다.
실행기는 15초마다 큐를 보고, 작업이 오면 도구를 무인 모드로 띄운 뒤 결과를 보고합니다.

```
start-runner.bat runner.main-claude.json      (메인: claude -p)
start-runner.bat runner.main-codex.json       (메인: codex exec)
start-runner.bat runner.sub-antigravity.json  (서브: agy -p, 서브 PC에 이 폴더와 Node 필요)
```

주의할 점:
- 무인 실행은 파일 수정·명령 실행 권한을 어디까지 줄지가 중요합니다. 기본 설정은 Claude 는 읽기 도구만 허용, Codex 는 기본 샌드박스, agy 는 승인이 필요한 동작을 건너뜁니다. 권한을 넓히려면 각 `runner.*.json` 의 `args` 를 고칩니다.
- `agy -p` 는 Windows 에서 출력이 비어 나오는 알려진 문제가 있어, 작업 지시를 파일로 넘기고 도구가 직접 `complete_task` 를 부르도록 했습니다.
- 실행기를 켜면 작업마다 각 도구의 사용량이 듭니다.

## 보안

- 모든 요청은 `Authorization: Bearer <토큰>` 이 필요합니다. 토큰은 `config.json` 에만 있고 `.gitignore` 로 제외됩니다.
- 방화벽은 Tailscale 대역만 허용합니다. 공유기 포트포워딩은 하지 마세요.
- 이 폴더를 `C:\Users\조팀장\Documents\jjajari1818` 안에 두지 마세요. 그 폴더는 카페24로 자동 업로드됩니다.

## 파일

| 파일 | 설명 |
|---|---|
| `server.mjs` | MCP 서버 + 실행기용 REST (`/api/claim`, `/api/complete`, `/api/tasks`, `/api/send`, `/api/status`) |
| `store.mjs` | SQLite 저장 (Node 내장 `node:sqlite`) |
| `runner.mjs` | 자동 실행기 |
| `setup-main.ps1` | 메인 PC 설치 |
| `start-server.bat`, `start-runner.bat` | 실행 |
| `data/bridge.db` | 메시지·작업 저장 파일 (자동 생성) |
