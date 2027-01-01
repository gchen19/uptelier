#!/usr/bin/env node
// A local stand-in for the Messages API, for e2e/midturn-e2e.js: every prompt
// gets a line of text and a Bash call that sleeps, its result a slow answer, so
// that a turn lasts long enough to do something in the middle of it. Nothing
// leaves the machine.   node e2e/fake-claude-model.js <port> [seconds the call sleeps]
const http = require('http');

const NAP = +process.argv[3] || 9; // (25 for a prompt with "long" in it)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;

http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', async () => {
    const json = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.includes('count_tokens')) return json(200, { input_tokens: 10 });
    if (!req.url.startsWith('/v1/messages')) return json(404, {});
    let j = {};
    try { j = JSON.parse(body); } catch (_) { /* answered all the same */ }
    const last = (j.messages || []).filter((m) => m.role === 'user').at(-1) || {};
    const works = (j.tools || []).some((t) => t.name === 'Bash'); // not a side request (a title)
    const after = JSON.stringify(last.content || '').includes('tool_result');
    const id = ++n;
    const message = { id: `msg_${id}`, type: 'message', role: 'assistant', model: j.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
    if (!j.stream) return json(200, { ...message, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const ev = (type, o = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
    ev('message_start', { message });
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    for (const w of (!works ? 'ok' : after ? 'That was the last step of it.' : 'Working on it.').split(' ')) {
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: `${w} ` } });
      if (works) await sleep(150);
    }
    ev('content_block_stop', { index: 0 });
    if (works && !after) {
      ev('content_block_start', { index: 1, content_block: { type: 'tool_use', id: `toolu_${id}`, name: 'Bash', input: {} } });
      ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: `sleep ${/\blong\b/.test(JSON.stringify(last.content || '').slice(-400)) ? 25 : NAP}`, description: 'Wait' }) } });
      ev('content_block_stop', { index: 1 });
    }
    ev('message_delta', { delta: { stop_reason: works && !after ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } });
    ev('message_stop');
    res.end();
  });
}).listen(+process.argv[2], '127.0.0.1');
