'use strict';

// Speaking instead of typing: the microphone button beside Send and beside the
// other fields for sentences and names, and its part of Settings. The recording
// goes to the computer Uptelier runs on, which writes it down (lib/speech.js),
// and the text into the field it was said to. It is not sent.
//
// Not beside fields where every character counts or that are secret: paths,
// commands, codes, passwords, searches for a part or a net.
//
// The phone's own dictation (the microphone on its keyboard) works in that box
// too, without any of this. The browsers' speech recognition is not used: an
// app on an iPhone's home screen has none, and elsewhere it may send what is
// said to the browser's maker.
//
//   UptelSpeech.setup({ target, insert, toast, taps })   the message box
//     target()          -> { key, hint } of the box as it is now, or null
//     insert(t, text)   what was said, for the box it was said to
//     taps(el, selector, fn)   a tap that leaves the focus where it is
//   UptelSpeech.field(input, opt)   any other field -> { busy(), remove() }
//     Its parent gets the button (after the field) and the bar: class mic-row.
//     opt.label    what the button is called
//     opt.name     a name, not a sentence: no full stop at the end
//     opt.hint()   a name that may well be said
//     opt.keep(text)   its dialog was closed meanwhile: what was said until then.
//                      Without it, closing the dialog throws the recording away.
//   UptelSpeech.refresh()     is there a model to write with? (again)
//   UptelSpeech.leave()       the message box is another terminal's now
//   UptelSpeech.closing(el)   this dialog closes (closeDialog in index.html)
//   UptelSpeech.settle(el)    Save was tapped in this dialog: what is being said
//                             there comes first. -> false: nothing came of it
//   UptelSpeech.settings(el)  draws the part of Settings

(function () {
  const RATE = 16000;   // what the models listen at
  const $ = (id) => document.getElementById(id);
  let on = null;        // setup()'s
  let state = { ready: false };
  let rec = null;       // the recording: { ctx, stream, node, parts, n, level, at, t }
  let sending = null;   // AbortController while it is written down
  let stage = '';       // '' | 'asking' | 'recording' | 'writing'
  const spots = [];     // fields with a microphone, the message box first:
                        // { mic, bar, text, time, done, target(), insert(t, text), closed }
  let spot = null;      // the one being spoken to, while there is a stage
  let waiting = null;   // settle()'s

  const canRecord = () => !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.AudioWorkletNode);
  const api = async (path, opt) => {
    const r = await fetch(`/api/speech${path}`, opt);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
    return j;
  };
  const post = (path, body) => api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });

  // ---- the button ----

  function show(next, written = false) {
    stage = next;
    const p = spot;
    if (p) {
      const held = p.bar.contains(document.activeElement); // Done or Cancel, by keyboard
      p.bar.hidden = !stage;
      p.bar.dataset.stage = stage;
      p.text.textContent = stage === 'asking' ? 'Waiting for the microphone…' : stage === 'writing' ? 'Writing it down…' : 'Listening…';
      p.time.textContent = stage === 'recording' ? '0:00' : '';
      p.done.hidden = stage !== 'recording';
      // (The button, not the field: that would raise a phone's keyboard.)
      if (held && stage !== 'recording') p.mic.focus({ preventScroll: true });
    }
    if (!stage) {
      spot = null;
      if (waiting) { const w = waiting; waiting = null; w(written); }
    }
    draw();
  }
  function draw() {
    for (const p of spots) p.mic.hidden = !(state.ready && canRecord());
  }

  async function refresh() {
    try { state = await api('/ready'); } catch (_) { /* offline: as it was */ }
    draw();
  }

  async function start(p = spots[0]) {
    // (The bar covers the button; a stage here is another field's.)
    if (stage) { if (p !== spot) { letFinish(); on.toast('Still writing down what you said before'); } return; }
    const target = p.target();
    if (!target) return;
    spot = p;
    show('asking');
    const r = rec = { spot: p, target, parts: [], n: 0, level: 0 };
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
      r.node = new AudioWorkletNode(r.ctx, 'uptelier-take', { numberOfInputs: 1, numberOfOutputs: 1 });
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
    spot.time.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    // Speech is quiet in numbers: a scale by loudness, not by size.
    const level = Math.max(0, Math.min(1, (20 * Math.log10(rec.level + 1e-5) + 55) / 40));
    spot.bar.style.setProperty('--level', level.toFixed(2));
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
    let written = false;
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
      if (text) written = r.spot.insert(r.target, text) !== false; else on.toast('Nothing was heard');
    } catch (e) {
      if (sending !== ask) return;
      on.toast(e.status ? e.message : 'What you said didn’t reach the server', true);
      if (e.status === 409) refresh();
    } finally { if (sending === ask) { sending = null; show('', written); } }
  }

  const inFront = () => new Promise((r) => {
    if (!document.hidden) { r(); return; }
    document.addEventListener('visibilitychange', function seen() { if (!document.hidden) { document.removeEventListener('visibilitychange', seen); r(); } });
  });

  // ---- the fields ----

  const join = (a, b) => a + (a && !/\s$/.test(a) ? ' ' : '') + b;
  // Text put in at the cursor, with spaces around it. -> { value, at }
  function putIn(input, text) {
    const v = input.value;
    const before = join(v.slice(0, input.selectionStart), text), after = v.slice(input.selectionEnd);
    return { value: before + (after && !/^\s/.test(after) ? ' ' : '') + after, at: before.length };
  }
  // -> false: not all of it fits
  function write(input, text) {
    const max = input.maxLength;
    let all = true;
    let put = putIn(input, text);
    if (max > 0 && put.value.length > max) {
      const fits = text.slice(0, Math.max(0, text.length - (put.value.length - max))).trimEnd();
      on.toast(`Only ${max} characters fit here`, true);
      if (!fits) return false;
      put = putIn(input, fits);
      all = false;
    }
    input.value = put.value;
    // Only where the cursor is already: an older Safari would move it here from
    // the field that is being typed in by now.
    if (document.activeElement === input) input.setSelectionRange(put.at, put.at);
    input.dispatchEvent(new Event('input', { bubbles: true })); // as if typed
    return all;
  }

  function field(input, opt = {}) {
    const row = input.parentElement;
    const label = opt.label || 'Speak instead of typing';
    const mic = el('button', 'chat-mic');
    mic.type = 'button';
    mic.title = label;
    mic.setAttribute('aria-label', label);
    mic.innerHTML = on.icon; // our own
    const bar = el('div', 'chat-rec');
    const cancel = el('button', 'chat-rec-btn chat-rec-cancel', 'Cancel');
    const done = el('button', 'chat-rec-btn chat-rec-done', 'Done');
    cancel.type = done.type = 'button';
    const dot = el('span', 'chat-rec-dot'), text = el('span', 'chat-rec-text'), time = el('span', 'chat-rec-time');
    dot.setAttribute('aria-hidden', 'true');
    text.setAttribute('role', 'status');
    bar.append(cancel, dot, text, time, done);
    bar.hidden = true;
    input.after(mic);
    row.append(bar);
    const p = {
      mic, bar, text, time, done, keeps: !!opt.keep, closed: false,
      target: () => (input.disabled || input.readOnly ? null : { hint: (opt.hint && opt.hint()) || '' }),
      insert(t, said) {
        const words = opt.name ? said.replace(/[.。]+\s*$/, '') : said;
        if (!words) { on.toast('Nothing was heard'); return false; }
        if (p.closed) { opt.keep(words); return true; }
        return write(input, words);
      },
    };
    spots.push(p);
    on.taps(row, '.chat-mic', () => start(p));
    on.taps(row, '.chat-rec-cancel', drop);
    on.taps(row, '.chat-rec-done', finish);
    draw();
    return {
      busy: () => spot === p,
      remove() { const i = spots.indexOf(p); if (i > 0) spots.splice(i, 1); },
    };
  }

  function letFinish() { if (stage === 'recording') finish(); else if (stage === 'asking') drop(); }
  function closing(dialog) {
    if (!spot || !dialog.contains(spot.mic)) return;
    if (!spot.keeps) { drop(); return; }
    spot.closed = true;
    letFinish();
  }
  async function settle(dialog) {
    if (!spot || !dialog.contains(spot.mic)) return true;
    if (stage === 'asking') { drop(); return true; } // nothing was said yet
    if (waiting) return false; // tapped twice: the first one goes on
    const written = new Promise((r) => { waiting = r; });
    finish();
    return written;
  }

  function setup(callbacks) {
    on = callbacks;
    spots.unshift({
      mic: $('chat-mic'), bar: $('chat-rec'), text: $('chat-rec-text'), time: $('chat-rec-time'), done: $('chat-rec-done'),
      target: on.target, insert: on.insert,
    });
    // The phone locked, or another app in front: it hears nothing more.
    document.addEventListener('visibilitychange', () => { if (document.hidden && stage === 'recording') finish(); });
    // (On window: before the dialog's own Escape, which would close it.)
    // Not once that is closed: the rest is for the draft, and the key for others.
    window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && stage && !spot.closed) { e.preventDefault(); e.stopPropagation(); drop(); } }, true);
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
      note.textContent = window.isSecureContext ? 'This browser can’t record.' : 'The microphone needs Uptelier’s https address: browsers allow no recording at this one.';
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

  window.UptelSpeech = {
    setup, field, refresh, settings, finish, closing, settle, join, putIn,
    start: () => start(), cancel: drop,
    leave() { if (spot === spots[0]) letFinish(); },
    saveWords: async () => { try { await post('/words', { words: $('speech-words').value }); } catch (e) { on.toast(e.message, true); } },
  };
})();
