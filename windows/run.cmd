@echo off
rem Started by Windows when the computer starts. Restarts the system if it ever stops.
:loop
"%~1" "%~dp0..\server\index.js" >> "%~2" 2>&1
ping -n 6 127.0.0.1 >nul
goto loop
