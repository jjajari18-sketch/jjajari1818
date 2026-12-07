<#
  AI Bridge 파일 도구 서버 설치 (메인·서브 PC 공통)
  다른 PC의 AI가 Tailscale 로 이 PC의 파일을 찾고·읽고·고칠 수 있게 합니다.
  실행 (관리자 권한 필요 없음):
      powershell -ExecutionPolicy Bypass -File setup-fs-node.ps1 -Token <ai-bridge 토큰> [-Scope ReadAllWriteFolders|Full|Folders] [-Name sub]
  -Token 을 빼면 같은 폴더의 config.json(메인 PC 서버 설정) 토큰을 씁니다.
  범위:
    ReadAllWriteFolders (기본) : 모든 드라이브 읽기, 업무 폴더만 쓰기
    Full                       : 모든 드라이브 읽기·쓰기 (Windows·Program Files 쓰기는 항상 막힘)
    Folders                    : 업무 폴더만 읽기·쓰기
#>
[CmdletBinding()]
param(
  [string]$Token,
  [ValidateSet('ReadAllWriteFolders', 'Full', 'Folders')][string]$Scope = 'ReadAllWriteFolders',
  [string]$Name = $env:COMPUTERNAME,
  [int]$Port = 8791,
  [string[]]$ExtraFolders = @(),
  [switch]$NoAutoStart
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root
function Ok($m)   { Write-Host "  [OK]   $m" -ForegroundColor Green }
function Warn($m) { Write-Host "  [확인] $m" -ForegroundColor Yellow }

# Node: 폴더 안 runtime\node 우선, 없으면 PATH
$node = Join-Path $root 'runtime\node\node.exe'
$npm  = Join-Path $root 'runtime\node\npm.cmd'
if (-not (Test-Path $node)) { $node = 'node'; $npm = 'npm' }
$nv = (& $node -v) 2>$null
if (-not $nv) { throw 'Node 가 없습니다. https://nodejs.org 의 Windows zip(LTS) 을 이 폴더의 runtime\node 에 풀거나 winget install OpenJS.NodeJS.LTS 로 설치하세요.' }
if ([version]($nv.TrimStart('v')) -lt [version]'22.13.0') { throw "Node $nv 는 낮습니다 (22.13 이상 필요)." }
Ok "Node $nv"

if (-not (Test-Path (Join-Path $root 'node_modules\@modelcontextprotocol\sdk'))) {
  & $npm install --omit=dev --no-fund --no-audit
  if ($LASTEXITCODE -ne 0) { throw 'npm install 실패' }
}
Ok '패키지 준비'

if (-not $Token) {
  $cfgPath = Join-Path $root 'config.json'
  if (Test-Path $cfgPath) { $Token = (Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json).token }
}
if (-not $Token -or $Token.Length -lt 32) { throw '-Token 으로 ai-bridge 토큰(64자리)을 주세요.' }

# Tailscale IP
$tsExe = (Get-Command tailscale -ErrorAction SilentlyContinue).Source
if (-not $tsExe -and (Test-Path 'C:\Program Files\Tailscale\tailscale.exe')) { $tsExe = 'C:\Program Files\Tailscale\tailscale.exe' }
$tsIp = if ($tsExe) { (& $tsExe ip -4 2>$null | Select-Object -First 1) } else { $null }
$hosts = @('127.0.0.1'); if ($tsIp) { $hosts += $tsIp; Ok "Tailscale IP $tsIp" } else { Warn 'Tailscale IP 를 못 찾아 이 PC 안에서만 열립니다.' }

# 범위
$drives = Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Root -match '^[A-Z]:\\$' -and $_.Used -ne $null } | ForEach-Object { $_.Root }
$candidates = @('D:\자사상품추가생성', 'D:\상품분석', 'D:\위탁관리', 'D:\Claude', "$env:USERPROFILE\Documents\jjajari1818", 'C:\ai-bridge-work', (Join-Path $root 'work')) + $ExtraFolders
New-Item -ItemType Directory -Force -Path (Join-Path $root 'work') | Out-Null
$folders = @($candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique)
switch ($Scope) {
  'Full'                { $read = $drives; $write = $drives }
  'Folders'             { $read = $folders; $write = $folders }
  default               { $read = $drives; $write = $folders }
}
$cfg = [ordered]@{ name = $Name; port = $Port; host = $hosts; token = $Token; readRoots = @($read); writeRoots = @($write); backupDir = 'backups' }
[IO.File]::WriteAllText((Join-Path $root 'fs-node.json'), ($cfg | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding $false))
Ok "fs-node.json 생성 (범위 $Scope)"
Write-Host "    읽기: $($read -join ', ')"
Write-Host "    쓰기: $($write -join ', ')"

# 자동 시작 + 지금 실행
if (-not $NoAutoStart) {
  $startup = [Environment]::GetFolderPath('Startup')
  $lnk = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $startup 'AI Bridge 파일 도구.lnk'))
  $lnk.TargetPath = Join-Path $root 'start-fs-node.bat'; $lnk.WorkingDirectory = $root; $lnk.WindowStyle = 7; $lnk.Save()
  Ok '시작프로그램 등록'
}
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'fs-node\.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Process -FilePath (Join-Path $root 'start-fs-node.bat') -WorkingDirectory $root -WindowStyle Hidden
Start-Sleep -Seconds 3
try { $h = Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 5; Ok "실행 중: $($h.name)" } catch { Warn "응답 없음. data\fs-node-console.log 를 확인하세요." }
if ($tsIp) { Write-Host "`n다른 PC에서 쓸 주소: http://${tsIp}:$Port/mcp  (헤더 Authorization: Bearer <같은 토큰>)" -ForegroundColor Cyan }
