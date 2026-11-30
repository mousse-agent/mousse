@echo off
setlocal
rem An editor's ssh runs "net ssh-proxy" on every reconnect. Starting the whole app for it takes about
rem 0.7 s; the proxy is a script of its own that runs on the app's runtime as plain Node in about 0.06 s.
rem (No label and no parenthesized block: %* is expanded whatever the arguments are.)
set "MOUSSE_SSH_PROXY="
if /i "%~1"=="net" if /i "%~2"=="ssh-proxy" if exist "%~dp0resources\app.asar" set "MOUSSE_SSH_PROXY=1"
if defined MOUSSE_SSH_PROXY set "ELECTRON_RUN_AS_NODE=1"
if defined MOUSSE_SSH_PROXY "%~dp0mousse-cli.exe" "%~dp0resources\app.asar\out\cli\ssh-proxy.js" %*
if defined MOUSSE_SSH_PROXY exit /b %ERRORLEVEL%
rem Another computer's Add over SSH runs "net-engine ssh" and writes its request on stdin. In the app's --cli mode
rem stdin always reads empty on Windows, so the CLI runs it on the app's runtime as plain Node.
set "MOUSSE_NODE_CLI="
if /i "%~1"=="net-engine" if /i "%~2"=="ssh" if "%~3"=="" if exist "%~dp0resources\app.asar" set "MOUSSE_NODE_CLI=1"
if defined MOUSSE_NODE_CLI set "ELECTRON_RUN_AS_NODE=1"
if defined MOUSSE_NODE_CLI "%~dp0mousse-cli.exe" "%~dp0resources\app.asar\out\cli\index.js" %*
if defined MOUSSE_NODE_CLI exit /b %ERRORLEVEL%
set "MOUSSE_CLI=1"
rem The service owns every socket the LAN reaches, so it runs as Mousse.exe however it is started (the login entry
rem runs "service run" here): Windows Firewall keeps its rule per program, and one program means one rule.
set "MOUSSE_SERVICE_EXE="
if /i "%~1"=="service" if /i "%~2"=="run" if exist "%~dp0Mousse.exe" set "MOUSSE_SERVICE_EXE=1"
if defined MOUSSE_SERVICE_EXE "%~dp0Mousse.exe" --cli %*
if defined MOUSSE_SERVICE_EXE exit /b %ERRORLEVEL%
rem The packaged console-subsystem host provides a real Windows TTY.
"%~dp0mousse-cli.exe" --cli %*
exit /b %ERRORLEVEL%
