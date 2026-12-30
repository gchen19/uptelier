'use strict';

// The color of the app's icon, one for each computer: somebody with Uptelier on
// several of them tells the home-screen icons, the browser tabs and the
// notifications apart by it. Chosen in Settings, kept in icon-color.json in the
// state folder.
//
// Each color is a set of files in public/icons/<id>/, drawn from brand/ by
// scripts/generate-icons.js; the default's stay in public/icons/. The address
// changes with the color, so no browser shows a kept icon of the color before.
//
//   const iconColor = createIconColor(dir)
//   iconColor.get()             -> one of COLORS
//   iconColor.set(id)           -> it; throws with .status for an unknown one
//   iconColor.dress(html)       the page's icons and the mark above the list
//   iconColor.manifest(file)    -> the web manifest's text
//   iconColor.path(name)        -> '/icons/plum/icon-192.png'

const fs = require('fs');
const path = require('path');

// icon: the U on the icon, and above the list on a light theme. dark: the same
// on a dark theme, where a dark U would be lost. sheet: the drawing in the bowl.
// The default has none for the list: there the mark takes the theme's colors.
// Told apart by lightness as well as hue, for color-blind readers; only
// Espresso and Ink are close.
const SHEET = '#1f5fbf';
const COLORS = [
  { id: 'driftwood', name: 'Driftwood', icon: '#7a6e5f', dark: null, sheet: SHEET },
  { id: 'blueprint', name: 'Blueprint', icon: '#1f5fbf', dark: '#4f8be8', sheet: '#1c222b' },
  { id: 'brick', name: 'Brick', icon: '#bd3320', dark: '#d9533f', sheet: SHEET },
  { id: 'amber', name: 'Amber', icon: '#e2a11c', dark: '#e2a11c', sheet: SHEET },
  { id: 'fern', name: 'Fern', icon: '#6c9c3c', dark: '#7caf49', sheet: SHEET },
  { id: 'teal', name: 'Teal', icon: '#0c6a70', dark: '#259aa1', sheet: SHEET },
  { id: 'plum', name: 'Plum', icon: '#5b3488', dark: '#9169c9', sheet: SHEET },
  { id: 'rose', name: 'Rose', icon: '#df6f99', dark: '#df6f99', sheet: SHEET },
  { id: 'espresso', name: 'Espresso', icon: '#4a3f36', dark: '#a08a75', sheet: SHEET },
  { id: 'ink', name: 'Ink', icon: '#2f3742', dark: '#8594aa', sheet: SHEET },
];
const DEFAULT = COLORS[0];
const byId = (id) => COLORS.find((c) => c.id === id);

const folder = (color) => (color === DEFAULT ? '/icons/' : `/icons/${color.id}/`);
// Not the notification badge: Android paints that one itself.
const ICONS = /"\/icons\/((?:icon|favicon)[\w-]*\.(?:png|svg))"/g;
const markStyle = (color) => (color.dark ? `--mark:${color.icon};--mark-dark:${color.dark}` : '');

function createIconColor(dir) {
  const file = path.join(dir, 'icon-color.json');

  // Read each time: another server on this computer may have set it.
  function get() {
    try { return byId(JSON.parse(fs.readFileSync(file, 'utf8')).color) || DEFAULT; } catch (_) { return DEFAULT; }
  }

  function set(id) {
    const color = byId(id);
    if (!color) throw Object.assign(new Error('No such color'), { status: 400 });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ color: id }), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return color;
  }

  const recolor = (text, color) => text.replace(ICONS, (_, name) => `"${folder(color)}${name}"`);
  const dress = (html, color = get()) => recolor(html, color)
    .replace('<svg class="header-mark"', `$& style="${markStyle(color)}"`);

  return {
    get,
    set,
    dress,
    manifest: (manifestFile) => recolor(fs.readFileSync(manifestFile, 'utf8'), get()),
    path: (name) => folder(get()) + name,
    // What Settings shows.
    list: () => ({ color: get().id, colors: COLORS.map((c) => ({ id: c.id, name: c.name, icons: folder(c), mark: markStyle(c) })) }),
  };
}

module.exports = { COLORS, DEFAULT, createIconColor };
