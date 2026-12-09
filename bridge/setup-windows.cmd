@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
echo === Cai dat cau noi Claude cho Figma ===
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo Chua co Node.js. Cai Node.js 22 LTS tu https://nodejs.org roi chay lai file nay.
  echo Hoac chay: winget install OpenJS.NodeJS.LTS
  pause
  exit /b 1
)
for /f "tokens=1 delims=." %%v in ('node -v') do set NODEV=%%v
set NODEV=%NODEV:v=%
if %NODEV% LSS 20 (
  echo Node.js qua cu ^(can 20 tro len, nen dung 22 LTS^). Cap nhat: winget upgrade OpenJS.NodeJS.LTS
  pause
  exit /b 1
)
echo Node.js:
node -v

where claude >nul 2>nul
if errorlevel 1 (
  echo.
  echo Canh bao: chua thay lenh "claude" trong PATH. Cau noi van dung ban Claude Code di kem,
  echo nhung ban can dang nhap mot lan: mo terminal, chay "claude" roi go /login ^(chon tai khoan Max^).
)

echo.
echo Dang cai thu vien (npm install)...
call npm install --omit=dev
if errorlevel 1 (
  echo npm install loi. Xem thong bao o tren.
  pause
  exit /b 1
)

echo.
call node autostart.mjs install
echo.
echo Xong. Mo Figma ^> Plugins ^> Development ^> Claude for Figma. Cham xanh o goc la da noi.
pause
