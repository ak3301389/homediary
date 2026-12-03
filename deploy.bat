@echo off
cd /d "%~dp0"

for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format 'yyyyMMddHHmmss'"') do set VER=%%i

echo Build version: %VER%

powershell -NoProfile -Command "$ver = '%VER%'; $idx = Get-Content index.html -Raw; $idx = $idx -replace 'style\.css(\?v=\d+)?', ('style.css?v=' + $ver); $idx = $idx -replace 'app\.js(\?v=\d+)?', ('app.js?v=' + $ver); Set-Content index.html -Value $idx -Encoding UTF8"

powershell -NoProfile -Command "$ver = '%VER%'; $sw = Get-Content sw.js -Raw; $sw = $sw -replace 'const CACHE = .*?;', ('const CACHE = ''home-tasks-' + $ver + ''';'); Set-Content sw.js -Value $sw -Encoding UTF8"

call "%APPDATA%\npm\firebase.cmd" use homediary-577c6
call "%APPDATA%\npm\firebase.cmd" deploy --only hosting
pause