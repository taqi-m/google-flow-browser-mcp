@echo off
setlocal
where node >nul 2>&1
if errorlevel 1 (
  echo Error: Node.js ^>= 24.0.0 is required on PATH.
  exit /b 1
)
node "%~dp0scripts\launch-chrome.js" %*
