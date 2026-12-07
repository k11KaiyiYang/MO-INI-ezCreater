@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set "NODE=node"
where node >nul 2>nul
if errorlevel 1 (
  if exist "%ProgramFiles%\nodejs\node.exe" (
    set "NODE=%ProgramFiles%\nodejs\node.exe"
  ) else (
    echo [ERROR] Node.js 24+ was not found.
    echo Please install Node.js 24 LTS from https://nodejs.org/ and try again.
    pause
    exit /b 1
  )
)

echo Rebuilding the structured field knowledge base (data\kb\kb.json) ...
echo It scans rulesmo.ini and artmo.ini (read-only) and may take a few seconds.
echo.
"%NODE%" "%~dp0tools\build-kb.mjs" %*
echo.
pause
