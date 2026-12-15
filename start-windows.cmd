@echo off
setlocal
title TELUS Security - Apple Home (Windows Setup)
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-windows.ps1"
if errorlevel 1 (
  echo.
  echo Setup encountered an error. Please check the message above.
  pause
  exit /b 1
)
