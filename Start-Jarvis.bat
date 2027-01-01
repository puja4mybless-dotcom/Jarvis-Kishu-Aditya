@echo off
title J.A.R.V.I.S. AI Assistant
cd /d "%~dp0"
echo Starting J.A.R.V.I.S. Local Assistant Server...
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0jarvis_server.ps1"
pause
