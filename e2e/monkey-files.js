// The files the monkey (e2e/monkey.js) opens in the file browser: one good
// file per viewer, empty, damaged and lying ones, awkward names, a long list,
// and a git repository with changes. Generated each run, so nothing binary is
// kept in the repo.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const EXTENSIONS = ('png jpg gif webp avif bmp heic stl obj ply 3mf glb gltf step dxf gcode kicad_pcb kicad_sch kicad_pro gbr net gds vcd '
  + 'pdf html md json csv txt zip docx pptx xlsx mp4 wav').split(' ');

function crc32(buf) {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); }
  return ~c >>> 0;
}
function png(width, height) {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rows.set([(x * 3) & 255, (y * 5) & 255, 90], y * (width * 3 + 1) + 1 + x * 3);
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head.set([8, 2], 8);
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

// A binary STL that says it holds `count` triangles and holds one.
function stl(count, corner = [0, 0, 1, 0, 0, 0, 10, 0, 0, 0, 10, 0]) {
  const b = Buffer.alloc(84 + 50);
  b.writeUInt32LE(count, 80);
  corner.forEach((v, i) => b.writeFloatLE(v, 84 + i * 4));
  return b;
}

function gltf(uri) {
  const points = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
  return JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ uri: uri || `data:application/octet-stream;base64,${points.toString('base64')}`, byteLength: 36 }],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
  });
}

function pdf() {
  return '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n'
    + '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF';
}

// Bytes that look random and are the same every time.
function noise(length, seed) {
  const b = Buffer.alloc(length);
  let v = seed;
  for (let i = 0; i < length; i++) { v = (Math.imul(v, 1103515245) + 12345) >>> 0; b[i] = v >>> 16; }
  return b;
}

const NAMES = ['sp ace.txt', 'quo"te\'.txt', 'hash#1.txt', 'per%20cent.txt', 'q?x=1&y.txt', '<img src=x onerror=window.__xss=1>.txt',
  '\u65e5\u672c\u8a9e.txt', '\u{1f680} rocket.png', 'new\nline.txt', 'tab\there.txt', '-dash.txt', `${'a'.repeat(200)}.txt`, '\u202ertl.txt'];

// The folders the monkey looks into.
const FOLDERS = ['', 'empty', 'corrupt', 'names', 'deep', 'emptydir', 'many'];

function makeFiles(dir) {
  const write = (name, data) => {
    const f = path.join(dir, name);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, data);
  };
  const real = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name));

  write('pic.png', png(320, 200));
  write('tall.png', png(20, 2000));
  write('part.stl', real('part.stl'));
  write('bin.stl', stl(1));
  write('liar.stl', stl(4000000000));
  write('nan.stl', stl(1, Array(12).fill(NaN)));
  write('cube.obj', 'v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nf 1 2 3\nf 1 2 4\n');
  write('badindex.obj', 'v 0 0 0\nf 1 99 1000\n');
  write('t.ply', 'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\n'
    + 'property list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n');
  write('m.gltf', gltf());
  write('elsewhere.gltf', gltf('missing.bin'));
  write('board.kicad_pcb', real('board.kicad_pcb'));
  write('s.kicad_sch', '(kicad_sch (version 20230121) (generator eeschema) (uuid "a") (paper "A4") (lib_symbols) (sheet_instances (path "/" (page "1"))))');
  write('p.kicad_pro', '{"meta":{"filename":"p.kicad_pro","version":1}}');
  write('doc.pdf', pdf());
  write('page.html', '<!doctype html><title>x</title><h1>hi</h1><script>document.body.append("js")</script>');
  write('v.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="9" height="9"/></svg>');
  write('notes.md', '# Notes\n\nsee part.stl:3\n');
  write('long.txt', `${'x'.repeat(20000)}\n${Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n')}`);
  write('crlf.csv', 'a,b\r\n1,2\r\n');
  write('random.bin', noise(5000, 7));
  write('nul.txt', Buffer.from('a\0b\xff\xfe\x80', 'latin1'));
  write('utf16.txt', Buffer.from('\ufeffh\u00e9llo', 'utf16le'));
  write('noext', 'plain');

  // The start of a real file, cut off.
  const cut = {
    png: png(320, 200).subarray(0, 300), stl: real('part.stl').subarray(0, 200), pdf: pdf().slice(0, 60),
    gltf: '{"asset":{', kicad_pcb: '(kicad_pcb (version 2', glb: Buffer.from('glTF\x02\0\0\0\xff\xff\xff\x7f', 'latin1'),
  };
  EXTENSIONS.forEach((ext, i) => {
    write(`empty/empty.${ext}`, '');
    write(`corrupt/noise.${ext}`, noise(700, i + 1));
    write(`corrupt/cut.${ext}`, cut[ext] || 'PK\x03\x04');
  });
  for (const n of NAMES) write(`names/${n}`, n.endsWith('png') ? png(4, 4) : `body ${n}`);
  for (let i = 0; i < 300; i++) write(`many/f${String(i).padStart(3, '0')}.txt`, String(i));
  write('deep/a/b/c/d/e/f/g/h/end.txt', 'deep');
  fs.mkdirSync(path.join(dir, 'emptydir'));

  const git = (...a) => spawnSync('git', ['-c', 'user.name=monkey', '-c', 'user.email=monkey@localhost', '-c', 'commit.gpgsign=false', ...a],
    { cwd: dir, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'first');
  write('notes.md', '# Notes changed\n\nnew line\n');
  write('untracked.txt', 'u\n');
  write('-dash2.txt', 'x');
  write('names/hash#1.txt', 'changed');
  write('pic.png', png(100, 100));
  fs.rmSync(path.join(dir, 'crlf.csv'));
  git('mv', 'noext', 'renamed file.txt');
}

module.exports = { makeFiles, FOLDERS };
