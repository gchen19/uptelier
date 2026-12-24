// Formats Markdown off the main thread, so that a file made to be slow (or just
// very long) can be given up on without freezing the page.
import { parseMarkdown } from './md-parse.js';

self.onmessage = ({ data }) => {
  try { self.postMessage({ ok: parseMarkdown(data) }); } catch (e) { self.postMessage({ error: String((e && e.message) || e) }); }
};
