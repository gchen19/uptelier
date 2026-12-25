// What each README demo shows. See record.js.
//   files(proj, stock, run)  puts the project on disk
//   windows                  the terminals: an agent's script (agent.js) or a command
//   before / play            driving the app; step(n) moves the caption on

const fs = require('fs');
const path = require('path');

const FIXTURES = path.join(__dirname, '..', '..', 'e2e', 'fixtures', 'viewers');
const put = (proj, rel, data) => { const f = path.join(proj, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
const shown = (page, sel, text) => page.evaluate(([s, t]) => { const e = document.querySelector(s); return !!e && !e.hidden && e.innerText.includes(t); }, [sel, text]);
// The file's name in the agent's last message that has it.
const link = (d, name) => d.page.locator('.file-link:visible', { hasText: name }).last();
const drawn = (d) => d.page.waitForFunction(() => { const b = document.querySelector('#fb-viewer-body'); return b && b.childElementCount > 0 && !b.querySelector(':scope > .loading-state, :scope > .error-state'); }, null, { timeout: 20000 });
const quiet = { seed: [{ user: 'Read the last bench log', steps: [{ say: 'All 12 runs are inside the limits.' }] }] };

module.exports = {
  // The agent made a part. Look at it, mark what is wrong, watch it change.
  'part-review': {
    layout: 'phone', project: 'gripper',
    title: 'Fix a part from your phone',
    steps: ['The agent names a file. Tap it.', 'Turn the real STEP model', 'Mark it up and ask for a change', 'The open view follows the new file'],
    files(proj, stock) {
      put(proj, 'cad/jaw.step', fs.readFileSync(path.join(stock, 'jaw.step')));
      put(proj, 'cad/jaw.py', 'reach = 26  # mm\n');
    },
    windows: [
      { title: 'Gripper jaw', script: {
        seed: [{ user: 'Design a jaw for the gripper: four M4 holes, one pad on top', steps: [
          { tool: 'Bash', input: { command: 'python cad/jaw.py' }, out: 'wrote cad/jaw.step' },
          { say: 'The jaw is ready: `cad/jaw.step`. It reaches 26 mm and mounts with four M4 screws.' }] }],
        turns: [{ steps: [
          { tool: 'Edit', input: { file_path: 'cad/jaw.py', old_string: 'reach = 26', new_string: 'reach = 36' }, ms: 400 },
          { tool: 'Bash', input: { command: 'python cad/jaw.py' }, out: 'wrote cad/jaw.step', ms: 400, copy: [path.join(__dirname, 'files', 'jaw-longer.step'), 'cad/jaw.step'] },
          { say: 'Done. The jaw now reaches 36 mm: `cad/jaw.step`.' }] }],
      } },
      { title: 'Bench log', script: quiet },
    ],
    async before({ phone, until }) {
      await phone.open('Gripper jaw');
      await until(() => link(phone, 'jaw.step').isVisible(), 'the link');
    },
    async play({ phone, sleep, until, step }) {
      await sleep(1300);
      await phone.tap(link(phone, 'jaw.step'), { wait: 0 });
      await drawn(phone);
      step(1);
      await sleep(700);
      await phone.drag([[250, 460], [130, 430], [90, 470], [215, 455]], 1900);
      await sleep(500);
      step(2);
      await phone.tap('#fb-viewer-ask', { wait: 900 });
      const pic = await phone.page.locator('.ask-pic canvas').boundingBox();
      const at = (x, y) => [pic.x + pic.width * x, pic.y + pic.height * y];
      await phone.tap('.ask-tool[data-tool="arrow"]', { wait: 250 });
      await phone.drag([at(0.74, 0.37), at(0.95, 0.42)], 600);
      await phone.type('.ask-text', 'Make this arm 10 mm longer');
      await sleep(400);
      await phone.tap('.ask-send', { wait: 0 });
      await until(() => phone.page.evaluate(() => !document.querySelector('#ask-sheet')), 'the message to go');
      step(3);
      await until(() => phone.page.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /^Updated/.test(t.textContent))), 'the view to follow');
      await sleep(3200);
    },
  },

  // Another agent stops for permission while you are busy with this one.
  'unblock-agent': {
    layout: 'phone', project: 'motor-driver',
    title: 'Unblock an agent from anywhere',
    steps: ['You are reading one agent', 'Another one needs a yes', 'See exactly what it wants to run', 'Answer, and it carries on'],
    files(proj) { put(proj, 'README.md', '# Motor driver\n'); },
    windows: [
      { title: 'Firmware', script: {
        auto: { cue: true, user: 'Build the firmware and put it on the bench board', steps: [
          { tool: 'Bash', input: { command: 'make -j8' }, out: 'build/motor.hex  41.2 KB', ms: 900 },
          { ask: 'Do you want to proceed?', command: 'make flash PORT=/dev/ttyACM0', why: 'Write build/motor.hex to the bench board' },
          { tool: 'Bash', input: { command: 'make flash PORT=/dev/ttyACM0' }, out: 'verified 41.2 KB', ms: 2600 },
          { say: 'Flashed and verified. The board answers on `/dev/ttyACM0`.' }] },
      } },
      { title: 'Board layout', script: { seed: [{ user: 'Is the motor supply routed wide enough for 3 A?', steps: [
        { tool: 'Read', input: { file_path: 'hw/driver.kicad_pcb' }, out: '1 file' },
        { say: 'Not everywhere. Two places are too narrow:\n\n- **VM to the bridge**: 0.5 mm, needs about 1.4 mm on 1 oz copper\n- **The sense return**: 0.3 mm, carries the full motor current\n\nEverything else has margin. Shall I widen both?' }] }] } },
      { title: 'Bench log', script: quiet },
    ],
    async before({ phone }) { await phone.open('Board layout'); },
    async play({ phone, app, sleep, until, step }) {
      app.cue();
      await until(() => shown(phone.page, '#need-banner', 'Firmware'), 'the banner', 20000);
      step(1);
      await sleep(1700);
      step(2);
      await phone.tap('#need-answer', { wait: 2600 });
      await phone.tap('.answer-opt[data-n="1"]', { wait: 300 });
      step(3);
      await phone.page.evaluate(() => openDrawer());
      await until(async () => /Done/.test(await phone.page.locator('.window-card', { hasText: 'Firmware' }).first().innerText()), 'the firmware agent to finish', 15000);
      await sleep(2400);
    },
  },

  // Look at the boards you are about to pay for, and at what changed.
  'before-you-order': {
    layout: 'phone', project: 'blinky',
    title: 'Check the board before you order it',
    steps: ['Open the fabrication zip', 'See the finished board, both sides', 'Then read what changed'],
    files(proj, stock, run) {
      const git = (...a) => run('git', ['-C', proj, '-c', 'user.name=demo', '-c', 'user.email=demo@example.com', ...a]);
      const cfg = (led, ms) => `#pragma once\n\n// Pins\n#define LED_PIN      ${led}\n#define BUTTON_PIN   2\n\n// Timing\n#define BLINK_MS     ${ms}\n#define DEBOUNCE_MS  20\n`;
      put(proj, 'firmware/config.h', cfg(13, 500));
      put(proj, 'README.md', '# Blinky\n\nRevision A.\n');
      git('init', '-q', '-b', 'rev-b'); git('add', '-A'); git('commit', '-q', '-m', 'Revision A');
      put(proj, 'firmware/config.h', cfg(9, 250));
      put(proj, 'README.md', '# Blinky\n\nRevision B: the LED is on pin 9.\n');
      put(proj, 'fab/blinky-fab.zip', fs.readFileSync(path.join(FIXTURES, 'blinky-fab.zip')));
    },
    windows: [
      { title: 'Blinky rev B', script: { seed: [{ user: 'Move the LED to a PWM pin and export the fab files', steps: [
        { tool: 'Edit', input: { file_path: 'firmware/config.h' }, out: 'Updated' },
        { tool: 'Bash', input: { command: 'make fab' }, out: 'fab/blinky-fab.zip' },
        { say: 'The LED is on pin 9 now. Fabrication files: `fab/blinky-fab.zip`.' }] }] } },
    ],
    async before({ phone, until }) {
      await phone.open('Blinky rev B');
      await until(() => link(phone, 'blinky-fab.zip').isVisible(), 'the link');
    },
    async play({ phone, sleep, step }) {
      await sleep(1200);
      await phone.tap(link(phone, 'blinky-fab.zip'), { wait: 0 });
      await drawn(phone);
      step(1);
      await sleep(1700);
      await phone.tap(phone.page.locator('#fb-viewer button', { hasText: 'Top side' }), { wait: 1900 });
      step(2);
      await phone.page.evaluate(() => { closeOverlays((n) => n === 'session'); openFiles(); });
      await phone.page.waitForFunction(() => document.getElementById('files-git-count').textContent, null, { timeout: 8000 });
      await sleep(500);
      await phone.tap('#files-git', { wait: 1100 });
      await phone.tap(phone.page.locator('.git-row', { hasText: 'config.h' }), { wait: 3000 });
    },
  },

  // One terminal, two devices.
  'desk-to-phone': {
    layout: 'both', project: 'gripper',
    title: 'Start at the desk, carry on from the sofa',
    steps: ['Ask for something at the computer', 'The phone has the same terminal', 'Reply there; the computer keeps up'],
    files(proj) { put(proj, 'README.md', '# Gripper\n'); },
    windows: [
      { title: 'Grip force test', script: {
        seed: [{ user: 'Set up the grip force test', steps: [{ say: 'Ready. Say which jaws to run.' }] }],
        turns: [
          { steps: [{ tool: 'Bash', input: { command: 'python bench/grip.py --jaw soft' }, out: '20 cycles', ms: 1300 }, { say: 'Soft jaw: **18.4 N** on average, no slip in 20 cycles.' }] },
          { steps: [{ tool: 'Bash', input: { command: 'python bench/grip.py --jaw hard' }, out: '20 cycles', ms: 1300 }, { say: 'Hard jaw: **22.9 N**, but it slipped twice. The soft jaw is the safer pick.' }] },
        ],
      } },
      { title: 'Bench log', script: quiet },
    ],
    async before({ desk, phone, sleep }) {
      await phone.open('Grip force test');
      await desk.open('Grip force test');
      await desk.page.click('#chat-toggle'); // messages instead of the raw screen
      await sleep(900);
    },
    async play({ desk, phone, sleep, until, step }) {
      const says = (d, t) => until(() => d.page.evaluate((x) => document.querySelector('#session-view').innerText.includes(x), t), t);
      await sleep(700);
      await desk.type('#chat-input', 'Run it with the soft jaw');
      await desk.page.keyboard.press('Enter');
      await says(phone, '18.4 N');
      step(1);
      await sleep(1900);
      step(2);
      await phone.tap('#chat-input', { wait: 200 });
      await phone.type('#chat-input', 'Now the hard jaw');
      await phone.tap('#chat-view .chat-send', { wait: 0 });
      await says(desk, '22.9 N');
      await sleep(2800);
    },
  },
};
