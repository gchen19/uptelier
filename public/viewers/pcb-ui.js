// Small DOM pieces shared by the board and netlist viewers: a panel that is a
// bottom sheet on a phone and a side panel on anything wider, and a card for
// what was tapped. Text always goes in as text nodes.
export function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'style') e.style.cssText = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  add(e, kids);
  return e;
}
function add(e, kids) {
  for (const k of kids) {
    if (k === null || k === undefined || k === false) continue;
    if (Array.isArray(k)) add(e, k); else e.append(k instanceof Node ? k : String(k));
  }
}

// A panel over the canvas. onToggle(open) lets the viewer light its button and
// move the picture out from under it.
export function createPanel(body, title, onToggle = () => {}) {
  const content = el('div', { class: 'pcb-panel-body' });
  const head = el('div', { class: 'pcb-panel-head' }, el('strong', null, title),
    el('button', { type: 'button', class: 'pcb-x', 'aria-label': `Close ${title.toLowerCase()}`, onClick: () => api.close() }, '×'));
  const root = el('section', { class: 'pcb-panel', 'aria-label': title, hidden: true }, head, content);
  body.append(root);
  const api = {
    root, content,
    get isOpen() { return !root.hidden; },
    open() { if (root.hidden) { root.hidden = false; body.classList.add('pcb-has-panel'); onToggle(true); } },
    close() { if (!root.hidden) { root.hidden = true; body.classList.remove('pcb-has-panel'); onToggle(false); } },
    toggle() { if (root.hidden) api.open(); else api.close(); },
  };
  return api;
}

// The card for the thing that was tapped.
export function createCard(body, onClose) {
  const root = el('div', { class: 'pcb-card', role: 'status', hidden: true });
  body.append(root);
  return {
    root,
    show(title, sub, ...rows) {
      root.replaceChildren(
        el('div', { class: 'pcb-card-head' }, el('div', { class: 'pcb-card-title' }, el('strong', null, title), sub ? el('span', null, sub) : null),
          el('button', { type: 'button', class: 'pcb-x', 'aria-label': 'Close details', onClick: onClose }, '×')),
        ...rows.filter(Boolean));
      root.hidden = false;
      root.scrollTop = 0;
    },
    hide() { root.hidden = true; },
  };
}

// Move the picture so that the card does not hide what was tapped: up when the
// card runs along the bottom, sideways when it only takes a corner.
// box: [x0, y0, x1, y1] on the canvas in px.
export function uncover(pz, stage, card, box) {
  const c = card.root.getBoundingClientRect(), r = stage.getBoundingClientRect();
  if (!c.height) return;
  const [x0, y0, x1, y1] = box, gap = 16;
  const left = c.left - r.left, right = c.right - r.left, top = c.top - r.top;
  if (y1 < top - gap || x0 > right + gap || x1 < left - gap) return;
  if (r.width - right > 160) { if (x1 - x0 < r.width - right - 2 * gap) pz.panBy(right + gap - x0, 0); } else if (y1 - y0 < top - 2 * gap) pz.panBy(0, top - gap - y1);
}

// Label and value pairs.
export function facts(pairs) {
  const list = pairs.filter((p) => p && p[1] !== '' && p[1] !== null && p[1] !== undefined);
  return list.length ? el('dl', { class: 'pcb-facts' }, list.map(([k, v]) => [el('dt', null, k), el('dd', null, v)])) : null;
}

export function fmtBytes(n) {
  if (n < 1000) return `${n} B`;
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)} kB`;
  return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`;
}

// What the canvases need of the theme: they can't use CSS variables themselves.
export function themeColors(node) {
  const s = getComputedStyle(node);
  const v = (n, d) => s.getPropertyValue(n).trim() || d;
  return {
    bg: v('--bg', '#12100e'), surface: v('--surface', '#1c1917'), text: v('--text', '#efe9e1'), dim: v('--text-dim', '#b3a99b'),
    border: v('--border', '#3d352e'), accent: v('--accent-hub', '#ff8a4c'), font: v('--font-sans', 'system-ui, sans-serif'), mono: v('--font-mono', 'monospace'),
  };
}
