// Mermaid diagrams, laid out in a worker: the text is untrusted and a large
// diagram can take seconds. The page shows the SVG through <img> and can kill
// this worker if it doesn't come back.
import mermaid, { ready } from '../vendor/mermaid/mermaid.js';

self.onmessage = async ({ data }) => {
  try {
    await ready;
    mermaid.initialize({ securityLevel: 'strict', theme: data.dark ? 'dark' : 'default', maxTextSize: 100000 });
    const { svg } = await mermaid.render(`m${data.id}`, data.text);
    self.postMessage({ id: data.id, svg });
  } catch (e) { self.postMessage({ id: data.id, error: String((e && e.message) || e).slice(0, 400) }); }
};
