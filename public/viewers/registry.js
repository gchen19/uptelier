// Which module opens which kind of file. The ids match lib/viewer-types.js on
// the server, which maps extensions to them.
//
// Adding a viewer = a line in viewer-types.js, a line here, and one module with
// the contract described at the top of host.js.
export const VIEWERS = {
  mesh: { module: './mesh.js', label: '3D model', icon: 'cube' },
  ecad: { module: './ecad.js', label: 'KiCad', icon: 'circuit' },
  cad: { module: './cad.js', label: 'CAD model', icon: 'cube' },
  dxf: { module: './dxf.js', label: 'Drawing', icon: 'ruler' },
  gcode: { module: './gcode.js', label: 'Toolpath', icon: 'cube' },
  gerber: { module: './gerber.js', label: 'PCB layer', icon: 'circuit' },
  layout: { module: './layout.js', label: 'Chip layout', icon: 'layers' },
  wave: { module: './wave.js', label: 'Waveforms', icon: 'wave' },
  netlist: { module: './netlist.js', label: 'Netlist', icon: 'circuit' },
  floorplan: { module: './floorplan.js', label: 'Floorplan', icon: 'layers' },
  plot: { module: './plot.js', label: 'Plot', icon: 'chart' },
  svg: { module: './svg.js', label: 'Vector image', icon: 'image' },
  pdf: { module: './pdf.js', label: 'PDF', icon: 'file-pdf' },
  slides: { module: './slides.js', label: 'Slides', icon: 'slides' },
  doc: { module: './doc.js', label: 'Document', icon: 'file' },
  table: { module: './table.js', label: 'Table', icon: 'table' },
  markdown: { module: './markdown.js', label: 'Document', icon: 'file' },
  notebook: { module: './notebook.js', label: 'Notebook', icon: 'file' },
  report: { module: './report.js', label: 'Tool report', icon: 'chart' },
  media: { module: './media.js', label: 'Media', icon: 'play' },
};
