'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { LIMITS, getBytes, getJson, within, amount, say } = require('../public/file-fetch.js');

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function serve(t, handler) {
  const srv = http.createServer(handler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const old = { ...LIMITS };
  Object.assign(LIMITS, { answer: 250, stall: 250 });
  t.after(() => { Object.assign(LIMITS, old); srv.closeAllConnections(); srv.close(); });
  return `http://127.0.0.1:${srv.address().port}/`;
}
const fails = async (p) => { try { await p; } catch (e) { return [e.status, !!e.again, e.message]; } return 'no error'; };

test('a server that never answers, stops half way or hangs up: each ends in words', async (t) => {
  const url = await serve(t, (req, res) => {
    if (req.url === '/half') { res.writeHead(200, { 'content-length': 100 }); res.write('half'); }
    if (req.url === '/open') { res.writeHead(200); res.write('no length'); }
    if (req.url === '/cut') { res.writeHead(200, { 'content-length': 100 }); res.write('half'); setTimeout(() => res.destroy(), 30); }
    if (req.url === '/drop') res.destroy();
    if (req.url === '/errhalf') { res.writeHead(500); res.write('{"err'); }
  });
  for (const [p, want] of [['', /No answer/], ['half', /No answer/], ['open', /No answer/], ['cut', /broke off/], ['drop', /Could not connect/]]) {
    const at = Date.now(), [status, again, message] = await fails(getBytes(url + p));
    assert.deepStrictEqual([status, again], [0, true], p);
    assert.match(message, want, p);
    assert.ok(Date.now() - at < 2000, `${p}: ${Date.now() - at} ms`);
  }
  assert.deepStrictEqual(await fails(getBytes(`${url}errhalf`)), [500, true, 'The server could not do this (HTTP 500).']);
});

test('a slow download that keeps coming is not cut off', async (t) => {
  const url = await serve(t, async (req, res) => {
    res.writeHead(200, req.url === '/len' ? { 'content-length': 100000 } : {});
    for (let n = 0; n < 10; n++) { res.write(Buffer.alloc(10000, n)); await pause(80); } // 800 ms, more than either limit
    res.end();
  });
  for (const [p, total] of [['len', 100000], ['', 0]]) {
    const seen = [];
    const b = await getBytes(url + p, { onProgress: (n, of) => seen.push([n, of]) });
    assert.deepStrictEqual([b.length, b[0], b[99999]], [100000, 0, 9]);
    assert.deepStrictEqual(seen.at(-1), [100000, total]);
  }
});

test('refusals: plain words, and whether to try again', async (t) => {
  const url = await serve(t, (req, res) => { const [s, e] = JSON.parse(decodeURIComponent(req.url.slice(1))); res.writeHead(s); res.end(e === null ? '<html>' : JSON.stringify({ error: e })); });
  const at = (s, e) => fails(getJson(url + encodeURIComponent(JSON.stringify([s, e]))));
  assert.deepStrictEqual(await at(404, 'Not found'), [404, true, say(404, 'Not found')]);
  assert.deepStrictEqual(await at(403, 'Outside working directory'), [403, false, 'This is outside the folders this terminal shows.']);
  assert.deepStrictEqual((await at(403, 'Access denied')).slice(0, 2), [403, false]);
  assert.deepStrictEqual((await at(413, 'Too large to preview')).slice(0, 2), [413, false]);
  assert.deepStrictEqual(await at(504, 'The terminals do not answer'), [504, true, 'The terminals do not answer']);
  assert.deepStrictEqual(await at(502, null), [502, true, 'The server could not do this (HTTP 502).']);
  assert.strictEqual(say(400, 'constructor'), 'constructor');
});

test('closing the view ends the request, and nothing is reported', async (t) => {
  let gone = 0;
  const url = await serve(t, (req) => { req.on('close', () => gone++); });
  const c = new AbortController(), p = getBytes(url, { signal: c.signal });
  setTimeout(() => c.abort(), 30);
  await assert.rejects(p, { name: 'AbortError' });
  await assert.rejects(getBytes(url, { signal: c.signal }), { name: 'AbortError' });
  await pause(50);
  assert.strictEqual(gone, 1);
});

test('within, amount', async () => {
  await assert.rejects(within(new Promise(() => {}), 20), { again: true });
  assert.strictEqual(await within(Promise.resolve(3), 20), 3);
  assert.deepStrictEqual([amount(3.2 * 1048576, 14 * 1048576), amount(1048576, 0)], ['3.2 of 14 MB', '1.0 MB']);
});
