// Asking the server for a file or about one, with an end to every wait.
//
// A plain fetch() waits for ever when the server is stuck or the phone changed
// networks, and "Loading…" stays. Here a request ends when nothing has come for
// a while: LIMITS.answer for the answer to begin, LIMITS.stall between two
// pieces of it. There is no limit on the whole, so a large file on a slow
// connection takes as long as it takes.
//
// What goes wrong becomes an Error whose message can be shown as it is:
//   status  the HTTP status, 0 when there was no (whole) answer
//   again   trying again may help
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HearthFetch = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // The server gives up on a stuck terminal after 10 s and on git after 15 s;
  // its own words are better than ours.
  const LIMITS = { answer: 30000, stall: 30000 };

  const NO_ANSWER = 'No answer from the server. The connection may be slow or gone.';
  const NO_SERVER = 'Could not connect to the server.';
  const BROKE_OFF = 'The connection broke off while this was loading.';

  // What the server says, in the words of who tapped the file. The one for
  // outside is the same whether or not there is such a file.
  const WORDS = {
    'Not found': 'This is not there. It may have been moved or deleted.',
    'Outside working directory': 'This is outside the folders this terminal shows.',
    'Invalid root': 'This folder is not one this terminal shows any more.',
    'Access denied': 'Not shown: a file of this name may hold keys or logins.',
    'Permission denied': 'The system does not let Hearthbay read this.',
    'Not a file': 'This is not a file with contents to show.',
    'Working directory not found': 'The folder of this terminal is not known. The terminal may be closed.',
    'Too large to preview': 'Too large to preview. Use Download.',
  };
  function say(status, error) {
    if (Object.hasOwn(WORDS, error || '')) return WORDS[error];
    return error || `The server could not do this (HTTP ${status}).`;
  }
  function failure(message, status, again) { return Object.assign(new Error(message), { status, again }); }
  function refusal(status, error) { return failure(say(status, error), status, status === 404 || status === 408 || status === 429 || status >= 500); }

  // -> { res, bytes(), text(), json() }, or it throws. init: as for fetch, and
  // onProgress(loaded, total): total is 0 when it is not known.
  async function open(url, { signal, onProgress, ...init } = {}) {
    const ctl = new AbortController();
    let why = null, timer = 0;
    const wait = (ms) => { clearTimeout(timer); timer = setTimeout(() => { why = failure(NO_ANSWER, 0, true); ctl.abort(); }, ms); };
    const stop = () => ctl.abort();
    const done = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', stop); };
    const wrong = (e, message) => {
      done();
      if (signal && signal.aborted) return Object.assign(new Error('closed'), { name: 'AbortError' });
      return why || (e && e.status !== undefined ? e : failure(message, 0, true));
    };
    if (signal) { if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true }); }

    let res;
    wait(LIMITS.answer);
    try { res = await fetch(url, { ...init, signal: ctl.signal }); } catch (e) { throw wrong(e, NO_SERVER); }

    async function bytes() {
      try {
        wait(LIMITS.stall);
        // The length is of what is sent, which may be packed.
        const total = res.headers.get('content-encoding') ? 0 : Number(res.headers.get('content-length')) || 0;
        if (!res.body) return new Uint8Array(await res.arrayBuffer());
        const reader = res.body.getReader();
        let all = new Uint8Array(total || 65536), n = 0;
        for (;;) {
          const { done: end, value } = await reader.read();
          if (end) break;
          wait(LIMITS.stall);
          if (n + value.length > all.length) { const more = new Uint8Array(Math.max(all.length * 2, n + value.length)); more.set(all.subarray(0, n)); all = more; }
          all.set(value, n);
          n += value.length;
          if (onProgress) onProgress(n, total);
        }
        if (n < total) throw failure(BROKE_OFF, 0, true);
        return n === all.length ? all : all.slice(0, n);
      } catch (e) { throw wrong(e, BROKE_OFF); } finally { done(); }
    }
    const text = async () => new TextDecoder().decode(await bytes());
    const json = async () => {
      const t = await text();
      try { return JSON.parse(t); } catch (_) { throw failure('The server gave an answer that can\'t be read.', res.status, true); }
    };
    if (!res.ok) {
      let error = '';
      onProgress = null;
      if (init.method === 'HEAD') done();
      else { try { error = String((await json()).error || ''); } catch (e) { if (e.name === 'AbortError') throw e; } }
      throw refusal(res.status, error);
    }
    if (init.method === 'HEAD') done(); else wait(LIMITS.stall);
    return { res, bytes, text, json };
  }

  const getBytes = async (url, opts) => (await open(url, opts)).bytes();
  const getJson = async (url, opts) => (await open(url, opts)).json();
  const postJson = (url, body, opts) => getJson(url, { ...opts, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  // The same end for what is not a fetch: loading a part of the app.
  function within(promise, ms = LIMITS.answer * 2) {
    let timer = 0;
    return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(failure(NO_ANSWER, 0, true)), ms); })]).finally(() => clearTimeout(timer));
  }

  // "3.2 of 14 MB"
  function amount(n, total) {
    const mb = (x) => (x / 1048576).toFixed(x < 10485760 ? 1 : 0);
    return total ? `${mb(n)} of ${mb(total)} MB` : `${mb(n)} MB`;
  }

  return { LIMITS, open, getBytes, getJson, postJson, within, amount, say };
});
