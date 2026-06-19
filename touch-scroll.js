// Touch-to-mouse-wheel translator for tmux in ttyd
// Also prevents pull-to-refresh, pinch-zoom, and double-tap-zoom on mobile

// Phase 4 Mitigation 1: keyboard-state reporter.
// The parent dashboard's `visualViewport` doesn't fire reliably on iOS
// Safari when focus is inside an iframe. The iframe's own visualViewport
// does fire, so we report changes upstream via postMessage. The parent's
// 'message' listener uses this as the authoritative kb-state signal.
(function reportKbState() {
  if (window.parent === window) return; // standalone, not in an iframe
  var vv = window.visualViewport;
  if (!vv || typeof window.parent.postMessage !== 'function') return;
  function send() {
    var gap = window.innerHeight - vv.height - vv.offsetTop;
    var open = gap > 100;
    try {
      window.parent.postMessage({
        type: 'hearthbay:kb',
        open: open,
        height: Math.max(0, gap),
      }, '*');
      // Debug-only raw echo of this iframe's own visualViewport numbers, so the
      // parent HUD can compare the iframe's gap math against its own for the
      // same physical keyboard (soft-keyboard-debug.md, Fixture 2). Gated by
      // the server-injected debug flag; the parent ignores it without the HUD.
      if (window.__hbDebug) {
        var ae = document.activeElement;
        window.parent.postMessage({
          type: 'hearthbay:kbdebug',
          gap: Math.round(gap),
          innerH: window.innerHeight,
          vvH: Math.round(vv.height),
          offTop: Math.round(vv.offsetTop),
          active: ae ? (ae.tagName.toLowerCase() +
            (ae.className ? '.' + String(ae.className).split(' ')[0] : '')) : 'none',
        }, '*');
      }
    } catch (_) {}
  }
  vv.addEventListener('resize', send);
  vv.addEventListener('scroll', send);
  // Initial report after layout settles.
  setTimeout(send, 50);
})();

// Receive scroll-to-bottom hints from the parent. After the parent
// adjusts terminal-wrapper height (kb state changes), xterm reflows
// and may leave the TUI prompt off-screen. Snap to bottom on cue.
(function acceptParentHints() {
  window.addEventListener('message', function(e) {
    if (e.origin && e.origin !== window.location.origin) return;
    if (!e.data || e.data.type !== 'hearthbay:scroll-to-bottom') return;
    if (window.term && typeof window.term.scrollToBottom === 'function') {
      try { window.term.scrollToBottom(); } catch (_) {}
    }
  });
})();

// Report focus state + keystroke activity to the parent. The parent
// uses any keystroke signal as the authoritative "soft keyboard is
// open" hint — it fires only when the user is actually typing, so
// there are no false positives (unlike tap or focusin, which fire
// before the keyboard is up on iOS Safari).
//
// We hook *two* keystroke sources:
//   1. xterm's term.onData — fires for every key xterm processes,
//      including the iOS quirky cases where DOM keydown is swallowed.
//   2. DOM keydown — caught in capture phase as a fallback.
// Both fire hearthbay:keydown; the parent dedupes via an internal
// guard. focusin/focusout remain for transient-focus-shift handling.
(function reportFocusState() {
  if (window.parent === window) return;
  function post(type) {
    try { window.parent.postMessage({ type: type }, '*'); } catch (_) {}
  }
  document.addEventListener('focusin',  function() { post('hearthbay:focus'); }, true);
  document.addEventListener('focusout', function() { post('hearthbay:blur'); }, true);

  // Lightly-debounced keystroke notifier — multiple DOM events fire per
  // keystroke (keydown + beforeinput + input + compositionend on iOS),
  // and we only need one signal per actual press.
  var lastPostAt = 0;
  function postKeydown() {
    var now = Date.now();
    if (now - lastPostAt < 40) return;
    lastPostAt = now;
    post('hearthbay:keydown');
  }
  // iOS Safari soft keyboards reliably fire `input` and `beforeinput`
  // even when DOM keydown is swallowed. Capture-phase listeners ensure
  // we run before xterm's own handlers can stopPropagation.
  ['keydown', 'beforeinput', 'input', 'compositionend'].forEach(function(evt) {
    document.addEventListener(evt, postKeydown, true);
  });
  // Hook xterm.js's data stream too — fires for every key xterm
  // processes, regardless of which DOM event delivered it.
  var hookXtermInterval = setInterval(function() {
    if (!window.term) return;
    clearInterval(hookXtermInterval);
    if (typeof window.term.onData === 'function') {
      try { window.term.onData(postKeydown); } catch (_) {}
    } else if (typeof window.term.onKey === 'function') {
      try { window.term.onKey(postKeydown); } catch (_) {}
    }
  }, 100);
})();

// Re-enable iOS soft-keyboard niceties on xterm's hidden helper textarea.
// xterm.js hardcodes autocorrect/autocapitalize to "off"; flipping
// autocorrect=on restores Backspace hold-to-repeat, which is required for
// usable text entry in TUIs. spellcheck stays off (no red squiggles in a
// terminal).
//
// We deliberately leave autocapitalize="off". The double-tap-space → ". "
// shortcut it was meant to enable cannot work here: iOS performs that
// substitution by replacing the previously-typed space *in the text field*,
// but xterm forwards each character to the PTY and clears its helper
// textarea after every keystroke — so there is no prior space left for iOS
// to replace, and the period never fires (gated on WebKit specifics too).
// Worse, that same always-empty field makes iOS treat every keystroke as the
// start of a sentence, so autocapitalize=sentences capitalizes spuriously —
// caps with no period, which mangles ordinary typing. Off is correct.
(function fixIosKeyboardAttrs() {
  var tries = 0;
  var iv = setInterval(function() {
    var ta = document.querySelector('.xterm-helper-textarea');
    if (ta) {
      clearInterval(iv);
      ta.setAttribute('autocorrect', 'on');
      ta.setAttribute('autocapitalize', 'off');
    } else if (++tries > 100) {
      clearInterval(iv);
    }
  }, 100);
})();

(function() {
  // Prevent pull-to-refresh: fix the page so it can't overscroll
  document.documentElement.style.cssText += 'position:fixed;overflow:hidden;width:100%;height:100%;overscroll-behavior:none;';
  document.body.style.cssText += 'position:fixed;overflow:hidden;width:100%;height:100%;overscroll-behavior:none;';

  // Fix viewport to prevent any zooming
  var vp = document.querySelector('meta[name="viewport"]');
  if (vp) {
    vp.content = 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no';
  } else {
    vp = document.createElement('meta');
    vp.name = 'viewport';
    vp.content = 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no';
    document.head.appendChild(vp);
  }

  // Block pinch-zoom and double-tap-zoom globally
  document.addEventListener('gesturestart', function(e) { e.preventDefault(); }, { passive: false });
  document.addEventListener('gesturechange', function(e) { e.preventDefault(); }, { passive: false });
  document.addEventListener('gestureend', function(e) { e.preventDefault(); }, { passive: false });
  document.addEventListener('dblclick', function(e) { e.preventDefault(); }, { passive: false });

  // Prevent all touch-driven scrolling/bouncing on the document
  document.addEventListener('touchmove', function(e) {
    // Allow single-finger moves only on the xterm element (handled below)
    var target = e.target;
    while (target) {
      if (target.classList && target.classList.contains('xterm')) return;
      target = target.parentElement;
    }
    e.preventDefault();
  }, { passive: false });

  // Block multi-touch (pinch) everywhere
  document.addEventListener('touchstart', function(e) {
    if (e.touches.length > 1) e.preventDefault();
  }, { passive: false });

  function waitForTerm(cb) {
    if (window.term) return cb(window.term);
    var check = setInterval(function() {
      if (window.term) { clearInterval(check); cb(window.term); }
    }, 100);
  }

  waitForTerm(function(term) {
    var el = term.element || document.querySelector('.xterm');
    if (!el) return;

    var lastY = 0;
    var accum = 0;
    var THRESHOLD = 20;

    el.addEventListener('touchstart', function(e) {
      if (e.touches.length > 1) { e.preventDefault(); return; }
      lastY = e.touches[0].clientY;
      accum = 0;
    }, { passive: false });

    el.addEventListener('touchmove', function(e) {
      if (e.touches.length !== 1) { e.preventDefault(); return; }
      var y = e.touches[0].clientY;
      var delta = lastY - y;
      lastY = y;
      accum += delta;

      while (Math.abs(accum) >= THRESHOLD) {
        var scrollUp = accum < 0; // natural scrolling
        accum += scrollUp ? -THRESHOLD : THRESHOLD;

        var btn = scrollUp ? 64 : 65;
        var col = Math.floor((term.cols || 80) / 2);
        var row = Math.floor((term.rows || 24) / 2);
        var seq = '\x1b[<' + btn + ';' + col + ';' + row + 'M';

        if (term._core && term._core.coreService) {
          term._core.coreService.triggerDataEvent(seq, true);
        }
      }

      e.preventDefault();
    }, { passive: false });
  });
})();
