@echo off
rem Builds LoRa-iGate-Viewer.exe (Windows, Python 3.10+ on PATH)
cd /d "%~dp0"
if not exist .venv (
  python -m venv .venv || goto :err
)
.venv\Scripts\python.exe -m pip install --upgrade pip >nul
.venv\Scripts\python.exe -m pip install -r requirements.txt || goto :err
.venv\Scripts\pyinstaller.exe --noconfirm --onefile --windowed --name LoRa-iGate-Viewer --icon "%~dp0icon.ico" ^
  --add-data "%~dp0ui;ui" --distpath . --workpath build --specpath build lora_viewer.py || goto :err
rmdir /s /q build
echo.
echo Built: %~dp0LoRa-iGate-Viewer.exe
pause
exit /b 0
:err
echo Build failed.
pause
exit /b 1
