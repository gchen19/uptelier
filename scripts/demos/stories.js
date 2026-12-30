// What each README demo shows. See record.js.
//   files({ proj, next, run })  puts the project on disk, and in `next` the files
//                            the agent's script copies into it later
//   windows                  the terminals: an agent's script (agent.js) or a command
//   gif                      { fps, colors }, for a picture that would be too heavy
//   before / play            driving the app; step(n) moves the caption on

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const FIXTURES = path.join(__dirname, '..', '..', 'e2e', 'fixtures', 'viewers');
const put = (proj, rel, data) => { const f = path.join(proj, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
// A file kept in files/ (made by the programs in sources/).
const stock = (name) => { const b = fs.readFileSync(path.join(__dirname, 'files', name)); return name.endsWith('.json.gz') ? zlib.gunzipSync(b) : b; };
const shown = (page, sel, text) => page.evaluate(([s, t]) => { const e = document.querySelector(s); return !!e && !e.hidden && e.innerText.includes(t); }, [sel, text]);
// The file's name in the agent's last message that has it.
const link = (d, name) => d.page.locator('.file-link:visible', { hasText: name }).last();
const drawn = (d) => d.page.waitForFunction(() => { const b = document.querySelector('#fb-viewer-body'); return b && b.childElementCount > 0 && !b.querySelector(':scope > .loading-state, :scope > .error-state'); }, null, { timeout: 20000 });
const tool = (d, name) => d.page.locator('#fb-viewer-tools button', { hasText: name }).first();
// Back to the messages, as if by the button.
const close = (d, o) => d.tap('#fb-viewer-close', o);
// Ask about the open view: an arrow from a to b (parts of the picture), or none.
async function ask({ phone, sleep, until }, words, arrow) {
  await phone.tap('#fb-viewer-ask', { wait: 900 });
  if (arrow) {
    const pic = await phone.page.locator('.ask-pic canvas').boundingBox();
    const at = ([x, y]) => [pic.x + pic.width * x, pic.y + pic.height * y];
    await phone.tap('.ask-tool[data-tool="arrow"]', { wait: 250 });
    await phone.drag(arrow.map(at), 600);
  }
  await phone.type('.ask-text', words);
  await sleep(400);
  await phone.tap('.ask-send', { wait: 0 });
  await until(() => phone.page.evaluate(() => !document.querySelector('#ask-sheet')), 'the message to go');
}
const follows = ({ phone, until }) => until(() => phone.page.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => /^Updated/.test(t.textContent))), 'the view to follow');
const quiet = { seed: [{ user: 'Read the last bench log', steps: [{ say: 'All 12 runs are inside the limits.' }] }] };

module.exports = {
  // The agent made a part. Look at it, mark what is wrong, watch it change.
  'part-review': {
    layout: 'phone', project: 'gripper',
    title: 'Fix a part from your phone',
    steps: ['The agent names a file. Tap it.', 'Turn the real STEP model', 'Mark it up and ask for a change', 'The open view follows the new file'],
    files({ proj, next }) {
      put(proj, 'cad/jaw.step', stock('jaw.step'));
      put(next, 'jaw.step', stock('jaw-longer.step'));
      const script = fs.readFileSync(path.join(__dirname, 'sources', 'jaw.py'), 'utf8');
      put(proj, 'cad/jaw.py', script);
      put(next, 'jaw.py', script.replace('REACH = 26', 'REACH = 36'));
    },
    windows: [
      { title: 'Gripper jaw', script: {
        seed: [{ user: 'Design a jaw for the gripper: four M4 holes, one pad on top', steps: [
          { tool: 'Bash', input: { command: 'freecad cad/jaw.py' }, out: 'wrote cad/jaw.step' },
          { say: 'The jaw is ready: `cad/jaw.step`. It reaches 26 mm and mounts with four M4 screws.' }] }],
        turns: [{ steps: [
          { tool: 'Edit', input: { file_path: 'cad/jaw.py', old_string: 'REACH = 26', new_string: 'REACH = 36' }, ms: 400, copy: [['jaw.py', 'cad/jaw.py']] },
          { tool: 'Bash', input: { command: 'freecad cad/jaw.py' }, out: 'wrote cad/jaw.step', ms: 400, copy: [['jaw.step', 'cad/jaw.step']] },
          { say: 'Done. The jaw now reaches 36 mm: `cad/jaw.step`.' }] }],
      } },
      { title: 'Bench log', script: quiet },
    ],
    async before({ phone, until }) {
      await phone.open('Gripper jaw');
      await until(() => link(phone, 'jaw.step').isVisible(), 'the link');
    },
    async play(x) {
      const { phone, sleep, step } = x;
      await sleep(1300);
      await phone.tap(link(phone, 'jaw.step'), { wait: 0 });
      await drawn(phone);
      step(1);
      await sleep(700);
      await phone.drag([[250, 460], [130, 430], [90, 470], [215, 455]], 1900);
      await sleep(500);
      step(2);
      await ask(x, 'Make this arm 10 mm longer', [[0.74, 0.37], [0.95, 0.42]]);
      step(3);
      await follows(x);
      await sleep(3200);
    },
  },

  // Another agent stops for permission while you are busy with this one.
  'unblock-agent': {
    layout: 'phone', project: 'motor-driver',
    title: 'Unblock an agent from anywhere',
    steps: ['You are reading one agent', 'Another one needs a yes', 'See exactly what it wants to run', 'Answer, and it carries on'],
    files({ proj }) { put(proj, 'README.md', '# Motor driver\n'); },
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

  // The schematic says what a part is for; the layout shows it in the wrong place.
  'board-review': {
    layout: 'phone', project: 'sensor-node', gif: { fps: 10, colors: 128 },
    title: 'Review the schematic and the layout',
    steps: ['Open the KiCad schematic', 'C3 belongs to U2. Where is it on the board?', 'Too far away. Point and say so', 'The open layout follows'],
    files({ proj, next }) {
      put(proj, 'hw/sensor.kicad_sch', stock('sensor.kicad_sch'));
      put(proj, 'hw/sensor.kicad_pcb', stock('sensor.kicad_pcb'));
      put(next, 'moved.kicad_pcb', stock('sensor-moved.kicad_pcb'));
    },
    windows: [
      { title: 'Sensor node', script: {
        seed: [{ user: 'Draw the sensor node and lay out the board', steps: [
          { tool: 'Bash', input: { command: 'kicad-cli pcb drc hw/sensor.kicad_pcb' }, out: 'Found 0 violations' },
          { say: 'Both are ready to review, with no rule errors:\n\n- Schematic: `hw/sensor.kicad_sch`\n- Layout: `hw/sensor.kicad_pcb`' }] }],
        turns: [{ steps: [
          { tool: 'Bash', input: { command: 'python hw/place.py C3 --near U2.8' }, out: 'moved C3, 2 nets rerouted', ms: 500, copy: [['moved.kicad_pcb', 'hw/sensor.kicad_pcb']] },
          { say: 'C3 now sits right next to pin 8 of U2, and the rule check is still clean: `hw/sensor.kicad_pcb`.' }] }],
      } },
      { title: 'Bench log', script: quiet },
    ],
    async before({ phone, until }) {
      await phone.open('Sensor node');
      await until(() => link(phone, 'sensor.kicad_sch').isVisible(), 'the link');
    },
    async play(x) {
      const { phone, sleep, step } = x;
      await sleep(1300);
      await phone.tap(link(phone, 'sensor.kicad_sch'), { wait: 0 });
      await drawn(phone);
      await sleep(1100);
      await phone.pinch([170, 440], 2.6, 600);
      await phone.swipe([60, 480], [290, 330], 500); // the controller
      await sleep(2000);
      await close(phone, { wait: 500 });
      step(1);
      await phone.tap(link(phone, 'sensor.kicad_pcb'), { wait: 0 });
      await drawn(phone);
      await sleep(1200);
      await phone.pinch([170, 440], 1.45, 400);
      await phone.swipe([150, 560], [170, 480], 350); // C3 and U2
      await sleep(1600);
      step(2);
      await ask(x, 'Move C3 next to pin 8 of U2', [[0.22, 0.73], [0.66, 0.41]]);
      step(3);
      await follows(x);
      await sleep(3200);
    },
  },

  // A design that is too slow: see where, ask for the fix, see that it worked.
  'fpga-timing': {
    layout: 'phone', project: 'fir-filter',
    title: 'Fix the timing of an FPGA design',
    steps: ['Open the report: it misses 100 MHz', 'See the slowest path on the chip', 'Ask for a pipeline', 'The new build, in the same view'],
    files({ proj, next }) {
      put(proj, 'rtl/fir.v', fs.readFileSync(path.join(__dirname, 'sources', 'fir.v')));
      for (const [dir, v] of [[path.join(proj, 'build'), 'fir'], [next, 'fir-piped']]) {
        put(dir, 'fir.rpt', stock(`${v}.rpt`));
        put(dir, 'timing.json', stock(`${v}-timing.json`));
        put(dir, 'routed.json', stock(`${v}.json.gz`));
      }
      put(next, 'fir.v', fs.readFileSync(path.join(__dirname, 'sources', 'fir-piped.v')));
    },
    windows: [
      { title: 'FIR filter', script: {
        seed: [{ user: 'Build the filter for the iCE40 at 100 MHz', steps: [
          { tool: 'Bash', input: { command: 'make build' }, out: 'nextpnr: 56.98 MHz (FAIL at 100.00 MHz)' },
          { say: 'It fits, but it is **too slow**: 57 MHz instead of 100.\n\n- Report: `build/fir.rpt`\n- Floorplan: `build/routed.json`' }] }],
        turns: [{ steps: [
          { tool: 'Edit', input: { file_path: 'rtl/fir.v' }, out: 'Updated', ms: 500, copy: [['fir.v', 'rtl/fir.v']] },
          { tool: 'Bash', input: { command: 'make build' }, out: 'nextpnr: 107.89 MHz (PASS at 100.00 MHz)', ms: 900, copy: [['fir.rpt', 'build/fir.rpt'], ['timing.json', 'build/timing.json'], ['routed.json', 'build/routed.json']] },
          { say: 'It meets timing now: **107.9 MHz**. The sum has a register after each stage, so results come 4 clocks later: `build/fir.rpt`.' }] }],
      } },
      { title: 'Bench log', script: quiet },
    ],
    async before({ phone, until }) {
      await phone.open('FIR filter');
      await until(() => link(phone, 'routed.json').isVisible(), 'the link');
    },
    async play(x) {
      const { phone, sleep, step } = x;
      await sleep(1300);
      await phone.tap(link(phone, 'fir.rpt'), { wait: 0 });
      await drawn(phone);
      await sleep(2600);
      await close(phone, { wait: 500 });
      step(1);
      await phone.tap(link(phone, 'routed.json'), { wait: 0 });
      await drawn(phone);
      await sleep(1300);
      await phone.tap(tool(phone, 'Slowest paths'), { wait: 1000 });
      await phone.tap(phone.page.locator('#fb-viewer .net-row').first(), { wait: 2600 });
      step(2);
      await ask(x, 'Pipeline this sum so it meets 100 MHz');
      step(3);
      await follows(x);
      await sleep(3600);
    },
  },

  // Silicon: look at the layout, ask for a smaller one.
  'chip-layout': {
    layout: 'phone', project: 'pwm-chip', gif: { fps: 8, colors: 96 },
    title: 'Look at the silicon before it is made',
    steps: ['The layout is done. Open the GDS', 'Zoom in, down to the wires', 'Only a third is used. Ask for a smaller die', 'The same chip in 41% of the area'],
    files({ proj, next }) {
      put(proj, 'src/pwm_chip.v', fs.readFileSync(path.join(__dirname, 'sources', 'pwm_chip.v')));
      put(proj, 'gds/pwm_chip.gds.gz', stock('pwm_chip.gds.gz'));
      put(proj, 'gds/pwm_chip.lyp', fs.readFileSync(path.join(__dirname, 'sources', 'sky130.lyp')));
      put(next, 'small.gds.gz', stock('pwm_chip-small.gds.gz'));
    },
    windows: [
      { title: 'PWM chip', script: {
        seed: [{ user: 'Take the PWM block through to layout on sky130', steps: [
          { tool: 'Bash', input: { command: 'librelane config.json' }, out: 'DRC clean, LVS clean' },
          { say: 'The layout is done, DRC and LVS are clean: `gds/pwm_chip.gds.gz`. The die is 199 \u00d7 209 \u00b5m, and the logic fills 34% of it.' }] }],
        turns: [{ steps: [
          { tool: 'Edit', input: { file_path: 'config.json' }, out: 'Updated', ms: 500 },
          { tool: 'Bash', input: { command: 'librelane config.json' }, out: 'DRC clean, LVS clean', ms: 900, copy: [['small.gds.gz', 'gds/pwm_chip.gds.gz']] },
          { say: 'The die is now 125 \u00d7 135 \u00b5m, 41% of the area. DRC and LVS are still clean: `gds/pwm_chip.gds.gz`.' }] }],
      } },
      { title: 'Bench log', script: quiet },
    ],
    async before({ phone, until }) {
      await phone.open('PWM chip');
      await until(() => link(phone, 'pwm_chip.gds').isVisible(), 'the link');
    },
    async play(x) {
      const { phone, sleep, step } = x;
      await sleep(1300);
      await phone.tap(link(phone, 'pwm_chip.gds'), { wait: 0 });
      await drawn(phone);
      await sleep(1800);
      step(1);
      await phone.pinch([195, 430], 9, 900);
      await sleep(1700);
      await phone.tap(tool(phone, 'Fit'), { wait: 500 });
      await phone.pinch([195, 440], 0.93, 300); // no longer "fit": the next version keeps this scale
      await sleep(500);
      step(2);
      await ask(x, 'Only 34% used? Make the die smaller');
      step(3);
      await follows(x);
      await sleep(3600);
    },
  },

  // A slide raises a question; the answer ends up on the slide.
  'question-a-slide': {
    layout: 'phone', project: 'supply-rev-c',
    title: 'Question a slide, then change it',
    steps: ['Open the PowerPoint the agent made', 'Ask what is behind a slide', 'Read the answer', 'Have it put on the slide'],
    files({ proj, next }) {
      put(proj, 'slides/review.pptx', stock('review.pptx'));
      put(proj, 'bench/loss-3a.csv', 'part,watts\ninductor,0.62\nhigh-side FET,0.48\nlow-side FET,0.25\nrest,0.13\n');
      put(next, 'review.pptx', stock('review-loss.pptx'));
    },
    windows: [
      { title: 'Design review', script: {
        seed: [{ user: 'Make slides for the design review of the 5 V supply', steps: [
          { tool: 'Bash', input: { command: 'python slides/make.py' }, out: 'wrote slides/review.pptx' },
          { say: 'Four slides are ready: `slides/review.pptx`.' }] }],
        turns: [
          { steps: [
            { tool: 'Read', input: { file_path: 'bench/loss-3a.csv' }, out: '5 lines', ms: 600 },
            { say: 'At 3 A the supply loses **1.48 W**, and the inductor is the largest part:\n\n| Part | Loss |\n|---|---|\n| Inductor | 0.62 W |\n| High-side FET | 0.48 W |\n| Low-side FET | 0.25 W |\n| The rest | 0.13 W |\n\nThe new one is smaller, with more resistance. Measured in `bench/loss-3a.csv`, for slide 3 of `slides/review.pptx`.' }] },
          { steps: [
            { tool: 'Bash', input: { command: 'python slides/make.py' }, out: 'wrote slides/review.pptx', ms: 700, copy: [['review.pptx', 'slides/review.pptx']] },
            { say: 'Slide 3 now shows the loss by part, and its title says so: `slides/review.pptx`.' }] },
        ],
      } },
      { title: 'Bench log', script: quiet },
    ],
    async before({ phone, until }) {
      await phone.open('Design review');
      await until(() => link(phone, 'review.pptx').isVisible(), 'the link');
    },
    async play(x) {
      const { phone, sleep, until, step } = x;
      await sleep(1100);
      await phone.tap(link(phone, 'review.pptx'), { wait: 0 });
      await drawn(phone);
      await sleep(900);
      for (const n of [2, 3]) await phone.tap(phone.page.locator('.sl-strip > *').nth(n - 1), { wait: n === 3 ? 1500 : 900 });
      step(1);
      await ask(x, 'Why does it drop at 3 A?');
      await sleep(500);
      await close(phone, { wait: 0 });
      step(2);
      await until(() => shown(phone.page, '#session-view', '0.13 W'), 'the answer');
      await sleep(3200);
      step(3);
      await phone.tap(link(phone, 'review.pptx'), { wait: 0 });
      await drawn(phone);
      await sleep(500);
      if (!await phone.page.evaluate(() => /3 of 4|3 \/ 4/.test(document.querySelector('#fb-viewer').innerText))) await phone.tap(phone.page.locator('.sl-strip > *').nth(2), { wait: 700 });
      await ask(x, 'Show that breakdown on this slide');
      await follows(x);
      await sleep(3600);
    },
  },

  // Look at the boards you are about to pay for, and at what changed.
  'before-you-order': {
    layout: 'phone', project: 'blinky',
    title: 'Check the board before you order it',
    steps: ['Open the fabrication zip', 'See the finished board, both sides', 'Then read what changed'],
    files({ proj, run }) {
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
    files({ proj }) { put(proj, 'README.md', '# Gripper\n'); },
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
