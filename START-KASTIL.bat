@echo off
setlocal
title Kastil Online
cd /d "%~dp0"
call :find
if defined NODE goto run
echo.
echo   Kastil Online needs Node.js, a free program.
echo   Windows will now install the official version (OpenJS.NodeJS.LTS).
echo   Press any key to agree, or close this window to cancel.
echo   If Windows asks for permission, choose Yes.
echo.
pause
where winget >nul 2>nul
if errorlevel 1 goto manual
winget install -e --id OpenJS.NodeJS.LTS --source winget
call :find
if defined NODE goto run
:manual
echo.
echo   Automatic installation did not finish.
echo   Install the LTS version from nodejs.org, then open this file again.
echo.
start "" https://nodejs.org/en/download
pause
exit /b 1
:run
"%NODE%" --disable-warning=ExperimentalWarning start-pc.mjs
echo.
pause
exit /b
:find
set "NODE="
for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE call :check "%%i"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" call :check "%ProgramFiles%\nodejs\node.exe"
exit /b 0
:check
"%~1" -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||a===22&&b>=13?0:1)" >nul 2>nul
if not errorlevel 1 set "NODE=%~1"
exit /b 0
