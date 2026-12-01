@echo off
chcp 65001 >nul
cd /d "%~dp0"

set PORT=19527
set URL=http://127.0.0.1:%PORT%

if not exist "dist\index.html" (
  echo [ServiceDeck] 首次运行，正在构建前端与后端...
  call npm run build
  if errorlevel 1 (
    echo 构建失败，请检查 Node.js 环境！
    pause
    exit /b 1
  )
)

netstat -ano | findstr ":%PORT% " | findstr "LISTENING" >nul 2>&1
if %errorlevel%==0 (
  echo [ServiceDeck] 检测到后台服务已在运行 (%URL%)，直接打开窗口...
) else (
  echo [ServiceDeck] 正在启动服务引擎 (%URL%)...
  start "" /B node dist-server\server\index.js
  timeout /t 2 /nobreak >nul
)

:: 优先以独立桌面窗口模式打开 (Edge / Chrome --app)
where msedge >nul 2>&1
if %errorlevel%==0 (
  start "" msedge --app=%URL%
  goto :eof
)

if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" (
  start "" "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" --app=%URL%
  goto :eof
)

if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" (
  start "" "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" --app=%URL%
  goto :eof
)

if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" (
  start "" "%ProgramFiles%\Google\Chrome\Application\chrome.exe" --app=%URL%
  goto :eof
)

start "" %URL%
