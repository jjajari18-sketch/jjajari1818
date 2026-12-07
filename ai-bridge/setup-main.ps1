<#
  AI Bridge 메인 PC 설치 스크립트
  실행: PowerShell 에서 (방화벽 규칙까지 만들려면 "관리자 권한")
      powershell -ExecutionPolicy Bypass -File "D:\Claude\ai-bridge\setup-main.ps1"
  옵션:
      -AutoStart   로그인할 때 서버가 자동으로 켜지도록 시작프로그램에 등록
      -Port 8790   포트 변경
  하는 일:
    1. Node 버전 확인 (22.13 이상), npm install
    2. config.json 이 없으면 64자리 토큰을 만들어 생성
    3. 방화벽: Tailscale 대역(100.64.0.0/10)에서만 포트 허용
    4. 각 AI 도구 연결 설정을 client-setup.txt 와 runner.*.json 으로 생성
#>
[CmdletBinding()]
param([int]$Port = 8790, [switch]$AutoStart)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root
function Ok($m)   { Write-Host "  [OK]   $m" -ForegroundColor Green }
function Warn($m) { Write-Host "  [확인] $m" -ForegroundColor Yellow }

Write-Host "`n=== Node 확인 ===" -ForegroundColor Cyan
$nv = (& node -v) 2>$null
if (-not $nv) { throw 'node 가 없습니다. winget install OpenJS.NodeJS.LTS 로 설치하세요.' }
$v = [version]($nv.TrimStart('v'))
if ($v -lt [version]'22.13.0') { throw "Node $nv 는 너무 낮습니다. 22.13 이상(LTS 24 권장)이 필요합니다." }
Ok "Node $nv"

Write-Host "`n=== 패키지 설치 ===" -ForegroundColor Cyan
& npm install --omit=dev --no-fund --no-audit
if ($LASTEXITCODE -ne 0) { throw 'npm install 실패' }
Ok 'npm install'

Write-Host "`n=== 설정 파일 ===" -ForegroundColor Cyan
$cfgFile = Join-Path $root 'config.json'
if (Test-Path $cfgFile) {
  $cfg = Get-Content $cfgFile -Raw -Encoding UTF8 | ConvertFrom-Json
  Ok 'config.json 이미 있음 (토큰 유지)'
} else {
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $token = -join ($bytes | ForEach-Object { $_.ToString('x2') })
  $cfg = [pscustomobject]@{ host = '0.0.0.0'; port = $Port; token = $token; db = 'data/bridge.db' }
  [IO.File]::WriteAllText($cfgFile, ($cfg | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))
  Ok 'config.json 생성 (새 토큰)'
}
$token = $cfg.token; $Port = [int]$cfg.port

Write-Host "`n=== Tailscale 주소 ===" -ForegroundColor Cyan
$ts = Get-Command tailscale -ErrorAction SilentlyContinue
$tsExe = if ($ts) { $ts.Source } elseif (Test-Path 'C:\Program Files\Tailscale\tailscale.exe') { 'C:\Program Files\Tailscale\tailscale.exe' } else { $null }
$tsIp = $null
if ($tsExe) { $tsIp = (& $tsExe ip -4 2>$null | Select-Object -First 1) }
if ($tsIp) { Ok "메인 PC Tailscale IP: $tsIp" } else { $tsIp = '메인PC-테일스케일-IP'; Warn 'Tailscale IP 를 못 찾았습니다. client-setup.txt 의 주소를 직접 고치세요.' }

Write-Host "`n=== 방화벽 ===" -ForegroundColor Cyan
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$ruleName = "AI Bridge $Port (Tailscale only)"
if (-not $isAdmin) {
  Warn '관리자 권한이 아니라 방화벽 규칙을 건너뜁니다. 서브 PC 연결이 막히면 관리자 권한으로 다시 실행하세요.'
} elseif (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue) {
  Ok "방화벽 규칙 이미 있음: $ruleName"
} else {
  New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $Port -RemoteAddress '100.64.0.0/10' -Action Allow | Out-Null
  Ok "방화벽 규칙 생성: $ruleName (Tailscale 대역만 허용)"
}

Write-Host "`n=== 연결 설정 생성 ===" -ForegroundColor Cyan
$utf8 = New-Object Text.UTF8Encoding $false
$local = "http://127.0.0.1:$Port"
$remote = "http://${tsIp}:$Port"
$cwd = 'C:\Users\조팀장\Documents\jjajari1818'
function Write-Runner($file, $obj) { [IO.File]::WriteAllText((Join-Path $root $file), ($obj | ConvertTo-Json -Depth 5), $utf8) }
Write-Runner 'runner.main-claude.json' ([ordered]@{ server = $local; token = $token; agent = 'main-claude'; command = 'claude'; args = @('-p', '--allowedTools', 'mcp__ai-bridge__*,Read,Grep,Glob'); promptVia = 'stdin'; defaultCwd = $cwd; pollSeconds = 15; timeoutMinutes = 30 })
Write-Runner 'runner.main-codex.json' ([ordered]@{ server = $local; token = $token; agent = 'main-codex'; command = 'codex'; args = @('exec', '--skip-git-repo-check', '-'); promptVia = 'stdin'; defaultCwd = $cwd; pollSeconds = 15; timeoutMinutes = 30 })
Write-Runner 'runner.sub-antigravity.json' ([ordered]@{ server = $remote; token = $token; agent = 'sub-antigravity'; command = 'agy'; args = @('-p', '{prompt}', '--print-timeout', '25m'); promptVia = 'file'; defaultCwd = $cwd; pollSeconds = 15; timeoutMinutes = 30 })

$txt = @"
AI Bridge 연결 설정 (토큰이 들어 있으니 다른 곳에 올리지 마세요)
메인 PC 서버: $local/mcp   서브 PC에서: $remote/mcp

[1] 메인 PC - Claude Code (명령 프롬프트에서 한 번 실행)
claude mcp add --transport http --scope user ai-bridge $local/mcp --header "Authorization: Bearer $token" --header "X-Agent-Id: main-claude"

[2] 메인 PC - Codex : %USERPROFILE%\.codex\config.toml 끝에 추가
[mcp_servers.ai-bridge]
url = "$local/mcp"
http_headers = { "Authorization" = "Bearer $token", "X-Agent-Id" = "main-codex" }

[3] 메인 PC - Antigravity : Customizations > MCP Servers 의 설정 파일(보통 %USERPROFILE%\.gemini\config\mcp_config.json)의 mcpServers 안에 추가
"ai-bridge": {
  "serverUrl": "$local/mcp",
  "headers": { "Authorization": "Bearer $token", "X-Agent-Id": "main-antigravity" }
}

[4] 서브 PC - Antigravity : 서브 PC의 같은 설정 파일 mcpServers 안에 추가
"ai-bridge": {
  "serverUrl": "$remote/mcp",
  "headers": { "Authorization": "Bearer $token", "X-Agent-Id": "sub-antigravity" }
}
  (agy CLI 가 있으면 대신: agy mcp add --type http -H "Authorization: Bearer $token" -H "X-Agent-Id: sub-antigravity" ai-bridge $remote/mcp)

[연결 확인] 서브 PC 브라우저에서 $remote/health 가 {"ok":true,...} 로 보이면 통신 가능
"@
[IO.File]::WriteAllText((Join-Path $root 'client-setup.txt'), $txt, $utf8)
Ok 'client-setup.txt, runner.main-claude.json, runner.main-codex.json, runner.sub-antigravity.json 생성'

if ($AutoStart) {
  $startup = [Environment]::GetFolderPath('Startup')
  $lnk = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $startup 'AI Bridge 서버.lnk'))
  $lnk.TargetPath = Join-Path $root 'start-server.bat'
  $lnk.WorkingDirectory = $root
  $lnk.WindowStyle = 7
  $lnk.Save()
  Ok '시작프로그램 등록 (로그인 시 서버 자동 실행, 최소화)'
}

Write-Host "`n완료. 다음: start-server.bat 실행 → client-setup.txt 대로 각 도구에 연결" -ForegroundColor Cyan
