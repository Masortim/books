@echo off
rem BookOrbit portable (unofficial build). Updates the program in place while keeping data, settings, books and custom multi-drive features.
setlocal EnableDelayedExpansion
if not exist "%~dp0runtime\node\node.exe" goto notextracted

set "APP_DIR=%~dp0."
set "UPD_DIR=%TEMP%\bookorbit-updater-%RANDOM%%RANDOM%"
mkdir "%UPD_DIR%" >nul 2>&1
copy /y "%~dp0runtime\node\node.exe" "%UPD_DIR%\node.exe" >nul
copy /y "%~dp0runtime\launcher\launcher.mjs" "%UPD_DIR%\launcher.mjs" >nul
copy /y "%~dp0runtime\launcher\prowlarr.mjs" "%UPD_DIR%\prowlarr.mjs" >nul
copy /y "%~dp0runtime\launcher\book-indexers.mjs" "%UPD_DIR%\book-indexers.mjs" >nul
copy /y "%~dp0runtime\launcher\domain-health.mjs" "%UPD_DIR%\domain-health.mjs" >nul
copy /y "%~dp0runtime\launcher\yandexbooks.mjs" "%UPD_DIR%\yandexbooks.mjs" >nul
if not exist "%UPD_DIR%\node.exe" goto copyfailed
set "NODE_USE_SYSTEM_CA=1"
rem Single physical line ending with exit /b so cmd.exe never re-reads this file after it is updated on disk.
pushd "%TEMP%" && "%UPD_DIR%\node.exe" "%UPD_DIR%\launcher.mjs" --root "%APP_DIR%" --pause-on-finish --update %* & set "RC=!ERRORLEVEL!" & popd & rd /s /q "%UPD_DIR%" >nul 2>&1 & exit /b !RC!

:copyfailed
chcp 65001 >nul
echo.
echo  BookOrbit: не удалось подготовить временную папку обновления в %TEMP%.
echo  BookOrbit: could not prepare a temporary updater folder in %TEMP%.
echo.
pause
exit /b 1

:notextracted
chcp 65001 >nul
echo.
echo  BookOrbit: файлы программы не найдены рядом с этим файлом.
echo  BookOrbit: the program files are missing next to this file.
echo.
pause
exit /b 1
