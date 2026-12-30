@echo off
rem --- Uptelier agents in the hub (Command Prompt) ---
rem Typing `claude` (or another agent below) at this prompt opens it in an
rem Uptelier terminal and attaches, so the phone has it too. Ctrl-B d detaches;
rem the agent keeps running. `claude -p "..."` and the like run as always.
rem
rem Run it in a Command Prompt, or start one with it:
rem     cmd /k "%USERPROFILE%\hearthbay-live\profile.example.cmd"
rem Macros exist only for lines typed at a prompt: scripts and pipes get the
rem program itself. PowerShell: profile.example.ps1.
for %%a in (claude agy codex copilot opencode gemini qwen crush) do doskey %%a="%~dp0bin\uptel-run.cmd" %%a $*
doskey uptel=node "%~dp0bin\uptel" $*
rem Its name from before Uptelier.
doskey hearth=node "%~dp0bin\uptel" $*
