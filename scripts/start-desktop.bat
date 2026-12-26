@echo off
rem BlockNotes desktop dev launcher with frontend hot reload.
rem Run from anywhere: double-click this file or call it from a terminal.
setlocal
cd /d "%~dp0.."
node scripts\start-desktop.mjs %*
exit /b %ERRORLEVEL%
