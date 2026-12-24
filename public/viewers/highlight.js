// Syntax colouring for the code viewer, Markdown and notebooks.
//
//   highlight(text, filename) -> DocumentFragment
//
// The fragment's text is exactly `text`; pieces are <span class="hl-…"> whose
// colours come from highlight.css (loaded here, once). Everything goes in as text
// nodes. Unknown languages and very large files come back as one plain text node.
import { tokenize, languageOf } from './highlight-core.js';

export { languageOf };

let sheet = null;
export function loadStyles() {
  if (!sheet) {
    sheet = new Promise((resolve) => {
      const l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = new URL('./highlight.css', import.meta.url).href;
      l.onload = l.onerror = () => resolve();
      document.head.appendChild(l);
    });
  }
  return sheet;
}

export function highlight(text, filename) {
  loadStyles();
  const f = document.createDocumentFragment();
  let parts = null;
  try { parts = tokenize(text, filename); } catch (e) { console.warn('highlight', e); }
  if (!parts) { f.append(text); return f; }
  for (const [c, t] of parts) {
    if (!c) { f.append(t); continue; }
    const s = document.createElement('span');
    s.className = `hl-${c}`;
    s.textContent = t;
    f.append(s);
  }
  return f;
}
