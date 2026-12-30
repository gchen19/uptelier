@echo off
rem uptel-run claude [arguments]: the agent in an Uptelier terminal, attached
rem here, or right here where that is no place for one (exit code 97, see
rem lib/upteld/run-agent.js). For the macros of profile.example.cmd.
if defined UPTEL_WINDOW goto here
if defined HEARTH_WINDOW goto here
node "%~dp0uptel" run --shell "%ComSpec%" %*
if %errorlevel%==97 goto here
if %errorlevel%==9009 goto here
exit /b %errorlevel%
:here
%*
