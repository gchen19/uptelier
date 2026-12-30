#!/usr/bin/env node
// A scripted stand-in for a CLI that signs in through a browser, for the tests
// of the sign-in card and of the relay (lib/signin-relay.js). No account, no
// network: the page it names is on signin.fakecli.test, which does not exist.
//
//   node e2e/fake-signin.js [loopback|code|device] [options]
//
//   loopback  (default) prints a URL whose redirect_uri is a port it listens
//             on, as `aws login` does, and waits for the browser to come back
//   code      prints a URL and asks for the code its page would show, as
//             `aws login --remote` does
//   device    prints a code and a page to type it on, as `gh auth login --web`
//
// What is printed
//   --tool=aws|wrangler|codex  the real tool's host, path and callback
//   --state=S          this state instead of a random one; --no-state: none
//   --wrap[=N]         the program breaks the URL itself, every N columns (or at
//                      the screen's width); --indent=N: with N spaces before
//   --repeat=N         N sign-ins in a row, each with its own state; the last one
//                      counts
//   --quiet            nothing under the URL
//   --code=C           (device) this code instead of FAKE-1234
// Where it listens
//   --port=P           (default: any free one)
//   --bind=ADDR        127.0.0.1 (default), 0.0.0.0, ::1, ::, 127.0.0.2, ...
//   --redirect-host=H  the host in redirect_uri (default: 127.0.0.1)
//   --path=/x/y        its path (default: /oauth/callback)
//   --no-listen        prints the URL only: nothing or somebody else listens
//   --child            a child process listens, not this one
//   --reuse-port       lets others share the port (SO_REUSEPORT)
// How it answers the browser: 200 and a short page, then it says "Successfully
// logged in" and exits; or
//   --wrong-state=end     a wrong state ends the login, as with AWS CLI 2.36
//                         (default); --wrong-state=ignore: 400, and it waits on
//   --status=N         this status
//   --redirect[=URL]   302 to URL (default: its own /after, which counts as a hit)
//   --slow[=MS]        its answer drips, a byte every MS (default 200), no end
//   --silent           takes the request and never answers
//   --big[=MB]         MB of answer (default 50)
//   --gzip             says its body is gzip, which it isn't
//   --hold             goes on listening and waiting afterwards
// What it got is never printed as it is, only as the start of its SHA-256:
//   GOT GET /oauth/callback state=ok code=1a2b3c4d5e6f headers=host,accept
//   --log=FILE         the same as a line of JSON per request, with "sent": how
//                      many bytes of the answer went out before the connection
//                      ended. The first line is { port, pid, state } (the state
//                      as it is: it is on the screen anyway)
//
// Exits 0 after a sign-in, 255 after a failed one, as aws does.

const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const { fork } = require('child_process');

const opts = {}, words = [];
for (const a of process.argv.slice(2)) {
  const m = /^--([a-z-]+)(?:=(.*))?$/s.exec(a);
  if (m) opts[m[1]] = m[2] === undefined ? true : m[2]; else words.push(a);
}
const style = words[0] || 'loopback';
const num = (k, d) => (opts[k] === undefined || opts[k] === true ? d : Number(opts[k]));
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 12);
const TOOL = {
  aws: { page: 'https://us-east-1.signin.aws.amazon.com/v1/authorize', client: 'arn:aws:signin:::devtools/same-device', path: '/oauth/callback' },
  wrangler: { page: 'https://dash.cloudflare.com/oauth2/auth', client: '54d11594-84e4-41aa-b438-e81b8fa78ee7', path: '/oauth/callback', host: 'localhost', port: 8976 },
  codex: { page: 'https://auth.openai.com/oauth/authorize', client: 'app_EMoamEEZ73f0CkXaXp7hrann', path: '/auth/callback', host: 'localhost', port: 1455 },
}[opts.tool] || { page: 'https://signin.fakecli.test/authorize', client: 'fake-cli', path: '/oauth/callback' };
const host = opts['redirect-host'] || TOOL.host || '127.0.0.1';
const where = opts.path || TOOL.path;
const newState = () => (opts.state !== undefined ? String(opts.state) : crypto.randomUUID());
let state = newState();
const log = (o) => { if (opts.log) fs.appendFileSync(opts.log, `${JSON.stringify(o)}\n`); };

function signinUrl(redirect) {
  const q = new URLSearchParams({ response_type: 'code', client_id: TOOL.client });
  if (!opts['no-state']) q.set('state', state);
  q.set('code_challenge_method', 'SHA-256');
  q.set('scope', 'openid');
  q.set('redirect_uri', redirect);
  q.set('code_challenge', crypto.randomBytes(32).toString('base64url'));
  return `${TOOL.page}?${q}`;
}
function printUrl(url) {
  if (!opts.wrap) return console.log(url);
  const pad = ' '.repeat(num('indent', 0)), n = num('wrap', process.stdout.columns || 80) - pad.length;
  for (let i = 0; i < url.length; i += n) console.log(pad + url.slice(i, i + n));
}
function finish(ok) {
  if (opts.hold) return;
  console.log(ok ? '\nSuccessfully logged in' : `\nfake: [ERROR]: State parameter does not match`);
  if (process.send) process.send({ end: ok ? 0 : 255 });
  setTimeout(() => process.exit(ok ? 0 : 255), 50);
}

function serve(port) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const right = opts['no-state'] || u.searchParams.get('state') === state;
    const got = {
      method: req.method, path: u.pathname, state: right ? 'ok' : 'wrong', code: hash(u.searchParams.get('code') || u.searchParams.get('error') || ''),
      host: req.headers.host, headers: Object.keys(req.headers), sent: 0,
    };
    console.log(`GOT ${got.method} ${got.path} state=${got.state} code=${got.code} headers=${got.headers.join()}`);
    let drip = null, over = false;
    const ended = () => { if (over) return; over = true; clearInterval(drip); got.sent = req.socket.bytesWritten; log(got); };
    req.socket.on('close', ended);
    res.on('finish', ended);
    res.on('error', () => {});
    if (u.pathname !== where) { res.writeHead(404); return res.end(); }
    if (!right) {
      res.writeHead(400);
      res.end('wrong state');
      if (opts['wrong-state'] !== 'ignore') finish(false);
      return;
    }
    if (opts.silent) return;
    const head = { 'Content-Type': 'text/html', 'Set-Cookie': 'fake=1', ...(opts.gzip ? { 'Content-Encoding': 'gzip' } : {}) };
    if (opts.redirect) { res.writeHead(302, { ...head, Location: opts.redirect === true ? '/after' : opts.redirect }); res.end(); } else if (opts.slow) {
      req.socket.write('HTTP/1.1 200 OK\r\nX-Slow: ');
      drip = setInterval(() => req.socket.write('x'), num('slow', 200));
      return;
    } else if (opts.big) {
      res.writeHead(200, head);
      let left = num('big', 50) * 16; // of 64 KB
      const more = () => { while (left-- > 0) if (!res.write(Buffer.alloc(65536, 120))) return res.once('drain', more); res.end(); };
      more();
    } else { res.writeHead(num('status', 200), head); res.end('<p>FAKE PAGE: you can close this window.'); }
    res.on('close', () => finish(num('status', 200) < 400));
  });
  server.on('error', (e) => { console.log(`fake: [ERROR]: ${e.code}`); process.exit(1); });
  const at = { port, host: opts.bind || '127.0.0.1', ...(opts['reuse-port'] ? { reusePort: true } : {}) };
  server.listen(at, () => {
    if (process.send) process.send({ port: server.address().port }); else announce(server.address().port);
  });
}

function announce(port) {
  const redirect = `http://${host}:${port}${where}`;
  console.log('Attempting to open your default browser. If the browser does not open, open the following URL.\n');
  for (let i = num('repeat', 1); i > 0; i--) {
    if (i < num('repeat', 1)) state = newState();
    printUrl(signinUrl(redirect));
    if (i > 1) console.log('');
  }
  if (!opts.quiet) console.log('\nWaiting for the browser...');
  log({ port, pid: process.pid, state });
}

function ask(done) {
  let line = '';
  process.stdin.on('data', (d) => {
    line += d;
    if (!/[\r\n]/.test(line)) return;
    console.log(`GOT code=${hash(line.trim())}`);
    log({ code: hash(line.trim()) });
    done();
  });
}

const port = num('port', TOOL.port || 0);
if (style === 'code') {
  console.log('Browser will not be automatically opened.\nPlease visit the following URL:\n');
  printUrl(signinUrl('https://signin.fakecli.test/confirmation'));
  process.stdout.write('\nEnter the authorization code displayed in your browser: ');
  ask(() => finish(true));
} else if (style === 'device') {
  console.log('! First copy your one-time code: ' + (opts.code || 'FAKE-1234'));
  process.stdout.write('Press Enter to open github.com in your browser... ');
  ask(() => { console.log('\n- Waiting for the approval'); if (!opts.hold) setTimeout(() => finish(true), num('slow', 1000)); });
} else if (opts['no-listen']) { announce(port || 1); setInterval(() => {}, 1e6); } else if (opts.child && !process.send) {
  // The child has to know the state, and the parent the port.
  const kid = fork(__filename, [...process.argv.slice(2).filter((a) => !a.startsWith('--state')), `--state=${state}`], { stdio: 'inherit' });
  kid.on('message', (m) => { if (m.port) announce(m.port); else process.exit(m.end); });
  process.on('exit', () => kid.kill());
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => process.exit(1));
} else serve(port);
