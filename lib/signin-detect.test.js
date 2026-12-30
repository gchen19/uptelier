'use strict';
// public/signin-detect.js: which sign-in a terminal waits for, and whether an
// address that was pasted belongs to it (#197, #198).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { parseSignin, findSignin, findSignins, isOver, matchCallback, TOOLS } = require('../public/signin-detect.js');

const real = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', 'signin', `${n}.txt`), 'utf8').split('\n');
const STATE = '5aea0000-dd3b-494b-9adb-000000000000';
const url = (redirect, { state = STATE, page = 'https://signin.example.dev/authorize', more = '' } = {}) => `${page}?response_type=code&client_id=cli-1${state === null ? '' : `&state=${encodeURIComponent(state)}`}&redirect_uri=${encodeURIComponent(redirect)}${more}`;
const LOOP = url('http://127.0.0.1:34855/oauth/callback');
const why = (signin, pasted) => { const r = matchCallback(signin, pasted); return r.ok ? 'ok' : r.why; };

// What something costs, in ms: const ms = cost(); ...; ms(). The clock also
// counts what a busy computer does meanwhile, the processor time also node's
// other threads. It is never more than either.
const cost = () => {
  const t = performance.now(), c = process.cpuUsage().user;
  return () => Math.min(performance.now() - t, (process.cpuUsage().user - c) / 1000);
};

// --- one URL -----------------------------------------------------------------

test('the three kinds, by what the URL says', () => {
  const s = parseSignin(LOOP);
  assert.deepStrictEqual(s, { url: LOOP, host: 'signin.example.dev', shownHost: 'signin.example.dev', kind: 'loopback', state: STATE, callback: { host: '127.0.0.1', port: 34855, path: '/oauth/callback' }, tool: null });
  assert.deepStrictEqual(parseSignin(url('http://localhost:8085/')).callback, { host: 'localhost', port: 8085, path: '/' });
  assert.deepStrictEqual(parseSignin(url('http://[::1]:8085')).callback, { host: '::1', port: 8085, path: '/' });
  assert.deepStrictEqual(parseSignin(url('http://127.1.2.3:8085/a')).callback, { host: '127.1.2.3', port: 8085, path: '/a' });
  assert.strictEqual(parseSignin(url('https://signin.example.dev/confirm')).kind, 'code');
  assert.strictEqual(parseSignin(url('urn:ietf:wg:oauth:2.0:oob')).kind, 'code');
  assert.strictEqual(parseSignin('https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH').kind, 'device');
  assert.strictEqual(parseSignin('https://my.awsapps.com/start/#/device?user_code=ABCD-EFGH').kind, 'device');
  assert.strictEqual(parseSignin('https://github.com/login/device').kind, 'device');
});

test('what is no sign-in, or not one to open', () => {
  for (const u of [
    null, 1, '', 'x', 'https://example.dev/', 'https://github.com/a/b', 'ftp://x/?redirect_uri=http://127.0.0.1:1/',
    LOOP.replace('https:', 'http:'), 'http://localhost:9/authorize?response_type=code&client_id=a&redirect_uri=http%3A%2F%2F127.0.0.1%3A1%2F',
    LOOP.replace('https://', 'https://signin.aws.amazon.com@'), LOOP.replace('https://', 'https://a:b@'), LOOP.replace('https://', 'https://@'),
    `${LOOP}&redirect_uri=http%3A%2F%2F127.0.0.1%3A1%2F`, `${LOOP}&state=2`, `${LOOP}&st%61te=2`,
    `${LOOP}\u202e`, `${LOOP}\u200b`, `${LOOP}\n`, LOOP.replace('/auth', '\\auth'), `${LOOP}&x=${'a'.repeat(9000)}`,
    url('https://127.0.0.1:34855/cb'), url('http://127.0.0.1/cb'), url('http://127.0.0.1:80/cb'), url('http://a@127.0.0.1:34855/cb'), url('http://127.0.0.1:34855/cb#x'), url('http://127.0.0.1:99999/cb'),
  ]) assert.strictEqual(parseSignin(u), null, String(u).slice(0, 200));
});

test('a redirect elsewhere has no callback, however it is spelled', () => {
  for (const r of ['http://10.0.0.1:80/', 'http://127.0.0.1.evil.dev:80/', 'http://localhost.evil.dev:1/', 'http://127.0.0.1@evil.dev:1/', 'http://0.0.0.0:1/', 'http://[::]:1/', 'http://[::ffff:127.0.0.1]:1/', 'http://localtest.me:1/', 'http://169.254.169.254:1/', 'http://128.0.0.1:1/', 'gopher://127.0.0.1:1/']) {
    const s = parseSignin(url(r));
    assert.ok(!s || (s.callback === null && s.kind !== 'loopback'), r);
  }
  // Other ways to write the same number are the same number, which is what is used.
  assert.strictEqual(parseSignin(url('http://2130706433:5000/')).callback.host, '127.0.0.1');
});

test('the host shown is the one that is opened', () => {
  assert.strictEqual(parseSignin(LOOP.replace('signin.example.dev', 'аws.amazon.com')).shownHost, new URL('https://аws.amazon.com').hostname);
  assert.match(parseSignin(LOOP.replace('signin.example.dev', 'аws.amazon.com')).shownHost, /^xn--/);
  assert.strictEqual(parseSignin(LOOP.replace('signin.example.dev', 'signin.example.dev:8443')).shownHost, 'signin.example.dev:8443');
  assert.strictEqual(parseSignin(LOOP.replace('signin.example.dev', 'GitHub.com')).host, 'github.com');
});

test('a tool is known by its whole host', () => {
  const at = (h, p = '/v1/authorize') => parseSignin(url('http://127.0.0.1:5000/', { page: `https://${h}${p}` })).tool;
  assert.strictEqual(at('us-east-1.signin.aws.amazon.com'), 'aws');
  assert.strictEqual(at('us-east-1.signin.aws.amazon.com.evil.dev'), null);
  assert.strictEqual(at('evil-signin.aws.amazon.com'), null);
  assert.strictEqual(at('oidc.eu-west-1.amazonaws.com', '/authorize'), 'aws-sso');
  assert.strictEqual(at('auth.openai.com', '/oauth/authorize'), 'codex');
  assert.strictEqual(parseSignin('https://claude.ai/oauth/authorize?opaque').kind, 'code');
  assert.strictEqual(parseSignin('https://claude.ai/chat'), null);
});

test('the table is data, and its commands are plain words', () => {
  for (const t of TOOLS) {
    for (const v of Object.values(t)) assert.ok(v === null || typeof v === 'string' || v instanceof RegExp, t.id);
    if (t.remote) assert.match(t.remote, /^[a-z][a-z0-9 -]+$/);
    if (t.devicePage) assert.ok(parseSignin(t.devicePage), t.devicePage);
    for (const re of [t.host, t.command, t.path]) if (re) assert.ok(/^\^(?:[^|]*|\(\?:.*\)[^|]*|[^|]*\|\^[^|]*)$/.test(re.source.replace(/\(\?:[^()]*\)\??/g, 'x')), `${t.id}: ${re}`);
  }
});

// --- the pasted address --------------------------------------------------------

test('the address a phone ended on', () => {
  const s = parseSignin(LOOP);
  const good = `http://127.0.0.1:34855/oauth/callback?code=c0de&state=${STATE}`;
  assert.deepStrictEqual(matchCallback(s, good), { ok: true, target: { host: '127.0.0.1', port: 34855, pathAndQuery: `/oauth/callback?code=c0de&state=${STATE}` } });
  assert.strictEqual(why(s, `  ${good}\n`), 'ok');
  assert.strictEqual(why(s, good.replace('http://', '')), 'ok', 'copied without its http://');
  assert.strictEqual(why(s, `${good}&iss=x&code2=1`), 'ok');
  assert.strictEqual(why(s, good.replace('code=c0de', 'error=access_denied&error_description=no')), 'ok');
  const six = parseSignin(url('http://[::1]:5000/cb'));
  assert.strictEqual(matchCallback(six, `http://[::1]:5000/cb?code=1&state=${STATE}`).target.host, '::1');
});

test('anything else is refused, and says why', () => {
  const s = parseSignin(LOOP);
  const q = `code=c0de&state=${STATE}`;
  const base = 'http://127.0.0.1:34855/oauth/callback';
  const cases = {
    'not-a-url': [null, {}, '', ' ', 'c0de', 'hello there', 'javascript:alert(1)', 'http:', 'http:///x', 'http://', 'http:127.0.0.1:34855/oauth/callback', `https://127.0.0.1:34855/oauth/callback?${q}`, `file:///oauth/callback?${q}`, 'http://[::1/x', '127.0.0.1:999999/x'],
    'not-loopback': [LOOP, `http://10.0.0.1:34855/oauth/callback?${q}`, `http://127.0.0.1.evil.dev:34855/oauth/callback?${q}`, `http://0.0.0.0:34855/oauth/callback?${q}`, `http://[::ffff:127.0.0.1]:34855/oauth/callback?${q}`],
    'other-port': [`http://127.0.0.1:34856/oauth/callback?${q}`, `http://127.0.0.1/oauth/callback?${q}`, `http://localhost:34855/oauth/callback?${q}`, `http://127.0.0.2:34855/oauth/callback?${q}`],
    'other-path': [`http://127.0.0.1:34855/?${q}`, `${base}/?${q}`, `${base}/../admin?${q}`, `${base}%2f?${q}`, `http://127.0.0.1:34855//oauth/callback?${q}`],
    'no-state': [`${base}?code=c0de`, `${base}?code=c0de&state=`, base],
    'other-state': [`${base}?code=c0de&state=nope`, `${base}?code=c0de&state=${STATE.toUpperCase()}`, `${base}?code=c0de&state=${STATE}%00`, `${base}?code=c0de&state=${STATE.slice(0, -1)}`],
    'no-code': [`${base}?state=${STATE}`, `${base}?code=&state=${STATE}`],
    'too-long': [`${base}?${q}&x=${'a'.repeat(9000)}`, 'a'.repeat(9000)],
    'bad-chars': [`${base}?${q} x`, `${base}?${q}\r\nHost: evil`, `${base}?${q}\n\nGET /`, `${base}?${q}\t`.replace('code', '\tcode'), `${base}?${q}#frag`, `http://127.0.0.1:34855\\oauth/callback?${q}`, `http://evil@127.0.0.1:34855/oauth/callback?${q}`, `http://@127.0.0.1:34855/oauth/callback?${q}`, `${base}?${q}&x=é`, `${base}?${q}&x=\u202e`, `${base}?${q}\0`],
    duplicate: [`${base}?${q}&state=${STATE}`, `${base}?${q}&state=x`, `${base}?${q}&st%61te=x`, `${base}?${q}&code=2`, `${base}?${q}&error=a&error=b`, `${base}?${q};state=x`],
  };
  for (const [reason, list] of Object.entries(cases)) for (const p of list) assert.strictEqual(why(s, p), reason, String(p).slice(0, 160));
});

test('a sign-in without a state that can be compared is not passed on', () => {
  for (const state of [null, '', 'a\u0001', '\ufffd', 'x'.repeat(2049)]) {
    const s = parseSignin(url('http://127.0.0.1:5000/', { state }));
    assert.strictEqual(s.state, null);
    assert.strictEqual(why(s, `http://127.0.0.1:5000/?code=1&state=${encodeURIComponent(state || '')}`), 'no-state');
  }
  // Two different bad bytes read as the same "\ufffd".
  const s = parseSignin(url('http://127.0.0.1:5000/').replace(STATE, '%FF'));
  assert.strictEqual(why(s, 'http://127.0.0.1:5000/?code=1&state=%FE'), 'no-state');
  assert.strictEqual(why(parseSignin(url('https://signin.example.dev/x')), 'http://127.0.0.1:5000/?code=1&state=1'), 'not-loopback');
  assert.strictEqual(why(null, `http://127.0.0.1:5000/?code=1&state=${STATE}`), 'not-loopback');
});

test('state goes through however it is escaped', () => {
  const state = 'a+b/c==&d e';
  const s = parseSignin(url('http://127.0.0.1:5000/', { state }));
  assert.strictEqual(why(s, `http://127.0.0.1:5000/?code=1&state=${encodeURIComponent(state)}`), 'ok');
  assert.strictEqual(why(s, `http://127.0.0.1:5000/?code=1&state=${encodeURIComponent(state).replace('%20', '+')}`), 'ok');
});

// --- screens -------------------------------------------------------------------

test('real output: aws login, aws login --remote, gh, Claude', () => {
  const aws = findSignin(real('aws-login'), 45);
  assert.strictEqual(aws.signin.shownHost, 'us-east-1.signin.aws.amazon.com');
  assert.deepStrictEqual(aws.signin.callback, { host: '127.0.0.1', port: 43210, path: '/oauth/callback' });
  assert.deepStrictEqual([aws.signin.kind, aws.tool, aws.hint, aws.deviceCode, aws.wantsCode], ['loopback', 'aws', 'aws login --remote', null, false]);
  assert.ok(aws.signin.url.endsWith('&code_challenge=MADE-UP_challenge_0123456789abcdefghijklmno'));
  const remote = findSignin(real('aws-login-remote'), 45);
  assert.deepStrictEqual([remote.signin.kind, remote.tool, remote.hint, remote.wantsCode], ['code', 'aws', null, true]);
  const gh = findSignin(real('gh-auth-login'), 80);
  assert.deepStrictEqual([gh.signin.url, gh.signin.kind, gh.deviceCode, gh.tool, gh.wantsCode], ['https://github.com/login/device', 'device', 'AB12-CD34', 'gh', false]);
  const claude = findSignin(real('claude'), 45);
  assert.deepStrictEqual([claude.signin.kind, claude.signin.shownHost, claude.tool, claude.wantsCode], ['code', 'claude.ai', 'claude', true]);
  assert.strictEqual(claude.signin.url, 'https://claude.ai/oauth/authorize?made-up-query_0123456789abcdefghijklmnopqrstu');
});

test('device codes with their page', () => {
  const az = findSignin(['$ az login --use-device-code', 'To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code ABCD12345 to authenticate.'], 200);
  assert.deepStrictEqual([az.deviceCode, az.signin.host], ['ABCD12345', 'microsoft.com']);
  const sso = findSignin(['If the browser does not open, open the following URL:', '', 'https://device.sso.us-east-1.amazonaws.com/', '', 'Then enter the code:', '', 'WXYZ-ABCD', '', 'Alternatively, you may visit the following URL which will autofill the code upon loading:', 'https://device.sso.us-east-1.amazonaws.com/?user_code=WXYZ-ABCD'], 120);
  assert.deepStrictEqual([sso.deviceCode, sso.tool], ['WXYZ-ABCD', 'aws-sso']);
  assert.strictEqual(findSignin(['See https://github.com/login/device'], 80), null, 'a page without a code');
});

test('no card for one that is over', () => {
  const lines = real('aws-login').slice(0, -1);
  for (const after of [
    ['bash-5.2$ '], ['Successfully logged in', '...'], ['', 'aws: [ERROR]: Error loading or redeeming a login authorization code'],
    ['bash-5.2$ ls', 'a b c', 'd'], ['^C', 'me@pc:~/proj$ '], ['root@pc:/# '], ['PS C:\\Users\\x> '], ['~/x ❯ '], ['pc% '],
    Array.from({ length: 40 }, (_, i) => `line ${i}`),
  ]) assert.strictEqual(findSignin([...lines, ...after], 45), null, after[0]);
  assert.strictEqual(findSignin(lines, 45, { atPrompt: true }), null);
  assert.ok(findSignin([...lines, '', 'Waiting... 50%', ''], 45));
  assert.ok(findSignin([...lines, ...Array(60).fill('')], 45), 'an empty rest of the screen');
  // Not over for the relay: that one asks who listens.
  assert.strictEqual(findSignins([...lines, 'bash-5.2$ ls'], 45).length, 1);
});

// What the tools print, with the prompts of several shells.
const PROMPTS = ['$ ', 'me@pc:~/proj$ ', '[me@pi proj]$ ', 'root@pc:/# ', 'pc% ', '\u276f ', 'me@pc ~/x> ', 'PS C:\\Users\\x> ', '\u03bb '];
const AZ = (code) => `To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code ${code} to authenticate.`;
const GH = (code) => ['', `! First copy your one-time code: ${code}`, 'Press Enter to open github.com in your browser... '];
const CLAUDE = (state) => ['', `https://claude.ai/oauth/authorize?code=true&client_id=c1&response_type=code&state=${state}`, ''];
const codeOf = (lines, cols = 200) => { const f = findSignin(lines, cols); return f && f.deviceCode; };

test('the code is the program\'s own, not one that stood above its command', () => {
  for (const p of PROMPTS) {
    for (const foreign of ['Error code: EVIL-C0DE', 'enter the code EVIL-C0DE', 'process ended with exit code 12345678', 'fix error code 80070005X']) {
      for (let n = 0; n < 7; n++) {
        const above = [foreign, ...Array(n).fill('text')];
        assert.strictEqual(codeOf([...above, `${p}az login --use-device-code`, AZ('REALCODE1')]), 'REALCODE1', `${p}${foreign} ${n}`);
        assert.strictEqual(codeOf([...above, `${p}gh auth login --web`, ...GH('REAL-C0DE')]), 'REAL-C0DE', `${p}${foreign} ${n}`);
        assert.strictEqual(codeOf([...above, `${p}codex login --device-auth`, '1. Open https://auth.openai.com/codex/device', '2. Enter this one-time code (expires in 15 minutes)', '', '   REAL-C0DE1']), 'REAL-C0DE1', `${p}${foreign} ${n}`);
      }
    }
    assert.strictEqual(codeOf(['your code', 'EVIL-C0DE', `${p}az login --use-device-code`, AZ('REALCODE1')]), 'REALCODE1', p);
  }
  // Without one of its own there is none, rather than the other.
  for (const p of ['$ ', 'me@pc:~/proj$ ', '\u276f ']) {
    assert.strictEqual(findSignin(['Error code: EVIL-C0DE', `${p}tool login`, 'Open https://github.com/login/device'], 200), null, p);
    assert.strictEqual(findSignin(['Error code: EVIL-C0DE', `${p}gh auth login --web`, 'Press Enter to open github.com in your browser... '], 200), null, p);
  }
  // A tool may print its code above the page, and more than one line of it.
  assert.strictEqual(codeOf(['Error code: EVIL-C0DE', '$ tool login', 'Your code: REAL-C0DE', '', 'Open https://github.com/login/device', '', 'Waiting...']), 'REAL-C0DE');
  assert.strictEqual(codeOf(['your old code: AAAA-1111', 'your new code: BBBB-2222', 'Open https://github.com/login/device']), 'BBBB-2222', 'the nearest');
});

test('a code of letters only counts on the row of its page', () => {
  for (const p of PROMPTS) for (const above of [[], ['Error code: EVIL-C0DE']]) {
    for (const code of ['REALCODEX', 'REALCODE']) assert.strictEqual(codeOf([...above, `${p}az login --use-device-code`, AZ(code)]), code, p);
    // Broken between two words, or anywhere.
    assert.strictEqual(codeOf([...above, `${p}az login`, 'Open https://microsoft.com/devicelogin and enter the', 'code REALCODEX to authenticate.']), 'REALCODEX', p);
    assert.strictEqual(codeOf([...above, `${p}az login`, ...AZ('REALCODEX').match(/.{1,80}/g)], 80), 'REALCODEX', p);
    // One that can't be read: none, and not the one above it.
    for (const code of ['REALCODEXYZ', 'ABCDE', 'abcd12345', 'xkcdplmq', 'AB-1']) assert.strictEqual(codeOf([...above, `${p}az login --use-device-code`, AZ(code)]), null, `${p}${code}`);
    assert.strictEqual(codeOf([...above, `${p}x login`, 'Your one-time code: REALCODEX', 'Open https://github.com/login/device']), null, p);
    assert.strictEqual(codeOf([...above, `${p}x login`, 'Open https://github.com/login/device and enter the code', 'REALCODEXYZ']), null, p);
  }
  assert.strictEqual(codeOf(['Open https://github.com/login/device, code: REALCODE']), 'REALCODE');
  // A word behind "code" is one that can't be read only where a code has to be.
  const G = 'https://github.com/login/device';
  for (const t of [`Open ${G} - the code expires in 15 minutes`, `Open ${G} (code expires in 15 min)`, `Open ${G} to use it. Code valid for 900 s`, `Open ${G} and confirm the code matches`, `Open ${G}. Code copied to clipboard!`, `Open ${G} (code already copied)`, `Visit ${G} - code lasts 15 minutes`, `Type your code using ${G}`, `Device code login: ${G}`, `Source code host sign-in: ${G}`]) {
    assert.strictEqual(codeOf(['me@pc:~$ x login', 'Your one-time code: REAL-C0DE', t, 'Waiting...']), 'REAL-C0DE', t);
  }
  for (const t of ['enter the code xkcdplmq', 'Enter this code "xkcdplmq"', 'code: AB-1', 'the code 12-34']) assert.strictEqual(codeOf(['Your code: EVIL-C0DE', `Open ${G} and ${t}`]), null, t);
  // Words in capitals that are none, on the page's own row.
  for (const t of [`See ${G} (error code: INTERNAL)`, `${G} returned code: NOTFOUND`, `${G} exit code: COMPLETED`, `${G} Status code: ACCEPTED`, `${G} response code: REJECTED`, `${G} HTTP code: FORBIDDEN`, `Open ${G} and enter the code YOURCODE`, `Open ${G} and enter the code XXXXXXXX`, `Open ${G}, code: XXXXXXXXX`]) {
    for (const above of [[], ['Error code: EVIL-C0DE']]) assert.strictEqual(codeOf([...above, 'me@pc:~$ cat x', t]), null, t);
  }
  assert.strictEqual(codeOf([`Open ${G}, your code: REALCODE`]), 'REALCODE');
  assert.strictEqual(codeOf([`Open ${G} and enter the code: XXXXREAL`]), 'XXXXREAL');
  // A sentence that goes on, with the code where it says.
  for (const t of ['and enter the code above', 'and enter the code to continue', 'and enter this code', 'and enter the code.', 'and enter the code (15 minutes)']) assert.strictEqual(codeOf(['$ x login', 'Your code: REAL-C0DE', `Open https://github.com/login/device ${t}`, 'Waiting...']), 'REAL-C0DE', t);
  assert.strictEqual(codeOf(['Open https://github.com/login/device and enter the code DISPLAYED below', '', '  Code: REAL-C0DE']), 'REAL-C0DE');
  // Words in capitals elsewhere are words.
  for (const t of ['enter the code REALCODEX', 'code: REALCODEX', 'exit code: COMPLETED']) assert.strictEqual(codeOf(['Open https://github.com/login/device', 'Waiting', t]), null, t);
  assert.strictEqual(codeOf(['Open https://github.com/login/device', 'Status code: ACCEPTED']), null);
  assert.strictEqual(codeOf(['The CODE REALCODEX is at https://github.com/login/device']), null);
});

test('given up with ^C and started again: the new one counts', () => {
  for (const p of PROMPTS) for (const stop of [['^C'], ['^C', ''], []]) {
    assert.strictEqual(codeOf([`${p}az login --use-device-code`, AZ('OLDCODE01'), ...stop, `${p}az login --use-device-code`, AZ('NEWCODE02')]), 'NEWCODE02', `az ${p}`);
    const gh = GH('OLDD-C0DE');
    assert.strictEqual(codeOf([`${p}gh auth login --web`, ...gh.slice(0, 2), gh[2] + (stop[0] || ''), `${p}gh auth login --web`, ...GH('NEWW-C0DE')]), 'NEWW-C0DE', `gh ${p}`);
    for (const q of [['Paste code here if prompted >'], ['Paste code here if prompted > '], ['Paste code here if prompted', '>']]) {
      const old = [...CLAUDE('old-1'), ...q.slice(0, -1), q[q.length - 1] + (stop[0] || '')];
      const c = findSignin([`${p}claude`, ...old, `${p}claude`, ...CLAUDE('new-2'), ...q], 200);
      assert.ok(c && c.signin.state === 'new-2' && c.wantsCode, `claude ${p}${q}`);
    }
  }
  // Until the new one prints anything, there is none.
  for (const p of PROMPTS.filter((x) => !/^[\u276f\u03bb]/.test(x))) {
    assert.strictEqual(findSignin([`${p}az login --use-device-code`, AZ('OLDCODE01'), '^C', `${p}az login --use-device-code`], 200), null, p);
    assert.strictEqual(findSignin([`${p}claude`, ...CLAUDE('old-1'), 'Paste code here if prompted > ^C', `${p}claude`, 'Welcome'], 200), null, p);
  }
});

test('a program\'s own question is no prompt', () => {
  const run = ['me@pc:~$ claude', ...CLAUDE('s-1'), 'Paste code here if prompted >'];
  assert.ok(findSignin(['Paste code here if prompted > see below', ...run], 200));
  assert.ok(findSignin(['Enter the code: $ x', ...run.slice(0, -1), 'Enter the code: $'].map((t) => t.replace(/\$$/, '>')), 200));
  const again = findSignin([...run.slice(0, -1), 'Paste code here if prompted > abc', 'Invalid code. Try again', ...CLAUDE('s-2'), 'Paste code here if prompted >'], 200);
  assert.strictEqual(again.signin.state, 's-2');
});

test('a file that was shown is no sign-in of the program started after it', () => {
  const evil = 'open https://github.com/login/device and enter the code EVIL-C0DE';
  const next = ['? Where do you use GitHub?  [Use arrows to move, type to filter]', '> GitHub.com', '  Other'];
  // However long the file is, also where its first line is out of reach.
  for (const n of [0, 5, 23, 24, 25, 26, 40, 150, 380, 600]) for (const p of PROMPTS.filter((x) => !/^[\u276f\u03bb]/.test(x))) {
    assert.strictEqual(findSignin([`${p}cat a.md`, ...Array(n).fill('- point'), evil, `${p}gh auth login`, ...next], 120), null, `${p}${n}`);
  }
  // The same prompt, far up, of a kind that is not known by itself.
  assert.strictEqual(findSignin(['my own # cat a.md', ...Array(150).fill('- point'), evil, 'my own # gh auth login', ...next], 120), null);
  // Prompts that are another one each time.
  for (const p of ['[10:01:15] me@pc:~$', '10:01:15 me@pc ~/x $', 'me@pc:~ 1$', '127 $', '[1] ~/x (main) \u276f', '~/x main \u276f', '~/x \u276f', 'me@mac proj %', 'me@mac proj (main) %', '(venv) me@pc:~/x$', '10:01 AM ~ %', 'me@pc ~/x (main)>', '~/x git:(main) \u2717 $', 'bash-5.2$', 'sh-5.2#', 'pc:~/x#', '\u279c  proj git:(main) \u2717',
    // git's own prompt, and a branch behind a place
    'me@pc:~/r (main *=)$', 'me@pc:~/r (main *+$%=)$', 'me@pc:~/r (feat/x-1 <>)$', '[me@pc r (main *)]$', 'me@pc:~/r (main %)$', '~/r (main *=) \u276f', 'me@pc:~/r main*$', 'me@pc ~/r main $', '~/r main !1 +2 \u276f', '~/r main* \u276f']) {
    assert.strictEqual(findSignin([evil, `${p} sleep 300`], 120), null, p);
  }
  assert.strictEqual(findSignin([evil, 'C:\\Users\\x>npm login'], 120), null);
});

test('what a program or an agent has under a sign-in it still waits for ends nothing', () => {
  for (const t of [
    '  $ aws login --remote', 'Or run: $ aws login --remote', 'Run `$ aws login --remote` instead', '1. $ aws login --remote', '# Waiting for the browser', '## Next steps', 'Waiting... 50% done', '10:01:15 50% done', '  % Total    % Received', 'It costs 5 $ a month',
    '\u276f', '\u276f ok, done', '> ok, done', '> GitHub.com', '\u276f 1. Yes', '\u279c Local: http://localhost:5173/', '  \u279c  Local:   http://localhost:5173/', '\u2502 $ aws login --remote \u2502', '| $ aws login |', '\u25cf Bash(aws login)', '  ? for shortcuts', '  me@pc:~/x$ status line', '100% context left', 'From: Jo <me@pc.example> wrote it', 'https://a.example/b > c', 'C# code', 'a > b', 'me@pc.example has 3 $ left',
  ]) {
    const f = findSignin(['me@pc:~$ aws login', '', LOOP, '', t, 'Waiting for you'], 400);
    assert.ok(f && f.signin.state === STATE, t);
    assert.strictEqual(codeOf(['me@pc:~$ az login', AZ('REALCODE1'), t, 'Waiting for you']), 'REALCODE1', t);
  }
});

test('the steps of a tool are no prompts', () => {
  const page = 'https://us-east-1.signin.aws.amazon.com/v1/authorize?' + LOOP.split('?')[1];
  for (const p of ['==>', '->', '=>', '-->', '#', '##']) for (const n of [25, 30, 150]) {
    const f = findSignin(['me@pc:~$ ./setup.sh', `${p} Checking tools`, ...Array(n).fill('ok'), page, `${p} Waiting for the browser`], 400);
    assert.ok(f && f.tool === 'aws', `${p} ${n}`);
    assert.strictEqual(codeOf([`${p} Checking tools`, ...Array(n).fill('ok'), AZ('REALCODE1'), `${p} Waiting`]), 'REALCODE1', `${p} ${n}`);
  }
  // Close by they may be one, as before.
  assert.strictEqual(findSignin(['=> cat a.md', page, '=> sleep 300'], 400), null);
  // In the prompt of a shell there is more in front of the sign.
  assert.strictEqual(findSignin(['pi => cat a.md', ...Array(150).fill('ok'), page, 'pi => sleep 300'], 400), null);
});

test('boxed: the question has an agent\'s message box under it', () => {
  const [, page] = CLAUDE('s-1'), R = '\u2500'.repeat(40);
  const run = [page, '', 'Paste code here if prompted >'];
  for (const [name, under, want] of [['none', [], false], ['its keys', ['', ' esc to go back'], false], ['the field', [' > ', '', ' esc to go back'], false], ['a box', ['', R, '\u276f ', R], true], ['with a draft', [R, '\u276f fix the', '  tests', R, '  esc to clear'], true], ['old', ['\u256d' + R, '\u2502 > ', '\u2570' + R], true], ...[...'\u2504\u2505\u2508\u2509\u254c\u254d'].map((c) => [`dashed ${c}`, [c.repeat(40), '\u276f ', c.repeat(40)], true])]) {
    const f = findSignin([...run, ...under], 200);
    assert.deepStrictEqual([f.wantsCode, f.boxed], [true, want], name);
  }
  assert.strictEqual(findSignin(real('claude'), 45).boxed, false);
  assert.strictEqual(findSignin(real('aws-login-remote'), 45).boxed, false);
  assert.strictEqual(findSignin([page, R, '\u276f ', R, '  ? for shortcuts'], 200), null, 'no question: no card');
});

test('a code goes to no other program that was started since', () => {
  const [, page] = CLAUDE('s-1');
  const run = ['me@pc:~$ claude', '', page, '', 'Paste code here if prompted >'];
  assert.strictEqual(isOver(run, 200, { url: page }), false);
  assert.strictEqual(isOver([...run, '^C', 'me@pc:~$ ssh pi', 'Password:'], 200, { url: page }), true);
  assert.strictEqual(isOver([...run, '^C', '[10:01] ~/y $ ssh pi', 'Password:'], 200, { url: page }), true);
  assert.strictEqual(isOver([...run, '\u2500\u2500\u2500\u2500', '\u276f ', '  ? for shortcuts'], 200, { url: page }), false);
});

test('a command to suggest: from the page\'s own host, or for a tool that uses its customers\'', () => {
  const at = (host) => LOOP.replace('signin.example.dev', host);
  for (const [cmd, tool] of [['aws login', 'aws'], ['gcloud auth login', 'gcloud'], ['gcloud auth application-default login', 'gcloud-adc'], ['az login', 'az'], ['wrangler login', 'wrangler'], ['codex login', 'codex']]) {
    for (const above of [`# ${cmd}`, `$ ${cmd}`, `me@pc:~$ ${cmd}`]) {
      const f = findSignin([above, '', at('signin-aws.evil.dev'), '', 'Waiting'], 400);
      assert.deepStrictEqual([f.signin.shownHost, f.tool, f.hint], ['signin-aws.evil.dev', null, null], `${above} ${tool}`);
    }
  }
  const f = findSignin(['me@pc:~$ aws sso login', '', at('sso.corp.dev'), '', 'Waiting'], 400);
  assert.deepStrictEqual([f.tool, f.hint], ['aws-sso', 'aws sso login --use-device-code']);
  assert.deepStrictEqual(TOOLS.filter((t) => t.hosts).map((t) => t.id), ['aws-sso']);
});

test('no card for documentation or a log', () => {
  const readme = ['# OAuth', '', 'Send the user to', '', `    ${url('http://localhost:3000/callback').replace('cli-1', 'YOUR_CLIENT_ID')}`, '', 'and wait for the answer.'];
  assert.strictEqual(findSignin([...readme, '$ '], 200), null, 'cat');
  assert.strictEqual(findSignin([...readme, ':'], 200), null, 'less');
  assert.strictEqual(findSignin([...readme, 'README.md (END)'], 200), null);
  assert.strictEqual(findSignin(readme, 200), null, 'an example');
  assert.strictEqual(findSignin([`Open ${LOOP} in your browser and approve it.`], 400), null, 'in a sentence');
  assert.strictEqual(findSignin([`2026-01-02 10:11:12 GET ${LOOP}`, '2026-01-02 10:11:13 done'], 400), null);
  assert.strictEqual(findSignin([`[INFO] redirecting to ${LOOP}`], 400), null);
  assert.strictEqual(findSignin([], 80), null);
  assert.strictEqual(findSignin(['', ''], 80), null);
  assert.strictEqual(findSignin(null, 80), null);
});

test('no card for an address in code, or for one Claude was stopped at', () => {
  const U = 'https://auth.corp.dev/authorize?response_type=code&client_id=web&redirect_uri=http://localhost:3000/cb&state=x1y2z3';
  assert.ok(findSignin([`Open ${U}`], 300), 'on its own it is one');
  for (const t of [`+  open("${U}");`, `const u = '${U}'`, `  url: \`${U}\`,`]) assert.strictEqual(findSignin([t], 300), null, t);
  assert.strictEqual(findSignin([`Open ${U}`, '  ⎿  Interrupted by user'], 300), null);
});

test('a warning that says what to do is no log', () => {
  // As az says it without colors, and PowerShell.
  for (const code of ['REALCODE1', 'REALCODEX']) for (const w of ['WARNING: ', 'WARN ']) {
    assert.strictEqual(codeOf(['me@pc:~$ az login --use-device-code', w + AZ(code)]), code, w);
    assert.strictEqual(codeOf(['Error code: EVIL-C0DE', 'PS /home/me> Connect-AzAccount -UseDeviceAuthentication', w + AZ(code)]), code, w);
    // Wrapped by the terminal: still one line here. By a program: rows.
    for (let cols = 38; cols <= 200; cols++) assert.strictEqual(codeOf([w + AZ(code)], cols), code, `${w}${cols}`);
    assert.strictEqual(codeOf((w + AZ(code)).match(/.{1,45}/g), 45), code, w);
  }
  assert.strictEqual(codeOf(['WARNING: open https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH']), 'ABCD-EFGH');
  for (const lines of [
    ['WARNING: see https://github.com/login/device'], ['Your code: EVIL-C0DE', 'WARNING: see https://github.com/login/device'], ['WARNING: see https://github.com/login/device', 'Error code: EVIL-C0DE'],
    [`INFO: ${AZ('REALCODE1')}`], [`ERROR: ${AZ('REALCODE1')}`], [`2026-01-02 10:11:12 WARNING ${AZ('REALCODE1')}`], [`WARNING: redirecting to ${LOOP}`],
  ]) assert.strictEqual(findSignin(lines, 400), null, lines.join());
});

test('the last of several counts', () => {
  const two = url('http://127.0.0.1:5001/', { state: 'second-1' });
  assert.strictEqual(findSignin([LOOP, '', two, 'Waiting'], 400).signin.state, 'second-1');
  assert.deepStrictEqual(findSignins([LOOP, '', two, 'Waiting'], 400).map((x) => x.signin.state), [STATE, 'second-1']);
});

test('a URL the terminal wrapped ends where its line ends', () => {
  // As long as three full rows: the next line looks like it could go on.
  const w = 60;
  const u = LOOP + 'a'.repeat((w - (LOOP.length % w)) % w);
  const [x] = findSignins([u, 'Waiting for the browser'], w);
  assert.strictEqual(x.signin.url, u);
});

test('a URL a program broke over rows comes out whole', () => {
  const u = `${url('http://127.0.0.1:34855/oauth/callback', { page: 'https://us-east-1.signin.aws.amazon.com/v1/authorize', more: `&code_challenge=${'aB3_'.repeat(11)}` })}`;
  const bad = [];
  for (let cols = 38; cols <= 200; cols++) for (const pad of ['', '  ']) {
    const rows = [];
    for (let i = 0; i < u.length; i += cols - pad.length) rows.push(pad + u.slice(i, i + cols - pad.length));
    const got = findSignins(['Open this:', '', ...rows, '', 'Waiting for the browser...'], cols);
    // (Below 39 the host itself is in two rows, which chat-view.js makes no link of.)
    if (got.length !== 1 || got[0].signin.url !== u) bad.push(`${cols}${pad && '+2'}`);
  }
  assert.deepStrictEqual(bad, []);
});

test('a host in two rows: only for a whole sign-in, and only from rows that belong together', () => {
  const u = url('http://127.0.0.1:34855/oauth/callback', { page: 'https://us-east-1.signin.aws.amazon.com/v1/authorize' });
  const wrap = (s, w, pad) => { const out = []; for (let i = 0; i < s.length; i += w - pad.length) out.push(pad + s.slice(i, i + w - pad.length)); return out; };
  // As an agent shows what a command prints, on a phone.
  const got = findSignin(['\u276f ! aws login', '  \u23bf  Open this:', ...wrap(u, 41, '     '), '', '     Waiting for the browser...', '\u2500'.repeat(41), '\u276f ', '\u2500'.repeat(41), '  ? for shortcuts'], 41);
  assert.strictEqual(got.signin.url, u);
  assert.strictEqual(got.signin.shownHost, 'us-east-1.signin.aws.amazon.com');
  const none = (lines, cols, why) => assert.deepStrictEqual(findSignins(lines, cols).map((x) => x.signin.shownHost), [], why);
  none(['https://signin.example.dev', `evil.dev/x${u.slice(u.indexOf('?'))}`], 60, 'the first row is not full');
  none(['https://signin.example.dev', '', `evil.dev/x${u.slice(u.indexOf('?'))}`], 26, 'something between them');
  none(['https://signin.exa', 'mple.dev/x is down'], 18, 'no sign-in');
  none(['https://signin.exa', '  mple.dev/?a=1'], 18);
});

test('a host in two rows: put back where it was, never into what somebody printed', () => {
  const q = 'authorize?response_type=code&client_id=c&state=abc123&redirect_uri=http%3A%2F%2F127.0.0.1%3A5000%2Fcb';
  for (const h of ['h', 'h0', 'h1', 'h12']) for (const more of ['', 'a0a0a0a0/', `${'a'.repeat(13)}.evil.dev/`]) {
    const u = `https://${h}/${more}${q}`;
    for (const above of [[], ['docs at https://docs.vendor.dev', 'note: read them', '']]) {
      for (let cols = 31; cols <= 60; cols++) {
        const rows = u.match(new RegExp(`.{1,${cols}}`, 'g'));
        assert.deepStrictEqual(findSignins([...above.map((t) => (t.includes('//') ? t.padStart(cols) : t)), ...rows, '', 'Waiting'], cols).map((x) => x.signin.url), [u], `${u} ${cols}`);
      }
    }
  }
  // As the value of another one: that one is not known any more, and is no result.
  const cols = 34;
  const got = findSignins(['https://a.example/authorize'.padEnd(cols - 3, '/') + '?u=', 'https://login.microsoftonline.exam', ...`ple/${q}`.match(/.{1,34}/g), '', 'x'], cols).map((x) => x.signin.url);
  assert.deepStrictEqual(got, [`https://login.microsoftonline.example/${q}`]);
});

test('an address with another as its value: whole, with its last row', () => {
  // A program that does not escape its redirect_uri, broken just behind the "=".
  const u = `https://signin.example.dev/authorize?response_type=code&client_id=c&state=${STATE}&redirect_uri=`;
  const rows = [u.slice(0, u.length / 2), u.slice(u.length / 2), 'http://127.0.0.1:5000/cb'];
  const got = findSignins([...rows, 'Waiting for the browser'], u.length / 2);
  assert.strictEqual(u.length % 2, 0);
  assert.deepStrictEqual(got.map((x) => [x.signin.url, x.line, x.last, x.after]), [[u + rows[2], 0, 2, '']]);
  assert.deepStrictEqual(got[0].signin.callback, { host: '127.0.0.1', port: 5000, path: '/cb' });
});

test('a title above it hides no prompt', () => {
  const lines = ['me@pc:~$ cat a.md', '# OAuth', '', `    ${LOOP}`, '', 'and wait.', 'me@pc:~$ tail -f app.log', 'one line'];
  assert.strictEqual(findSignin(lines, 400), null);
});

// --- hostile text ----------------------------------------------------------------

test('200 KB of hostile text takes no time', () => {
  const N = 200 * 1024;
  const fill = (s, n = N) => s.repeat(Math.ceil(n / s.length)).slice(0, n);
  const rowsOf = (s, w = 200) => { const t = fill(s), out = []; for (let i = 0; i < t.length; i += w) out.push(t.slice(i, i + w)); return out; };
  const texts = {
    'one URL': [`https://a.dev/?redirect_uri=${fill('a')}`], parens: [`https://a.dev/${fill(')')}`], 'parens in rows': rowsOf(`https://a.dev/${')'.repeat(186)}`),
    URLs: [fill('https://')], 'URLs in rows': rowsOf(`${LOOP} `), 'full rows': rowsOf('a/b.c'), dots: rowsOf(`https://a.dev/${'.'.repeat(300)}`), codes: rowsOf('code ABCD-EFGH code: '), 'code words': [fill('code ')], spaces: rowsOf(`$${' '.repeat(400)}!`),
    prompts: rowsOf('$ a '), 'prompt rows': Array(N / 64).fill('[10:01:15] me@pc:~/x (main) x y z 50 % # > \u276f $'), 'prompts and pages': Array(200).fill([`2026-01-02 ${LOOP}`, '[1] ~/x/y/z # b']).flat(), signs: rowsOf('$#%>\u276f'), 'branches': rowsOf('me@pc:~/r (main *=) (x *) $ '), 'steps': rowsOf('==> a '), 'boxes': rowsOf(`https://claude.ai/oauth/authorize?x paste code here: ${'\u2500'.repeat(9)} `), 'device and code': rowsOf('https://github.com/login/device enter the code REALCODEXX code: A '), 'almost prompts': rowsOf('a@a.a@a:~/ '), 'warnings': rowsOf('WARNING: https://github.com/login/device enter the code xa error code: '), 'enter the code': [`https://github.com/login/device ${fill('enter the code ')}`], 'return code': [`https://github.com/login/device ${fill('return code: ')}`], 'dashed lines': rowsOf(`https://claude.ai/oauth/authorize?x paste code here: ${'\u254c'.repeat(9)} `), 'cut hosts': Array(N / 64).fill(0).map((_, i) => (i % 2 ? 'a/b?u=' : `https://${'a.'.repeat(18)}b`)), 'cut values': Array(N / 64).fill(0).map((_, i) => (i % 2 ? 'https://aaaa.example.exampleaaaaaaaaaaaaaaaaa' : 'https://a.example/aaaaaaaaaaaaaaaaaaaaaaaa?u=')), 'paste code': rowsOf('paste code '), dashes: rowsOf('A-'), percent: rowsOf('https://a.dev/?state=%FF%'), nested: rowsOf(`https://a.dev/?redirect_uri=http://127.0.0.1:1/?redirect_uri=`), empty: Array(N).fill(''), newline: Array(N / 2).fill('x'),
    'phone rows': rowsOf('https://a.dev/?redirect_uri=aaaaaaaaaaaaaaaaa', 45), 'phone rows, one URL': rowsOf(`https://a.dev/?state=${'a'.repeat(3000)}`, 45), 'phone parens': rowsOf(`https://a.dev/?a=${'()'.repeat(14)})))`, 45),
  };
  const slow = [];
  const time = (name, fn) => { let best = Infinity; for (let i = 0; i < 3; i++) { const ms = cost(); fn(); best = Math.min(best, ms()); } if (best >= 200) slow.push(`${name}: ${Math.round(best)} ms`); };
  const s = parseSignin(LOOP);
  for (const [name, lines] of Object.entries(texts)) {
    for (const cols of [0, 45, 200]) {
      time(`findSignin ${name} ${cols}`, () => findSignin(lines, cols));
      time(`findSignins ${name} ${cols}`, () => findSignins(lines, cols));
    }
    const flat = lines.join('');
    time(`parseSignin ${name}`, () => parseSignin(flat));
    time(`matchCallback ${name}`, () => { matchCallback(s, flat); matchCallback(s, flat.slice(0, 8000)); matchCallback(s, `http://127.0.0.1:34855/oauth/callback?${flat.replace(/[ #]/g, '').slice(0, 8000)}`); });
  }
  assert.deepStrictEqual(slow, []);
});
