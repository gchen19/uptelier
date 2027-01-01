#!/usr/bin/env node
'use strict';

// Has a library copied into public/vendor a known vulnerability? Dependabot and
// `npm audit` don't see those. Asks osv.dev, which gets names and versions only.
//
//   node scripts/check-vendored.js
//
// Exit code 1 if there is one, 2 if that could not be found out. Not covered: files
// without a VERSION.txt (listed at the end), and what a library has bundled itself.

const fs = require('fs');
const path = require('path');

const VENDOR = path.join(__dirname, '..', 'public', 'vendor');
const URL = 'https://api.osv.dev/v1/querybatch';

// A VERSION.txt starts with "name 1.2.3". More from npm may follow in the text as
// "@scope/name 1.2.3". -> [{ name, version }]
function packages(text) {
  const first = /^(@?[\w./-]+) (\d+\.\d+\.\d+[\w.-]*)/.exec(text);
  if (!first || !text.includes('npmjs.com/package/')) return [];
  const more = [...text.slice(first[0].length).matchAll(/(@[\w.-]+\/[\w.-]+) (\d+\.\d+\.\d+)/g)];
  return [first, ...more].map((m) => ({ name: m[1], version: m[2] }));
}

// -> { found: [{ name, version }], unknown: [folder or file] }
function vendored(dir = VENDOR) {
  const found = [], unknown = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    let text = '';
    if (e.isDirectory()) try { text = fs.readFileSync(path.join(dir, e.name, 'VERSION.txt'), 'utf8'); } catch (_) { /* none */ }
    const p = packages(text);
    if (p.length) found.push(...p); else unknown.push(e.name);
  }
  return { found, unknown };
}

// -> [{ name, version, ids }], those with a known vulnerability.
async function known(list, ask = fetch) {
  const queries = list.map(({ name, version }) => ({ package: { ecosystem: 'npm', name }, version }));
  const r = await ask(URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ queries }), signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`osv.dev answered ${r.status}`);
  const { results } = await r.json();
  if (!Array.isArray(results) || results.length !== list.length) throw new Error('osv.dev gave another number of answers');
  return list.map((p, i) => ({ ...p, ids: ((results[i] || {}).vulns || []).map((v) => v.id) })).filter((p) => p.ids.length);
}

async function main() {
  const { found, unknown } = vendored();
  const bad = await known(found);
  for (const p of bad) console.log(`${p.name} ${p.version}: ${p.ids.map((id) => `https://osv.dev/${id}`).join(' ')}`);
  console.log(`${found.length} libraries looked up, ${bad.length} with a known vulnerability. Not looked up: ${unknown.join(', ')}`);
  return bad.length ? 1 : 0;
}

if (require.main === module) main().then((c) => { process.exitCode = c; }, (e) => { console.error(`not checked: ${e.message}`); process.exitCode = 2; });
module.exports = { packages, vendored, known };
