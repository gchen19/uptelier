// preview-tab.html#/preview/<token>/<path>
(function () {
  'use strict';
  const show = () => {
    let u = null;
    try { u = new URL(location.hash.slice(1), location.origin); } catch (_) { /* shown below */ }
    const ok = !!u && u.origin === location.origin && /^\/preview\/[A-Za-z0-9_-]{32}\//.test(u.pathname);
    const page = document.getElementById('page');
    page.hidden = !ok;
    document.getElementById('none').hidden = ok;
    if (!ok) return;
    let name = u.pathname.split('/').pop();
    try { name = decodeURIComponent(name); } catch (_) { /* as it is */ }
    document.title = name || 'Preview';
    page.src = u.href;
  };
  window.addEventListener('hashchange', show);
  show();
})();
