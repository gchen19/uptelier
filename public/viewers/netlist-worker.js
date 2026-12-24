// Holds the parsed netlist and answers questions about it, so that a phone
// never parses or walks tens of megabytes of JSON on its main thread.
//   in  { id, cmd, … }   out { id, data } | { id, error }
import { parseDesign, summary, indexModule, buildGraph, toElk, neighbourhood, grow, describeNode, describeNet, search } from './netlist-parse.js';

let design = null, ix = null;
const at = (name) => { if (!ix || ix.name !== name) ix = indexModule(design, name); return ix; };

const commands = {
  open: ({ bytes }) => { design = parseDesign(new TextDecoder().decode(bytes)); return summary(design); },
  // seeds: draw only what is around these; add: and more around these.
  graph: ({ module, seeds, only, add }) => {
    const m = at(module);
    let set = null;
    if (only) { set = new Set(only.filter((id) => m.byId.has(id))); for (const id of add || []) if (m.byId.has(id)) set = grow(m, set, id); }
    else if (seeds) set = neighbourhood(m, seeds);
    const graph = buildGraph(m, set);
    return { graph, elk: toElk(graph), only: set ? [...set] : null };
  },
  node: ({ module, node }) => describeNode(at(module), node),
  net: ({ module, net }) => describeNet(at(module), net),
  find: ({ module, query }) => search(at(module), query),
};

self.onmessage = ({ data }) => {
  try { postMessage({ id: data.id, data: commands[data.cmd](data) }); } catch (e) { postMessage({ id: data.id, error: (e && e.message) || String(e) }); }
};
