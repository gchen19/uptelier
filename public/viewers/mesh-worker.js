// Edges of a triangle mesh (STL, OBJ, GLB…), off the page: half a million
// triangles take most of a second on a phone.
import { findEdges } from './mesh-tools.js';

self.onmessage = (e) => {
  const { id, positions, index } = e.data;
  try {
    const r = findEdges({ positions, index });
    self.postMessage({ id, edges: r.segments, curves: r.curves, closed: r.closed }, [r.segments.buffer]);
  } catch (err) { self.postMessage({ id, error: String((err && err.message) || err) }); }
};
