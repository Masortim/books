@echo off
rem BookOrbit portable (unofficial build). Stops a running BookOrbit.
setlocal
if not exist "%~dp0runtime\node\node.exe" goto notextracted
"%~dp0runtime\node\node.exe" "%~dp0runtime\launcher\launcher.mjs" --stop
set "RESULT=%ERRORLEVEL%"
rem Keep the message readable when started by double-click.
timeout /t 3 /nobreak >nul 2>&1
exit /b %RESULT%

:notextracted
echo.
echo  BookOrbit: the program files are missing next to this file.
echo.
pause
exit /b 1
