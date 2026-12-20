@echo off
title Robodata automatic review
cd /d "%~dp0"
node scripts\reviewer.mjs %*
echo.
pause
