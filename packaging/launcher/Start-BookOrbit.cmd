@echo off
rem BookOrbit portable (unofficial build). Starts the launcher in its own window.
setlocal
if not exist "%~dp0runtime\node\node.exe" goto notextracted
if not "%~1"=="" goto direct

rem Double-click: a separate window, so that Ctrl+C stops BookOrbit cleanly
rem without the "Terminate batch job (Y/N)?" question.
start "BookOrbit" "%~dp0runtime\node\node.exe" "%~dp0runtime\launcher\launcher.mjs" --pause-on-error
exit /b 0

:direct
rem With arguments (--stop, --status, --backup, --restore, --help, ...): run in this window.
"%~dp0runtime\node\node.exe" "%~dp0runtime\launcher\launcher.mjs" %*
exit /b %ERRORLEVEL%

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
