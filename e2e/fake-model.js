'use strict';

// A stand-in for a model, for agents that take any OpenAI-compatible server
// (OpenCode): the last message picks one of a few scripted answers. Nothing
// leaves this machine and no account is used.
const http = require('http');

const option = (label, description) => ({ label, description });
const DRINK = { question: 'Tea or coffee?', header: 'Drink', options: [option('Tea', 'Hot leaves'), option('Coffee', 'Hot beans')] };
const PARTS = { question: 'Which parts?', header: 'Parts', multiple: true, options: [option('Bracket', 'one'), option('Plate', 'two')] };
const CALLS = [
  [/run shell/, 'shell', { command: 'echo from-the-shell; exit 3', description: 'Say hello' }],
  [/two questions/, 'question', { questions: [DRINK, PARTS] }],
  [/ask me/, 'question', { questions: [DRINK] }],
  [/tick boxes/, 'question', { questions: [PARTS] }],
];

function answer(body, res) {
  const { messages = [], tools = [] } = JSON.parse(body);
  const textOf = (m) => (typeof m.content === 'string' ? m.content : (m.content || []).map((p) => p.text || '').join(' '));
  const last = messages.map((m) => m.role).lastIndexOf('user');
  const said = last < 0 ? '' : textOf(messages[last]);
  const results = messages.slice(last + 1).filter((m) => m.role === 'tool').map(textOf);
  const names = tools.map((t) => t.function.name);
  const send = (choice) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, ...choice }] })}\n\n`);
  const end = (why) => { send({ delta: {}, finish_reason: why }); res.end('data: [DONE]\n\n'); };
  const say = (text, ms) => {
    const words = text.split(/(?<= )/);
    const t = setInterval(() => { if (words.length) send({ delta: { role: 'assistant', content: words.shift() } }); else { clearInterval(t); end('stop'); } }, ms);
    res.on('close', () => clearInterval(t));
  };
  res.setHeader('Content-Type', 'text/event-stream');
  if (!names.length) return say('Mock title', 5);
  if (results.length) return say(`You answered: ${results.join(' / ').replace(/\s+/g, ' ')}`, 5);
  const call = CALLS.find(([re]) => re.test(said));
  if (!call) return say(/slow answer/.test(said) ? 'one two three four five six seven '.repeat(5) : 'All **done**. See README.md', /slow answer/.test(said) ? 200 : 20);
  send({ delta: { role: 'assistant', content: 'Let me check. ' } });
  send({ delta: { tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: { name: call[1] === 'shell' && !names.includes('shell') ? 'bash' : call[1], arguments: JSON.stringify(call[2]) } }] } });
  return end('tool_calls');
}

// -> the server; server.close() ends it.
function start(port) {
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { try { answer(body, res); } catch (e) { res.statusCode = 400; res.end(e.message); } });
  }).listen(port, '127.0.0.1');
}

// OpenCode's configuration for it: it asks before any command.
const opencodeConfig = (port) => ({
  $schema: 'https://opencode.ai/config.json', model: 'mock/m', autoupdate: false,
  provider: { mock: { npm: '@ai-sdk/openai-compatible', name: 'Mock', options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'x' },
    models: { m: { name: 'Mock Model', tool_call: true, limit: { context: 100000, output: 8000 } } } } },
  permission: { shell: 'ask', bash: 'ask' },
});

module.exports = { start, opencodeConfig };
