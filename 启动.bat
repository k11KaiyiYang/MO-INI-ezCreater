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

echo Starting Mental Omega INI Quick Editor v2 ...
echo The browser will open automatically at http://127.0.0.1:721/
echo Close this window to stop the local service.
echo.
"%NODE%" --disable-warning=ExperimentalWarning "%~dp0src\server\main.ts" %*

if errorlevel 1 (
  echo.
  echo [ERROR] The service exited with an error. See the message above.
  pause
)
exit /b 0
