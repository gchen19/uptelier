// Gzip for the static text assets and WebAssembly (#144 follow-up). express.static sends
// public/ uncompressed, and the vendored xterm.js alone is ~0.5MB: over a long,
// lossy tailnet path (a phone abroad, ~300ms RTT) that download failed outright.
// Gzipped it is about a quarter of that.
//
// Deliberately small and dependency-free (no `compression` package: a new
// native-free dep still means an npm ci on every host). It handles only GET/HEAD
// for a fixed set of extensions under `root`, compresses each file once per
// mtime, and falls through to express.static for everything else -- including
// clients that don't accept gzip, so behaviour there is unchanged.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const TYPES = {
  '.js': 'application/javascript; charset=UTF-8',
  '.mjs': 'application/javascript; charset=UTF-8',
  // Without this exact type WebAssembly.instantiateStreaming refuses it.
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=UTF-8',
  '.html': 'text/html; charset=UTF-8',
  '.json': 'application/json; charset=UTF-8',
  '.webmanifest': 'application/manifest+json; charset=UTF-8',
  '.svg': 'image/svg+xml',
};
const MIN_BYTES = 1024; // not worth it below this

// Cache lifetime (#146). Each revalidation is a round trip, and on HTTP/1.1
// through tailscale serve often a fresh TCP+TLS connection too (~1s at 300ms
// RTT). Versioned URLs (?v=<hash of the file>, see lib/page.js) can be kept for
// long, if it is that content they get: an old page asks for old versions, and
// today's file kept under one of those would stay wrong for weeks. Vendored
// libraries change only with a deliberate re-vendor, so a day is safe.
// Everything else revalidates every time.
function cacheControlFor(req, versionOf) {
  if (versionOf && req.query && req.query.v !== undefined && req.query.v === versionOf(req.path)) return 'public, max-age=2592000';
  if (/^\/vendor\//.test(req.path)) return 'public, max-age=86400';
  return 'public, max-age=0';
}

// Does the client already hold this version? If-None-Match wins over the date.
function isFresh(headers, etag, mtimeMs) {
  const inm = headers['if-none-match'];
  if (inm) return inm.split(',').some((t) => t.trim() === etag || t.trim() === '*');
  const since = Date.parse(headers['if-modified-since'] || '');
  return Math.floor(mtimeMs / 1000) * 1000 <= since; // NaN: no
}

// maxCacheEntries: enough for all of public/, or the largest file (the 7.6 MB
// CAD kernel, about a second of work) would be pushed out and done again.
function staticGzip(root, { maxCacheEntries = 512, gzip = zlib.gzip, versionOf } = {}) {
  const rootAbs = path.resolve(root);
  const cache = new Map(); // abs path -> { etag, gz: Promise<Buffer> }, least recently used first

  function compressed(abs, etag) {
    let hit = cache.get(abs);
    if (!hit || hit.etag !== etag) {
      // The promise is kept, so requests arriving meanwhile share the work.
      const gz = fs.promises.readFile(abs).then((buf) => new Promise((ok, no) => {
        gzip(buf, { level: 9 }, (err, out) => (err ? no(err) : ok(out)));
      }));
      hit = { etag, gz };
      const mine = hit;
      gz.catch(() => { if (cache.get(abs) === mine) cache.delete(abs); });
    }
    cache.delete(abs);
    cache.set(abs, hit);
    if (cache.size > maxCacheEntries) cache.delete(cache.keys().next().value);
    return hit.gz;
  }

  return function staticGzipMiddleware(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next();
    let rel;
    try { rel = decodeURIComponent(req.path); } catch (_) { return next(); }
    if (rel.endsWith('/')) rel += 'index.html';
    const type = TYPES[path.extname(rel).toLowerCase()];
    if (!type) return next();
    const abs = path.resolve(rootAbs, '.' + rel);
    if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) return next(); // traversal

    fs.stat(abs, (err, st) => {
      if (err || !st.isFile() || st.size < MIN_BYTES) return next();
      const etag = `W/"gz-${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
      const head = () => {
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Cache-Control', cacheControlFor(req, versionOf));
        res.setHeader('ETag', etag);
        res.setHeader('Last-Modified', new Date(st.mtimeMs).toUTCString());
      };
      if (isFresh(req.headers, etag, st.mtimeMs)) { head(); res.statusCode = 304; return res.end(); }
      compressed(abs, etag).then((gz) => {
        head();
        res.setHeader('Content-Type', type);
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', gz.length);
        res.end(req.method === 'HEAD' ? undefined : gz);
      }, () => next());
    });
  };
}

module.exports = staticGzip;
module.exports.cacheControlFor = cacheControlFor;
