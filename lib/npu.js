'use strict';

// Is there an NPU in this computer that can write speech down, and may Uptelier
// use it? For lib/speech.js.
//
//   findNpu() -> null                     none, or none of the kind there is an engine for
//             -> { firmware, why: null }  ready
//             -> { firmware, why: '…' }   it is there; what is in the way, and what to do
//
// The kind is AMD's XDNA 2 (Ryzen AI 300 and later), on Linux. Cheap: a few
// small files the kernel makes up, nothing is started.

const fs = require('fs');
const path = require('path');

const AMD = '0x1022';
const XDNA2 = ['0x17f0'];
const FIRMWARE = [1, 1];  // from this version on
const LOCK = 1e9;         // memory the NPU reads from has to stay where it is

const read = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch (_) { return null; } };
const older = (version, than) => {
  const v = version.split('.').map(Number);
  for (let i = 0; i < than.length; i++) if ((v[i] || 0) !== than[i]) return (v[i] || 0) < than[i];
  return false;
};

function findNpu({ platform = process.platform, arch = process.arch, sys = '/sys/class/accel', dev = '/dev/accel', limits = '/proc/self/limits' } = {}) {
  if (platform !== 'linux' || arch !== 'x64') return null;
  let names;
  try { names = fs.readdirSync(sys).filter((n) => /^accel\d+$/.test(n)).sort(); } catch (_) { return null; }
  const name = names.find((n) => read(path.join(sys, n, 'device', 'vendor')) === AMD && XDNA2.includes(read(path.join(sys, n, 'device', 'device'))));
  if (!name) return null;
  const firmware = read(path.join(sys, name, 'device', 'fw_version'));
  const say = (why) => ({ firmware, why });
  if (firmware && older(firmware, FIRMWARE)) return say(`The NPU’s firmware is too old: ${firmware}, and it takes ${FIRMWARE.join('.')} or later. docs/speech.md says how to get it.`);
  try { fs.accessSync(path.join(dev, name), fs.constants.R_OK | fs.constants.W_OK); } catch (_) {
    return say('Uptelier may not use the NPU yet. Run “sudo usermod -aG render $USER” on this computer, then restart it.');
  }
  // (The second number: what a process may raise its limit to.)
  const most = (/^Max locked memory\s+\S+\s+(\S+)/m.exec(read(limits) || '') || [])[1];
  if (most && most !== 'unlimited' && +most < LOCK) return say(`Uptelier may lock only ${Math.round(most / 1e6)} MB of memory, and the NPU takes 1 GB. docs/speech.md says how to change it.`);
  return say(null);
}

module.exports = { findNpu };
