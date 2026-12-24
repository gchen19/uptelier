// The HTML preview e2e (#144): a module script, a fetch of a sibling file,
// and attempts to reach Hearthbay itself, which must fail.
import { msg } from './lib.js';
const $ = (id) => document.getElementById(id);
$('t').textContent = msg;
fetch('data.json').then((r) => r.json()).then((j) => { $('data').textContent = j.msg; }, (e) => { $('data').textContent = 'data failed: ' + e; });
fetch('/api/windows').then((r) => { $('api').textContent = 'api status ' + r.status; }, () => { $('api').textContent = 'api blocked'; });
try { localStorage.setItem('x', '1'); $('store').textContent = 'storage open'; } catch (_) { $('store').textContent = 'storage blocked'; }
