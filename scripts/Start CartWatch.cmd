@echo off
setlocal
set "PYTHONUTF8=1"
set "CW_SCRIPT=windows_launch.py"
if /I "%~1"=="pair" set "CW_SCRIPT=copy_pairing.py"
set "CW_DIR=%~dp0"
if exist "%~dp0runtime\app\scripts\%CW_SCRIPT%" set "CW_DIR=%~dp0runtime\app\scripts\"
where py.exe >nul 2>nul
if errorlevel 1 goto python
py -3 "%CW_DIR%%CW_SCRIPT%"
goto done
:python
where python.exe >nul 2>nul
if errorlevel 1 goto missing
python "%CW_DIR%%CW_SCRIPT%"
goto done
:missing
echo Install Python 3.10 or newer for Windows, then reopen CartWatch.
pause
exit /b 1
:done
if errorlevel 1 goto failed
if /I "%~1"=="pair" pause
exit /b 0
:failed
pause
exit /b 1
