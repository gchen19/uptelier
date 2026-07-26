#!/usr/bin/env bash
# The interactive shell every throwaway e2e window runs (#125).
#
# The suite drives a real bash through tmux and then reads the pane back, so the
# pane's contents ARE the assertion surface. Left to the default shell, that
# surface is the developer's login shell — and it differs enough between a Linux
# CI runner and a Mac to produce seven standing failures on macOS:
#
#   • the prompt. macOS's /etc/bashrc sets PS1='\h:\W \u\$ ', which on this
#     machine renders 41 characters. Add a 40-character upload path and the line
#     wraps in an 80-column pane, so the assertions that read the LAST line find
#     one wrapped character ("g") instead of the path.
#   • readline's bindings. macOS ships bash 3.2.57 / readline 5.2, where \e[Z
#     (S-Tab) is unbound and degrades into a plain completion on an empty line —
#     2528 commands in PATH, over the 100-item query threshold — so bash prints
#     "Display all 2528 possibilities? (y or n)" and BLOCKS, swallowing the keys
#     the next assertion sends. bash 5's \e\e (complete) reaches the same prompt
#     from the other direction whenever the line is empty.
#
# So: no profile, no rc, no inherited environment, an explicit two-character
# prompt, and completion disabled outright. Completion is not something this
# suite tests — the chord assertions check that the endpoint returns 200 and
# that the sequence reaches the shell, never what readline decides to do with a
# 2528-item candidate list — so removing it removes only a source of variance.
#
# PATH and HOME are the only two things carried through `env -i`: PATH so the
# tests can run `sleep`/`clear`, HOME so tmux's -c and `~` still mean something.
# TERM is pinned rather than inherited because the pane is a tmux pty regardless
# of what launched the suite.
#
# Usage: passed to `tmux new-window`/`new-session` as the window's command.
exec env -i \
  PATH="$PATH" \
  HOME="$HOME" \
  TERM=xterm-256color \
  PS1='$ ' \
  BASH_SILENCE_DEPRECATION_WARNING=1 \
  INPUTRC="$(cd "$(dirname "$0")" && pwd)/fixture.inputrc" \
  bash --noprofile --norc
