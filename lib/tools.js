'use strict';

// Server-side tool registry: the single source of truth mapping a tool id to
// the command launched in a fresh tmux window. The client only ever picks an
// id from a list the server hands it; the id -> command mapping lives here so
// no raw command ever crosses the wire (no shell-injection surface).
//
// Defaults ship shell plus the common CLI agents. (Gemini CLI is not one since
// Google closed it to personal accounts in June 2026. It is still recognised;
// {"gemini":{"label":"Gemini","cmd":"gemini"}} brings its button back.) Operators can add or override
// tools without code changes via HEARTHBAY_TOOLS, a JSON object of
//   { "<id>": { "label": "Nice Name", "cmd": "some-cli --flags" } }
// merged over the defaults (matching ids override, new ids append). A tool
// whose cmd is empty/absent is a "shell only" entry: the window opens at a bare
// prompt and no command is sent.

const DEFAULT_TOOLS = [
  { id: 'shell',       label: 'Shell',   cmd: '' },
  { id: 'claude',      label: 'Claude',  cmd: 'claude' },
  { id: 'agy',         label: 'Antigravity', cmd: 'agy' },
  { id: 'copilot',     label: 'Copilot', cmd: 'copilot' },
  { id: 'opencode',    label: 'OpenCode', cmd: 'opencode' },
];

// Tool ids are used in URLs / data-attrs, so keep them to a safe slug shape.
const ID_RE = /^[a-z0-9][a-z0-9_-]*$/i;

// Build the ordered id -> {id,label,cmd} registry from a raw HEARTHBAY_TOOLS
// value (or null/'' for defaults only). Throws on malformed input so the caller
// can decide whether to warn-and-fall-back or fail hard.
function buildToolRegistry(raw) {
  const byId = new Map();
  for (const t of DEFAULT_TOOLS) byId.set(t.id, { ...t });

  const src = raw == null ? '' : String(raw).trim();
  if (src) {
    let parsed;
    try {
      parsed = JSON.parse(src);
    } catch (err) {
      throw new Error(`HEARTHBAY_TOOLS is not valid JSON: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('HEARTHBAY_TOOLS must be a JSON object of { id: { label, cmd } }');
    }
    for (const [id, spec] of Object.entries(parsed)) {
      if (!ID_RE.test(id)) throw new Error(`HEARTHBAY_TOOLS: invalid tool id "${id}"`);
      const s = spec && typeof spec === 'object' ? spec : {};
      const cmd = s.cmd == null ? '' : String(s.cmd);
      const label = s.label == null || s.label === '' ? id : String(s.label);
      byId.set(id, { id, label, cmd });
    }
  }
  return byId;
}

// A tool id is valid iff it is present in the registry. Strict allowlist: the
// client can only ever name an id the server already trusts.
function hasTool(registry, id) {
  return typeof id === 'string' && registry.has(id);
}

// Resolve a tool id to its launch command, or undefined if not in the registry.
function commandFor(registry, id) {
  const entry = registry.get(id);
  return entry ? entry.cmd : undefined;
}

// Client-safe view of the registry: ids + display labels only, never commands.
function publicList(registry) {
  return Array.from(registry.values()).map((t) => ({ id: t.id, label: t.label }));
}

module.exports = { buildToolRegistry, hasTool, commandFor, publicList, DEFAULT_TOOLS };
