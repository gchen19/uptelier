// Jupyter notebooks (.ipynb) -> a plain list of cells. Pure.
//   parseNotebook(text) -> { language, kernel, cells: [{ type, source, count, id, collapsed, outputs, attachments }] }
// Outputs become one of
//   { kind: 'text', text, err }           terminal text, may hold ANSI escapes
//   { kind: 'error', name, value, text }
//   { kind: 'image', type, data }         base64, or the text of an SVG
//   { kind: 'html' | 'markdown' | 'latex' | 'json', text }
//   { kind: 'note', text }                something that needs a live kernel
const join = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').join('') : typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v, null, 2));
const MAX_TEXT = 200000;
const cut = (s) => (s.length > MAX_TEXT ? { text: s.slice(0, MAX_TEXT), more: s.length - MAX_TEXT } : { text: s });

// The same order JupyterLab prefers, minus what can only run as a script.
function bundle(data, meta) {
  if (!data || typeof data !== 'object') return null;
  for (const t of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) if (data[t]) return { kind: 'image', type: t, data: join(data[t]).replace(/\s+/g, ''), size: meta && meta[t] };
  if (data['image/svg+xml']) return { kind: 'image', type: 'image/svg+xml', data: join(data['image/svg+xml']) };
  const html = data['text/html'] && join(data['text/html']);
  const plain = data['text/plain'] && join(data['text/plain']);
  const live = Object.keys(data).find((t) => /plotly|vega|bokeh|jupyter\.widget|javascript/.test(t));
  if (data['text/latex']) return { kind: 'latex', text: join(data['text/latex']) };
  if (data['text/markdown']) return { kind: 'markdown', ...cut(join(data['text/markdown'])) };
  // HTML that is only a script (Plotly, Bokeh) shows nothing without running it.
  const inert = html && html.replace(/<(script|style)\b[\s\S]*?(<\/\1\s*>|$)/gi, '');
  if (html && (/<(table|img|p|h\d|ul|ol|pre|svg)\b/i.test(inert) || (!live && inert.replace(/<[^>]*>/g, '').trim()))) return { kind: 'html', ...cut(html) };
  if (live || html) return { kind: 'note', text: `Interactive output (${live ? live.replace(/^application\/(vnd\.)?/, '').replace(/\+json$/, '') : 'script'}) is not run here${plain ? `: ${plain.slice(0, 200)}` : ''}` };
  if (data['application/json']) return { kind: 'json', ...cut(typeof data['application/json'] === 'string' ? data['application/json'] : JSON.stringify(data['application/json'], null, 2)) };
  if (plain) return { kind: 'text', ...cut(plain) };
  if (data['application/pdf']) return { kind: 'note', text: 'PDF output' };
  const k = Object.keys(data)[0];
  return k ? { kind: 'note', text: `Output of type ${k}` } : null;
}

export function parseNotebook(text) {
  let nb;
  try { nb = JSON.parse(text.replace(/^\ufeff/, '')); } catch (e) { throw new Error(/^\s*$/.test(text) ? 'This notebook is empty' : `This notebook is not valid JSON (${e.message.slice(0, 120)})`); }
  if (!nb || typeof nb !== 'object') throw new Error('This file is not a notebook');
  // Version 3 kept cells in worksheets.
  let raw = nb.cells;
  if (!Array.isArray(raw) && Array.isArray(nb.worksheets)) raw = nb.worksheets.flatMap((w) => (w && w.cells) || []);
  if (!Array.isArray(raw)) throw new Error('This file has no notebook cells');
  const meta = nb.metadata || {};
  const language = String((meta.language_info && meta.language_info.name) || (meta.kernelspec && meta.kernelspec.language) || 'python').toLowerCase();
  const kernel = String((meta.kernelspec && (meta.kernelspec.display_name || meta.kernelspec.name)) || language);
  const cells = raw.filter((c) => c && typeof c === 'object').map((c) => {
    const type = c.cell_type === 'heading' ? 'markdown' : ['markdown', 'code', 'raw'].includes(c.cell_type) ? c.cell_type : 'raw';
    let source = join(c.source != null ? c.source : c.input);
    if (c.cell_type === 'heading') source = `${'#'.repeat(Math.min(6, c.level || 1))} ${source}`;
    const m = c.metadata || {};
    const outputs = [];
    for (const o of Array.isArray(c.outputs) ? c.outputs : []) {
      if (!o) continue;
      if (o.output_type === 'stream') {
        const err = (o.name || o.stream) === 'stderr';
        const last = outputs[outputs.length - 1];
        const t = join(o.text);
        if (last && last.kind === 'text' && last.stream && last.err === err && last.text.length + t.length < MAX_TEXT) last.text += t; else outputs.push({ kind: 'text', stream: true, err, ...cut(t) });
      } else if (o.output_type === 'error' || o.output_type === 'pyerr') {
        outputs.push({ kind: 'error', name: String(o.ename || 'Error'), value: String(o.evalue || ''), ...cut(join(Array.isArray(o.traceback) ? o.traceback.join('\n') : o.traceback)) });
      } else {
        // v3 put the mime types straight on the output
        const data = o.data || { 'image/png': o.png, 'image/jpeg': o.jpeg, 'image/svg+xml': o.svg, 'text/html': o.html, 'text/latex': o.latex, 'text/plain': o.text };
        const b = bundle(data, o.metadata);
        if (b) outputs.push({ ...b, result: o.output_type === 'execute_result' || o.output_type === 'pyout' });
      }
    }
    const count = c.execution_count != null ? c.execution_count : c.prompt_number;
    return {
      type, source, id: c.id || null, count: typeof count === 'number' ? count : null, outputs,
      hideSource: !!(m.jupyter && m.jupyter.source_hidden) || (Array.isArray(m.tags) && m.tags.includes('hide-input')),
      hideOutput: !!m.collapsed || !!(m.jupyter && m.jupyter.outputs_hidden),
      attachments: c.attachments && typeof c.attachments === 'object' ? c.attachments : null,
    };
  });
  return { language, kernel, cells };
}
