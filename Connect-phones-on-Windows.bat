@echo off
rem Gives Tippy Print a secure address for phones and receipts. Install Tippy Print first. Double-click to run.
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -Verb RunAs -FilePath '%~f0'"
  exit /b
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0windows\connect-phones.ps1"
pause
