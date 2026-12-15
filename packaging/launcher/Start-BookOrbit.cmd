@echo off
rem BookOrbit portable (unofficial build). Starts the launcher in its own window.
setlocal
if not exist "%~dp0runtime\node\node.exe" goto notextracted
if not "%~1"=="" goto direct

rem Run the updater outside runtime so Windows can replace its files.
if /i "%BOOKORBIT_AUTO_UPDATE%"=="0" goto launch
set "UPD_DIR=%TEMP%\bookorbit-autoupdate-%RANDOM%%RANDOM%"
mkdir "%UPD_DIR%" 2>nul || goto launch
copy /y "%~dp0runtime\node\node.exe" "%UPD_DIR%\node.exe" >nul
copy /y "%~dp0runtime\launcher\launcher.mjs" "%UPD_DIR%\launcher.mjs" >nul
copy /y "%~dp0runtime\launcher\prowlarr.mjs" "%UPD_DIR%\prowlarr.mjs" >nul
copy /y "%~dp0runtime\launcher\book-indexers.mjs" "%UPD_DIR%\book-indexers.mjs" >nul
copy /y "%~dp0runtime\launcher\domain-health.mjs" "%UPD_DIR%\domain-health.mjs" >nul
copy /y "%~dp0runtime\launcher\yandexbooks.mjs" "%UPD_DIR%\yandexbooks.mjs" >nul
set "NODE_USE_SYSTEM_CA=1"
rem Keep this on one line: the updater can replace this batch file while it runs.
"%UPD_DIR%\node.exe" "%UPD_DIR%\launcher.mjs" --root "%~dp0." --auto-update & rd /s /q "%UPD_DIR%" 2>nul & start "BookOrbit" "%~dp0runtime\node\node.exe" "%~dp0runtime\launcher\launcher.mjs" --pause-on-error & exit /b 0

:launch
rem Double-click: a separate window, so that Ctrl+C stops BookOrbit cleanly
rem without the "Terminate batch job (Y/N)?" question.
start "BookOrbit" "%~dp0runtime\node\node.exe" "%~dp0runtime\launcher\launcher.mjs" --pause-on-error
exit /b 0

:direct
if /i "%~1"=="--update" goto selfupdate
rem With arguments (--stop, --status, --backup, --restore, --check-update, --help, ...): run in this window.
set "NODE_USE_SYSTEM_CA=1"
"%~dp0runtime\node\node.exe" "%~dp0runtime\launcher\launcher.mjs" %*
exit /b %ERRORLEVEL%

:selfupdate
setlocal EnableDelayedExpansion
set "APP_DIR=%~dp0."
set "UPD_DIR=%TEMP%\bookorbit-updater-%RANDOM%%RANDOM%"
mkdir "%UPD_DIR%" >nul 2>&1
copy /y "%~dp0runtime\node\node.exe" "%UPD_DIR%\node.exe" >nul
copy /y "%~dp0runtime\launcher\launcher.mjs" "%UPD_DIR%\launcher.mjs" >nul
copy /y "%~dp0runtime\launcher\prowlarr.mjs" "%UPD_DIR%\prowlarr.mjs" >nul
copy /y "%~dp0runtime\launcher\book-indexers.mjs" "%UPD_DIR%\book-indexers.mjs" >nul
copy /y "%~dp0runtime\launcher\domain-health.mjs" "%UPD_DIR%\domain-health.mjs" >nul
copy /y "%~dp0runtime\launcher\yandexbooks.mjs" "%UPD_DIR%\yandexbooks.mjs" >nul
set "NODE_USE_SYSTEM_CA=1"
pushd "%TEMP%" && "%UPD_DIR%\node.exe" "%UPD_DIR%\launcher.mjs" --root "%APP_DIR%" %* & set "RC=!ERRORLEVEL!" & popd & rd /s /q "%UPD_DIR%" >nul 2>&1 & exit /b !RC!

:notextracted
chcp 65001 >nul
echo.
echo  BookOrbit: файлы программы не найдены.
echo  Сначала распакуйте архив целиком в обычную папку,
echo  затем запустите Start-BookOrbit.cmd из этой папки.
echo.
echo  BookOrbit: the program files are missing.
echo  Extract the whole archive into a regular folder first,
echo  then run Start-BookOrbit.cmd from that folder.
echo.
pause
exit /b 1
