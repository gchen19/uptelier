// The one overlay every pluggable viewer runs in (#fb-viewer in index.html).
//
// A viewer is an ES module in this folder exporting
//
//   export async function mount(body, ctx) -> handle
//
// body   an empty, sized, position:relative element. Everything goes inside it.
// ctx    { name, ext, rel, size, signal,           what to show; signal aborts on close
//          bytes(), text(),                        the file (ArrayBuffer / string)
//          sibling(name) -> ArrayBuffer | null,    a file next to it, null if absent
//          siblings() -> [{name, size}],           the files next to it
//          list(dir) -> [{name, type, size}],      what is in a folder there now ('' is its own)
//          url,                                    its URL, for <video src>
//          dark,                                   is the page in a dark scheme
//          button({ label, title, icon, pressed, onClick }) -> element
//                                                  a control in the viewer's toolbar
//          status(text),                           one line under the toolbar ('' hides it)
//          toast(text),
//          openFile(path, line),                   another file (a link in a document), as text
//                                                  at that line when there is one
//          openRef(path),                          the same as a tool names it, with ":line"
//                                                  seen from this one's folder; Back returns
//          css(file),                              load ./<file> once, resolves when applied
//          wrap: { on(unless), set(v) },           are long lines of plain text wrapped: one
//                                                  setting for the app (unless: when nobody
//                                                  chose yet); "textwrap" on window says that
//                                                  it changed
//          state }                                 what state() returned before a live
//                                                  reload (else null): restore the view
// handle { dispose(),                              free everything (WebGL contexts!)
//          state?(),                               camera, page, scroll…; JSON-able
//          snapshot?() -> Promise<Blob>,           PNG of what is on screen, for "Ask"
//          context?() -> string }                  words for the agent about the view:
//                                                  "sheet 3", "layers metal1,via1", …
//
// To refuse a file, throw an Error whose message tells the user what is wrong;
// it is shown in place with Source and Download still in the bar.
// throw Object.assign(new Error(why), { useSource: true }) opens the text view.
//
// The host does the rest: the bar, history, landscape, loading and error states,
// generation checks for slow loads, live reload when the file changes on disk
// (keeping the view through state()), and Ask-the-agent.
import { VIEWERS } from './registry.js';
import { openAsk } from './ask.js';

export { VIEWERS };

const POLL_MS = 2000;
const SLOW_MS = 20000;
const SLOW = 'Still working on this file…';

const sheets = new Map();
function css(file) {
  if (!sheets.has(file)) {
    sheets.set(file, new Promise((resolve) => {
      const l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = new URL(file, import.meta.url).href;
      l.onload = l.onerror = () => resolve();
      document.head.appendChild(l);
    }));
  }
  return sheets.get(file);
}

export const GONE = 'This file is no longer there. You see the last version.';

// Watch one file while its viewer is open. onChange runs once the file has
// stopped changing (two equal polls), so a half-written export isn't rendered.
// It may answer false (or a promise of it): could not be read now, ask again.
// Returns stop(). Also used by the older viewers in index.html.
// failed(): the file could not be read when it was opened, so the first version
// seen is a new one.
const GROWS_MAX = 2e6; // bytes; reading a longer log again and again costs too much
const ASK_MS = 12000;  // a question that is not answered by then is asked again
export function watchFile(statUrl, onChange, { interval = POLL_MS, onGone = null, grows = false, failed = null } = {}) {
  let last = null;    // the version on screen
  let pending = null; // a newer version, seen once
  let busy = 0;       // newer versions in a row, each longer than the one before
  let missing = 0;    // times in a row it was not there: some tools delete, then write
  let timer = 0;
  let stopped = false;
  const sig = (s) => `${s.size}:${s.mtime}`;
  async function tick() {
    timer = 0;
    if (stopped) return;
    if (!document.hidden) {
      const ctl = new AbortController(), end = setTimeout(() => ctl.abort(), ASK_MS);
      try {
        const r = await fetch(statUrl, { signal: ctl.signal });
        if (stopped) return;
        if (r.status === 404 && last !== null) { // its folder's terminal may have closed instead
          if ((await r.json()).error === 'Not found' && ++missing === 2 && onGone && !stopped) onGone();
        } else if (r.ok) {
          missing = 0;
          const now = await r.json(), s = sig(now);
          if (failed && failed()) {
            if (s === pending) { pending = null; if ((await onChange(false)) !== false) last = s; } else pending = s;
          } else if (last === null) last = s;
          else if (s === last) { pending = null; busy = 0; }
          // A log that is written to all the time never comes to rest.
          else if (s === pending || (grows && pending && now.size > parseInt(pending, 10) && now.size < GROWS_MAX && ++busy > 2)) {
            const rest = s === pending;
            pending = null; busy = 0;
            if ((await onChange(!rest)) !== false) last = s;
          } else pending = s;
        }
      } catch (_) { /* offline: try again next time */ } finally { clearTimeout(end); }
    }
    if (!stopped) timer = setTimeout(tick, pending ? Math.min(600, interval) : interval);
  }
  tick();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}

// deps: the dashboard functions the host needs, injected by index.html (a
// classic script, so a module can't import them).
export function createHost(deps) {
  const $ = (id) => document.getElementById(id);
  const ov = $('fb-viewer');
  const body = $('fb-viewer-body');
  const tools = $('fb-viewer-tools');
  const statusEl = $('fb-viewer-status');
  let gen = 0;
  let cur = null; // { file, handle, state, abort, stopWatch }
  // The files under this one: a link in a document opened it. Each has its own
  // step in the history, and Back shows it again as it was.
  const trail = [];
  const surface = () => (trail.length ? `viewer:${trail.length + 1}` : 'viewer');
  // Where the view is. A version that could not be shown (half-written) has
  // none of its own and passes on the one before.
  function stateOf(me) {
    try { return (me.handle && me.handle.state && me.handle.state()) || me.state; } catch (_) { return me.state; }
  }

  function teardown() {
    gen++;
    if (cur) {
      if (cur.stopWatch) cur.stopWatch();
      cur.abort.abort();
      if (cur.handle) { try { cur.handle.dispose(); } catch (e) { console.warn('viewer dispose', e); } }
    }
    cur = null;
    // What has the focus is about to go; keys must not fall through to the page.
    if (body.contains(document.activeElement) || tools.contains(document.activeElement)) ov.focus({ preventScroll: true });
    body.replaceChildren();
    tools.replaceChildren();
    tools.hidden = true;
    statusEl.textContent = '';
    statusEl.hidden = true;
  }
  function close() {
    deps.popOverlay(surface());
    leave();
  }
  function leave() {
    teardown();
    const prev = trail.pop();
    if (prev) show(prev.file, prev.state); else ov.hidden = true;
  }
  function toSource(file) {
    deps.replaceOverlay(surface(), 'codeview', deps.closeCodeView);
    leave();
    return deps.openCodeView(file.rel, file.name);
  }
  // A control in the viewer that has a use for Escape stops the event.
  ov.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) close();
  });

  function button({ label, title, icon, pressed, onClick }) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'fb-tool';
    if (icon) b.innerHTML = deps.icon(icon); // our own icon set, never file content
    if (label) { const s = document.createElement('span'); s.textContent = label; b.appendChild(s); }
    if (title) { b.title = title; b.setAttribute('aria-label', title); }
    if (pressed !== undefined) b.setAttribute('aria-pressed', String(!!pressed));
    b.addEventListener('click', () => onClick(b));
    // The one control nearly every viewer has, in the same place in all of them.
    if (label === 'Fit') tools.prepend(b); else tools.appendChild(b);
    tools.hidden = false;
    return b;
  }

  // HearthFetch (file-fetch.js): it ends when nothing comes any more, and its
  // errors are in plain words.
  const load = async (file, rel, signal, onProgress) => (await HearthFetch.getBytes(file.rawUrl(rel), { signal, onProgress })).buffer;

  // file: { rel, name, size?, viewer, rawUrl(rel), statUrl, entries }
  // bytes: the file, when it is here already.
  async function render(file, state, data) {
    const progress = deps.loading(body);
    const my = gen;
    const abort = new AbortController();
    const me = { file, handle: null, state: state || null, abort, stopWatch: cur && cur.stopWatch };
    cur = me;
    const live = () => gen === my && cur === me;
    const get = (rel, onProgress) => load(file, rel, abort.signal, onProgress);
    let cached = data ? Promise.resolve(data) : null;
    const bytes = () => cached || (cached = get(file.rel, progress));
    const dir = file.rel.includes('/') ? file.rel.slice(0, file.rel.lastIndexOf('/') + 1) : '';
    const dot = file.name.lastIndexOf('.');
    const ctx = {
      name: file.name, ext: dot > 0 ? file.name.slice(dot + 1).toLowerCase() : '', rel: file.rel, size: file.size,
      signal: abort.signal,
      bytes, text: async () => new TextDecoder().decode(await bytes()),
      sibling: async (n) => { try { return await get(dir + n); } catch (_) { return null; } },
      siblings: async () => (file.entries ? (await file.entries()).filter((e) => e.type === 'file') : []),
      list: async (d) => { try { return file.entries ? await file.entries(d) : []; } catch (_) { return []; } },
      url: file.rawUrl(file.rel),
      dark: deps.isDark(),
      button: (o) => (live() ? button(o) : document.createElement('button')),
      status: (t) => { if (!live()) return; statusEl.textContent = t || ''; statusEl.hidden = !t; },
      toast: (t) => { if (live()) deps.showToast(t, { ttl: 4000 }); },
      // A file as a tool wrote it, "src/top.v:12": looked for like a path in the chat.
      openRef: deps.openRef && ((p) => { if (live()) deps.openRef(p, dir); }),
      openFile: (p, line) => { if (live()) deps.openFile(p.startsWith('/') ? p.slice(1) : dir + p, line); },
      css,
      wrap: { on: deps.textWrap, set: deps.setTextWrap },
      state: state || null,
    };
    // Drawing a large file can take a while, with nothing else to see.
    const slow = setTimeout(() => { if (live() && statusEl.hidden) ctx.status(SLOW); }, SLOW_MS);
    try {
      const spec = VIEWERS[file.viewer];
      if (!spec) throw Object.assign(new Error('No viewer for this file'), { useSource: true });
      const mod = await HearthFetch.within(import(spec.module));
      // Media streams from its URL; everything else needs the bytes, so fetch
      // them while the loading state is still up. A <video> can't say that its
      // file is missing or refused, so that is asked first.
      if (file.viewer !== 'media') ctx.size = (await bytes()).byteLength;
      else await HearthFetch.getJson(file.statUrl, { signal: abort.signal });
      if (!live()) return;
      body.replaceChildren();
      const handle = await mod.mount(body, ctx);
      if (!live()) { try { handle.dispose(); } catch (_) { /* closed while mounting */ } return; }
      me.handle = handle;
    } catch (e) {
      if (!live() || (e && e.name === 'AbortError')) return;
      if (e && e.useSource) { deps.showToast(e.message, { ttl: 3500 }); toSource(file); return; }
      console.warn('viewer', file.viewer, e);
      tools.replaceChildren();
      tools.hidden = true;
      me.failed = !!(e && e.again);
      deps.failed(body, e, file.rel, () => show(file, state), close);
    } finally {
      clearTimeout(slow);
      if (live() && statusEl.textContent === SLOW) ctx.status('');
    }
  }

  async function open(file) {
    if (cur && !ov.hidden) trail.push({ file: cur.file, state: stateOf(cur) });
    ov.hidden = false;
    deps.pushOverlay(surface(), close);
    return show(file, null);
  }
  async function show(file, state) {
    teardown();
    // A long name wraps before its extension, not inside it.
    const dot = file.name.lastIndexOf('.');
    $('fb-viewer-name').replaceChildren(...(dot > 0 ? [file.name.slice(0, dot), document.createElement('wbr'), file.name.slice(dot)] : [file.name]));
    $('fb-viewer-path').onclick = () => deps.openPathActions(file.rel, file.name);
    $('fb-viewer-download').onclick = () => deps.downloadFile(file.rel);
    $('fb-viewer-source').onclick = () => toSource(file);
    $('fb-viewer-source').hidden = file.viewer === 'media';
    $('fb-viewer-ask').onclick = () => ask();
    $('fb-viewer-close').onclick = close;
    tools.scrollLeft = 0;
    const my = gen;
    const first = render(file, state);
    const stop = watchFile(file.statUrl, (busy) => reload(file, busy), { grows: /\.log$/i.test(file.name), failed: () => !!(cur && cur.failed), onGone: () => deps.showToast(GONE, { ttl: 6000 }) });
    if (gen === my && cur) cur.stopWatch = stop; else stop();
    await first;
  }

  // The file changed on disk: render the new version where the old one was. The
  // old one stays until the new bytes are here.
  // busy: and it is still being written, so more of these will come.
  async function reload(file, busy) {
    const old = cur;
    if (!old || old.file !== file || ov.hidden) return undefined;
    let data = null;
    if (file.viewer !== 'media') {
      try { data = await load(file, file.rel, old.abort.signal); } catch (e) {
        if (e.status !== 413) return false; // gone again, or offline: keep the old one
      }
      if (cur !== old) return undefined;
    }
    const state = stateOf(old), at = tools.scrollLeft, late = old.failed; // seen for the first time
    const stop = old.stopWatch;
    old.stopWatch = null;
    teardown();
    cur = { file, handle: null, state, abort: new AbortController(), stopWatch: stop };
    await render(file, state, data);
    if (cur && cur.file === file && cur.handle) {
      tools.scrollLeft = at;
      // A log that goes on for minutes: not each time.
      if (!busy && !late && !(/\.log$/i.test(file.name) && Date.now() - file.told < 60000)) { file.told = Date.now(); deps.showToast('Updated: the file changed', { ttl: 1800 }); }
    }
    return true;
  }

  function ask() {
    if (!cur) return;
    const { file, handle } = cur;
    let context = '';
    try { context = handle && handle.context ? handle.context() : ''; } catch (_) { /* optional */ }
    openAsk({
      deps, name: file.name, rel: file.rel, context,
      snapshot: handle && handle.snapshot ? () => handle.snapshot() : null,
    });
  }

  return { open, close, isOpen: () => !ov.hidden };
}
