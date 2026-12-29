'use strict';

// The dashboard's Content-Security-Policy. A script running in this origin can
// type into shells, so what may run is named: the files served from here, and
// the inline scripts and onclick="..." that stand in our own pages, by hash.
// Everything that shows foreign text (chat, viewers, file names) escapes or
// sanitizes it; if one of them ever misses something, the markup that gets
// through still can't run.
//
//   pageCsp(publicDir, page)(urlPath) -> header value
//
// The hashes are read off the pages, again when a page changes: nobody has to
// keep a list. index.html is not sent as it is in the file: `page` (lib/page.js)
// says how. An inline script made by script (innerHTML with an onclick) is
// refused by design; use addEventListener.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Only itself may frame the app: a hostile page could overlay it and steer taps
// onto a terminal. And the app frames only itself: a previewed page can't leave
// for another site with what it read in the URL.
const FRAMES = "frame-ancestors 'self'; frame-src 'self' blob: data:";
// wasm: STEP files and pictures in PDFs. blob: workers that vendored libraries
// make of their own code.
const SELF = "'self' 'wasm-unsafe-eval'";
// The CAD library's glue code is put together at run time (embind). It lives in
// a worker, which goes by the policy its own file came with.
const EVAL = new Set(['/viewers/cad-worker.js']);
const REST = "worker-src 'self' blob:; object-src 'none'; base-uri 'self'";

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'" };
const decode = (s) => s.replace(/&(amp|lt|gt|quot|#39|apos);/g, (_, e) => ENTITIES[e]);
const hash = (s) => `'sha256-${crypto.createHash('sha256').update(s, 'utf8').digest('base64')}'`;

// Our own pages only: this is no HTML parser.
function inlineHashes(html) {
  const text = html.replace(/\r\n?/g, '\n'); // as the browser reads it
  const out = new Set();
  const markup = text.replace(/<!--[\s\S]*?-->/g, '').replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (_, attrs, body) => {
    if (!/\ssrc\s*=/i.test(attrs)) out.add(hash(body));
    return '';
  });
  for (const tag of markup.match(/<[a-z][^\s>]*(?:\s+[^\s=>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*\s*\/?>/gi) || []) {
    for (const m of tag.matchAll(/\son[a-z]+\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) out.add(hash(decode(m[1] === undefined ? m[2] : m[1])));
  }
  return [...out];
}

function pageCsp(publicDir, page) {
  const seen = new Map(); // file -> { stamp, value }
  const plain = `${FRAMES}; script-src ${SELF}; ${REST}`;
  return (urlPath) => {
    if (EVAL.has(urlPath)) return `${FRAMES}; script-src ${SELF} 'unsafe-eval'; ${REST}`;
    const name = urlPath === '/' ? 'index.html' : (/^\/([A-Za-z0-9_-]+\.html)$/.exec(urlPath) || [])[1];
    if (!name) return plain;
    const file = path.join(publicDir, name);
    try {
      const made = page && name === 'index.html' ? page.read() : null;
      const st = made ? null : fs.statSync(file);
      const stamp = made ? made.version : `${st.mtimeMs}:${st.size}`;
      let had = seen.get(name);
      if (!had || had.stamp !== stamp) {
        const hashes = inlineHashes(made ? made.html : fs.readFileSync(file, 'utf8')).join(' ');
        seen.set(name, had = { stamp, value: `${FRAMES}; script-src ${SELF} 'unsafe-hashes' ${hashes}; ${REST}` });
      }
      return had.value;
    } catch (_) { return plain; }
  };
}

module.exports = { pageCsp, inlineHashes, FRAMES };
