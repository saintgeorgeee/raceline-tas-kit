@echo off
setlocal
set "PYTHONUTF8=1"
pushd "%~dp0lab" || goto failed

if exist "%SystemDrive%\msys64\ucrt64\bin\g++.exe" set "PATH=%SystemDrive%\msys64\ucrt64\bin;%PATH%"
where g++.exe >nul 2>nul
if errorlevel 1 (
    echo Install the MSYS2 UCRT64 GCC package and make its bin directory available on PATH.
    echo See README.md for setup instructions.
    goto failed
)

if not exist ".venv\Scripts\python.exe" (
    python -c "import struct,sys; assert sys.version_info[:2]==(3,13) and struct.calcsize('P')==8" >nul 2>nul
    if errorlevel 1 (
        py -3.13 -m venv .venv || goto failed
    ) else (
        python -m venv .venv || goto failed
    )
)
".venv\Scripts\python.exe" -c "import casadi,numpy; assert (casadi.__version__,numpy.__version__)==('3.8.2','2.5.4')" >nul 2>nul
if errorlevel 1 (
    echo Installing the numerical solver for Raceline Lab.
    ".venv\Scripts\python.exe" -m pip install --disable-pip-version-check --only-binary=:all: -r requirements-controllo.txt || goto failed
)
".venv\Scripts\python.exe" lab.py %*
if errorlevel 1 goto failed
popd
exit /b 0

:failed
echo Raceline Lab could not start.
if not defined CI pause
exit /b 1
