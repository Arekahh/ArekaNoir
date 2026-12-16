@echo off
setlocal EnableExtensions
title ArekaNoir installer
cd /d "%~dp0"
set "DEST=%APPDATA%\Adobe\CEP\extensions\com.areka.noir"
set "EXT=%APPDATA%\Adobe\CEP\extensions"
set "LOG=%~dp0install.log"
echo ArekaNoir installer > "%LOG%"

echo.
echo  ==========================================
echo    ArekaNoir - one-click installer
echo    (close Premiere Pro first if it is open)
echo  ==========================================
echo.

rem ---------- 1. find or install Python 3.10 - 3.15
set "PY="
call :find
call :try python
if not defined PY call :try py -3
if not defined PY call :try python3
for %%p in (315 314 313 312 311 310) do (
  if not defined PY if exist "%LOCALAPPDATA%\Programs\Python\Python%%p\python.exe" call :tryexe "%LOCALAPPDATA%\Programs\Python\Python%%p\python.exe"
)
if not defined PY if exist "%LOCALAPPDATA%\Python\bin\python.exe" call :tryexe "%LOCALAPPDATA%\Python\bin\python.exe"
goto :eof

:try
%* -c "import sys; sys.exit(0 if (3,10) <= sys.version_info[:2] <= (3,15) else 1)" >nul 2>&1
if errorlevel 1 goto :eof
%* -c "import sys; open(sys.argv[1],'w').write(sys.executable)" "%TEMP%\arpy.txt"
set /p PY=<"%TEMP%\arpy.txt"
goto :eof

:tryexe
"%~1" -c "import sys; sys.exit(0 if (3,10) <= sys.version_info[:2] <= (3,15) else 1)" >nul 2>&1
if errorlevel 1 goto :eof
set "PY=%~1"
goto :eof

:nowinget
echo.
echo  Python 3.10 - 3.15 was not found and winget is not available.
echo  Install Python from https://www.python.org/downloads/ (tick "Add python.exe to PATH"), then run this file again.
pause
exit /b 1

:nopython
echo.
echo  Python was installed but could not be located. Close this window, open a new one and run INSTALL.bat again.
pause
exit /b 1

:fail
echo.
echo  Something failed. Take a screenshot of this window and open an issue on GitHub.
pause
exit /b 1
