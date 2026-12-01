#!/bin/bash
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Node.js is not installed. Install the LTS version from https://nodejs.org and run this again."; exit 1; }
[ -f env.txt ] || { echo "env.txt is missing. Put the env.txt file you were given in this folder and run this again."; exit 1; }
if [ ! -d node_modules ]; then
  echo "First run: installing components. This takes a few minutes..."
  npm install --omit=dev --no-audit --no-fund && npx playwright install chromium
fi
echo "Starting the Instagram Intelligence laptop worker. Leave this window open."
node --env-file=env.txt src/worker.mjs
