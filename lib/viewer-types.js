'use strict';

// File types opened by the pluggable viewers in public/viewers/ (one ES module
// per viewer, loaded on first use). This table is the only server-side piece:
// it names the viewer for an extension. The client turns the name into a module
// in public/viewers/registry.js; test/viewer-types checks that the two agree.
//
// Everything is served as inert bytes (application/octet-stream + nosniff) and
// parsed by JS in the page, so adding a type here never makes a file executable
// in the dashboard's origin. `mime` is only set for media the browser itself
// decodes (<video>/<audio>), which is inert too.
//
// Pictures, text and HTML pages keep their own kinds in filebrowser.js.
const VIEWERS = {
  // Meshes. Exactly the formats vendor/modelviewer.js has a loader for: a format
  // without one would open an empty view. A .gltf that keeps its data in separate
  // files is refused by the viewer with a message.
  mesh: ['stl', 'obj', 'ply', '3mf', 'glb', 'gltf'],
  // KiCad 6 and later: schematic, board, project, drawing sheet. Older files
  // (.sch, .brd, .pro) and the libraries stay text.
  ecad: ['kicad_sch', 'kicad_pcb', 'kicad_pro', 'kicad_wks'],
  // Mechanical CAD, B-rep: tessellated on the phone by OpenCascade (wasm).
  cad: ['step', 'stp', 'iges', 'igs', 'brep', 'brp', 'fcstd'],
  // 2D drawings.
  dxf: ['dxf'],
  // CNC / 3D-print toolpaths.
  gcode: ['gcode', 'gco', 'nc', 'ngc', 'tap', 'cnc'],
  // PCB fabrication output: Gerber layers, Excellon drills, and a zip of both
  // (any other zip gets a listing of what is in it). The second line is what
  // older Protel, Eagle and Allegro exports use. Left out because the name
  // usually means something else: gml (map data, game scripts), gba (game ROM),
  // sol (Solidity), pls (playlist), ncd (Xilinx place-and-route database).
  gerber: ['gbr', 'ger', 'gtl', 'gbl', 'gts', 'gbs', 'gto', 'gbo', 'gtp', 'gbp', 'gko', 'gm1', 'g1', 'g2', 'g3', 'g4', 'drl', 'xln', 'exc', 'zip',
    'gm2', 'gm3', 'gta', 'g5', 'g6', 'g7', 'g8', 'art', 'pho', 'gdo', 'cmp', 'stc', 'sts', 'plc', 'drd'],
  // Silicon: mask layout.
  layout: ['gds', 'gdsii', 'gds2', 'oas', 'oasis', 'lef', 'def', 'lyrdb'],
  // Digital waveforms.
  wave: ['vcd', 'fst'],
  // Synthesised netlist (Yosys JSON) drawn as a schematic; HDL source keeps
  // the code viewer.
  netlist: ['yosys'],
  // Where the cells are on an FPGA: what scripts/vivado-floorplan.tcl writes.
  // nextpnr's routed .json is recognised by the netlist viewer.
  floorplan: ['floorplan'],
  // Frequency response and analog simulation output.
  plot: ['s1p', 's2p', 's3p', 's4p', 'raw'],
  // Documents. An svg is only ever drawn through <img>, where its scripts
  // can't run.
  pdf: ['pdf'],
  svg: ['svg'],
  slides: ['pptx'],
  doc: ['docx'],
  table: ['csv', 'tsv', 'xlsx'],
  markdown: ['md', 'markdown'],
  notebook: ['ipynb'],
  // FPGA / ASIC tool reports (timing, utilisation).
  report: ['rpt', 'twr', 'par', 'vds', 'vdi', 'summary'],
  // Audio and video.
  media: ['mp4', 'm4v', 'webm', 'mov', 'mp3', 'wav', 'ogg', 'm4a', 'flac'],
};

const MEDIA_MIME = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac',
};

const BY_EXT = new Map();
for (const [viewer, exts] of Object.entries(VIEWERS)) for (const e of exts) BY_EXT.set(e, viewer);

// -> { viewer, mime } or null. `ext` is lower-case, without the dot.
function viewerFor(ext) {
  const viewer = BY_EXT.get(ext);
  if (!viewer) return null;
  return { viewer, mime: MEDIA_MIME[ext] || 'application/octet-stream' };
}

module.exports = { VIEWERS, viewerFor };
