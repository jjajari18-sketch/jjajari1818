@echo off
chcp 65001 >nul
cd /d "%~dp0"
if "%~1"=="" (
  echo 사용법: start-runner.bat runner.main-claude.json
  pause
  exit /b 1
)
title AI Bridge 실행기 %~1
node runner.mjs "%~1"
pause
