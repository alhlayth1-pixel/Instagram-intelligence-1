@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org , then run this file again.
  pause
  exit /b 1
)
if not exist env.txt (
  echo env.txt is missing. Put the env.txt file you were given in this folder, then run this file again.
  pause
  exit /b 1
)
if not exist node_modules (
  echo First run: installing components. This takes a few minutes...
  call npm install --omit=dev --no-audit --no-fund
  call npx playwright install chromium
)
echo Starting the Instagram Intelligence laptop worker. Leave this window open.
node --env-file=env.txt src/worker.mjs
pause
