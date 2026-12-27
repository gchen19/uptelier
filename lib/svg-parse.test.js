'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const load = () => import('../public/viewers/svg-parse.js');
const svg = (s) => `<svg xmlns="http://www.w3.org/2000/svg">${s}</svg>`;
const times = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('');

test('an SVG that multiplies itself is refused, an ordinary one is not', async () => {
  const { repeatsTooMuch: much } = await load();
  const bomb = (ref) => svg(`<defs><rect id="r0"/>${times(12, (i) => `<g id="r${i + 1}">${ref(i).repeat(6)}</g>`)}</defs>${ref(12)}`);
  assert.ok(much(bomb((i) => `<use href="#r${i}"/>`)));
  assert.ok(much(bomb((i) => `<use xlink:href='#r${i}'></use>`)));
  assert.ok(much(bomb((i) => `<rect a=">" fill="url(#r${i})"/>`)));
  const chain = (ref, extra = '') => svg(`${extra}<defs><rect id="r0"/>${times(12, (i) => `<g id="r${i + 1}">${ref(i).repeat(6)}</g>`)}</defs>${ref(12)}`);
  const use = (i) => `<use href="#r${i}"/>`;
  assert.ok(much(chain((i) => `<use href="&#35;r${i}"/>`)) && much(chain((i) => `<use href="&#x23;r${i}"/>`)));
  assert.ok(much(chain(use, '<desc><![CDATA[ " ]]></desc>')) && much(`<?x " ?>${chain(use)}`));
  assert.ok(much(`<!DOCTYPE svg [<!ENTITY a "x"><!ENTITY b "&a;&a;">]>${svg('<text>&b;</text>')}`));
  assert.ok(much(`<!DOCTYPE svg [<!ENTITY a "<rect/>">]>${svg('&a;')}`));
  assert.ok(much(`<!DOCTYPE svg [<!ENTITY h "#">]>${chain((i) => `<use href="&h;r${i}"/>`)}`));
  assert.ok(much(chain((i) => `<rect class="c${i}"/>`, `<style>${times(13, (i) => `.c${i}{mask:url(#r${i})}`)}</style>`)));
  assert.ok(much(svg(times(12, (i) => `<marker id="m${i + 1}"><path d="M0 0 1 1 2 2 3 3 4 4 5 5 6 6" marker-mid="url(#m${i})"/></marker>`) + '<path d="M0 0 1 1 2 2 3 3 4 4 5 5" marker-mid="url(#m12)"/>')));
  // As drawing programs write them.
  assert.ok(!much(`<!DOCTYPE svg [<!ENTITY ns_svg "http://www.w3.org/2000/svg">]><svg xmlns="&ns_svg;"><style>.a{fill:url(#g)}</style><linearGradient id="g"><stop/></linearGradient>${'<path class="a" d="M0 0 1 1"/>'.repeat(20000)}</svg>`));
  // A map: one symbol, many times.
  assert.ok(!much(svg(`<symbol id="s">${'<path d="M0 0"/>'.repeat(20)}</symbol>${'<use href="#s"/>'.repeat(50000)}`)));
  assert.ok(!much(svg('<g id="a"><use href="#a"/></g><use href="#gone"/>')), 'in a circle, or to nothing');
  assert.ok(!much(svg('<rect/>')));
  for (const f of ['../e2e/fixtures', '../public']) {
    for (const n of fs.readdirSync(path.join(__dirname, f), { recursive: true })) if (/\.svg$/i.test(n)) assert.ok(!much(fs.readFileSync(path.join(__dirname, f, n), 'utf8')), n);
  }
});

test('looking takes no longer than the text is long', async () => {
  const { repeatsTooMuch: much } = await load();
  const t0 = performance.now();
  much(svg(`<use/>${'<a "'.repeat(300000)}`)); much(svg('<g><use/>'.repeat(200000))); much(`<svg><use/>${"<a b='".repeat(300000)}`);
  much(`<svg ${'a="1" '.repeat(300000)}><use href="#x"/></svg>`);
  assert.ok(performance.now() - t0 < 5000);
});
