@echo off
chcp 65001 >nul
cd /d "%~dp0"
title AI Bridge 파일 도구
if not exist data mkdir data
set NODE=node
if exist "%~dp0runtime\node\node.exe" set NODE="%~dp0runtime\node\node.exe"
%NODE% fs-node.mjs fs-node.json >> data\fs-node-console.log 2>&1
