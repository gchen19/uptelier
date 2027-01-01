#!/usr/bin/env node
// What is sent to Claude while it works, in the messages view of a phone: the
// real `claude`, against a local stand-in for the model (e2e/fake-claude-model.js).
// Its config is the run's own and its key is made up: no account is used and
// nothing is sent anywhere. Own server, windows and folder; skipped without a
// `claude`. The scenarios run side by side, each in its own window.
//
//   node e2e/midturn-e2e.js [--only=name,name] [--engine=tmux]
//
// OpenCode too, where it is installed. Ports E2E_PORT (default 7732) and the two
// after it. Screenshots go to E2E_OUT
// (default a new folder in os.tmpdir(), named at the end). Exit code 1 if anything failed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { chromium, devices } = require('playwright');
const { endTmux } = require('../scripts/lib/end-tmux');

const ROOT = path.resolve(__dirname, '..');
const PORT = +(process.env.E2E_PORT || 7732);
const BASE = `http://127.0.0.1:${PORT}`;
const S = 'claude-hub';
const OUT = process.env.E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'uptelier-midturn-'));
const RUN = path.join(OUT, `run-${process.pid}`);
const NS = `midturn-${process.pid}`;
const ONLY = (/--only=(\S+)/.exec(process.argv.slice(2).join(' ')) || [])[1];
// --engine=tmux: on a tmux server of the run's own.
const ENGINE = (/--engine=(\S+)/.exec(process.argv.slice(2).join(' ')) || [])[1] || 'native';
const KEY = 'sk-ant-made-up-0000000000000000000000000000';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 6000) {
  let v;
  for (const until = Date.now() + ms; Date.now() < until; await sleep(60)) { v = await fn(); if (v) return v; }
  return v;
}

let failed = 0, passed = 0;
const scenarios = {
  // The message stays in view: queued, then in its place in the conversation.
  async message({ send, view, check, working, page }) {
    await working();
    await send('also the blue one');
    // From here on it may never be out of sight, whatever it is shown as.
    let lost = 0;
    const seen = async () => { const v = await view(); if (!/also the blue one/.test(JSON.stringify([v.items, v.pending, v.input]))) lost++; return v; };
    await check('is marked as queued', await waitFor(async () => (await seen()).items.includes('cc-user cc-queued: also the blue one'), 4000));
    await check('is read in the middle of the turn', await waitFor(async () => (await seen()).items.includes('cc-user: also the blue one'), 14000));
    await waitFor(async () => /last step/.test((await seen()).items.at(-1)), 8000);
    const v = await seen();
    await check('stands between the work before and after it', v.items.length === 4 && /last step/.test(v.items[3]) && v.items[2] === 'cc-user: also the blue one');
    await check('was never out of sight', lost === 0);
    await page.reload();
    await check('is still there after a reload', await waitFor(async () => (await view()).items.includes('cc-user: also the blue one'), 8000));
  },
  // Claude runs it at once and records nothing.
  async effort_level({ send, view, check, working, screen }) {
    await working();
    await send('/effort high', (v) => check('typing it is not the end of the turn', v.busy && !/your turn/.test(v.status)));
    await check('leaves a line in the conversation', await waitFor(async () => (await view()).items.includes('cc-cmd: /effort high'), 6000));
    await check('reached Claude', /Set effort level/.test(await screen()));
    await check('the turn goes on', await waitFor(async () => { const v = await view(); return v.busy && v.stop; }, 1500));
  },
  // Opens a dialog over the input box: a card, the same for every agent.
  async effort_dialog({ page, send, view, check, working, screen, shot }) {
    await working('a long task');
    await send('/effort');
    let v;
    await check('is a card under the messages', await waitFor(async () => { v = await view(); return v.pick && v.pick.title === 'Effort' && !v.raw && !v.dialog; }, 5000));
    await check('with every level, the present one marked', v.pick.levels.join() === 'Low,*Medium,High,X-high,Max');
    await check('and its buttons', v.pick.actions.join() === 'Save as default,This session only,Cancel' && !v.keys.length);
    await check('it still works, says the page', v.busy && !v.stop && !/your turn/.test(v.status));
    await check('and the server', (await status(page)) === 'working');
    await shot('effort');
    await page.setViewportSize({ width: 390, height: 430 }); // the keyboard is up
    await sleep(500);
    await shot('effort-keyboard');
    await check('with the keyboard up all of it fits', await page.evaluate(() => {
      const foot = document.getElementById('chat-composer').getBoundingClientRect();
      const all = [...document.querySelectorAll('#agent-picker button')].filter((x) => x.getClientRects().length).map((x) => x.getBoundingClientRect());
      return foot.bottom <= innerHeight && all.length === 9 && all.every((r) => r.bottom <= foot.top && r.height >= 44 && r.right <= innerWidth);
    }));
    await page.setViewportSize({ width: 390, height: 664 });
    await page.click('#agent-picker [data-toggle]');
    await check('its switch turns', await waitFor(async () => (await view()).pick.toggles.join() === 'Ultracode:true', 3000) && /Ultracode\s+on/.test(await screen()));
    await page.click('#agent-picker [data-level="max"]');
    await check('one tap for a level three away', await waitFor(async () => { v = await view(); return v.pick.levels.includes('*Max'); }, 5000) && /‹ max|▲─?\s/.test(await screen()));
    await check('which says that it is for this session', v.pick.actions.join() === 'This session only,Cancel');
    await page.click('#agent-picker [data-level="low"]');
    await waitFor(async () => (await view()).pick.levels.includes('*Low'), 5000);
    await page.click('#agent-picker [data-act2="s"]');
    await check('its button closes it', await waitFor(async () => !(await view()).pick && !/to adjust/.test(await screen()), 4000));
    v = await view();
    await check('the turn is still going on', v.busy && !v.raw);
    await check('Claude has that level', await waitFor(async () => /low · \/effort|with low effort|low effort/i.test(await screen()), 6000));
  },
  // A list and a scale in one; nothing is taken before a button says so.
  async model({ page, send, view, check, working, screen, shot }) {
    await working();
    await send('/model');
    let v;
    await check('is a card', await waitFor(async () => { v = await view(); return v.pick && v.pick.title === 'Select model' && v.pick.options.length >= 4; }, 14000));
    await check('the one in use is marked', v.pick.options[0].startsWith('*Default') && v.pick.levels.includes('*Medium'));
    await shot('model');
    await page.click('#agent-picker .cc-opt:has-text("Sonnet")');
    await check('a tap only marks it', await waitFor(async () => (await view()).pick.options.some((o) => /^\*Sonnet/.test(o)), 4000) && /❯ \d\. Sonnet/.test(await screen()));
    await page.click('#agent-picker [data-level="high"]');
    await check('its effort goes with it', await waitFor(async () => (await view()).pick.levels.includes('*High'), 4000));
    await page.click('#agent-picker [data-act2="s"]');
    // In the middle of a conversation it asks once more: a question card.
    await check('Claude\'s own question is one too', await waitFor(() => page.evaluate(() => /Switch model/.test(document.getElementById('cc-menu').textContent) || /Yes, switch/.test(document.getElementById('cc-menu').textContent)), 5000));
    await page.click('#cc-menu .cc-opt:has-text("Yes")');
    await check('it takes the model', await waitFor(async () => /Set model to Sonnet/.test(await screen()), 6000));
    await check('and leaves a line', await waitFor(async () => (await view()).items.includes('cc-cmd: /model'), 6000));
    await check('and the messages are back', await waitFor(async () => { const x = await view(); return !x.pick && !x.raw; }, 3000));
  },
  // OpenCode: the same card, on its own dialogs.
  opencode_message: { tool: 'opencode', async run({ send, view, check, oc }) {
    await oc();
    await send('and the blue one');
    let lost = 0;
    const seen = async () => { const v = await view(); if (!/and the blue one/.test(JSON.stringify([v.items, v.pending, v.input]))) lost++; return v; };
    await waitFor(async () => (await seen()).items.some((t) => /^cc-user: and the blue one/.test(t)), 14000);
    for (let i = 0; i < 20; i++) { await seen(); await sleep(150); }
    await check('sent while it works, is never out of sight', lost === 0);
    await check('and ends up in the conversation, once', (await view()).items.filter((t) => /and the blue one/.test(t)).length === 1);
  } },
  opencode_lists: { tool: 'opencode', async run({ page, send, view, check, screen, shot, oc }) {
    await oc();
    await send('/agents');
    let v;
    await check('/agents is a card', await waitFor(async () => { v = await view(); return v.pick && v.pick.title === 'Agents' && !v.raw; }, 5000));
    await check('it still works', v.busy && !/your turn/.test(v.status));
    await check('the one in use is marked', v.pick.options.length === 2 && v.pick.options[0].startsWith('*build') && v.pick.actions.join() === 'Cancel');
    await shot('opencode-agents');
    await page.fill('#chat-input', 'not for the list');
    await page.click('.chat-send');
    await sleep(500);
    await check('a message is kept, not typed into it', (await view()).input === 'not for the list' && /Search agents/.test(await screen()));
    await page.fill('#chat-input', '');
    await page.click('#agent-picker .cc-opt:has-text("plan")');
    await waitFor(async () => !(await view()).pick, 5000);
    await waitFor(async () => !(await view()).busy, 12000);
    await send('/agents');
    await check('one tap took the other', await waitFor(async () => { v = await view(); return v.pick && v.pick.options.includes('*plan'); }, 5000));
    await page.click('#agent-picker .pk-end button:text-is("Cancel")');
    await waitFor(async () => !(await view()).pick, 5000);
    await send('/themes');
    await check('/themes is a card', await waitFor(async () => { v = await view(); return v.pick && v.pick.title === 'Themes'; }, 5000));
    const n = v.pick.options.length;
    await page.click('#agent-picker .pk-more');
    await check('shows more of a long list', await waitFor(async () => { v = await view(); return v.pick.options.length >= n + 8; }, 12000));
    await check('each once', new Set(v.pick.options).size === v.pick.options.length);
    await waitFor(async () => !(await page.evaluate(() => document.querySelector('.pk-more').getAttribute('aria-busy'))), 6000);
    await shot('opencode-themes');
    await page.fill('#agent-picker .pk-find', 'nord');
    await check('finds one by name', await waitFor(async () => { v = await view(); return v.pick.options.length >= 1 && v.pick.options.length < 5 && v.pick.options.some((o) => /nord$/.test(o)); }, 5000));
    await page.fill('#agent-picker .pk-find', 'nordzz');
    await check('says when there is none', await waitFor(async () => { v = await view(); return v.pick && !v.pick.options.length && v.pick.about === 'No results found'; }, 5000));
    await page.click('#agent-picker .pk-end button:text-is("Cancel")');
    await check('Cancel closes it', await waitFor(async () => !(await view()).pick && !/Search themes|nordzz/.test(await screen()), 5000));
    await send('/models');
    await check('/models is a card with groups', await waitFor(async () => { v = await view(); return v.pick && v.pick.title === 'Models' && v.pick.heads.length >= 1; }, 5000));
    await check('its turn is over for the server too', await waitFor(async () => (await status(page)) !== 'working', 5000));
    await shot('opencode-models');
    // What else its footer offers; on a phone that wraps, also within a word.
    const star = () => v.pick.actions.find((a) => /^(?:Unf|F)avorite$/.test(a)), fav = star();
    await check('with what its footer offers', !!fav && v.pick.actions.length === 3 && v.pick.actions.includes('Connect integration'));
    await page.click(`#agent-picker .pk-end button:text-is("${fav}")`);
    await check('such a button does it, and the list stays', await waitFor(async () => { v = await view(); return v.pick && star() && star() !== fav; }, 5000));
    await sleep(3000);
    await check('without a complaint', !/No answer/.test(await page.evaluate(() => document.body.innerText)));
    await page.click('#agent-picker .pk-end button:text-is("Cancel")');
    await check('and closes', await waitFor(async () => { const x = await view(); return !x.pick && !x.raw && !x.keys.length; }, 5000));
  } },
  // One with pages and a field: a card too.
  async config({ page, send, view, check, working, shot }) {
    await working();
    await send('/config');
    let v;
    await check('is a card', await waitFor(async () => { v = await view(); return v.pick && v.pick.title === 'Settings' && v.pick.options.includes('Auto-compact') && !v.raw; }, 5000));
    await check('the server says it works', (await status(page)) === 'working');
    await shot('config');
    await page.fill('#agent-picker .pk-find', 'verbose');
    await check('its field finds a setting', await waitFor(async () => { v = await view(); return v.pick && v.pick.options.length >= 1 && v.pick.options.length < 4 && /verbose/i.test(v.pick.options[0]); }, 6000));
    await page.click('#agent-picker .pk-end button:text-is("Close")');
    await check('and the messages after Close', await waitFor(async () => { v = await view(); return !v.pick && !v.raw && !v.keys.length; }, 6000));
  },
  // On its side: the same cards, of which more is seen, and a page that is no
  // card, whole.
  async sideways({ page, send, view, check, working, screen, shot }) {
    await working();
    await page.setViewportSize({ width: 844, height: 390 });
    const fits = (kb) => page.evaluate((kb) => {
      const box = (e) => e.getBoundingClientRect(), up = (e) => e.getClientRects().length > 0;
      const foot = box(document.getElementById('chat-composer')), end = innerHeight - kb;
      const fixed = [...document.querySelectorAll('#agent-picker :is(.pk-title, .pk-find, .pk-end button)')].filter(up).map(box);
      const body = box(document.querySelector('.pk-body'));
      const rows = [...document.querySelectorAll('#agent-picker .cc-opt')].map(box).filter((r) => r.top >= body.top - 1 && r.bottom <= Math.min(body.bottom, foot.top) + 1);
      return { foot: Math.round(end - foot.bottom), fixed: fixed.length > 1 && fixed.every((r) => r.top >= 0 && r.bottom <= foot.top + 1), rows: rows.length };
    }, kb);
    const settled = async (kb, rows) => waitFor(async () => { const f = await fits(kb); return f.foot === 0 && f.fixed && f.rows >= rows; }, 5000);
    await send('/config');
    await waitFor(async () => { const v = await view(); return v.pick && v.pick.title === 'Settings' && v.pick.options.length > 3; }, 8000);
    await check('the settings are a card with its buttons and several rows in view', await settled(0, 4));
    await shot('sideways-config');
    await page.click('#agent-picker .pk-end button:text-is("Close")');
    await waitFor(async () => !(await view()).pick, 6000);
    await send('/model');
    await waitFor(async () => { const v = await view(); return v.pick && v.pick.title === 'Select model' && v.pick.options.length >= 4; }, 14000);
    await shot('sideways-model');
    await check('so are the models', await settled(0, 2));
    await page.click('#agent-picker .pk-end button:text-is("Cancel")');
    await waitFor(async () => !(await view()).pick, 6000);
    // Claude's numbers, in two columns: none of them is cut off.
    await send('/stats');
    await check('and its numbers are whole', await waitFor(async () => {
      const t = await page.evaluate(() => { const e = document.querySelector('.pk-text'); return e && e.getClientRects().length ? e.textContent : ''; });
      return /Longest session: \d/.test(t) && /Most active day: \w/.test(t) && !/…/.test(t);
    }, 8000));
    await shot('sideways-stats');
  },
  // A list that fits: its rows, under the messages.
  async permissions({ page, send, view, check, working }) {
    await working();
    await send('/permissions');
    let v;
    await check('is a card with its rules', await waitFor(async () => { v = await view(); return v.pick && v.pick.title === 'Permissions' && v.pick.options.join() === 'Add a new rule…,Bash(sleep:*)' && !v.raw; }, 5000));
    await page.click('#agent-picker .pk-end button:text-is("Close")');
    await check('Close closes it', await waitFor(async () => { v = await view(); return !v.pick && !v.dialog && !v.keys.length; }, 6000));
  },
  // Stop, with something in the queue: Claude goes on with that.
  async stop({ page, send, view, check, working }) {
    await working();
    await send('do this instead');
    await waitFor(async () => (await view()).items.some((t) => /cc-queued/.test(t)), 4000);
    await page.click('.agent-stop');
    await check('the queued message is next', await waitFor(async () => { const { items } = await view(); return items.includes('cc-user: do this instead') && items.includes('cc-note: Interrupted'); }, 5000));
    await check('and only once', (await view()).items.filter((t) => /do this instead/.test(t)).length === 1);
  },
  // Waits for the end of the turn; its record comes when it is done.
  async compact({ send, view, check, working }) {
    await working();
    await send('/compact');
    await check('waits', await waitFor(async () => (await view()).items.includes('cc-cmd cc-queued: /compact'), 4000));
    await check('runs after the turn', await waitFor(async () => (await view()).items.includes('cc-cmd: /compact'), 18000));
    await sleep(3000);
    await check('is shown once', (await view()).items.filter((t) => /\/compact/.test(t)).length === 1);
  },
};

async function status(page) {
  const i = await page.evaluate(() => currentIndex);
  await sleep(1500); // (it looks every now and then)
  const w = (await (await fetch(`${BASE}/api/windows`)).json()).find((x) => x.session === S && x.index === i);
  return w && (w.agentStatus || w.status || (w.state && w.state.status));
}

// OpenCode makes its database on its first start. A second one started meanwhile
// can wait for it forever: one after the other.
let ocStarts = Promise.resolve();
async function run(browser, name) {
  const lines = [];
  let started = () => {};
  if (scenarios[name].tool === 'opencode') {
    const before = ocStarts;
    ocStarts = new Promise((ok) => { started = ok; });
    await before;
  }
  await fetch(`${BASE}/api/session/${S}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tool: scenarios[name].tool || 'claude', name }) });
  const { index } = (await (await fetch(`${BASE}/api/windows`)).json()).find((w) => w.name === name);
  const context = await browser.newContext({ ...devices['iPhone 14'] });
  const page = await context.newPage();
  const screen = () => fetch(`${BASE}/api/capture/${S}/${index}`).then((r) => r.text());
  const view = () => page.evaluate(() => {
    const el = (id) => document.getElementById(id);
    const up = (e) => !!e && e.getClientRects().length > 0;
    const own = (e) => `${e.className}: ${e.textContent.trim()}`;
    return {
      items: [...el('cc-transcript').children].filter(up).flatMap((e) => (e.className === 'cc-waiting' ? [...e.children].map(own) : [own(e)])),
      pending: [...el('chat-pending').children].filter(up).map((e) => e.textContent).join(' '),
      input: el('chat-input').value,
      status: up(el('agent-status')) ? el('cc-working').textContent : '',
      busy: up(el('agent-status')) && el('agent-status').classList.contains('agent-working'),
      stop: up(document.querySelector('.agent-stop')),
      dialog: up(el('agent-dialog')) ? el('agent-dialog').textContent : '',
      keys: [...document.querySelectorAll('#agent-elsewhere button')].filter(up).map((b) => b.textContent),
      raw: el('chat-view').classList.contains('cc-screen'),
      pick: up(el('agent-picker')) ? {
        title: el('pk-title').textContent,
        options: [...document.querySelectorAll('#agent-picker .cc-opt')].map((b) => (b.getAttribute('aria-checked') === 'true' ? '*' : '') + b.querySelector('.cc-opt-label').textContent),
        heads: [...document.querySelectorAll('#agent-picker .pk-opts .pk-head')].map((b) => b.textContent),
        levels: [...document.querySelectorAll('#agent-picker [data-level]')].map((b) => (b.getAttribute('aria-checked') === 'true' ? '*' : '') + b.textContent),
        toggles: [...document.querySelectorAll('#agent-picker [data-toggle]')].map((b) => `${b.dataset.toggle}:${b.getAttribute('aria-checked')}`),
        actions: [...document.querySelectorAll('#agent-picker .pk-end button')].map((b) => b.textContent),
        about: document.querySelector('#agent-picker .pk-about').textContent,
      } : null,
    };
  });
  const check = async (what, ok) => {
    if (ok) { passed++; lines.push(`PASS ${name}: ${what}`); return; }
    failed++;
    lines.push(`FAIL ${name}: ${what}  ${JSON.stringify(await view().catch(() => null))}`);
    await page.screenshot({ path: path.join(OUT, `fail-${name}-${failed}.png`) }).catch(() => {});
    lines.push((await screen().catch(() => '')).split('\n').filter((l) => l.trim()).map((l) => `    | ${l}`).join('\n'));
  };
  // typed(view): a check with the text in the box, not sent yet.
  const send = async (text, typed) => {
    await page.click('#chat-input');
    await page.keyboard.type(text, { delay: 20 });
    if (typed) { await sleep(700); await typed(await view()); }
    await sleep(250);
    await page.click('.chat-send');
  };
  const working = async (task = 'first task') => {
    await send(task);
    await waitFor(async () => { const v = await view(); return v.busy && v.items.length === 2 && /Bash/.test(v.items[1]); }, 10000);
  };
  // OpenCode, at a slow answer.
  const oc = async () => {
    await send('slow answer please');
    await waitFor(async () => { const v = await view(); return v.busy && /esc interrupt/.test(await screen()); }, 10000);
  };
  const shot = (n) => page.screenshot({ path: path.join(OUT, `${n}.png`) });
  try {
    await page.goto(BASE);
    await sleep(800);
    await page.evaluate(() => { if (currentSession === null) openDrawer(); });
    await sleep(400);
    await page.locator('.window-title', { hasText: new RegExp(`^${name}$`) }).first().click();
    await waitFor(async () => /auto mode|for shortcuts|shift\+tab|Ask anything/.test(await screen()), 15000);
    // (Before it has its model a message opens its list of providers.)
    if (scenarios[name].tool === 'opencode') await waitFor(async () => /Mock Model/.test(await screen()), 10000);
    started();
    await sleep(1000);
    await (scenarios[name].run || scenarios[name])({ page, send, view, check, working, screen, shot, oc });
  } catch (e) { await check(`no error (${e.message.split('\n')[0]})`, false); }
  started();
  await context.close();
  await fetch(`${BASE}/api/session/${S}/${index}`, { method: 'DELETE' }).catch(() => {});
  console.log(lines.join('\n'));
}

(async () => {
  if (spawnSync('claude', ['--version']).error) { console.log('skipped: no claude'); return; }
  const work = path.join(RUN, 'project'), config = path.join(RUN, 'claude');
  for (const d of [work, config]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(config, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true, theme: 'dark', customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] },
    projects: { [fs.realpathSync(work)]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
  }));
  fs.writeFileSync(path.join(config, 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(sleep:*)'] } }));
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(?:CLAUDE|ANTHROPIC|TMUX|UPTEL)/.test(k)) delete env[k];
  Object.assign(env, {
    CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: `http://127.0.0.1:${PORT + 1}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    UPTELIER_PORT: String(PORT), UPTELIER_HOST: '127.0.0.1', UPTELIER_ENGINE: ENGINE, UPTELIER_UPTELD_NS: NS,
    UPTELIER_UPTELD_SHELL: '/bin/bash', UPTELIER_TMUX_MIRROR: '0', PUSH_ENABLED: '0', UPTELIER_SESSION_CWD: work,
    UPTELIER_AGENT_SESSIONS_DIR: path.join(RUN, 'state', 'agent-sessions'), UPTELIER_AGENTS_FILE: path.join(RUN, 'agents.json'),
    UPLOAD_DIR: path.join(RUN, 'uploads'), UPTELD_STATE_DIR: path.join(RUN, 'upteld'), UPTELD_SPAWN: 'detached',
  });
  if (ENGINE === 'tmux') { env.TMUX_TMPDIR = path.join(RUN, 'tmux'); fs.mkdirSync(env.TMUX_TMPDIR, { recursive: true }); env.SHELL = '/bin/bash'; }
  // OpenCode in folders of its own, with the other stand-in.
  const opencode = !spawnSync('opencode', ['--version']).error;
  for (const k of ['DATA', 'CONFIG', 'STATE', 'CACHE']) env[`XDG_${k}_HOME`] = path.join(RUN, 'opencode', k.toLowerCase());
  fs.mkdirSync(path.join(env.XDG_CONFIG_HOME, 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'), JSON.stringify(require('./fake-model').opencodeConfig(PORT + 2)));
  env.UPTELIER_TOOLS = JSON.stringify({ opencode: { label: 'OpenCode', cmd: 'opencode --standalone' } });
  const model = require('./fake-model').start(PORT + 2);
  const log = fs.openSync(path.join(RUN, 'server.log'), 'w');
  const kids = [
    spawn(process.execPath, [path.join(__dirname, 'fake-claude-model.js'), String(PORT + 1)], { stdio: ['ignore', log, log] }),
    spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', log, log] }),
  ];
  let browser = null;
  try {
    if (!await waitFor(() => fetch(`${BASE}/api/hostname`).then((r) => r.ok, () => false), 15000)) throw new Error(`the server did not start: ${RUN}/server.log`);
    browser = await chromium.launch();
    const names = Object.keys(scenarios).filter((n) => (!ONLY || ONLY.split(',').includes(n)) && (opencode || scenarios[n].tool !== 'opencode'));
    await Promise.all(names.map(async (n, i) => { await sleep(i * 400); await run(browser, n); }));
  } finally {
    if (browser) await browser.close();
    for (const k of kids) k.kill();
    model.close(); model.closeAllConnections();
    if (ENGINE === 'tmux') endTmux(env);
    // The run's own session daemon.
    try { const c = await require('../lib/upteld/client').connect({ ns: NS, stateDir: env.UPTELD_STATE_DIR, autostart: false }); await c.shutdown(); c.close(); } catch (_) { /* gone already */ }
  }
  console.log(`${passed}/${passed + failed} passed; screenshots in ${OUT}`);
  if (failed) process.exitCode = 1;
})().catch((e) => { console.error(e); process.exitCode = 1; });
