@echo off
setlocal DisableDelayedExpansion
set "ROOT=%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%ROOT%Install.ps1" %*
exit /b %ERRORLEVEL%
