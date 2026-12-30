// How wide the columns of a table in a text must be, for the messages of the
// chat view (claude-chat.js) and formatted files (viewers/prose.js).
//
// Left alone, a browser makes a table fit by squeezing its columns: to one word
// a line, or, where words may break anywhere, to one letter. So a word stays
// whole here, a column of sentences keeps the width of a few words, and a table
// that needs more than the screen scrolls sideways with its first column held.
// It goes by the length of the texts, without measuring: a conversation can have
// hundreds of tables. The classes are in style.css (.tf-*).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HearthTables = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LONG_WORD = 28;  // a path or a hash: it may break, or it is a screen wide by itself
  const FEW = 3;         // so many columns share a phone's screen without scrolling
  const PIN = 18;        // a first column of longer texts would cover the others
  const NO_SPACES = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/; // Japanese, Chinese: breaks after any letter

  // rows: the texts of the cells, the heading first.
  // -> { cols: class per column, pin, cell(text): class of one cell }
  // One pass over the cells there are: a file may have rows of any length.
  function fit(rows) {
    const cols = []; // { most, breaks } until the end
    let first = 0;
    rows.forEach((r, i) => r.forEach((text, c) => {
      const t = text.trim(), col = cols[c] || (cols[c] = { most: 0, breaks: false });
      if (c === 0) first = Math.max(first, t.length);
      if (cell(t) || (t.length > 3 && NO_SPACES.test(t))) col.breaks = true;
      if (i) col.most = Math.max(col.most, t.length); // a long heading over short values may wrap
    }));
    const wide = cols.length > FEW;
    return {
      cols: cols.map(({ most, breaks }) => (most > 48 || (breaks && most > LONG_WORD) ? (wide ? 'tf-wide' : 'tf-long') : most > 16 || breaks ? 'tf-mid' : '')),
      pin: wide && first <= PIN,
      cell,
    };
  }
  const cell = (text) => (text.split(/\s+/).some((w) => w.length > LONG_WORD) ? 'tf-any' : '');

  // The text of a cell in the page; a new line or block in it ends a word.
  function textOf(c) {
    if (!c.querySelector('br, p, li, div')) return c.textContent;
    const w = document.createTreeWalker(c, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let s = '';
    for (let n; (n = w.nextNode());) s += n.nodeType === 3 ? n.data : /^(BR|P|LI|DIV)$/.test(n.nodeName) ? ' ' : '';
    return s;
  }
  // A picture shrinks with its column, to nothing if it may. (Not icons: those say their size.)
  const hasPicture = (c) => [...c.querySelectorAll('img')].some((i) => { const w = i.getAttribute('width') || ''; return w.includes('%') || !(parseInt(w, 10) <= 64); });

  // The same for a table that is in the page.
  function fitTable(table) {
    const rows = [...table.rows].map((r) => [...r.cells]);
    // Merged cells: which column a cell is in is not its place in the row.
    if (!rows.length || table.querySelector('[colspan], [rowspan], table')) return;
    const texts = rows.map((r) => r.map(textOf));
    const f = fit(texts);
    if (table.querySelector('img')) for (const r of rows) r.forEach((c, i) => { if (!/long|wide/.test(f.cols[i]) && hasPicture(c)) f.cols[i] = 'tf-long'; });
    if (f.pin) table.classList.add('tf-pin');
    rows.forEach((r, y) => r.forEach((c, i) => {
      // The first cell of a column is enough; a row may have more cells than the heading.
      if (f.cols[i] && (!y || i >= rows[0].length)) c.classList.add(f.cols[i]);
      if (f.cell(texts[y][i])) c.classList.add('tf-any');
    }));
  }

  return { fit, fitTable };
});
