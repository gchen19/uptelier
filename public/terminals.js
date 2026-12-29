// Starting terminals and moving between devices:
//   - which shell a new terminal runs, and running it as administrator
//   - picking up a Claude conversation started anywhere on the computer
//   - opening the terminal you are looking at on the computer, or on another
//     phone or browser
//
// Loaded after the page's own script and uses its helpers (sheets, toasts, the
// back stack). index.html calls the functions on window.HearthTerminals.
(() => {
  'use strict';
  const SHELL_KEY = 'hearthbay:new-shell';
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'class') n.className = v; else if (k in n) n[k] = v; else n.setAttribute(k, v);
    }
    n.append(...kids.filter((x) => x != null));
    return n;
  };
  const getJson = async (url, opts) => {
    const r = await fetch(url, opts);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status, code: j.code });
    return j;
  };
  const postJson = (url, body) => getJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

  // ---- sheets ------------------------------------------------------------------

  // A sheet like the ones in index.html, made on first use.
  function makeSheet(id, title, onClose) {
    const close = () => {
      popOverlay(id);
      sheet.classList.remove('open');
      closeDialog(sheet);
      if (onClose) onClose();
    };
    const body = el('div', { class: 'ht-body' });
    const heading = el('h2', { id: `${id}-title` }, title);
    const sheet = el('div', { id, class: 'sheet new-session-modal', 'aria-hidden': 'true' },
      el('div', { class: 'sheet-card sheet-card-scroll new-session-content', role: 'dialog', 'aria-labelledby': `${id}-title` },
        el('div', { class: 'new-session-header' }, heading,
          el('button', { type: 'button', class: 'btn-close new-session-close-btn', 'aria-label': 'Close', onclick: () => close() }, '\u00d7')),
        body));
    sheet.addEventListener('click', (e) => { if (e.target === sheet) close(); });
    sheet.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    document.body.append(sheet);
    return {
      body, heading, close,
      isOpen: () => sheet.classList.contains('open'),
      open(focus) {
        sheet.classList.add('open');
        openDialog(sheet, { focus });
        pushOverlay(id, close);
      },
    };
  }
  const sheets = {};
  const sheetFor = (id, title, onClose) => sheets[id] || (sheets[id] = makeSheet(id, title, onClose));

  // ---- administrator -------------------------------------------------------------

  let elevated = { available: false };
  async function loadElevated() {
    try { elevated = await getJson('/api/elevated'); } catch (_) { /* an older server */ }
    return elevated;
  }

  // Ask for the passphrase. -> true once administrator terminals are open to
  // this device. The passphrase goes to the server once and is kept nowhere.
  let unlockDone = null;
  let unlocking = null;
  function unlock(why) {
    if (unlockDone) return unlocking;
    unlocking = new Promise((resolve) => {
      unlockDone = resolve;
      const settle = (v) => { const f = unlockDone; unlockDone = null; if (f) f(v); };
      const s = sheetFor('admin-sheet', 'Administrator terminals', () => settle(false));
      const input = el('input', {
        type: 'password', class: 'ht-input', autocomplete: 'current-password', 'aria-label': 'Administrator passphrase',
        placeholder: 'Passphrase', maxLength: 1024, enterkeyhint: 'go',
      });
      const err = el('p', { class: 'ht-error', role: 'alert', hidden: true });
      const go = el('button', { type: 'submit', class: 'new-session-btn btn-primary new-session-btn-primary' }, 'Unlock');
      const form = el('form', { class: 'ht-form' },
        el('p', { class: 'ht-lead' }, why || 'These run with full rights on the computer. They lock again after 15 minutes without use.'),
        input, err, el('div', { class: 'new-session-actions' }, go));
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!input.value || go.disabled) return;
        go.disabled = true; go.textContent = 'Checking\u2026'; err.hidden = true;
        try {
          await postJson('/api/elevated/unlock', { passphrase: input.value });
          elevated.unlocked = true;
          const f = unlockDone; unlockDone = null;
          s.close();
          refresh();
          if (f) f(true);
        } catch (ex) {
          err.textContent = ex.message; err.hidden = false;
          input.select();
        } finally { go.disabled = false; go.textContent = 'Unlock'; }
      });
      s.body.replaceChildren(form);
      s.open(input);
    });
    return unlocking;
  }
  // The administrator terminal on screen has locked (15 minutes without use, or
  // from another tab): ask again, and leave it if the answer is no.
  async function relock() {
    if (unlockDone) return;
    const at = currentIndex;
    const ok = await unlock('Administrator terminals are locked again. Enter the passphrase to carry on here.');
    if (currentSession !== elevated.session || currentIndex !== at) return;
    if (ok) { nativeTerm.retry = 0; ntReconnectSoon(0); } else goBack();
  }
  async function lock() {
    try { await postJson('/api/elevated/lock'); elevated.unlocked = false; if (currentSession === elevated.session) goBack(); showToast('Administrator terminals locked', { ttl: 2000 }); } catch (e) { showToast(`Couldn't lock them: ${e.message}`, { type: 'error' }); }
    refresh();
  }

  // ---- the New terminal sheet ------------------------------------------------------

  let shells = [];
  let shellId = '';
  let asAdmin = false;
  let extra = null;

  function drawNew() {
    if (!extra) {
      extra = el('div', { class: 'ht-new' });
      $('new-session-tools').before(extra);
    }
    const parts = [];
    if (shells.length > 1) {
      const row = el('div', { class: 'ht-chips', role: 'radiogroup', 'aria-label': 'Shell' });
      for (const s of shells) {
        const on = s.id === shellId;
        row.append(el('button', {
          type: 'button', class: 'ws-chip ht-chip', role: 'radio', 'aria-checked': String(on), title: s.note || '',
          onclick: () => { shellId = s.id; try { localStorage.setItem(SHELL_KEY, s.id); } catch (_) { /* private mode */ } drawNew(); },
        }, s.label, s.note ? el('span', { class: 'ht-chip-note' }, s.note) : null));
      }
      parts.push(el('div', { class: 'ws-label' }, 'Runs in'), row);
    }
    if (elevated.available) {
      const box = el('input', { type: 'checkbox', checked: asAdmin, onchange: () => { asAdmin = box.checked; drawNew(); } });
      parts.push(el('label', { class: `ht-admin${asAdmin ? ' on' : ''}` }, box,
        el('span', null, 'Run as administrator', el('small', null, asAdmin
          ? 'Anything typed here can change the whole computer.'
          : (elevated.unlocked ? 'Unlocked on this device.' : 'Asks for your passphrase.')))));
    }
    extra.replaceChildren(...parts);
    const resume = $('ht-resume');
    if (resume) resume.hidden = !recent.length;
    drawUsage();
  }

  // ---- what each agent has left (lib/agent-usage.js) ---------------------------------

  let usage = {};
  let usageRound = 0;
  // Close by: the time. Within the week: the day. Else the date.
  function startsAgain(ms) {
    const d = new Date(ms), h = (ms - Date.now()) / 36e5;
    if (h < 20) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return d.toLocaleDateString([], h < 144 ? { weekday: 'short' } : { day: 'numeric', month: 'short' });
  }
  function drawUsage() {
    // An agent inside WSL has its own sign-in, which was not asked about.
    const wsl = (shells.find((s) => s.id === shellId) || {}).wsl;
    for (const b of document.querySelectorAll('#new-session-tools [data-tool]')) {
      const u = wsl ? null : usage[b.dataset.tool];
      const name = b.querySelector('.tool-name').textContent;
      let note = '', again = '', more = '';
      if (u && u.state === 'ok') {
        note = `${u.left}% left`;
        if (u.left <= 25 && u.resets) again = ` \u00b7 resets ${startsAgain(u.resets)}`;
        more = u.windows.map((w) => `${w.name}: ${w.left}% left${w.resets ? `, resets ${startsAgain(w.resets)}` : ''}`).join('\n');
      } else if (u) note = { nolimit: 'No limit', signin: 'Sign in', missing: 'Not installed' }[u.state] || '';
      let out = b.querySelector('.tool-left');
      if (note && !out) b.append(out = el('span', { class: 'tool-left' }));
      if (out) out.replaceChildren(el('span', null, note), el('span', null, again));
      if (u && (u.state === 'ok' || u.state === 'nolimit')) {
        const left = u.state === 'ok' ? u.left : 100;
        b.dataset.left = left <= 15 ? 'low' : 'some';
        b.style.setProperty('--left', left);
      } else { delete b.dataset.left; b.style.removeProperty('--left'); }
      b.title = more;
      if (note) b.setAttribute('aria-label', `${name}, ${more.replace(/\n/g, '; ') || note}`); else b.removeAttribute('aria-label');
    }
  }
  // The agents take a second or two to answer; what was known is there at once.
  async function askUsage() {
    const round = ++usageRound;
    for (let i = 0; i < 30; i++) {
      let j;
      try { j = await getJson('/api/agent-usage'); } catch (_) { return; }
      if (round !== usageRound) return;
      usage = j.usage || {};
      drawUsage();
      if (!j.pending) return;
      await new Promise((r) => setTimeout(r, 1000));
      if (round !== usageRound || !$('new-session-modal').classList.contains('open')) return;
    }
  }

  // What this computer offers. Asked for when the page loads, not first when
  // the sheet opens: an answer that adds a row then moves the buttons, and a
  // tap meant for "Shell" landed on "Claude".
  let learning = null;
  function learn() {
    if (!learning) {
      learning = Promise.all([
        loadElevated(),
        getJson('/api/shells').then((j) => { shells = j.shells || []; }).catch(() => { /* what it was */ }),
        loadRecent(),
      ]).finally(() => { learning = null; });
    }
    return learning;
  }
  function pickShell() { if (!shells.some((s) => s.id === shellId)) shellId = shells[0] ? shells[0].id : ''; }

  // The New terminal sheet opened: fill in what this computer offers.
  async function onNew() {
    asAdmin = false;
    try { shellId = localStorage.getItem(SHELL_KEY) || ''; } catch (_) { shellId = ''; }
    if (!$('ht-resume')) {
      $('new-session-tools').after(el('button', {
        type: 'button', id: 'ht-resume', class: 'ht-link', hidden: true,
        onclick: () => handOffOverlay('newsession', () => { closeNewSessionModal(); openRecent(); }),
      }, 'Continue a Claude conversation\u2026'));
    }
    pickShell();
    drawNew();
    askUsage();
    await learn();
    pickShell();
    drawNew();
  }

  // What the sheet's choices add to POST /api/session. The first shell is the
  // default and is left out. -> null when the passphrase was not given.
  async function newOptions(session) {
    const out = { session, body: {} };
    if (shells.length > 1 && shellId && shellId !== shells[0].id) out.body.shellId = shellId;
    if (asAdmin && elevated.available) {
      out.session = elevated.session;
      if (!elevated.unlocked && !(await unlock())) return null;
    }
    return out;
  }

  // Open the terminal the server just made.
  async function openMade(made, session) {
    await refresh();
    if (made && Number.isInteger(made.index)) await pickWindow(made.session || session, made.index);
  }

  // ---- conversations started elsewhere -------------------------------------------------

  let recent = [];
  async function loadRecent() {
    try { recent = (await getJson('/api/agent-sessions')).sessions || []; } catch (_) { recent = []; }
  }
  const agoText = (ms) => {
    const m = Math.round((Date.now() - ms) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m} min ago`;
    if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
    return `${Math.round(m / 1440)} days ago`;
  };

  async function resume(c) {
    if (c.window) return pickWindow(c.window.session, c.window.index);
    if (c.live && !(await confirmDialog('This conversation was active in the last two minutes, so it may still be open on the computer. Close it there first: two copies would write to the same history.', 'Continue here'))) return undefined;
    const session = defaultSession();
    try {
      const made = await postJson(`/api/session/${session}`, { resume: c.id, tool: 'claude', name: 'claude', title: c.title.slice(0, 60) });
      return await openMade(made, session);
    } catch (e) { showToast(`Couldn't continue it: ${e.message}`, { type: 'error' }); }
    return undefined;
  }

  async function openRecent() {
    const s = sheetFor('recent-sheet', 'Continue a conversation');
    const list = el('div', { class: 'ht-list' });
    const find = el('input', { type: 'search', class: 'ht-input', placeholder: 'Find by topic or folder', 'aria-label': 'Find a conversation', autocomplete: 'off' });
    const draw = () => {
      const q = find.value.trim().toLowerCase();
      const hits = recent.filter((c) => !q || `${c.title} ${c.cwd}`.toLowerCase().includes(q));
      list.replaceChildren(...hits.map((c) => el('button', {
        type: 'button', class: 'ht-row', disabled: c.gone,
        onclick: () => handOffOverlay('recent-sheet', () => { s.close(); return resume(c); }),
      }, el('span', { class: 'ht-row-title' }, c.title),
      el('span', { class: 'ht-row-sub' }, [shortDir(c.cwd) || c.cwd, agoText(c.mtime)].filter(Boolean).join(' \u00b7 '),
        c.window ? el('b', { class: 'ht-tag' }, 'Open here') : c.gone ? el('b', { class: 'ht-tag' }, 'Folder is gone') : c.live ? el('b', { class: 'ht-tag live' }, 'In use') : null))));
      if (!hits.length) list.append(el('p', { class: 'ht-lead' }, recent.length ? 'Nothing matches.' : 'No Claude conversations on this computer in the last 30 days.'));
    };
    find.addEventListener('input', draw);
    s.body.replaceChildren(el('p', { class: 'ht-lead' }, 'Claude Code conversations on this computer, wherever they were started.'), ...(recent.length > 6 ? [find] : []), list);
    draw();
    s.open();
    await loadRecent();
    draw();
  }

  // New terminals never default to the administrator session.
  function defaultSession() {
    const w = lastWindows.find((x) => !x.admin);
    return (w && w.session) || serverDefaultSession || 'claude-hub';
  }

  // ---- this terminal, elsewhere ------------------------------------------------------

  let qrLib = null;
  const loadQr = () => qrLib || (qrLib = new Promise((ok, fail) => {
    const s = el('script', { src: '/vendor/qrcode/qrcode.js' });
    s.onload = () => ok(window.qrcode); s.onerror = () => { qrLib = null; fail(new Error('not loaded')); };
    document.head.append(s);
  }));
  // Black on white with a margin whatever the theme: cameras need the contrast.
  function qrSvg(make, text) {
    const q = make(0, 'M'); q.addData(text); q.make();
    const n = q.getModuleCount();
    let d = '';
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) d += `M${x + 4} ${y + 4}h1v1h-1z`;
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${n + 8} ${n + 8}`);
    svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', 'QR code with the link to this terminal');
    svg.setAttribute('shape-rendering', 'crispEdges');
    const p = document.createElementNS(NS, 'path'); p.setAttribute('d', d);
    svg.append(p);
    return svg;
  }

  const LOCAL = /^(localhost|127\.|\[?::1\]?$)/;
  // A link other devices can open: this page's own address, unless that is
  // "localhost", which means a different machine everywhere else.
  function shareUrl(publicUrl, session, index) {
    const base = LOCAL.test(location.hostname) ? publicUrl : location.origin;
    return base ? `${base.replace(/\/$/, '')}/?s=${encodeURIComponent(session)}&i=${index}` : null;
  }

  function copyRow(text, what) {
    const b = el('button', { type: 'button', class: 'new-session-btn ht-copy' }, 'Copy');
    b.addEventListener('click', () => copyText(text, () => {
      b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 1500);
    }));
    b.setAttribute('aria-label', `Copy ${what}`);
    return el('div', { class: 'ht-cmd' }, el('code', null, text), b);
  }

  async function openHandoff(session, index) {
    const s = sheetFor('handoff-sheet', 'Open somewhere else');
    s.body.replaceChildren(el('p', { class: 'ht-lead' }, 'Loading\u2026'));
    s.open();
    let j;
    try { j = await getJson(`/api/handoff/${encodeURIComponent(session)}/${index}`); } catch (e) {
      if (e.status === 423) { s.close(); if (await unlock()) openHandoff(session, index); return; }
      s.body.replaceChildren(el('p', { class: 'ht-error' }, `Couldn't look that up: ${e.message}`));
      return;
    }
    const url = shareUrl(j.publicUrl, session, index);
    const qr = el('div', { class: 'ht-qr', hidden: true });
    s.body.replaceChildren(
      el('p', { class: 'ht-lead' }, 'The same terminal, live in both places. What you type in one shows in the other.'),
      el('h3', null, `At the computer (${j.hostname})`),
      ...j.commands.flatMap((c) => [el('div', { class: 'ws-label' }, c.label), copyRow(c.command, 'the command'), c.note ? el('p', { class: 'ht-note' }, c.note) : null]).filter(Boolean),
      el('h3', null, 'On another phone, tablet or browser'),
      ...(url
        ? [qr, copyRow(url, 'the link'), el('p', { class: 'ht-note' }, 'The other device must be on the same private network.')]
        : [el('p', { class: 'ht-note' }, 'This page is open as localhost, which only works on this computer. Open Hearthbay by its network name to get a link for other devices.')]),
    );
    if (url) loadQr().then((make) => { qr.append(qrSvg(make, url)); qr.hidden = false; }).catch(() => { /* the link is enough */ });
  }

  // Which session the agent is in, to tell another agent (docs/handoff.md).
  let sessionAsked = 0;
  async function showSessionId(w) {
    let box = $('ht-session');
    if (!box) { box = el('div', { id: 'ht-session' }); $('ws-facts').after(box); }
    box.replaceChildren();
    const asked = ++sessionAsked;
    if (w.kind !== 'agent' || w.locked) return;
    let j;
    try { j = await getJson(`/api/session-id/${encodeURIComponent(w.session)}/${w.index}`); } catch (_) { return; }
    if (asked !== sessionAsked || !j.id) return; // another terminal's sheet by now
    box.append(el('div', { class: 'ws-label' }, 'Session ID'), copyRow(j.id, 'the session ID'));
    if (j.message) box.append(el('div', { class: 'ws-label' }, 'For messages from other Claude sessions'), copyRow(j.message, 'the ID for messages'));
    else if (j.agent === 'claude') box.append(el('p', { class: 'ht-note' }, 'Claude sessions on other machines can\u2019t message this one until Remote Control is on: type /remote-control in it.'));
  }

  // The details sheet of a terminal: a way out of this device, and the lock.
  function onWindowSheet(w) {
    showSessionId(w);
    let box = $('ht-window');
    if (!box) { box = el('div', { id: 'ht-window', class: 'ht-window' }); $('ws-facts').before(box); }
    const act = (label, run) => el('button', { type: 'button', class: 'new-session-btn', onclick: () => handOffOverlay('windowsheet', () => { closeWindowSheet(); return run(); }) }, label);
    box.replaceChildren(act('Open somewhere else\u2026', () => openHandoff(w.session, w.index)));
    if (w.admin) box.append(act('Lock administrator terminals', lock));
  }

  learn();
  window.HearthTerminals = { onNew, drawUsage, newOptions, openMade, onWindowSheet, unlock, relock, openRecent, openHandoff, defaultSession, shareUrl };
})();
