#!/usr/bin/env bash
set -euo pipefail

# ============================================================
# Auto Pull & Deploy TV Maluku Online -> tv.maluku.detikambon.com
# ============================================================
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$APP_DIR"

echo "[1/4] Pulling latest code from GitHub..."
git pull origin main

echo "[2/4] Installing Node.js dependencies..."
npm install --omit=dev

echo "[3/4] Initializing/migrating SQLite database..."
npm run init-db

echo "[4/4] Restarting TV Maluku Online service..."
if command -v pm2 >/dev/null 2>&1; then
  pm2 startOrReload ecosystem.config.js
  pm2 save
else
  echo "PM2 belum terpasang. Jalankan manual: PORT=3000 DISABLE_AUTO_TUNNEL=1 PUBLIC_BASE_URL=https://tv.maluku.detikambon.com npm start"
fi

echo "Deploy selesai untuk https://tv.maluku.detikambon.com"
