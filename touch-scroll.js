// Touch-to-mouse-wheel translator for tmux in ttyd
// Converts touch swipe gestures into mouse wheel escape sequences
// that tmux interprets as scroll events (entering copy-mode automatically)
(function() {
  function waitForTerm(cb) {
    if (window.term) return cb(window.term);
    var check = setInterval(function() {
      if (window.term) { clearInterval(check); cb(window.term); }
    }, 100);
  }

  waitForTerm(function(term) {
    var el = term.element || document.querySelector('.xterm');
    if (!el) return;

    var startY = 0;
    var lastY = 0;
    var accum = 0;
    var THRESHOLD = 20; // pixels per scroll line

    el.addEventListener('touchstart', function(e) {
      if (e.touches.length !== 1) return;
      startY = e.touches[0].clientY;
      lastY = startY;
      accum = 0;
    }, { passive: true });

    el.addEventListener('touchmove', function(e) {
      if (e.touches.length !== 1) return;
      var y = e.touches[0].clientY;
      var delta = lastY - y;
      lastY = y;
      accum += delta;

      // Send scroll events for each THRESHOLD crossed
      while (Math.abs(accum) >= THRESHOLD) {
        var scrollUp = accum < 0; // natural scrolling: swipe up = scroll down
        accum += scrollUp ? -THRESHOLD : THRESHOLD;

        // SGR mouse encoding for wheel events
        // Button 64 = scroll up, 65 = scroll down
        // Format: ESC [ < Btn ; Col ; Row M
        var btn = scrollUp ? 64 : 65;
        var cols = term.cols || 80;
        var rows = term.rows || 24;
        var col = Math.floor(cols / 2);
        var row = Math.floor(rows / 2);
        var seq = '\x1b[<' + btn + ';' + col + ';' + row + 'M';

        // Write to the terminal input (sends to tmux via WebSocket)
        // term._core.coreService.triggerDataEvent works in xterm.js
        if (term._core && term._core.coreService) {
          term._core.coreService.triggerDataEvent(seq, true);
        }
      }

      e.preventDefault();
    }, { passive: false });
  });
})();
