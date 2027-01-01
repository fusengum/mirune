@echo off
rem Mirune installer for Windows. Double-click this file, or run it from a terminal.
rem It asks for administrator rights and opens the installer window (deploy\windows\bootstrap.ps1).
rem Text-only modes: install-windows.cmd -Check  /  install-windows.cmd -NoGui
setlocal
set "MIRUNE_PS1=%~dp0bootstrap.ps1"
set "MIRUNE_ARGS=%*"
net session >nul 2>&1
if not errorlevel 1 goto run
echo Mirune: asking for administrator rights...
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath powershell.exe -Verb RunAs -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -STA -File \"' + $env:MIRUNE_PS1 + '\" -PauseAtEnd ' + $env:MIRUNE_ARGS)"
exit /b
:run
rem One line: -Update replaces this file while it runs.
powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -File "%MIRUNE_PS1%" %* & exit /b
