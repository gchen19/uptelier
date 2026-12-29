'use strict';

// Speaking a message: the microphone button beside Send, and its part of
// Settings. The recording goes to the computer Hearthbay runs on, which writes
// it down (lib/speech.js), and the text into the message box. It is not sent.
//
// The phone's own dictation (the microphone on its keyboard) works in that box
// too, without any of this. The browsers' speech recognition is not used: an
// app on an iPhone's home screen has none, and elsewhere it may send what is
// said to the browser's maker.
//
//   HearthSpeech.setup({ target, insert, toast })
//     target()          -> { key, hint } of the box as it is now, or null
//     insert(t, text)   what was said, for the box it was said to
//   HearthSpeech.refresh()     is there a model to write with? (again)
//   HearthSpeech.leave()       the box is another terminal's now
//   HearthSpeech.settings(el)  draws the part of Settings

(function () {
  const RATE = 16000;   // what the models listen at
  const $ = (id) => document.getElementById(id);
  let on = null;        // setup()'s
  let state = { ready: false };
  let rec = null;       // the recording: { ctx, stream, node, parts, n, level, at, t }
  let sending = null;   // AbortController while it is written down
  let stage = '';       // '' | 'asking' | 'recording' | 'writing'

  const canRecord = () => !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.AudioWorkletNode);
  const api = async (path, opt) => {
    const r = await fetch(`/api/speech${path}`, opt);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
    return j;
  };
  const post = (path, body) => api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });

  // ---- the button ----

  function show(next) {
    stage = next;
    $('chat-rec').hidden = !stage;
    $('chat-rec').dataset.stage = stage;
    $('chat-rec-text').textContent = stage === 'asking' ? 'Waiting for the microphone…' : stage === 'writing' ? 'Writing it down…' : 'Listening…';
    $('chat-rec-time').textContent = stage === 'recording' ? '0:00' : '';
    $('chat-rec-done').hidden = stage !== 'recording';
    draw();
  }
  function draw() {
    $('chat-mic').hidden = !(state.ready && canRecord());
  }

  async function refresh() {
    try { state = await api('/ready'); } catch (_) { /* offline: as it was */ }
    draw();
  }

  async function start() {
    const target = on.target();
    if (stage || !target) return;
    show('asking');
    const r = rec = { target, parts: [], n: 0, level: 0 };
    // Made in the tap itself: Safari starts no sound later on.
    try { r.ctx = new (window.AudioContext || window.webkitAudioContext)(); r.ctx.resume().catch(() => {}); } catch (_) { /* below */ }
    // The model takes a moment to load. That can happen while they speak.
    post('/warm').catch((e) => { if (rec === r && e.status) { drop(); on.toast(e.message, true); refresh(); } });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      if (rec !== r) { for (const t of stream.getTracks()) t.stop(); return; } // cancelled meanwhile
      r.stream = stream;
      r.ctx.resume().catch(() => {}); // (the microphone's start may have stopped it: iPhone)
      await r.ctx.audioWorklet.addModule('/speech-worklet.js');
      if (rec !== r) return;
      r.node = new AudioWorkletNode(r.ctx, 'hearthbay-take', { numberOfInputs: 1, numberOfOutputs: 1 });
      r.node.port.onmessage = (e) => {
        if (rec !== r) return;
        r.parts.push(e.data);
        r.n += e.data.length;
        let s = 0;
        for (const v of e.data) s += v * v;
        r.level = Math.sqrt(s / e.data.length);
      };
      r.ctx.createMediaStreamSource(stream).connect(r.node);
      r.node.connect(r.ctx.destination); // (silent; an unconnected node isn't run)
      // A call came in, the microphone was unplugged: what there is counts.
      stream.getAudioTracks()[0].addEventListener('ended', () => { if (rec === r) finish(); });
      r.at = performance.now();
      show('recording');
      r.t = setInterval(tick, 100);
    } catch (e) {
      if (rec !== r) return;
      drop();
      on.toast(e.name === 'NotAllowedError' ? 'The microphone is not allowed here. Allow it for this site in the browser’s or phone’s settings.'
        : e.name === 'NotFoundError' ? 'No microphone found' : `Can't record: ${e.message || e.name}`, true);
    }
  }
  function tick() {
    const s = Math.floor((performance.now() - rec.at) / 1000);
    $('chat-rec-time').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    // Speech is quiet in numbers: a scale by loudness, not by size.
    const level = Math.max(0, Math.min(1, (20 * Math.log10(rec.level + 1e-5) + 55) / 40));
    $('chat-rec').style.setProperty('--level', level.toFixed(2));
    if (s >= (state.maxSeconds || 300)) finish();
  }
  function letGo(r) {
    clearInterval(r.t);
    if (r.stream) for (const t of r.stream.getTracks()) t.stop(); // the phone's microphone light goes out
    if (r.ctx) r.ctx.close().catch(() => {});
  }
  function drop() {
    if (rec) { const r = rec; rec = null; letGo(r); }
    if (sending) { sending.abort(); sending = null; }
    show('');
  }

  // Samples as the server wants them: 16 a millisecond, 16 bits each.
  async function samples(parts, n, rate) {
    const all = new Float32Array(n);
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.length; }
    let x = all;
    if (rate !== RATE) {
      const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(n * RATE / rate)), RATE);
      const buf = off.createBuffer(1, n, rate);
      buf.copyToChannel(all, 0);
      const src = off.createBufferSource();
      src.buffer = buf; src.connect(off.destination); src.start();
      x = (await off.startRendering()).getChannelData(0);
    }
    const out = new DataView(new ArrayBuffer(x.length * 2));
    for (let i = 0; i < x.length; i++) out.setInt16(i * 2, Math.max(-1, Math.min(1, x[i])) * 32767, true);
    return out.buffer;
  }

  async function finish() {
    const r = rec;
    if (!r || stage !== 'recording') return;
    rec = null;
    const rate = r.ctx.sampleRate;
    letGo(r);
    if (!r.n && performance.now() - r.at > 1500) { show(''); on.toast('The microphone gave no sound. Close other apps that use it and try again.', true); return; }
    if (r.n < rate * 0.3) { show(''); on.toast('Tap the microphone, speak, then tap Done'); return; }
    show('writing');
    const ask = sending = new AbortController();
    try {
      const body = await samples(r.parts, r.n, rate);
      const q = new URLSearchParams({ rate: RATE, hint: r.target.hint || '' });
      let text;
      // A phone that was locked, or a weak link: what was said is not lost for it.
      for (let tries = 0; ; tries++) {
        try {
          ({ text } = await api(`/transcribe?${q}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body, signal: ask.signal }));
          break;
        } catch (e) {
          if (e.status && e.status !== 502 || ask.signal.aborted || tries >= 5) throw e;
          await inFront();
          await new Promise((r2) => setTimeout(r2, 1000 * (tries + 1)));
          if (ask.signal.aborted) throw e;
        }
      }
      if (sending !== ask) return;
      if (text) on.insert(r.target, text); else on.toast('Nothing was heard');
    } catch (e) {
      if (sending !== ask) return;
      on.toast(e.status ? e.message : 'What you said didn’t reach the server', true);
      if (e.status === 409) refresh();
    } finally { if (sending === ask) { sending = null; show(''); } }
  }

  const inFront = () => new Promise((r) => {
    if (!document.hidden) { r(); return; }
    document.addEventListener('visibilitychange', function seen() { if (!document.hidden) { document.removeEventListener('visibilitychange', seen); r(); } });
  });

  function setup(callbacks) {
    on = callbacks;
    // The phone locked, or another app in front: it hears nothing more.
    document.addEventListener('visibilitychange', () => { if (document.hidden && stage === 'recording') finish(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && stage) { e.preventDefault(); e.stopPropagation(); drop(); } }, true);
    refresh();
  }

  // ---- Settings ----

  const size = (n) => (n >= 995e6 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`);
  let poll = 0;
  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; }
  function button(text, act, primary) {
    const b = el('button', `new-session-btn${primary ? ' new-session-btn-primary' : ''}`, text);
    b.type = 'button';
    b.addEventListener('click', async () => {
      b.disabled = true;
      try { await act(); } catch (e) { on.toast(e.message, true); }
      settings(); refresh();
    });
    return b;
  }

  // A download under way, or what went wrong with it.
  function progress(s, id) {
    const out = [];
    const job = s.job && s.job.id === id ? s.job : null;
    if (job) {
      const bar = el('progress'); bar.max = job.total; bar.value = job.done;
      const line = el('div', 'speech-job');
      line.append(bar, el('span', '', job.step === 'try' ? (id === 'check' ? 'Measuring…' : 'Trying it…') : job.step === 'wait' ? 'Waiting to go on…' : `${size(job.done)} of ${size(job.total)}`));
      out.push(line);
      if (job.step !== 'try') out.push(button('Cancel', () => post('/cancel')));
    }
    if (s.error && s.error.id === id) out.push(el('p', 'speech-unfit', s.error.message));
    return out;
  }

  // Which model would do here? Known before a large download.
  function checkBox(s) {
    const c = s.check;
    if (c.unfit || s.models.every((m) => m.speed)) return [];
    const now = progress(s, 'check');
    if (s.job && s.job.id === 'check') return now;
    const b = button(c.done ? 'Check again' : 'Check this computer', () => post('/check'));
    if (s.job) b.disabled = true;
    const best = s.models.find((m) => m.best);
    return [el('p', 'settings-hint', c.done ? `${best ? `For this computer: ${best.name}.` : 'This computer is probably too slow for any of these.'} A speed with “about” is an estimate; it is measured once the model is downloaded.`
      : `Not sure which one? This measures how fast the computer is and recommends one. It downloads ${size(c.size)}.`), b, ...now];
  }

  async function settings() {
    const box = $('speech-section');
    clearTimeout(poll);
    let s;
    try { s = await api(''); } catch (_) { box.hidden = true; return; }
    box.hidden = !!s.off;
    if (s.off) return;
    const list = $('speech-models');
    const note = $('speech-note');
    note.hidden = true;
    $('speech-check').replaceChildren(...(s.unsupported ? [] : checkBox(s)));
    if (s.unsupported) { list.replaceChildren(); note.hidden = false; note.textContent = s.unsupported; $('speech-words-box').hidden = true; return; }
    if (!canRecord()) {
      note.hidden = false;
      note.textContent = window.isSecureContext ? 'This browser can’t record.' : 'The microphone needs Hearthbay’s https address: browsers allow no recording at this one.';
    }
    list.replaceChildren(...s.models.map((m) => {
      const row = el('div', `speech-model${m.used ? ' is-used' : ''}`);
      row.dataset.model = m.id;
      const head = el('div', 'speech-model-head');
      head.append(el('strong', '', m.name));
      if (m.used) head.append(el('span', 'speech-tag', 'In use')); else if (m.best && !m.unfit) head.append(el('span', 'speech-tag', 'Recommended'));
      row.append(head, el('p', 'settings-hint', m.about));
      const facts = el('ul', 'speech-facts');
      const times = m.speed || m.guess;
      const speed = times && (times < s.slow ? `${m.speed ? 'Slow' : 'Probably too slow'} on this computer` : `Here: ${m.speed ? '' : 'about '}${Math.round(times)}× as fast as you speak`);
      for (const f of [`${size(m.size)} to download`, `${size(m.memory)} of memory while in use`, `${m.wrong}% of words wrong in tests`, m.languages, speed]) if (f) facts.append(el('li', '', f));
      row.append(facts);
      if (!s.job || s.job.id !== m.id) {
        const acts = el('div', 'settings-actions');
        if (!m.installed && m.unfit) row.append(el('p', 'speech-unfit', m.unfit));
        else if (!m.installed) { const b = button('Download', () => post('/install', { model: m.id }), m.best); if (s.job) b.disabled = true; acts.append(b); }
        else {
          if (!m.used) acts.append(button('Use this one', () => post('/use', { model: m.id }), true));
          acts.append(button('Remove', () => post('/remove', { model: m.id })));
        }
        if (acts.children.length) row.append(acts);
      }
      row.append(...progress(s, m.id));
      return row;
    }));
    const words = $('speech-words');
    $('speech-words-box').hidden = !s.models.some((m) => m.used && m.words);
    if (document.activeElement !== words) words.value = s.words;
    if (s.job && $('appearance-drawer').classList.contains('open')) poll = setTimeout(settings, 1000);
    else if (!!s.ready !== !!state.ready) refresh();
  }

  window.HearthSpeech = {
    setup, refresh, settings, start, finish, cancel: drop,
    leave() { if (stage === 'recording') finish(); else if (stage === 'asking') drop(); },
    saveWords: async () => { try { await post('/words', { words: $('speech-words').value }); } catch (e) { on.toast(e.message, true); } },
  };
})();
