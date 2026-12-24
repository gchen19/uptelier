#!/usr/bin/env node
// netem-proxy: a TCP proxy that makes a fast local link behave like a slow,
// lossy mobile one, for testing hearthbay under the conditions a phone abroad
// sees over Tailscale (#146). Windows has no tc/netem, so this does it in
// userland: every byte crossing the proxy is delayed, rate-limited and
// occasionally stalled, in order, per direction.
//
//   node scripts/netem-proxy.js --listen 7691 --target 127.0.0.1:7690 \
//        --rtt 300 --jitter 40 --kbps 1000 --stall 0.02:600 --setup-rtts 3
//
// Model (per connection, per direction):
//   - one-way delay = rtt/2 + uniform(-jitter, +jitter)
//   - serialisation at --kbps (kilobits/s), shared by the direction's queue
//   - with probability p per chunk, a stall of N ms (what a lost segment and
//     its retransmit look like to the application over TCP)
//   - delivery order is preserved (TCP never reorders for the app)
//   - --setup-rtts: round trips paid before the first byte flows on a new
//     connection (TCP handshake 1 + TLS 1.3 1, +1 for TLS 1.2), since the
//     loopback handshake itself is free.
// Also usable as a library: createProxy(opts) -> net.Server.
const net = require('net');

function parseArgs(argv) {
  const o = { listen: 7691, target: '127.0.0.1:7690', rtt: 300, jitter: 40, kbps: 1000, stall: '0.02:600', setupRtts: 3 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    o[k] = argv[++i];
  }
  return o;
}

function normalise(opts) {
  const [host, port] = String(opts.target).split(':');
  const [p, ms] = String(opts.stall || '0:0').split(':').map(Number);
  return {
    listen: Number(opts.listen), host, port: Number(port),
    rtt: Number(opts.rtt), jitter: Number(opts.jitter), kbps: Number(opts.kbps),
    stallP: p || 0, stallMs: ms || 0, setupRtts: Number(opts.setupRtts),
  };
}

// A delayed, rate-limited, in-order pipe from src to dst.
function shape(src, dst, o) {
  let nextFree = 0;   // when the serialiser is free (ms epoch)
  let lastDue = 0;    // last scheduled delivery, to keep order
  src.on('data', (chunk) => {
    const now = Date.now();
    const tx = o.kbps > 0 ? (chunk.length * 8) / o.kbps : 0; // ms on the wire
    nextFree = Math.max(nextFree, now) + tx;
    let due = nextFree + o.rtt / 2 + (Math.random() * 2 - 1) * o.jitter;
    if (o.stallP && Math.random() < o.stallP) due += o.stallMs;
    due = Math.max(due, lastDue);
    lastDue = due;
    setTimeout(() => { if (!dst.destroyed) dst.write(chunk); }, Math.max(0, due - now));
  });
  src.on('end', () => setTimeout(() => dst.end(), Math.max(0, lastDue - Date.now())));
}

function createProxy(opts) {
  const o = normalise(opts);
  const server = net.createServer((client) => {
    client.pause();
    const upstream = net.connect(o.port, o.host);
    const kill = () => { client.destroy(); upstream.destroy(); };
    client.on('error', kill);
    upstream.on('error', kill);
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    upstream.once('connect', () => {
      setTimeout(() => {
        shape(client, upstream, o);
        shape(upstream, client, o);
        client.resume();
      }, o.setupRtts * o.rtt);
    });
  });
  server.opts = o;
  return server;
}

if (require.main === module) {
  const o = parseArgs(process.argv.slice(2));
  const server = createProxy(o);
  server.listen(server.opts.listen, '127.0.0.1', () => {
    const n = server.opts;
    console.log(`netem-proxy :${n.listen} -> ${n.host}:${n.port}  rtt=${n.rtt}ms ±${n.jitter} ${n.kbps}kbps stall=${n.stallP}@${n.stallMs}ms setup=${n.setupRtts}rtt`);
  });
}

module.exports = { createProxy };
