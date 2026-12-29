'use strict';
// The HTML preview's origin rule (#144): only GET/HEAD of /preview/<token>/
// may carry Origin: null; everything else (API, terminal) still refuses it.
const test = require('node:test');
const assert = require('node:assert');
const ng = require('./netguard');

test('netguard: Origin null only for preview GETs', () => {
  const allowed = ng.buildAllowedHosts('example.ts.net');
  const opts = { nullOriginPath: /^\/preview\/[A-Za-z0-9_-]{32}\// };
  const tok = 'a'.repeat(32);
  const req = (method, url) => ({ method, url, headers: { host: 'example.ts.net', origin: 'null' } });
  assert.ok(ng.requestAllowed(req('GET', `/preview/${tok}/index.html`), allowed, '', opts).ok);
  assert.ok(ng.requestAllowed(req('HEAD', `/preview/${tok}/app.js?v=1`), allowed, '', opts).ok);
  assert.ok(!ng.requestAllowed(req('POST', `/preview/${tok}/x`), allowed, '', opts).ok);
  assert.ok(!ng.requestAllowed(req('GET', '/api/windows'), allowed, '', opts).ok);
  assert.ok(!ng.requestAllowed(req('GET', '/preview/short/x'), allowed, '', opts).ok);
  assert.ok(!ng.requestAllowed(req('GET', `/preview/${tok}/x`), allowed, '').ok, 'no option: refused');
});

// ---- what a previewed page may see and reach (lib/preview.js) ----------------
const path = require('path');
const preview = require('./preview');
const P = (s) => path.resolve(path.sep, ...s.split('/').filter(Boolean));
const HOME = P('/home/u');
const scope = (page, root, repos = []) => {
  const git = new Set(repos.map((r) => path.join(P(r), '.git')));
  const s = preview.scopeFor(P(page), P(root), HOME, (f) => git.has(f));
  return [s.root, s.flat];
};

test('preview scope: the repository, else the page\'s folder, never the home folder', () => {
  assert.deepStrictEqual(scope('/home/u/proj/docs/a.html', '/home/u/proj', ['/home/u/proj']), [P('/home/u/proj'), false]);
  assert.deepStrictEqual(scope('/home/u/proj/docs/a.html', '/home/u', ['/home/u/proj']), [P('/home/u/proj'), false]);
  assert.deepStrictEqual(scope('/home/u/proj/docs/x/a.html', '/home/u/proj/docs', ['/home/u/proj']), [P('/home/u/proj/docs'), false], 'not above the window\'s root');
  assert.deepStrictEqual(scope('/home/u/dl/report.html', '/home/u'), [P('/home/u/dl'), false]);
  assert.deepStrictEqual(scope('/home/u/dl/report.html', '/home/u', ['/home/u']), [P('/home/u/dl'), false], 'dotfiles kept in git');
  assert.deepStrictEqual(scope('/home/u/report.html', '/home/u', ['/home/u']), [HOME, true]);
  assert.deepStrictEqual(scope('/home/x.html', '/home'), [P('/home'), true]);
  assert.deepStrictEqual(scope('/srv/www/a.html', '/srv'), [P('/srv/www'), false]);
  assert.deepStrictEqual(scope('/home/u/proj/.storybook/out/a.html', '/home/u/proj', ['/home/u/proj']), [P('/home/u/proj/.storybook/out'), false]);
});

test('preview: dotfiles, and anything but page assets in a home folder, are not served', () => {
  const repo = { root: P('/home/u/proj'), flat: false, pages: new Set([P('/home/u/proj/.draft.html')]) };
  const home = { root: HOME, flat: true, pages: new Set() };
  const ok = (s, p) => preview.mayServe(s, P(p));
  for (const p of ['/home/u/proj/a/data.json', '/home/u/proj/style.css', '/home/u/proj/.draft.html']) assert.ok(ok(repo, p), p);
  for (const p of ['/home/u/proj/.config/x.json', '/home/u/proj/a/.secret', '/home/u/other/x.css', '/home/u/proj-2/x.css']) assert.ok(!ok(repo, p), p);
  for (const p of ['/home/u/style.css', '/home/u/pic.PNG']) assert.ok(ok(home, p), p);
  for (const p of ['/home/u/passwords.txt', '/home/u/key.json', '/home/u/dl/x.css', '/home/u/.bashrc']) assert.ok(!ok(home, p), p);
});

test('preview CSP: its own address and the library CDNs, unless the network is allowed', () => {
  const c = preview.csp({ host: 'box.example.ts.net:8443' });
  assert.match(c, /^sandbox (?!.*allow-same-origin)/);
  assert.match(c, /default-src 'self' http:\/\/box\.example\.ts\.net:8443 https:\/\/box\.example\.ts\.net:8443 data: blob:/);
  assert.ok(!/default-src[^;]*cdn/.test(c), 'a CDN is for code, not for fetch()');
  assert.ok(!preview.csp({ host: 'x; script-src *' }).includes('script-src *'));
  assert.ok(!preview.csp({ host: 'x' }, { network: true }).includes('default-src'));
});

test('preview: its files are no scripts for the dashboard', () => {
  const as = (site, dest) => preview.asOurScript({ 'sec-fetch-site': site, 'sec-fetch-dest': dest });
  for (const d of ['script', 'worker', 'sharedworker', 'serviceworker']) assert.ok(as('same-origin', d) && !as('cross-site', d), d);
  assert.ok(!as('same-origin', 'iframe') && !as(undefined, undefined));
});

test('preview: no new windows, only named connections, and a tab gets a frame around it', () => {
  assert.doesNotMatch(preview.csp({ host: 'x' }), /allow-popups/);
  assert.match(preview.csp({ host: 'x' }, { network: true }), /allow-popups/);
  assert.match(preview.connections(), /^\(response-origin "https:\/\/cdn\.jsdelivr\.net"( "https:\/\/[a-z0-9.-]+")+\)$/);
  assert.strictEqual(preview.connections({ network: true }), null);
  const url = `/preview/${'a'.repeat(32)}/x.html`;
  assert.strictEqual(preview.inFrame({ 'sec-fetch-dest': 'document' }, url), `/preview-tab.html#${url}`);
  for (const dest of ['iframe', 'script', undefined]) assert.strictEqual(preview.inFrame({ 'sec-fetch-dest': dest }, url), null);
  assert.strictEqual(preview.inFrame({ 'sec-fetch-dest': 'document' }, url, { network: true }), null);
  const nav = (dest) => preview.inFrame({ 'sec-fetch-dest': dest, 'sec-fetch-mode': 'navigate' }, url);
  for (const dest of ['document', 'empty', undefined]) assert.strictEqual(nav(dest), `/preview-tab.html#${url}`);
  assert.strictEqual(nav('iframe'), null);
  assert.strictEqual(preview.inFrame({ 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' }, url), null); // its fetch()
});

test('the service worker leaves a previewed page to the browser', () => {
  const on = {};
  const self = { addEventListener: (t, f) => { on[t] = f; }, skipWaiting() {}, clients: {}, registration: {} };
  const code = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  let asked;
  require('vm').runInNewContext(code, { self, URL, caches: { match() {} }, fetch: async (...a) => { asked = a; return 'page'; } });
  const taken = (url, mode) => { let r = false; on.fetch({ request: { url: `https://h.example${url}`, mode }, respondWith() { r = true; } }); return r; };
  assert.strictEqual(taken('/preview/' + 'a'.repeat(32) + '/x.html', 'navigate'), false);
  assert.strictEqual(taken('/?s=a&i=1', 'navigate'), true);
  assert.strictEqual(asked[1] && asked[1].cache, 'no-cache', 'the app is never an old copy from the cache');
  assert.strictEqual(taken('/preview-tab.html', 'navigate'), true);
  assert.strictEqual(taken('/style.css', 'no-cors'), false);
});
