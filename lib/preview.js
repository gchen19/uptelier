'use strict';

// What an HTML preview may see and reach. The page is somebody else's code (a
// download, an agent's output) running on the owner's phone with a token for
// files on this machine, so it gets the files a page needs and no way to send
// them anywhere:
//
//   scopeFor()  which folder the token stands for: the page's git repository,
//               else the page's own folder. A home folder is never opened up;
//               a page lying right in it gets the page assets beside it.
//   mayServe()  within that, no dotfiles and nothing in a dot folder.
//   csp()       network access limited to the preview itself, plus the usual
//               library CDNs for scripts, styles and fonts. `network: true`
//               lifts it.
//
// Ways out that a Content-Security-Policy doesn't close:
//   navigating itself to another site: the page is only ever shown in a frame,
//     whose parent says where frames may go (inFrame(), preview-tab.html)
//   WebRTC and <link rel=prerender>: connections(), in a recent Chrome. (CSP's
//     own "webrtc 'block'" does nothing in Chrome 156.) Elsewhere open.
//   the CDNs: they serve anybody's packages and count requests, so the
//     addresses asked for can carry something. See security.md.

const fs = require('fs');
const path = require('path');

const PAGE_ASSET = /\.(x?html?|css|m?js|wasm|map|svg|png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|mp4|webm|mp3|ogg|wav)$/i;

const inside = (root, p) => {
  const rel = path.relative(root, p);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
};
const hidden = (rel) => rel.split(path.sep).some((s) => s.startsWith('.'));

// page, windowRoot, home: real paths, the page inside the window's root.
// -> { root, flat }; flat: only page assets directly in root.
function scopeFor(page, windowRoot, home, exists = fs.existsSync) {
  const wide = (d) => inside(d, home); // home itself, or a folder around it
  const dir = path.dirname(page);
  for (let d = dir; !wide(d); d = path.dirname(d)) {
    if (exists(path.join(d, '.git'))) {
      // Never wider than the window's own root, if that is a part of the repo.
      const root = inside(windowRoot, d) ? d : windowRoot;
      if (!hidden(path.relative(root, dir))) return { root, flat: false };
      break;
    }
    if (path.dirname(d) === d) break;
  }
  return { root: dir, flat: wide(dir) };
}

// real: the realpath of what is asked for. pages: real paths of the pages the
// token was issued for (one may itself be named with a dot).
function mayServe({ root, flat, only, pages }, real) {
  if (!inside(root, real)) return false;
  if (only) return pages.has(real); // a page outside the project: just that
  if (pages && pages.has(real)) return true;
  const rel = path.relative(root, real);
  if (hidden(rel)) return false;
  return !flat || (!rel.includes(path.sep) && PAGE_ASSET.test(rel));
}

const CDN = ['cdn.jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com', 'esm.sh', 'cdn.tailwindcss.com', 'code.jquery.com', 'cdn.plot.ly', 'd3js.org',
  'fonts.googleapis.com', 'fonts.gstatic.com'].map((h) => `https://${h}`).join(' ');
const HOST_OK = /^([A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(:\d{1,5})?$/;

function csp(headers, { network = false } = {}) {
  const sandbox = 'sandbox allow-scripts allow-forms allow-modals allow-downloads';
  if (network) return `${sandbox} allow-popups`;
  // No allow-popups: a new window is a request to any address there is.
  // 'self' is not reliable on a page whose origin is opaque, so the address
  // the page was asked for under is spelled out too.
  const own = ["'self'"];
  for (const v of [headers.host, headers['x-forwarded-host']]) {
    const h = String(v || '').split(',')[0].trim();
    if (HOST_OK.test(h)) own.push(`http://${h}`, `https://${h}`);
  }
  const src = `${[...new Set(own)].join(' ')} data: blob:`;
  return [
    sandbox,
    `default-src ${src} 'unsafe-inline' 'unsafe-eval'`,
    `script-src ${src} 'unsafe-inline' 'unsafe-eval' ${CDN}`,
    `style-src ${src} 'unsafe-inline' ${CDN}`,
    `font-src ${src} ${CDN}`,
    `form-action ${src}`,
  ].join('; ');
}

// Connection-Allowlist: every connection the page causes, of whatever kind,
// goes here or nowhere. null: any.
const connections = ({ network = false } = {}) => (network ? null : `(response-origin ${CDN.split(' ').map((u) => `"${u}"`).join(' ')})`);

// Asked for as a page of its own (a tab, not a frame)? -> where to go instead.
function inFrame(headers, url, { network = false } = {}) {
  // "empty" is a tab too: through a service worker from before it left these alone.
  const dest = headers['sec-fetch-dest'];
  const tab = dest === 'document' || (headers['sec-fetch-mode'] === 'navigate' && !/^(?:i?frame|embed|object)$/.test(dest || ''));
  return !network && tab ? `/preview-tab.html#${url}` : null;
}

// A previewed file asked for as a script by the dashboard itself. The page's own
// requests come from its opaque origin, which is "another site".
const asOurScript = (headers) => headers['sec-fetch-site'] === 'same-origin' && /^(script|(shared|service)?worker)$/.test(headers['sec-fetch-dest'] || '');

module.exports = { scopeFor, mayServe, csp, connections, inFrame, asOurScript };
