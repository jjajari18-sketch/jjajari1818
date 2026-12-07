@echo off
chcp 65001 >nul
cd /d "%~dp0"
title AI Bridge 서버
node --disable-warning=ExperimentalWarning server.mjs
pause
