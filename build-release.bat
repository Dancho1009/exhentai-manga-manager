@echo off
setlocal EnableExtensions
chcp 65001 >nul

cd /d "%~dp0"
set MODE=%~1
if "%MODE%"=="" set MODE=docker

if /I "%MODE%"=="docker" goto docker
if /I "%MODE%"=="desktop" goto desktop
if /I "%MODE%"=="all" goto all
echo Usage: build-release.bat [docker^|desktop^|all]
exit /b 2

:docker
call npm run release:docker
exit /b %ERRORLEVEL%

:desktop
call npm run release:desktop
exit /b %ERRORLEVEL%

:all
call npm run release
exit /b %ERRORLEVEL%
