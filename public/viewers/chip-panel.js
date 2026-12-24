// The side panel of the chip and waveform viewers: a list beside the picture on
// a wide screen, below it on a phone, so the effect of a tap stays visible.
export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  if (tag === 'button') e.type = 'button';
  return e;
}

// -> { root, main, panel(title) } ; main is where the picture goes.
export function frame(body) {
  const root = el('div', 'chip'), main = el('div', 'chip-main'), side = el('div', 'chip-side');
  side.hidden = true;
  root.append(main, side);
  body.appendChild(root);
  let open = null;
  return {
    root, main,
    wide: () => body.clientWidth >= 820,
    // tab: the toolbar button that opens this panel; onOpen fills it.
    panel(name, { title, button, onOpen }) {
      const p = el('section', 'chip-panel'), head = el('div', 'chip-panel-head'), content = el('div', 'chip-panel-body');
      p.setAttribute('aria-label', title);
      const x = el('button', 'chip-x', '\u00d7');
      x.setAttribute('aria-label', 'Close ' + title);
      head.append(el('h3', '', title), x);
      p.append(head, content);
      const api = {
        name, head, content, el: p,
        isOpen: () => open === api,
        open() {
          if (open === api) return;
          if (open) open.close();
          open = api;
          side.replaceChildren(p);
          side.hidden = false;
          if (button) button.setAttribute('aria-pressed', 'true');
          if (onOpen) onOpen(content);
        },
        close() { if (open !== api) return; open = null; side.hidden = true; side.replaceChildren(); if (button) button.setAttribute('aria-pressed', 'false'); },
        toggle() { if (open === api) api.close(); else api.open(); },
      };
      x.onclick = () => api.close();
      return api;
    },
    current: () => (open ? open.name : ''),
  };
}

export function search(placeholder, onInput) {
  const i = el('input', 'chip-search');
  i.type = 'search'; i.placeholder = placeholder; i.setAttribute('aria-label', placeholder);
  i.autocomplete = 'off'; i.autocapitalize = 'off'; i.spellcheck = false; i.setAttribute('autocorrect', 'off');
  let t = 0;
  i.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => onInput(i.value.trim()), 120); });
  // The dashboard's shortcuts must not see what is typed here.
  i.addEventListener('keydown', (e) => e.stopPropagation());
  return i;
}
