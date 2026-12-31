'use strict';

// Does a finished reply end by asking the user something ("Want me to merge
// it?")? -> the question as one line of plain text, or ''.
//
// A guess from the text, for the notifications (lib/notifier.js): a turn that
// ends on a question waits for the user, one that ends on a report does not.
// Looked for in the last two paragraphs, as the question is often followed by
// what it would cost or what is still running. A question mark in code, in a
// link or in quotation marks asks nobody.

const MAX = 200;
const BLOCKS = 2;
const TAIL = 6000; // of a long reply only the end matters

const mute = (s) => s.replace(/\?/g, '');

function questionIn(text) {
  // (Code first: cut in the middle of a block, its end would begin another.)
  const s = String(text || '').replace(/```[\s\S]*?(```|$)/g, '\n\n').slice(-TAIL)
    .replace(/`[^`\n]*`/g, mute)
    .replace(/\]\([^)\s]*\)/g, ']')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/"[^"\n]{0,200}"|“[^”\n]{0,200}”/g, mute);
  const blocks = s.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean).slice(-BLOCKS);
  for (const block of blocks.reverse()) {
    for (const line of block.split('\n').reverse()) {
      for (const sentence of line.split(/(?<=[.!?]["'”’)\]*_]*)\s+/).reverse()) {
        if (!/[^\s?]\?["'”’)\]*_\s]*$/.test(sentence)) continue;
        const q = sentence.replace(/^\s*(?:[-+*•]|\d+[.)])\s+/, '').replace(/[`*#[\]]+/g, '').replace(/\s+/g, ' ').trim();
        // The end is kept: that is where it asks.
        return q.length > MAX ? `…${q.slice(1 - MAX)}` : q;
      }
    }
  }
  return '';
}

module.exports = { questionIn };
