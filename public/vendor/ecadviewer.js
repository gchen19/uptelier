// Minimal touch-friendly KiCad (ECAD) viewer for the file browser.
//
// Lazy-loaded (dynamic import) the first time a user taps a .kicad_pcb /
// .kicad_sch / .kicad_pro, so the ~470 KB KiCanvas bundle never weighs down the
// dashboard's initial load — the same deal as stlviewer.js and three.js.
//
// Exposes mount(container, files) -> { dispose }, mirroring stlviewer.js so the
// overlay open/teardown in index.html reads identically for both viewers.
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
    kicanvasPromise = import('/vendor/kicanvas/kicanvas.js')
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
// Returns a handle whose dispose() tears the viewer down. The caller MUST call
// it when closing the overlay — see the note on WebGL contexts in dispose().
//
// Throws if the bundle fails to load; the caller catches and falls back.
export async function mount(container, files) {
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

  container.appendChild(embed);

  return {
    dispose() {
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
    },
  };
}
