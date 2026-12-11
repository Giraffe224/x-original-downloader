@echo off
rem Portable launcher: cd to the repo root so every path in config.json is relative.
rem Usage: gdl.cmd "https://x.com/<user>/status/<id>"
setlocal
cd /d "%~dp0.."

set "PY=%~dp0.venv\Scripts\python.exe"
if not exist "%PY%" set "PY=python"

"%PY%" -m gallery_dl -c "gallery-dl\config.json" --cache-file "gallery-dl\cache.sqlite3" %*
