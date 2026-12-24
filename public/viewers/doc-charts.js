// Charts in a Word file, drawn as pictures with the slide viewer's chart code.
import { relsOf } from './ooxml.js';
import { find } from './xml.js';
import { parseChart } from './chart-parse.js';
import { parseScheme } from './dml-color.js';
import { drawChart } from './chart-draw.js';
import { rewritePart } from './doc-parse.js';
import { toBlob } from './doc-ui.js';

// The zip as docx-preview should see it: the same, with charts turned into
// pictures. blob(name) gives a drawn chart, or null for an ordinary part.
export function withCharts(zip) {
  const texts = new Map(), jobs = new Map();
  let scheme = null;
  for (const part of zip.names.filter((n) => /^word\/(document\d*|header\d*|footer\d*)\.xml$/.test(n))) {
    const r = rewritePart(zip.text(part) || '');
    texts.set(part, r.text);
    if (!r.charts.size) continue;
    const rels = relsOf(zip, part);
    for (const [id, size] of r.charts) { const rel = rels.get(id); if (rel && !rel.external && zip.has(rel.target)) jobs.set(rel.target, size); }
  }
  // A chart part is XML by its declared type; the drawn one is a PNG.
  const types = zip.text('[Content_Types].xml');
  if (jobs.size && types) texts.set('[Content_Types].xml', types.replace(/<Override\b[^>]*\/charts\/[^>]*\/>/g, '').replace(/<Default\b[^>]*Extension="xml"[^>]*\/>/i, ''));

  async function draw(part, { cx, cy }) {
    if (!scheme) { const t = zip.names.find((n) => /^word\/theme\/theme\d*\.xml$/.test(n)); scheme = Object.assign(parseScheme(t ? find(zip.xml(t), 'theme') : null), { map: null }); }
    const chart = parseChart(zip.xml(part), scheme);
    chart.font = 'Calibri';
    const w = Math.min(2000, cx / 12700), h = Math.min(2000, cy / 12700), k = Math.min(3, 2400 / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
    const g = c.getContext('2d');
    g.scale(k, k);
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
    drawChart(g, chart, w, h, scheme, (f) => { g.fillStyle = f.t === 'solid' ? f.c : f.t === 'grad' ? f.stops[0][1] : '#888'; g.fill(); });
    return toBlob(c);
  }
  return {
    ...zip,
    text: (n) => (texts.has(n) ? texts.get(n) : zip.text(n)),
    blob: async (n) => { const j = jobs.get(n); if (!j) return null; try { return await draw(n, j); } catch (e) { console.warn('docx chart', n, e); return null; } },
  };
}
