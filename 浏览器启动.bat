@echo off
chcp 65001 >nul
cd /d "%~dp0"

set PORT=19527
set URL=http://127.0.0.1:%PORT%

if not exist "dist\index.html" (
  echo [ServiceDeck] 首次运行，正在构建前端与后端...
  call npm run build
  if errorlevel 1 (
    pause
    exit /b 1
  )
)

echo [ServiceDeck] 正在启动服务引擎 (%URL%)...
start "" %URL%
node dist-server\server\index.js
