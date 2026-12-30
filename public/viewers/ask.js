// "Ask the agent" about the file on screen: draw on a picture of the view,
// write what should change, and send both to an agent. Used by the viewer host
// and by the older viewers in index.html.
//
//   openAsk({ deps, name, rel, context, snapshot })
//   context   words about the view ("sheet 3"), or ''
//   snapshot  () -> Promise<Blob> of what is on screen, or null
//
// It only ever sends to a window where an agent is running. A sentence sent to a
// shell would be run as a command, so with no agent the text can only be copied.
// The window list is read again right before the message goes out, and so is the
// agent's screen: see ask-logic.js for the rules.
import {
  BOXED, agentLabel, agentWindows, cleanText, composeMessage, fitSize, isAsking, judge, nextTarget, screenReady, windowKey, windowName,
} from './ask-logic.js';
import { COLORS, Sketch, flatten } from './ask-sketch.js';

const POLL_MS = 2500;       // keep the agent list current while the sheet is open
const PICTURE_MS = 20000;    // longer than this and the view has no picture
const SERVER_POLL_MS = 2000; // how old the server's idea of a window can be
const MAX_DRAFTS = 5;

// Unsent work per file, so a stray tap outside the sheet loses nothing. The
// words also go to sessionStorage: a phone may drop the page to free memory.
const drafts = new Map();
const storeKey = (path) => 'uptelier:ask:' + path;
function loadDraft(path) {
  if (drafts.has(path)) return drafts.get(path);
  let text = '';
  try { text = sessionStorage.getItem(storeKey(path)) || ''; } catch (_) { /* storage off */ }
  return text ? { text, strokes: [], blob: null } : null;
}
function saveDraft(path, d) {
  drafts.delete(path);
  const some = d && (d.text.trim() || d.strokes.length);
  if (some) drafts.set(path, d);
  while (drafts.size > MAX_DRAFTS) drafts.delete(drafts.keys().next().value);
  try {
    if (some && d.text.trim()) sessionStorage.setItem(storeKey(path), d.text);
    else sessionStorage.removeItem(storeKey(path));
  } catch (_) { /* storage off or full */ }
}

const svg = (d) => `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${d}</svg>`;
const ICON = {
  pen: svg('<path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19z"/><path d="M14.5 6.5l3 3"/>'),
  arrow: svg('<path d="M5 19L19 5"/><path d="M9 5h10v10"/>'),
  undo: svg('<path d="M8 5L4 9l4 4"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>'),
  trash: svg('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'),
  send: svg('<path d="M12 19V5"/><path d="M6 11l6-6 6 6"/>'),
  copy: svg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/>'),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
};

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function button(cls, label, icon, onClick) {
  const b = el('button', cls);
  b.type = 'button';
  if (icon) b.innerHTML = ICON[icon]; // our own icons only
  b.title = label;
  b.setAttribute('aria-label', label);
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

let cssReady = null;
function loadCss() {
  if (!cssReady) {
    cssReady = new Promise((resolve) => {
      const l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = new URL('ask.css', import.meta.url).href;
      l.onload = l.onerror = () => resolve();
      document.head.appendChild(l);
    });
  }
  return cssReady;
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

async function decode(blob) {
  if (window.createImageBitmap) { try { return await createImageBitmap(blob); } catch (_) { /* try <img> */ } }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
}

let open = null; // the sheet on screen, if any
const sending = new Map(); // path -> the sheet whose message is on its way

export async function openAsk({ deps, name, rel, context = '', snapshot = null }) {
  if (open) return;
  open = { pending: true };
  // Taken at once: the view may move on (a live reload) while the sheet opens.
  const shot = snapshot ? Promise.resolve().then(snapshot).then((b) => { if (!b) throw new Error('empty'); return b; }) : null;
  if (shot) shot.catch(() => {});
  try {
    await loadCss();
    new Sheet({ deps, name, rel, context, snapshot, shot });
  } catch (e) {
    open = null; // or no sheet would ever open again
    throw e;
  }
}

class Sheet {
  constructor({ deps, name, rel, context, snapshot, shot }) {
    Object.assign(this, { deps, name, rel, context: cleanText(context).trim(), snapshot });
    open = this;
    this.path = deps.absPath(rel);
    this.here = deps.target();
    this.windows = null;   // null until the first answer
    this.chosen = null;    // the window in the picker (as last seen), or null
    this.lost = null;      // who was in it and went away; nobody takes their place unasked
    this.picked = false;   // the user chose it themselves
    this.phase = 'edit';   // edit | sending | pasting
    this.sentPicture = null; // { rev, path }: uploaded, but the message failed
    this.rev = 0;
    this.draft = loadDraft(this.path);
    this.build(!!snapshot);
    this.text.value = this.draft ? this.draft.text : '';
    document.body.appendChild(this.root);
    this.root.classList.add('open');
    this.fitViewport();
    this.autosize();
    // A phone shows the picture first and raises its keyboard only when the
    // text box is tapped; with a real keyboard, typing can start at once.
    const typing = !snapshot || window.matchMedia('(pointer: fine)').matches;
    deps.openDialog(this.root, { focus: typing ? this.text : this.card });
    deps.pushOverlay('ask', () => this.close());
    this.listen();
    this.loading = this.loadPicture(shot);
    this.refresh();
    this.timer = setInterval(() => { if (!document.hidden && this.phase === 'edit') this.refresh(); }, POLL_MS);
    this.update();
  }

  // ---- the sheet ----------------------------------------------------------

  build(hasPicture) {
    const root = this.root = el('div', 'sheet ask');
    root.id = 'ask-sheet';
    const card = this.card = el('div', 'ask-card' + (hasPicture ? '' : ' ask-nopic'));
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-labelledby', 'ask-title');
    card.tabIndex = -1;

    const head = el('div', 'ask-head');
    const titles = el('div', 'ask-titles');
    const h = el('h2', '', `Ask about ${this.name}`);
    h.id = 'ask-title';
    titles.append(h);
    if (this.context) { const c = el('p', 'ask-context', this.context); c.title = this.context; titles.append(c); }
    this.copyBtn = button('ask-btn', 'Copy the message', 'copy', () => this.copy());
    head.append(titles, this.copyBtn, button('ask-btn', 'Close', 'close', () => this.close()));

    const pic = this.pic = el('div', 'ask-pic');
    this.picMsg = el('p', 'ask-pic-msg', 'Taking a picture of the view…');
    pic.append(this.picMsg);
    this.dropBtn = button('ask-pic-drop', 'Send without the picture', null, () => this.setPicture(false));
    this.dropBtn.textContent = 'Remove';
    this.dropBtn.hidden = true;
    this.renewBtn = button('ask-pic-new', 'Replace with the view as it is now', null, () => this.renew());
    this.renewBtn.textContent = 'Use the current view';
    this.renewBtn.hidden = true;
    pic.append(this.dropBtn, this.renewBtn);

    const tools = this.tools = el('div', 'ask-tools');
    tools.setAttribute('role', 'toolbar');
    tools.setAttribute('aria-label', 'Drawing');
    this.toolBtns = ['pen', 'arrow'].map((t) => {
      const b = button('ask-tool', t === 'pen' ? 'Pen' : 'Arrow', t, () => { this.sketch.tool = t; this.syncTools(); });
      b.dataset.tool = t;
      return b;
    });
    this.colorBtns = COLORS.map((c) => {
      const b = button('ask-tool ask-color', c.name, null, () => { this.sketch.color = c.hex; this.syncTools(); });
      const dot = el('span', 'ask-dot');
      dot.style.background = c.hex;
      b.append(dot);
      b.dataset.color = c.hex;
      return b;
    });
    this.undoBtn = button('ask-tool', 'Undo', 'undo', () => this.sketch.undo());
    this.clearBtn = button('ask-tool', 'Clear the drawing', 'trash', () => this.sketch.clear());
    tools.append(...this.toolBtns, el('span', 'ask-sep'), ...this.colorBtns, el('span', 'ask-sep'), this.undoBtn, this.clearBtn);

    this.addBtn = el('button', 'ask-add', 'Add a picture of the view');
    this.addBtn.type = 'button';
    this.addBtn.hidden = true;
    this.addBtn.addEventListener('click', () => this.setPicture(true));

    const form = el('div', 'ask-form');
    this.note = el('p', 'ask-note');
    this.note.setAttribute('role', 'status');
    this.note.hidden = true;
    const to = this.toRow = el('label', 'ask-to');
    this.select = el('select', 'ask-select');
    this.select.addEventListener('change', () => {
      this.picked = true;
      this.lost = null;
      this.chosen = agentWindows(this.windows).find((w) => windowKey(w) === this.select.value) || null;
      this.say('');
      this.update();
    });
    to.append(el('span', 'ask-to-label', 'To'), this.select);

    const row = el('div', 'ask-row');
    this.text = el('textarea', 'ask-text');
    this.text.rows = 1;
    this.text.placeholder = 'What should change?';
    this.text.setAttribute('aria-label', 'Message to the agent');
    this.text.enterKeyHint = 'enter';
    this.text.maxLength = 20000;
    this.text.addEventListener('input', () => { this.autosize(); this.update(); });
    this.sendBtn = button('ask-send', 'Send', 'send', () => (this.canCopyOnly() ? this.copy() : this.send()));
    this.sendLabel = el('span', '', 'Send');
    this.sendBtn.append(this.sendLabel);
    row.classList.add('mic-row');
    row.append(this.text, this.sendBtn);
    if (this.deps.mic) {
      this.mic = this.deps.mic(this.text, { label: 'Speak the message', hint: () => this.deps.projectName(this.chosen || this.openIn()), keep: (said) => this.keepSaid(said) });
    }
    form.append(this.addBtn, this.note, to, row);

    card.append(head, pic, tools, form);
    root.append(card);
    this.sketch = new Sketch(pic, { onChange: () => { this.rev++; this.syncTools(); this.update(); } });
    this.sketch.canvas.hidden = true;
    this.syncTools();
  }

  syncTools() {
    const s = this.sketch;
    if (!s) return;
    for (const b of this.toolBtns) b.setAttribute('aria-pressed', String(b.dataset.tool === s.tool));
    for (const b of this.colorBtns) b.setAttribute('aria-pressed', String(b.dataset.color === s.color));
    this.undoBtn.disabled = this.clearBtn.disabled = !s.strokes.length;
    for (const b of [...this.toolBtns, ...this.colorBtns]) b.disabled = !s.img;
  }

  listen() {
    this.ac = new AbortController(); // everything here ends with the sheet
    const o = { signal: this.ac.signal };
    this.root.addEventListener('pointerdown', (e) => { this.downOnScrim = e.target === this.root; }, o);
    // Only a tap that began on the scrim closes: a stroke may end there.
    this.root.addEventListener('click', (e) => { if (e.target === this.root && this.downOnScrim) this.close(); }, o);
    document.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); return; }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (!this.canCopyOnly()) this.send(); return; }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && e.target !== this.text) { e.preventDefault(); this.sketch.undo(); }
    }, { ...o, capture: true });
    const vv = window.visualViewport;
    if (vv) for (const ev of ['resize', 'scroll']) vv.addEventListener(ev, () => this.fitViewport(), o);
    window.addEventListener('resize', () => this.fitViewport(), o);
  }

  // The part of the window the soft keyboard leaves free. iOS keeps the layout
  // viewport as tall as before and may pan it, so a fixed bottom sheet would
  // sit behind the keyboard: place the sheet over the visible part instead.
  fitViewport() {
    const vv = window.visualViewport;
    const s = this.root.style;
    const h = vv ? vv.height : window.innerHeight;
    s.top = `${vv ? Math.max(0, vv.offsetTop) : 0}px`;
    s.height = `${h}px`;
    s.bottom = 'auto';
    this.root.classList.toggle('ask-kb', window.innerHeight - h > 100 || (document.activeElement === this.text && h < 480));
    this.autosize();
  }

  autosize() {
    const t = this.text;
    t.style.height = 'auto';
    const max = Math.max(44, Math.min(160, this.root.clientHeight * 0.28));
    t.style.height = `${Math.min(max, Math.max(44, t.scrollHeight + 2))}px`;
    t.style.overflowY = t.scrollHeight > max ? 'auto' : 'hidden';
  }

  // ---- the picture --------------------------------------------------------

  async loadPicture(shot) {
    const d = this.draft;
    if (d && d.blob && d.strokes.length) {
      // Marks belong to the picture they were drawn on: bring both back.
      await this.showPicture(d.blob, d.strokes);
      if (this.snapshot) this.renewBtn.hidden = false;
      this.fresh = shot;
      return;
    }
    if (!shot) { this.noPicture(''); return; }
    let blob;
    try { blob = await Promise.race([shot, sleep(PICTURE_MS).then(() => { throw new Error('too slow'); })]); } catch (e) { console.warn('ask: snapshot', e); this.noPicture('This view can’t be pictured. Your words and the file’s path are still sent.'); return; }
    await this.showPicture(blob, []);
  }
  async renew() {
    this.renewBtn.hidden = true;
    let blob;
    try { blob = await (this.fresh || this.snapshot()); } catch (_) { this.say('Could not take a new picture of the view.', 'error'); return; }
    await this.showPicture(blob, []);
  }
  async showPicture(blob, strokes) {
    let img;
    try { img = await decode(blob); } catch (e) { this.noPicture('The picture of the view could not be read.'); return; }
    if (this.closed) { if (img.close) img.close(); return; }
    this.blob = blob;
    this.withPicture = true;
    this.picMsg.hidden = true;
    this.sketch.canvas.hidden = false;
    this.dropBtn.hidden = false;
    this.sketch.setImage(img, strokes.slice());
    this.syncTools();
    this.update();
  }
  noPicture(why) {
    if (this.closed) return;
    this.withPicture = false;
    this.card.classList.add('ask-nopic');
    if (why) this.say(why);
    this.update();
  }
  setPicture(on) {
    this.withPicture = on;
    this.card.classList.toggle('ask-nopic', !on);
    this.addBtn.hidden = on;
    this.sketch.resize();
    this.update();
  }

  // ---- who it goes to -----------------------------------------------------

  async fetchWindows() {
    const list = await Promise.race([
      this.deps.windows(),
      sleep(8000).then(() => { throw new Error('the machine did not answer'); }),
    ]);
    if (!Array.isArray(list)) throw new Error('no window list');
    return list;
  }
  async refresh() {
    let list;
    try { list = await this.fetchWindows(); } catch (_) {
      if (!this.closed && this.windows === null) { this.listFailed = true; this.update(); }
      return;
    }
    if (this.closed || this.phase !== 'edit') return;
    this.listFailed = false;
    this.setWindows(list);
  }
  setWindows(list) {
    this.windows = list;
    const agents = agentWindows(list);
    const written = !!this.text.value.trim() || this.sketch.strokes.length > 0;
    const back = !this.chosen && this.lost;
    const t = nextTarget(list, { chosen: this.chosen, lost: this.lost, held: this.picked ? 'picked' : written, here: this.here, path: this.path });
    this.chosen = t.chosen;
    this.lost = t.lost;
    if (t.gone) this.say(t.gone, 'error');
    else if (back && this.chosen) this.said = null; // that agent is there again
    // The running commentary now says what the last refusal said, and goes
    // away by itself once the question is answered.
    if (isAsking(this.chosen)) this.said = null;
    this.fillSelect(agents);
    this.update();
  }
  // The window whose files are open.
  openIn() { return (this.windows || []).find((w) => windowKey(w) === windowKey(this.here)); }
  fillSelect(agents) {
    const items = agents.map((w) => {
      const st = isAsking(w) ? ' · needs an answer' : w.status === 'working' ? ' · working' : '';
      return [windowKey(w), `${agentLabel(w.agent)} · ${windowName(w)}${st}`];
    });
    if (!this.chosen) items.unshift(['', agents.length ? 'Choose an agent…' : 'No agent is running']);
    const sig = JSON.stringify(items);
    // Rebuilding a <select> closes the phone's picker, so only on a change.
    if (sig !== this.selectSig) {
      this.selectSig = sig;
      this.select.replaceChildren(...items.map(([v, t]) => { const o = el('option', '', t); o.value = v; return o; }));
    }
    this.select.value = windowKey(this.chosen);
    this.select.disabled = !agents.length;
  }

  // ---- state on screen ----------------------------------------------------

  canCopyOnly() { return this.windows !== null && !agentWindows(this.windows).length; }

  // A message about the last action; '' goes back to the running commentary.
  say(text, type = '') { this.said = text ? { text, type } : null; this.showNote(); }
  showNote() {
    const n = this.said || this.standing || { text: '' };
    this.note.textContent = n.text;
    this.note.className = 'ask-note' + (n.type ? ` ask-note-${n.type}` : '');
    this.note.hidden = !n.text;
  }

  update() {
    if (this.closed) return;
    const w = this.chosen;
    const busy = this.phase !== 'edit';
    this.standing = null;
    if (this.listFailed) this.standing = { text: 'Can’t reach the machine to see which agents are running. Trying again…', type: 'error' };
    else if (this.canCopyOnly()) {
      this.standing = { text: 'No agent is running, so there is nobody to send this to: a shell would run your message as a command. Start an agent in a terminal, or copy the message.', type: 'warn' };
    } else if (this.windows && !w) this.standing = { text: 'No agent is working in this file’s folder. Choose who should get this.', type: 'warn' };
    else if (isAsking(w)) this.standing = { text: judge(this.windows, w).why, type: 'warn' };
    else if (w && w.status === 'working') this.standing = { text: `${agentLabel(w.agent)} is working. It reads your message when it gets to it.` };
    this.showNote();
    const said = this.text.value.trim();
    const marked = this.withPicture && this.sketch.strokes.length > 0;
    const copyOnly = this.canCopyOnly();
    this.root.classList.toggle('ask-copyonly', copyOnly);
    this.toRow.hidden = copyOnly;
    this.copyBtn.hidden = copyOnly || !(said || marked);
    if (this.sendIcon !== (copyOnly ? 'copy' : 'send')) {
      this.sendIcon = copyOnly ? 'copy' : 'send';
      this.sendBtn.firstElementChild.outerHTML = ICON[this.sendIcon];
    }
    const label = busy ? 'Sending…' : copyOnly ? 'Copy' : 'Send';
    this.sendLabel.textContent = label;
    this.sendBtn.setAttribute('aria-label', label);
    this.sendBtn.title = copyOnly ? label : 'Send (Ctrl or ⌘ + Enter)';
    // Marks alone say something ("this one"); an untouched picture does not.
    this.sendBtn.disabled = busy || !(said || (marked && !copyOnly)) || (!copyOnly && (!w || isAsking(w)));
    this.root.classList.toggle('ask-busy', busy);
    this.text.readOnly = busy;
    this.select.disabled = busy || !agentWindows(this.windows).length;
  }

  // ---- out ----------------------------------------------------------------

  copy() {
    const text = composeMessage({ path: this.path, context: this.context, text: this.text.value });
    this.deps.copyText(text, () => this.deps.showToast(this.withPicture && this.sketch.strokes.length ? 'Copied the words and the file’s path (not the picture)' : 'Copied', { ttl: 2500 }));
  }

  async request(url, opts, ms) {
    const ac = new AbortController();
    const stop = () => ac.abort();
    const t = setTimeout(stop, ms);
    this.stopRequest = stop;
    try {
      const r = await fetch(url, { ...opts, signal: ac.signal });
      const text = await r.text();
      if (!r.ok) {
        let msg = '';
        try { msg = JSON.parse(text).error; } catch (_) { /* not JSON */ }
        throw Object.assign(new Error(msg || `HTTP ${r.status}`), { status: r.status });
      }
      return text;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('the machine did not answer');
      throw e;
    } finally { clearTimeout(t); this.stopRequest = null; }
  }

  // The chosen window, checked now: still open, still this agent, not asking.
  async confirmTarget() {
    let list;
    try { list = await this.fetchWindows(); } catch (_) { throw new Error('Can’t reach the machine. Your message is kept; try again.'); }
    const v = judge(list, this.chosen);
    if (!v.ok) {
      const why = v.why;
      this.windows = list;
      if (v.window) this.chosen = v.window;
      this.refused = true;
      throw new Error(why);
    }
    return v.window;
  }

  async confirmScreen(w) {
    const screen = await this.request(`/api/capture/${encodeURIComponent(w.session)}/${encodeURIComponent(w.index)}`, {}, 8000);
    const A = window.UptelAgents;
    const a = A && window.UptelClaude && A.byId(w.agent);
    // A question that appeared since the server last looked.
    if (a && a.findPrompt) {
      let p = null;
      try { p = a.findPrompt(screen.replace(/\r/g, '').split('\n')); } catch (_) { /* unreadable: the box check decides */ }
      if (p) return { ok: false, why: `${agentLabel(w.agent)} is waiting for an answer${p.question ? `: “${cleanText(p.question).slice(0, 160)}”` : ''}. Answer it in the terminal first; your message is kept here.` };
    }
    return screenReady(w.agent, screen);
  }

  async picture() {
    // Sent before the view was pictured: wait for it, never leave it out unsaid.
    const early = !!this.snapshot && !this.sketch.img && !this.card.classList.contains('ask-nopic');
    await this.loading;
    if (early && !this.sketch.img) throw new Error('This view can’t be pictured. Send again to send your words and the file’s path.');
    if (!this.withPicture || !this.sketch.img) return '';
    if (this.sentPicture && this.sentPicture.rev === this.rev) return this.sentPicture.path;
    const { img, strokes } = this.sketch;
    const bg = getComputedStyle(this.pic).backgroundColor;
    const blob = await flatten(img, strokes, fitSize(img.width, img.height), bg);
    const fd = new FormData();
    fd.append('file', blob, blob.type === 'image/jpeg' ? 'view.jpg' : 'view.png');
    const w = this.chosen;
    let out;
    try {
      out = JSON.parse(await this.request(`/api/upload/${encodeURIComponent(w.session)}/${encodeURIComponent(w.index)}?inject=0`, { method: 'POST', body: fd }, 60000));
    } catch (e) { throw new Error(`The picture could not be sent (${e.message}). Try again, or remove the picture and send the words.`); }
    this.sentPicture = { rev: this.rev, path: out.path };
    return out.path;
  }

  async send() {
    if (this.phase !== 'edit' || this.sendBtn.disabled || !this.chosen) return;
    if (this.mic && this.mic.busy()) return; // (Ctrl+Enter) said, but not read yet
    this.phase = 'sending';
    this.late = '';
    sending.set(this.path, this);
    this.refused = false;
    this.say('');
    this.update();
    const text = this.text.value;
    const marked = this.withPicture && this.sketch.strokes.length > 0;
    let pasting = false;
    try {
      await this.confirmTarget(); // before spending a minute on an upload
      const picture = await this.picture();
      if (this.closed) return;
      const message = composeMessage({ path: this.path, context: this.context, picture, marked, text, flat: !BOXED.has(this.chosen.agent) });
      // Again, now that the upload is done, and with the screen itself: the
      // server looks at each window every couple of seconds, so an agent that
      // quit a moment ago is still on its list with a shell on its screen.
      let w = await this.confirmTarget();
      let ready = await this.confirmScreen(w);
      if (!ready.ok) {
        this.say(`Checking what ${agentLabel(w.agent)} is showing…`);
        await sleep(SERVER_POLL_MS + 300);
        if (this.closed) return;
        w = await this.confirmTarget();
        ready = await this.confirmScreen(w);
        if (!ready.ok) throw new Error(ready.why);
      }
      if (this.closed) return;
      pasting = true;
      this.phase = 'pasting';
      await this.request(`/api/paste/${encodeURIComponent(w.session)}/${encodeURIComponent(w.index)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: message, submit: true, requireAgent: w.agent, uid: w.uid }),
      }, 15000);
      saveDraft(this.path, this.late ? { text: this.late, strokes: [], blob: null } : null);
      if (this.late) this.deps.showToast(`What you said last was not sent. It is in your draft about ${this.name}`);
      this.done = true;
      this.deps.showToast(`Sent to ${agentLabel(w.agent)} · ${windowName(w)}`, { ttl: 4000 });
      this.close();
    } catch (e) {
      this.phase = 'edit';
      // No answer to the paste itself: it may have arrived. Say that, rather
      // than invite sending it twice.
      const why = pasting && !e.status
        ? 'The connection dropped while sending, so this may have arrived. Look at the terminal before sending it again.'
        : /[.!?]$/.test(e.message) ? e.message : `Not sent: ${e.message}. Your message is kept.`;
      if (this.closed) { this.deps.showToast(why, { type: 'error' }); return; }
      if (this.refused) this.setWindows(this.windows);
      this.say(why, 'error');
      this.update();
    } finally { if (sending.get(this.path) === this) sending.delete(this.path); }
  }

  // Said to this sheet, written down after it was closed: into the draft, or
  // into the sheet that is open for the same file by now.
  keepSaid(said) {
    const out = sending.get(this.path); // too late for that message
    if (out) out.late = window.UptelSpeech.join(out.late, said);
    const again = open && open.path === this.path ? open : null;
    const had = again ? again.text.value : (loadDraft(this.path) || { text: '' }).text;
    const text = window.UptelSpeech.join(had, said);
    if (again) { again.text.value = text; again.autosize(); again.update(); return; }
    saveDraft(this.path, { strokes: [], blob: null, ...loadDraft(this.path), text });
    this.deps.showToast(`Written into your draft about ${this.name}`);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    open = null;
    if (!this.done) {
      const d = { text: this.text.value, strokes: this.sketch.strokes, blob: this.sketch.strokes.length ? this.blob : null };
      saveDraft(this.path, d);
      if (this.phase === 'pasting') this.deps.showToast('Still sending…', { ttl: 2500 });
      else {
        if (this.stopRequest) this.stopRequest();
        if (d.text.trim() || d.strokes.length) this.deps.showToast(this.phase === 'sending' ? 'Not sent. Your draft is kept.' : 'Draft kept', { ttl: 1800 });
      }
    }
    clearInterval(this.timer);
    this.ac.abort();
    this.deps.popOverlay('ask');
    this.root.classList.remove('open');
    this.deps.closeDialog(this.root);
    if (this.mic) this.mic.remove();
    this.sketch.dispose();
    if (this.sketch.img && this.sketch.img.close) this.sketch.img.close();
    this.root.remove();
  }
}
