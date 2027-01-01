@echo off
rem Update Mirune in the WSL environment (deploy/update/self-update.sh).
wsl.exe -d mirune -- sh -c "cd ~/mirune/deploy && ./update/self-update.sh"
pause
