// Long reports are read here, so the page stays responsive.
import { parseReport } from './report-parse.js';
onmessage = ({ data }) => { try { postMessage({ ok: parseReport(data, (f) => postMessage({ f })) }); } catch (e) { postMessage({ error: e.message }); } };
