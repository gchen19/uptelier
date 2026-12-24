const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const load = () => import('../public/viewers/highlight-core.js');
const has = (parts, cls, text) => parts.some(([c, t]) => c === cls && t === text);

const SAMPLES = {
  'top.sv': '`timescale 1ns/1ps\n(* keep *) module top #(parameter W = 8) (input logic clk, output logic [W-1:0] q);\n  // count\n  always_ff @(posedge clk) q <= q + 8\'hFF; /* open\n  */ initial $display("x %d", q);\nendmodule\n',
  'top.vhd': 'library ieee; -- std\nentity Top is port (clk : in std_logic); end entity;\narchitecture rtl of Top is begin q <= \'1\' when rising_edge(clk) else x"FF"; end;\n',
  'io.xdc': '# clock\ncreate_clock -period 10.000 -name sys [get_ports clk]\nset_property PACKAGE_PIN E3 [get_ports {led[0]}] ;# pin\nset x $env(HOME)\n',
  'a.py': '@decorator\ndef f(x: int) -> str:\n    """doc\n    string"""\n    return f"{x}" # hi\n',
  'main.ino': '#include <Wire.h>\n#define LED 13\nvoid setup() { pinMode(LED, OUTPUT); float a = 1.5e-3f; char c = \'x\'; } // end\n',
  'lib.rs': '#[derive(Debug)]\nfn main() { let x: u32 = 0xFF; println!("{}", x); let c = \'a\'; }\nfn g<\'a>(s: &\'a str) {}\n',
  'x.ts': 'const re = /a\\/b[/]/g; const t = `multi\n${line}`; export async function go(a: string) { return a / 2; }\n',
  'a.json': '{ "name": "x", "n": -1.5e3, "ok": true, "s": "a\\"b" }\n',
  'a.yml': 'key: value # c\nlist:\n  - name: "x"\n    run: 3\n---\n',
  'a.toml': '[tool.x]\nname = "a"\nv = 1.2\n',
  'README.md': '# Title\n\ntext `code` **bold** [l](u)\n\n```c\nint x; // # not a title\n```\n- [ ] item\n',
  'run.sh': '#!/bin/bash\nfor f in *.v; do echo "$f" ${x} # note\ndone\necho a#b\n',
  'a.ps1': '<# block\n#>\nfunction Get-Thing { param([string]$Name) Write-Host "Hi `"$Name`"" -NoNewline }\n',
  'part.scad': 'module foot(h=5) { translate([0,0,h]) cylinder(d=10, h=h, $fn=64); } // foot\n',
  'p.gcode': '; start\nG1 X10.5 Y-3 F1500 (move)\nM104 S200\n',
  'amp.cir': '* amplifier\nR1 in out 10k\nC1 out 0 4.7uF\n.tran 1u 10m\nVin in 0 SIN(0 1 1meg) ; src\n.end\n',
  'b.kicad_sch': '(kicad_sch (version 20231120) (symbol (lib_id "R") (at -10.5 20 0)))\n',
  'stm32.ld': 'MEMORY { FLASH (rx) : ORIGIN = 0x08000000, LENGTH = 512K }\nSECTIONS { .text : { KEEP(*(.isr_vector)) } > FLASH }\n',
  'boot.s': '.global _start\n_start:\n  ldr r0, =0x20000000 @ stack\n  mov r1, #5\n  b _start\n',
  Makefile: 'CC := gcc\nall: main.o\n\t$(CC) -o $@ $< # link\nifeq ($(X),1)\nendif\n',
  'fix.patch': 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n same\n',
  'a.xml': '<?xml version="1.0"?>\n<!-- c --><a href="x>y" b=\'1\'>t &amp; u<br/></a>\n',
  'x.unknown': 'nothing here',
};

test('highlight: the pieces are always exactly the text', async () => {
  const { tokenize } = await load();
  for (const [f, s] of Object.entries(SAMPLES)) {
    for (let cut = s.length; cut >= 0; cut -= 7) { // cut anywhere: files are half-written, comments unclosed
      const t = s.slice(0, cut);
      const p = tokenize(t, f);
      if (p) assert.strictEqual(p.map((x) => x[1]).join(''), t, `${f} at ${cut}`);
    }
  }
  assert.strictEqual(tokenize(SAMPLES['x.unknown'], 'x.unknown'), null);
});

test('highlight: the engineering languages colour what matters', async () => {
  const { tokenize } = await load();
  const t = (f) => tokenize(SAMPLES[f], f);
  let p = t('top.sv');
  assert.ok(has(p, 'k', 'always_ff') && has(p, 'n', "8'hFF") && has(p, 'c', '// count') && has(p, 'f', '$display') && has(p, 'p', '`timescale') && has(p, 't', 'logic'));
  p = t('top.vhd');
  assert.ok(has(p, 'k', 'entity') && has(p, 'c', '-- std') && has(p, 't', 'std_logic') && has(p, 's', "'1'"));
  p = t('io.xdc');
  assert.ok(has(p, 't', 'create_clock') && has(p, 'v', '-period') && has(p, 'c', '# clock') && has(p, 'c', '# pin') && has(p, 'n', '10.000'));
  p = t('main.ino');
  assert.ok(has(p, 'p', '#include') && has(p, 's', ' <Wire.h>') && has(p, 't', 'void') && has(p, 'v', 'LED'));
  p = t('lib.rs');
  assert.ok(has(p, 'p', 'println!') && has(p, 's', "'a'") && has(p, 'v', "'a"));
  p = t('x.ts');
  assert.ok(has(p, 's', '/a\\/b[/]/g') && has(p, 'k', 'export'));
  p = t('a.json');
  assert.ok(has(p, 'v', '"name"') && has(p, 's', '"x"') && has(p, 'k', 'true'));
  p = t('run.sh');
  assert.ok(has(p, 'c', '# note') && !p.some(([c, x]) => c === 'c' && x === '#b'));
  p = t('a.ps1');
  assert.ok(has(p, 'v', '$Name') && has(p, 'f', 'Write-Host') && has(p, 's', '"Hi `"$Name`""'));
  p = t('amp.cir');
  assert.ok(has(p, 'c', '* amplifier') && has(p, 'n', '4.7uF') && has(p, 'k', '.tran') && has(p, 'f', 'R1'));
  p = t('b.kicad_sch');
  assert.ok(has(p, 'k', 'symbol') && has(p, 'n', '-10.5'));
  p = t('p.gcode');
  assert.ok(has(p, 'k', 'G1') && has(p, 'n', '-3') && has(p, 'c', '(move)'));
  p = t('fix.patch');
  assert.ok(has(p, 'a', '+new') && has(p, 'd', '-old') && has(p, 'h', '@@ -1 +1 @@'));
  p = t('boot.s');
  assert.ok(has(p, 'f', '_start:') && has(p, 'c', '@ stack') && has(p, 'n', '#5'));
  p = t('Makefile');
  assert.ok(has(p, 'v', 'CC') && has(p, 'f', 'all') && has(p, 'v', '$(CC)'));
});

test('highlight: finds the language from names, fences and shebangs', async () => {
  const { languageOf } = await load();
  assert.strictEqual(languageOf('src/Makefile'), 'make');
  assert.strictEqual(languageOf('CMakeLists.txt'), 'cmake');
  assert.strictEqual(languageOf('verilog'), 'verilog');
  assert.strictEqual(languageOf('systemverilog'), 'verilog');
  assert.strictEqual(languageOf('tool', '#!/usr/bin/env python3\n'), 'python');
  assert.strictEqual(languageOf('notes.txt'), null);
  assert.strictEqual(languageOf('constructor'), null);
});

test('highlight: a megabyte is quick, more stays plain', async () => {
  const { tokenize } = await load();
  for (const f of ['top.sv', 'x.ts', 'a.xml', 'run.sh', 'b.kicad_sch', 'a.json']) {
    const big = SAMPLES[f].repeat(Math.ceil(1024 * 1024 / SAMPLES[f].length));
    const t0 = performance.now();
    tokenize(big, f);
    assert.ok(performance.now() - t0 < 2500, `${f} took ${Math.round(performance.now() - t0)} ms`);
  }
  // Shapes that make careless patterns quadratic.
  for (const evil of ['/'.repeat(5e5), '"'.repeat(5e5), 'a '.repeat(3e5), '('.repeat(5e5), '[ '.repeat(3e5), '<a '.repeat(2e5), "'".repeat(5e5), ' '.repeat(1e6), '- '.repeat(4e5)]) {
    for (const f of ['x.ts', 'a.yml', 'a.xml', 'README.md', 'Makefile', 'a.toml', 'top.vhd']) {
      const t0 = performance.now();
      tokenize(evil, f);
      assert.ok(performance.now() - t0 < 3000, `${f} on ${JSON.stringify(evil.slice(0, 6))} took ${Math.round(performance.now() - t0)} ms`);
    }
  }
  assert.strictEqual(tokenize('x '.repeat(700000), 'a.c'), null);
});

test('highlight: every colour is readable in every theme', () => {
  const pub = path.join(__dirname, '..', 'public');
  const css = fs.readFileSync(path.join(pub, 'style.css'), 'utf8');
  const hl = fs.readFileSync(path.join(pub, 'viewers', 'highlight.css'), 'utf8');
  const vars = (block) => Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const dark = vars(hl.match(/:root \{([^}]*)\}/)[1]);
  const lightRule = hl.match(/((?:\[data-theme="\w+"\],? ?)+)\{([^}]*)\}/);
  const themes = [...css.matchAll(/\n\[data-theme="(\w+)"\] \{([^}]*)\}/g)].map((m) => [m[1], vars(m[2])]).filter(([, v]) => v['--bg']);
  assert.ok(themes.length >= 7);
  for (const [name, v] of themes) {
    const h = lightRule[1].includes(`"${name}"`) ? { ...dark, ...vars(lightRule[2]) } : dark;
    const light = /color-scheme:\s*light/.test(css.match(new RegExp(`\\n\\[data-theme="${name}"\\] \\{([^}]*)\\}`))[1]);
    assert.strictEqual(light, lightRule[1].includes(`"${name}"`), `${name}: light themes need the light colours`);
    const k = parseFloat(h['--hl-mix']) / 100, text = rgb(v['--text']);
    for (const c of ['s', 'n', 'k', 't', 'p', 'f', 'v', 'o']) {
      const mix = rgb(h[`--hl-${c}`]).map((x, i) => x * k + text[i] * (1 - k));
      for (const bg of ['--bg', '--surface']) { const r = ratio(mix, rgb(v[bg])); assert.ok(r >= 4.5, `${name} ${c} on ${bg}: ${r.toFixed(2)}`); }
    }
  }
});

test('text made to be slow is coloured quickly', async () => {
  const { tokenize } = await load();
  const nasty = ['${', '$(', '"\\', '(', '/*', '<a ', '1e'].map((s) => s.repeat(40000));
  for (const name of ['a.sh', 'a.tcl', 'Makefile', 'a.ps1', 'a.py', 'a.sv']) for (const t of nasty) {
    const at = Date.now();
    tokenize(t, name);
    assert.ok(Date.now() - at < 1500, `${name} ${t.slice(0, 4)}: ${Date.now() - at} ms`);
  }
});
