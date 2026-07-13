#!/usr/bin/env node
// Idempotently merges the Tier 3 worktree-notify hook into a Claude Code
// settings.json. Called by scripts/install-claude-hook.sh — kept as its own
// file (not an inline shell heredoc) so the JSON logic stays testable and free
// of shell-quoting hazards. No dependencies, matching the project's posture.
//
// Args:  node merge-claude-hook.js <settings.json path> <hook command>
// Env:   (none)
// Exit:  0 on success (prints one of created|added|updated), 3 if the existing
//        settings file is present but not a JSON object (never overwritten).
//
// Merge rules: create the file if absent; otherwise preserve every existing
// key. Registration is deduped by the hook script's basename inside a command
// string, so re-running refreshes the command path without piling up duplicate
// entries or disturbing unrelated hooks.

'use strict';

const fs = require('fs');

const file = process.argv[2];
const cmd = process.argv[3];
if (!file || !cmd) {
  console.error('usage: merge-claude-hook.js <settings.json> <hook command>');
  process.exit(2);
}

const HOOK_BASENAME = 'worktree-notify.js';

const existed = fs.existsSync(file);
let settings = {};
if (existed) {
  const text = fs.readFileSync(file, 'utf8');
  if (text.trim()) {
    try {
      settings = JSON.parse(text);
    } catch (e) {
      console.error('settings.json is not valid JSON; refusing to modify it. Fix or remove it, then re-run.');
      process.exit(3);
    }
  }
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) {
    console.error('settings.json is not a JSON object; refusing to modify it.');
    process.exit(3);
  }
}

if (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) {
  settings.hooks = {};
}
if (!Array.isArray(settings.hooks.PostToolUse)) settings.hooks.PostToolUse = [];
const ptu = settings.hooks.PostToolUse;

// Strip any prior registration of this hook, then re-add a fresh entry. Drop an
// entry only if removing our command leaves it with no hooks at all.
let hadPrev = false;
for (let i = ptu.length - 1; i >= 0; i--) {
  const entry = ptu[i];
  if (!entry || !Array.isArray(entry.hooks)) continue;
  const before = entry.hooks.length;
  entry.hooks = entry.hooks.filter(
    (h) => !(h && typeof h.command === 'string' && h.command.includes(HOOK_BASENAME))
  );
  if (entry.hooks.length !== before) hadPrev = true;
  if (entry.hooks.length === 0) ptu.splice(i, 1);
}

ptu.push({
  matcher: 'EnterWorktree|ExitWorktree',
  hooks: [{ type: 'command', async: true, timeout: 5, command: cmd }],
});

fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
process.stdout.write(!existed ? 'created' : hadPrev ? 'updated' : 'added');
