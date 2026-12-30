'use strict';

// The dashboard's page as it is served: index.html with the versions filled in.
//
// Every "?v=auto" behind a script or style sheet becomes a hash of that file. A
// browser keeps those for weeks, so the address has to change with the content;
// a number raised by hand was forgotten twice, and phones drew the page with
// the styles of another day.
// And the page is told its own version (<meta name="uptelier-page">), a hash of
// all that. The server names its version on /api/reload-events: a page that a
// phone brings back from its cache can see that it is an old one.
//
//   const page = createPage(publicDir, { iconColor })   (lib/icon-color.js; optional)
//   page.read()           -> { html, version, told, tag }; told: it has that <meta>.
//                            tag: the version, and the icon's color. A new color
//                            is no new version: open pages needn't reload for it.
//   page.versionOf(path)  -> the hash for "?v=", or null (no such file)
//   page.serve            the middleware for / and /index.html
//
// The files are looked at each time (a stat) and read again when they change.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const VERSIONED = /(["'])([\w./-]+\.(?:js|css))\?v=\w+\1/g;
const SELF = '<meta name="uptelier-page" content="';
const hash = (data) => crypto.createHash('sha256').update(data).digest('hex').slice(0, 16);

function createPage(publicDir, { iconColor } = {}) {
  const files = new Map(); // file -> { stamp, version }
  function versionOf(urlPath) {
    // (From '/', so ".." can't lead out.)
    const file = path.join(publicDir, path.normalize(`/${urlPath}`));
    try {
      const st = fs.statSync(file);
      const stamp = `${st.mtimeMs}:${st.size}`;
      let had = files.get(file);
      if (!had || had.stamp !== stamp) files.set(file, had = { stamp, version: hash(fs.readFileSync(file)) });
      return had.version;
    } catch (_) { files.delete(file); return null; }
  }

  let source = null; // index.html as last read: { version, text, assets }
  let made = null;   // what became of it: { key, html, version }
  function read() {
    const own = versionOf('index.html');
    if (!own) throw new Error('index.html cannot be read');
    if (!source || source.version !== own) {
      const text = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
      source = { version: own, text, assets: [...new Set([...text.matchAll(VERSIONED)].map((m) => m[2]))] };
    }
    const versions = new Map(source.assets.map((a) => [a, versionOf(a)]));
    const color = iconColor && iconColor.get();
    const key = [own, color && color.id, ...versions.values()].join();
    if (!made || made.key !== key) {
      const html = source.text.replace(VERSIONED, (_, q, file) => `${q}${file}?v=${versions.get(file) || 'none'}${q}`);
      const version = hash(html);
      const told = html.replace(`${SELF}"`, `${SELF}${version}"`);
      made = {
        key, version, told: html.includes(SELF), tag: color ? `${version}-${color.id}` : version,
        html: color ? iconColor.dress(told, color) : told,
      };
    }
    return made;
  }

  let gz = { tag: '', body: null };
  function serve(req, res, next) {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !/^\/(index\.html)?$/.test(req.path)) return next();
    let page;
    try { page = read(); } catch (_) { return next(); }
    // Asked for each time, answered with a 304 when it is still this one.
    res.set({ 'Cache-Control': 'public, max-age=0', Vary: 'Accept-Encoding', ETag: `W/"${page.tag}"` }).type('html');
    if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return res.send(page.html);
    if (gz.tag !== page.tag) gz = { tag: page.tag, body: zlib.gzipSync(page.html, { level: 9 }) };
    res.set('Content-Encoding', 'gzip').send(gz.body);
  }

  return { read, versionOf, serve };
}

module.exports = { createPage };
