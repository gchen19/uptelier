// TCP proxy that delays every chunk by a fixed time in each direction,
// keeping order: a slow phone link in front of the server for e2e tests.
// Usage: node e2e/latency-proxy.js LISTEN_PORT TARGET_PORT DELAY_MS
const net = require('net');

function delayed(dst, ms) {
  let last = 0;
  return (chunk) => {
    const at = Math.max(Date.now() + ms, last);
    last = at;
    setTimeout(() => { if (!dst.destroyed) dst.write(chunk); }, at - Date.now());
  };
}

function start(listen, target, ms) {
  const server = net.createServer((client) => {
    const up = net.connect(target, '127.0.0.1');
    client.on('data', delayed(up, ms));
    up.on('data', delayed(client, ms));
    const end = () => { setTimeout(() => { client.destroy(); up.destroy(); }, ms); };
    client.on('close', end); up.on('close', end);
    client.on('error', end); up.on('error', end);
  });
  server.dropAll = () => { for (const s of server._sockets || []) s.destroy(); };
  server._sockets = new Set();
  server.on('connection', (s) => { server._sockets.add(s); s.on('close', () => server._sockets.delete(s)); });
  server.listen(listen, '127.0.0.1');
  return server;
}

module.exports = { start };
if (require.main === module) {
  const [listen, target, ms] = process.argv.slice(2).map(Number);
  start(listen, target, ms || 150);
  console.log(`latency proxy :${listen} -> :${target} (+${ms || 150}ms each way)`);
}
