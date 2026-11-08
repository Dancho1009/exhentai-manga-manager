@echo off
setlocal EnableExtensions
chcp 65001 >nul

cd /d "%~dp0"
set MODE=%~1
if "%MODE%"=="" set MODE=all

if /I "%MODE%"=="docker" goto docker
if /I "%MODE%"=="desktop" goto desktop
if /I "%MODE%"=="all" goto all
echo Usage: build-release.bat [docker^|desktop^|all]
exit /b 2

:docker
call :ensure_docker
if errorlevel 1 exit /b 1
call npm run release:docker
set BUILD_EXIT=%ERRORLEVEL%
call :stop_docker_if_started
if "%BUILD_EXIT%"=="0" if errorlevel 1 set BUILD_EXIT=1
exit /b %BUILD_EXIT%

:desktop
call npm run release:desktop
exit /b %ERRORLEVEL%

:all
call :ensure_docker
if errorlevel 1 exit /b 1
call npm run release
set BUILD_EXIT=%ERRORLEVEL%
call :stop_docker_if_started
if "%BUILD_EXIT%"=="0" if errorlevel 1 set BUILD_EXIT=1
exit /b %BUILD_EXIT%

:ensure_docker
docker info >nul 2>&1
if not errorlevel 1 exit /b 0

tasklist /FI "IMAGENAME eq Docker Desktop.exe" /NH | find /I "Docker Desktop.exe" >nul
if errorlevel 1 set STOP_DOCKER_AFTER_BUILD=1

echo Starting Docker Desktop Linux engine...
docker desktop start --timeout 180
if errorlevel 1 (
  echo Failed to start Docker Desktop. Open Docker Desktop and retry.
  call :stop_docker_if_started
  exit /b 1
)

set WAIT_COUNT=0
:wait_docker
docker info >nul 2>&1
if not errorlevel 1 exit /b 0
set /a WAIT_COUNT+=1
if %WAIT_COUNT% GEQ 90 (
  echo Docker Desktop did not become ready within 180 seconds.
  call :stop_docker_if_started
  exit /b 1
)
timeout /t 2 /nobreak >nul
goto wait_docker

:stop_docker_if_started
if not "%STOP_DOCKER_AFTER_BUILD%"=="1" exit /b 0
echo Stopping Docker Desktop started by this script...
docker desktop stop
if errorlevel 1 (
  echo Warning: Docker Desktop could not be stopped automatically.
  exit /b 1
)
set STOP_DOCKER_AFTER_BUILD=
exit /b 0

pause
