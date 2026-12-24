// Toolpaths: CNC programs and 3D-print files as lines in space, with a slider
// through the layers or through the program.
import { Stage3D, loadStageCss } from './stage3d.js';
import { FatLines } from './lines3d.js';
import { KIND } from './gcode-parse.js';
import { trim } from './mesh-tools.js';
import * as THREE from 'three';

const NAMES = ['Rapid', 'Cut', 'Plunge', 'Outer wall', 'Inner wall', 'Top/bottom', 'Infill', 'Support', 'Extrusion', 'Skirt, purge'];
const DARK = ['#8a7d72', '#7cb7ff', '#ffb454', '#ff9a63', '#f5d76e', '#c3abff', '#5fd0a0', '#7cb7ff', '#ff9a63', '#9aa7b8'];
const LIGHT = ['#a89f92', '#1f5fbf', '#c2410c', '#c2410c', '#a07800', '#6d3fd6', '#0f7a4d', '#1f5fbf', '#c2410c', '#64748b'];

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; if (tag === 'button') e.type = 'button'; return e; };
export function clock(s) {
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 600) return `${Math.floor(s / 60)} min ${Math.floor(s % 60)} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

export async function mount(body, ctx) {
  await Promise.all([loadStageCss(ctx), ctx.css('gcode.css')]);
  const bytes = await ctx.bytes();
  if (!bytes.byteLength) throw new Error('This file is empty.');
  const path = await parse(body, ctx, bytes);
  const { positions, kinds, lines, offsets, times, layers, stats, print } = path;
  const n = kinds.length;
  if (!n) throw Object.assign(new Error('This program has no moves to draw.'), { useSource: true });

  const stage = new Stage3D(body, { button: ctx.button, unit: 'mm', up: 'z', tools: ['fit', 'view', 'size'] });
  stage.inch = stats.inch && !stats.metric;
  const colors = () => (stage._isLight() ? LIGHT : DARK);
  const mesh = new FatLines(positions, { kinds, colors: colors(), widths: [0.6, 1, 1, 1, 1, 1, 1, 1, 1, 1], width: n > 400000 ? 1 : 1.5, transparent: true, bias: 0, shade: print ? 0.75 : 0, bead: stats.bead });
  stage.world.add(mesh);
  // Frame the work, not the trip from the tool changer.
  const pts = [], step = Math.max(1, Math.ceil(n / 6000));
  for (let i = 0; i < n; i += step) if (kinds[i] !== KIND.rapid) pts.push(positions[i * 6], positions[i * 6 + 1], positions[i * 6 + 2], positions[i * 6 + 3], positions[i * 6 + 4], positions[i * 6 + 5]);
  stage.setBox(stats.min, stats.max, pts);

  const used = new Set();
  for (let i = 0; i < n; i++) used.add(kinds[i]);
  const legend = el('div', 'gc-legend');
  const paintLegend = () => legend.replaceChildren(...[...used].sort((a, b) => a - b).map((k) => { const s = el('span', '', print && k === 0 ? 'Travel' : NAMES[k]); const i = el('i'); i.style.background = colors()[k]; s.prepend(i); return s; }));
  if (used.size > 1) stage.view.append(legend);

  // ---- where in the program we are ----------------------------------------
  // `end` segments are drawn; in layer mode it sits at the end of a layer.
  const st = { mode: layers.length ? 'layer' : 'move', end: n, layer: layers.length - 1, only: false, rapids: !print };
  const layerEnd = (i) => (i + 1 < layers.length ? layers[i + 1].start : n);
  const u = mesh.material.uniforms;
  function apply() {
    let from = 0, focus = 0;
    if (st.mode === 'layer') {
      st.end = layerEnd(st.layer);
      if (st.only) from = layers[st.layer].start;
      // The layer being looked at stands out from the ones below it.
      if (st.layer < layers.length - 1) focus = layers[st.layer].start;
    }
    mesh.range(from, st.end);
    u.focus.value = focus;
    u.fade.value = 0.28;
    u.hide.value = st.rapids ? 0 : 1;
    show();
    stage.render();
  }
  const foot = el('div', 'gc-foot');
  const row = el('div', 's3-row');
  const play = el('button', 'fb-tool gc-play', '▶');
  play.title = 'Play the program'; play.setAttribute('aria-label', play.title);
  const slider = el('input');
  slider.type = 'range'; slider.min = 0; slider.step = 1;
  slider.setAttribute('aria-label', 'Position in the program');
  const value = el('span', 's3-num s3-value');
  const where = el('div', 'gc-where'), code = el('code'), clockEl = el('span', 's3-num');
  where.append(code, clockEl);
  if (layers.length) {
    row.append(stage._seg([['layer', print ? 'Layers' : 'Passes', print ? 'Slide through the layers' : 'Slide through the depth passes'], ['move', 'Moves', 'Slide through the program']], st.mode, (m) => {
      stop();
      st.mode = m;
      if (m === 'layer') st.layer = Math.max(0, layers.findLastIndex((l) => l.start < st.end));
      only.hidden = m !== 'layer';
      apply();
    }));
  }
  const only = stage._btn('Only this', 'Hide the other layers', (b) => { st.only = !st.only; b.setAttribute('aria-pressed', String(st.only)); apply(); }, false);
  only.hidden = !layers.length;
  const line = el('span', 's3-line'); // the slider and its value wrap together
  line.append(slider, value);
  row.append(play, only, line);
  foot.append(row, where);
  stage.root.append(foot);

  // Where the slicer says how long the print takes, trust it for the whole.
  const pace = stats.slicerTime && stats.time ? stats.slicerTime / stats.time : 1;
  const text = new TextDecoder();
  function lineText(i) {
    const a = offsets[i], u8 = new Uint8Array(bytes);
    let b = a;
    while (b < u8.length && b < a + 120 && u8[b] !== 10 && u8[b] !== 13) b++;
    return text.decode(u8.subarray(a, b));
  }
  function show() {
    const layer = st.mode === 'layer';
    slider.max = layer ? layers.length - 1 : n;
    slider.value = String(layer ? st.layer : st.end);
    value.textContent = layer ? `${st.layer + 1}/${layers.length} · Z ${stage.len(layers[st.layer].z)}` : `${Math.round((st.end / n) * 100)}%`;
    slider.setAttribute('aria-valuetext', value.textContent);
    const i = Math.max(0, st.end - 1);
    code.textContent = `${lines[i]}: ${lineText(i)}`;
    clockEl.textContent = clock(times[i] * pace);
  }
  slider.addEventListener('input', () => { stop(); if (st.mode === 'layer') st.layer = Number(slider.value); else st.end = Math.max(1, Number(slider.value)); apply(); });

  // Play the whole program in about 20 seconds, whatever its length.
  let raf = 0;
  function stop() { if (raf) cancelAnimationFrame(raf); raf = 0; play.textContent = '▶'; play.setAttribute('aria-label', 'Play the program'); }
  play.addEventListener('click', () => {
    if (raf) { stop(); return; }
    play.textContent = '❚❚'; play.setAttribute('aria-label', 'Pause');
    const layer = st.mode === 'layer', max = layer ? layers.length - 1 : n;
    let at = layer ? st.layer : st.end;
    if (at >= max) at = 0;
    const secs = Math.min(20, Math.max(4, max / (layer ? 8 : 60)));
    let t0 = performance.now();
    const tick = (now) => {
      at += ((now - t0) / 1000 / secs) * max; t0 = now;
      if (layer) st.layer = Math.min(max, Math.floor(at)); else st.end = Math.max(1, Math.min(max, Math.floor(at)));
      apply();
      if (at >= max) stop(); else raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  });

  const rapids = ctx.button({ label: print ? 'Travel' : 'Rapids', title: print ? 'Show the moves that print nothing' : 'Show the rapid moves', pressed: st.rapids, onClick: (b) => { st.rapids = !st.rapids; b.setAttribute('aria-pressed', String(st.rapids)); apply(); } });

  // The tool: a ring where the shown part of the program ends.
  stage.onpaint = () => {
    if (st.end >= n || !st.end) return;
    const i = st.end - 1;
    const p = stage.project(new THREE.Vector3(positions[i * 6 + 3], positions[i * 6 + 4], positions[i * 6 + 5]).sub(stage.origin));
    const g = stage.over.getContext('2d');
    g.setTransform(stage.odpr, 0, 0, stage.odpr, 0, 0);
    const css = getComputedStyle(stage.root);
    g.beginPath(); g.arc(p.x, p.y, 6, 0, 7);
    g.lineWidth = 4; g.strokeStyle = css.getPropertyValue('--bg'); g.stroke();
    g.lineWidth = 2; g.strokeStyle = css.getPropertyValue('--text'); g.stroke();
  };
  const themes = new MutationObserver(() => { colors().forEach((c, k) => u.palette.value[k].set(c)); paintLegend(); stage.render(); });
  themes.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  paintLegend();

  // ---- the summary ---------------------------------------------------------
  const size = [0, 1, 2].map((k) => stats.max[k] - stats.min[k]);
  const len = (v) => stage.len(v);
  const far = (v) => (stage.inch ? (v < 3048 ? `${(v / 25.4).toFixed(1)} in` : `${(v / 304.8).toFixed(1)} ft`) : v >= 1000 ? `${(v / 1000).toFixed(1)} m` : `${Math.round(v)} mm`);
  const range = (r) => (r[0] === r[1] ? trim(r[0], 1) : `${trim(r[0], 1)}–${trim(r[1], 1)}`);
  const sum = [`${size.map((v) => trim(v, 2)).join(' × ')} mm`];
  if (stage.inch) sum[0] = size.map((v) => trim(v / 25.4)).join(' × ') + ' in';
  const total = stats.slicerTime || stats.time;
  if (total) sum.push(`${stats.slicerTime ? '' : 'at least '}${clock(total)}`); // no feed rate, no time
  if (print) { if (layers.length) sum.push(`${layers.length} ${layers.length === 1 ? 'layer' : 'layers'}`); if (stats.filament) sum.push(`${far(stats.filament)} filament`); } else {
    sum.push(`cut ${far(stats.cut)}, rapid ${far(stats.rapid)}`);
    if (stats.holes) sum.push(`${stats.holes} drilled hole${stats.holes > 1 ? 's' : ''}`);
    if (stats.feeds[1]) sum.push(stage.inch ? `F ${range(stats.feeds.map((f) => f / 25.4))} in/min` : `F ${range(stats.feeds)} mm/min`);
    if (stats.speeds[1]) sum.push(`S ${range(stats.speeds)}`);
    if (stats.tools.length) sum.push(`T${stats.tools.join(', T')}`);
  }
  const k = stats.skipped, warn = [];
  if (path.truncated) warn.push('only the first 2.5 million moves are shown');
  if (k.variables) warn.push(`${k.variables} line${k.variables > 1 ? 's' : ''} with variables or impossible numbers skipped`);
  if (k.subprograms) warn.push('subprograms not followed');
  if (k.badArcs) warn.push(`${k.badArcs} arc${k.badArcs > 1 ? 's' : ''} with an impossible radius or centre`);
  if (k.splines) warn.push('splines drawn as straight lines');
  if (k.compensation) warn.push('cutter compensation (G41/G42) not applied');
  ctx.status([sum.join(' · '), warn.length ? `Note: ${warn.join('; ')}` : ''].filter(Boolean).join('\n'));

  if (ctx.state) {
    const s = ctx.state;
    stage.restore(s.stage);
    st.rapids = s.rapids; rapids.setAttribute('aria-pressed', String(st.rapids));
    // At the end stays at the end, however long the new program is.
    if (s.mode === 'move' && layers.length) row.querySelectorAll('.s3-seg .fb-tool')[1].click();
    if (s.mode === 'layer' && layers.length && s.layer !== null) st.layer = Math.min(layers.length - 1, s.layer);
    if (s.mode === 'move' && s.at !== null) st.end = Math.max(1, Math.round(s.at * n));
    if (s.only) { st.only = true; only.setAttribute('aria-pressed', 'true'); }
  }
  apply();
  return {
    stage, path,
    dispose() { stop(); themes.disconnect(); stage.dispose(); },
    state: () => ({ stage: stage.state(), mode: st.mode, only: st.only, rapids: st.rapids, layer: st.layer < layers.length - 1 ? st.layer : null, at: st.end < n ? st.end / n : null }),
    snapshot: () => stage.snapshot(),
    context() {
      const out = [`${print ? '3D-print' : 'CNC'} toolpath, ${stage._viewWords()}`, sum.join(', ')];
      if (st.mode === 'layer' && (st.layer < layers.length - 1 || st.only)) out.push(`${st.only ? 'only' : 'up to'} ${print ? 'layer' : 'pass'} ${st.layer + 1} of ${layers.length}, Z=${trim(layers[st.layer].z)} mm`);
      if (st.end < n) out.push(`program line ${lines[st.end - 1]}`);
      if (warn.length) out.push(warn.join('; '));
      return out.join('; ');
    },
  };
}

function parse(body, ctx, bytes) {
  const busy = el('div', 's3-busy'), text = el('span', '', 'Reading the toolpath…');
  busy.append(el('span', 'loading-spinner'), text);
  body.append(busy);
  const worker = new Worker(new URL('gcode-worker.js', import.meta.url), { type: 'module' });
  return new Promise((resolve, reject) => {
    const stop = () => reject(new DOMException('closed', 'AbortError'));
    if (ctx.signal.aborted) { stop(); return; }
    ctx.signal.addEventListener('abort', stop, { once: true });
    worker.onerror = (e) => { e.preventDefault(); reject(new Error('The toolpath reader could not start.')); };
    worker.onmessage = (e) => {
      const d = e.data;
      if (d.result) resolve(d.result); else if (d.error) reject(new Error(`This program could not be read: ${d.error}.`)); else text.textContent = `Reading the toolpath… ${Math.round(d.progress * 100)}%`;
    };
    const copy = bytes.slice(0);
    worker.postMessage({ bytes: copy }, [copy]);
  }).finally(() => { worker.terminate(); busy.remove(); });
}
