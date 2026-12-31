#!/usr/bin/env node
'use strict';

// For the workflows: the branches that installed copies follow (scripts/update.js).
//
//   node scripts/channel.js move <edge|stable> <commit>   forward only, never back
//   node scripts/channel.js check-release <tag>           may this tag be released?
//
// Run in a full checkout (fetch-depth: 0).

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const run = (...a) => { const r = spawnSync('git', a, { encoding: 'utf8' }); return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }; };
const git = (...a) => { const r = run(...a); if (!r.ok) throw new Error(`git ${a[0]}: ${r.err}`); return r.out; };
const isIn = (a, b) => run('merge-base', '--is-ancestor', a, b).ok;
const short = (c) => c.slice(0, 7);

// -> the commit a branch of origin is on now, or null when there is none.
function remote(branch) {
  const sha = git('ls-remote', 'origin', `refs/heads/${branch}`).split(/\s/)[0];
  if (sha) git('fetch', '--quiet', 'origin', sha);
  return sha || null;
}

function move(channel, commit) {
  if (!['edge', 'stable'].includes(channel)) throw new Error(`no channel "${channel}"`);
  const to = git('rev-parse', '--verify', `${commit}^{commit}`);
  const at = remote(channel);
  if (at && isIn(to, at)) return console.log(`${channel} is on ${short(at)}, which has ${short(to)} in it`);
  if (at && !isIn(at, to)) throw new Error(`${short(to)} does not follow from ${short(at)}, where ${channel} is. Installed copies only go forward.`);
  // No force: if it was moved meanwhile, git refuses.
  git('push', '--quiet', 'origin', `${to}:refs/heads/${channel}`);
  console.log(`${channel}: ${at ? short(at) : '(new)'} -> ${short(to)}`);
}

function checkRelease(tag) {
  if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag || '')) throw new Error(`"${tag}" is not a version like v1.2.3 or v1.2.3-rc.1`);
  const commit = git('rev-parse', '--verify', `refs/tags/${tag}^{commit}`);
  const top = git('rev-parse', '--show-toplevel');
  for (const f of ['package.json', 'package-lock.json']) {
    const { version } = JSON.parse(git('show', `${commit}:${f}`));
    if (`v${version}` !== tag) throw new Error(`${f} says ${version}, the tag ${tag}. (${path.basename(top)}: npm version --no-git-tag-version)`);
  }
  const edge = remote('edge');
  if (!edge || !isIn(commit, edge)) throw new Error(`${short(commit)} is not on edge: its tests on main have not passed, or not yet. Start this again when they have.`);
  console.log(`${tag} is ${short(commit)}, and its tests have passed`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `commit=${commit}\nprerelease=${tag.includes('-')}\n`);
}

try {
  const [what, a, b] = process.argv.slice(2);
  if (what === 'move' && b) move(a, b);
  else if (what === 'check-release' && a) checkRelease(a);
  else throw new Error('usage: channel.js move <edge|stable> <commit> | check-release <tag>');
} catch (e) { console.error(e.message); process.exitCode = 1; }
