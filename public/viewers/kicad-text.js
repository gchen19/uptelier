// KiCad files as text: is this one whole, and which generation is it? Asked
// before KiCanvas gets it, because KiCanvas stops at the first file it can't
// read, whichever that is, and its messages are for its developers.

const ROOT = { kicad_sch: 'kicad_sch', kicad_pcb: 'kicad_pcb', kicad_wks: 'kicad_wks' };
export const extOf = (name) => { const s = String(name); const i = s.lastIndexOf('.'); return i > 0 ? s.slice(i + 1).toLowerCase() : ''; };

// Before KiCad 6 sheets were another format altogether, boards an earlier one.
export function isLegacy(text) {
  const head = text.slice(0, 400);
  if (/^\s*(EESchema|PCBNEW-BOARD|\[)/.test(head)) return true;
  const m = /^\s*\(kicad_(?:pcb|sch)\s*\(version\s+(\d+)\)/.exec(head);
  return !!m && +m[1] < 20200000;
}

// -> '' when the file is whole, else what is wrong with it, in words.
export function problem(text, ext) {
  if (!text.trim()) return 'is empty';
  if (ext === 'kicad_pro') {
    try { JSON.parse(text); return ''; } catch (_) { return 'is not a complete KiCad project file'; }
  }
  const first = /^\s*\(\s*([\w-]+)/.exec(text);
  if (!first || first[1] !== ROOT[ext]) return `is not a KiCad ${ext === 'kicad_pcb' ? 'board' : ext === 'kicad_wks' ? 'drawing sheet' : 'schematic'}`;
  // An export cut short leaves brackets, or a string, open.
  let depth = 0, end = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 40) depth++;
    else if (c === 41) { if (--depth === 0) { end = true; break; } } else if (c === 34) {
      for (i++; i < text.length; i++) {
        const q = text.charCodeAt(i);
        if (q === 92) i++; else if (q === 34) break;
      }
    }
  }
  if (!end) return 'is cut off: its end is missing. It may still be being written';
  // Every repeated part of a drawing sheet is made, on the page or not.
  if (ext === 'kicad_wks') for (const m of text.matchAll(/\(\s*repeat\s+(\d+)/g)) if (Number(m[1]) > 10000) return `repeats a part ${m[1]} times, which would stop this page`;
  return '';
}

// KiCad 5 wrote the same drawing sheets under another name.
export const modernSheet = (text) => text.replace(/^(\s*\(\s*)(page_layout|drawing_sheet)\b/, '$1kicad_wks');

// The sheets a schematic has inside it, by the names it gives them: relative to
// its own folder, with either slash.
export function subSheets(text) {
  const out = new Set();
  for (const m of text.matchAll(/\(property\s+"Sheet ?file"\s+"((?:[^"\\]|\\.){1,400})"/g)) out.add(m[1].replace(/\\(.)/g, '$1'));
  return [...out];
}
// "sub" + "../x/y.kicad_sch" -> "x/y.kicad_sch"; null outside the folder it began in.
export function joinSheet(dir, name) {
  if (/^([/\\]|[A-Za-z]:|\w+:\/\/|\$)/.test(name)) return null;
  const parts = dir ? dir.split('/') : [];
  for (const p of name.split(/[/\\]/)) {
    if (!p || p === '.') continue;
    if (p !== '..') parts.push(p); else if (!parts.length) return null; else parts.pop();
  }
  return parts.join('/');
}

// An empty A4 page to show a drawing sheet on: KiCanvas draws one only around a
// schematic.
export const EMPTY_PAGE = '(kicad_sch (version 20211123) (generator eeschema) (uuid 00000000-0000-4000-8000-000000000001) (paper "A4") (lib_symbols) (sheet_instances (path "/" (page "1"))) (symbol_instances))';
