// Minimal touch-friendly KiCad (ECAD) viewer for the file browser.
//
// Lazy-loaded (dynamic import) the first time a user taps a .kicad_pcb /
// .kicad_sch / .kicad_pro, so the ~470 KB KiCanvas bundle never weighs down the
// dashboard's initial load — the same deal as modelviewer.js and three.js.
//
// public/viewers/ecad.js puts it into the common viewer overlay.
//
// KiCad files are plain text (s-expressions; JSON for .kicad_pro) and the parse
// happens in JS inside KiCanvas — never eval, never injected as markup — so
// handing it file contents adds no scripting surface. Same argument that made
// serving .stl bytes inline safe.

// The vendored bundle has no exports: importing it registers the <kicanvas-embed>
// and <kicanvas-source> custom elements as a side effect. Cache the promise so
// repeated opens don't re-import.
let kicanvasPromise = null;
function loadKicanvas() {
  if (!kicanvasPromise) {
    kicanvasPromise = import('/vendor/kicanvas/kicanvas.js?v=5')
      .then(() => customElements.whenDefined('kicanvas-embed'));
  }
  return kicanvasPromise;
}

// Render `files` into `container`. `files` is [{ name, text }, …] — the tapped
// file FIRST, then any sibling files needed to resolve it (hierarchical
// sub-sheets, or the rest of a project). Names must be bare basenames with their
// real extension: KiCanvas dispatches on the extension, and Project.load()
// resolves sub-sheets by the filename written inside the parent schematic.
//
// Files are passed as INLINE <kicanvas-source> content rather than as src URLs
// on purpose. KiCanvas derives a file's name from `basename(url.pathname)`, and
// hearthbay's raw route puts the filename in a query parameter
// (/api/files/:s/:i/raw?path=…), so every URL would come back named "raw",
// fail the is_kicad_file() extension check, and silently render an empty
// canvas. Inline sources take an explicit `name`, which sidesteps that entirely
// and keeps every byte flowing through the existing jailed endpoint.
//
// Resolves once the tapped file is drawn:
//   { dispose(),
//     app()               the board or schematic app on screen
//     page()              what it shows: { type, filename, name, page, project_path }
//     pages()             every sheet and board
//     show(project_path)  go to one, resolves when it is drawn }
// The caller MUST call dispose() when closing the overlay — see the note on
// WebGL contexts there.
//
// Throws when KiCanvas can't load or can't read a file. It parses after its
// element is connected and lets the error go unhandled, so without the watch
// below a damaged file would be an empty canvas and no word about it.
export async function mount(container, files, { signal } = {}) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('No KiCad files to render');
  }
  await loadKicanvas();

  const embed = document.createElement('kicanvas-embed');
  // "full" gives the activity sidebar — the page switcher for multi-sheet
  // schematics and the layer list for boards — which is the difference between
  // "I can see it" and "I can check it". The sidebar renders collapsed by
  // default (the embed sets sidebarcollapsed), so it costs no width until asked
  // for, which is what makes it tolerable on a phone.
  embed.setAttribute('controls', 'full');
  // nodownload    — the overlay bar already has a Download that saves the real
  //                 file through the jailed endpoint; a second one that exports
  //                 KiCanvas's own rendering would just be confusing.
  // nofullscreen  — we ARE full-screen already, and the Fullscreen API is
  //                 unreliable in an iOS standalone PWA.
  // nooverlay     — suppresses KiCanvas's "click to interact" veil. That gate
  //                 exists to stop an embed in a scrolling article from
  //                 swallowing the page scroll; in a dedicated full-screen
  //                 overlay it is just one more tap before anything happens.
  embed.setAttribute('controlslist', 'nodownload nofullscreen nooverlay');

  // Children must be in place before the element is connected: connecting
  // schedules #load_src() on the next tick, and it reads whatever
  // <kicanvas-source> children exist at that point.
  for (const f of files) {
    const source = document.createElement('kicanvas-source');
    source.setAttribute('name', f.name);
    // textContent, never innerHTML — the file is data, and this keeps it out of
    // the HTML parser entirely.
    source.textContent = f.text;
    embed.appendChild(source);
  }

  function dispose() {
    // Removing the element runs KiCanvas's disconnectedCallback, which
    // disposes the viewer and its renderer. What that chain does NOT do is
    // release the WebGL context — upstream never calls WEBGL_lose_context, so
    // the context lives until the canvas is garbage-collected. Browsers cap
    // live contexts at ~16, after which new viewers silently fail to render,
    // so we drop them explicitly. Same hazard the STL viewer's dispose()
    // exists to avoid; here we have to reach in and do it ourselves.
    let canvases = [];
    try { canvases = Array.from(embed.querySelectorAll('canvas')); } catch (_) {}
    // Shadow DOM: KiCanvas renders its canvases inside shadow roots, so the
    // light-DOM query above finds nothing on its own. Walk the roots too.
    try {
      const walk = (node) => {
        if (!node) return;
        if (node.shadowRoot) {
          canvases.push(...node.shadowRoot.querySelectorAll('canvas'));
          node.shadowRoot.querySelectorAll('*').forEach(walk);
        }
      };
      walk(embed);
      embed.querySelectorAll('*').forEach(walk);
    } catch (_) {}

    try { embed.remove(); } catch (_) {}

    for (const canvas of canvases) {
      try {
        const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
        const lose = gl && gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
      } catch (_) { /* best effort — a dead context throws, and that's fine */ }
    }
  }

  const deep = (el, sel) => (el && el.shadowRoot ? el.shadowRoot.querySelector(sel) : null);
  const appFor = (type) => deep(embed, type === 'pcb' ? 'kc-board-app' : 'kc-schematic-app');
  const project = () => { const a = appFor('pcb') || appFor('schematic'); return a && a.project; };
  const page = () => { const p = project(); return (p && p.active_page) || null; };
  const app = () => { const p = page(); return p && appFor(p.type); };

  let failed = null;
  const onReject = (e) => {
    const mine = /kicanvas/.test(String((e.reason && e.reason.stack) || '')) || (embed.loaded === false && embed.loading === false);
    if (!mine) return;
    e.preventDefault();
    failed = e.reason instanceof Error ? e.reason : new Error(String(e.reason));
  };
  async function until(ready) {
    for (;;) {
      if (signal && signal.aborted) throw new DOMException('closed', 'AbortError');
      if (failed) throw failed;
      const v = ready();
      if (v) return v;
      await new Promise((r) => { setTimeout(r, 25); });
    }
  }
  // The viewer's `loaded` opens with its first page and stays open; every page
  // sends the event.
  async function show(path) {
    const target = Array.from(project().pages()).find((p) => p.project_path === path);
    if (!target) return;
    const a = await until(() => appFor(target.type));
    const v = await until(() => a.viewer);
    let drawn = false;
    const on = () => { drawn = true; };
    v.addEventListener('kicanvas:load', on);
    try {
      project().set_active_page(path);
      await until(() => drawn);
    } finally { v.removeEventListener('kicanvas:load', on); }
  }

  window.addEventListener('unhandledrejection', onReject);
  try {
    container.appendChild(embed);
    const own = await until(() => {
      if (!embed.loaded || embed.loading) return null;
      const p = project();
      return p && { page: Array.from(p.pages()).find((x) => x.filename === files[0].name) };
    });
    // It starts on the project's first page.
    let open = false;
    const v = await until(() => { const a = app(); return a && a.viewer; });
    v.loaded.then(() => { open = true; });
    await until(() => open);
    if (own.page && own.page !== page()) await show(own.page.project_path);
  } catch (e) {
    dispose();
    throw e;
  } finally {
    window.removeEventListener('unhandledrejection', onReject);
  }

  return { dispose, app, page, show, pages: () => Array.from(project().pages()) };
}
