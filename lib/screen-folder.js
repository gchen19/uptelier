'use strict';
// Windows: the folder a window is in while its shell can't say it. PowerShell
// tells the daemon its folder at every prompt; while a program runs, or in a
// shell started inside another, only the prompt on the screen shows it, and for
// an agent its record. What was read that way holds until the window is at its
// own prompt again: from then on the shell's word counts.

const PROMPT = /^PS ((?:[A-Za-z]:|\\\\)[^>]*)>/;

class ScreenFolders {
  constructor() { this.map = new Map(); } // window key -> folder

  note(key, w, { agent = null, recordCwd = '', lines = [] } = {}) {
    if (w.atPrompt) { this.map.delete(key); return; }
    let where = '';
    if (agent) where = recordCwd;
    else for (let y = lines.length - 1; y >= 0 && !where; y--) { const m = PROMPT.exec(lines[y]); if (m) where = m[1].trim(); }
    if (where) this.map.set(key, where);
  }

  // Asked with a newer `w` than the last note: `cd` shows at once.
  of(key, w) { return (!w.atPrompt && this.map.get(key)) || w.path; }

  keys() { return this.map.keys(); }
  delete(key) { return this.map.delete(key); }
}

module.exports = { ScreenFolders };
