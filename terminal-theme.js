// Injected into the ttyd client page by hearthbay's proxy (server.js), the same
// way touch-scroll.js is. Lets the parent dashboard recolor the xterm.js
// terminal so it follows the user-selected hearthbay theme.
//
// The parent owns all palette resolution; this script is intentionally dumb:
// it waits for ttyd's xterm Terminal (window.term), announces readiness, and
// applies whatever theme object the parent posts.
//
// Protocol (same-origin postMessage):
//   parent -> iframe : { type: 'hb-term-theme', theme: <xterm theme object> }
//   iframe -> parent : { type: 'hb-term-ready' }   // once window.term exists
//
// See terminal-theming.md.
(function () {
  if (window.parent === window) return; // not framed -> nothing to drive

  var lastTheme = null;

  function applyTheme(theme) {
    if (!theme) return;
    lastTheme = theme;
    var term = window.term;
    if (!term) return; // re-applied once ready (we also re-request on ready)
    try {
      if (term.options) {
        // xterm.js v5: assign so the options setter triggers a re-render.
        term.options.theme = theme;
      } else if (typeof term.setOption === 'function') {
        term.setOption('theme', theme); // xterm.js v4
      }
    } catch (_) {}
  }

  window.addEventListener('message', function (e) {
    if (e.origin && e.origin !== window.location.origin) return;
    var d = e.data;
    if (d && d.type === 'hb-term-theme') applyTheme(d.theme);
  });

  // Wait for ttyd to create the xterm Terminal, then tell the parent we're
  // ready so it sends the current palette. Mirrors touch-scroll.js's poll.
  var tries = 0;
  var iv = setInterval(function () {
    tries++;
    if (window.term) {
      clearInterval(iv);
      if (lastTheme) applyTheme(lastTheme);
      try { window.parent.postMessage({ type: 'hb-term-ready' }, '*'); } catch (_) {}
    } else if (tries > 200) {
      clearInterval(iv); // ~10s; give up quietly
    }
  }, 50);
})();
