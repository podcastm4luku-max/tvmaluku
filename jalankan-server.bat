@echo off
title TV Maluku Online - Server Lokal + Link Kamera HP HTTPS
cd /d "%~dp0"
echo ============================================================
echo   TV MALUKU ONLINE - Memulai Server Lokal & Tunnel HTTPS
echo ============================================================
echo Menghentikan proses lama di port 3000 & 1935 (jika ada)...
for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":3000 " ^| findstr "LISTENING"') do (
  taskkill /F /PID %%a >nul 2>&1
)
for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":1935 " ^| findstr "LISTENING"') do (
  taskkill /F /PID %%a >nul 2>&1
)
echo Menjalankan server TV Maluku Online...
npm start
pause
