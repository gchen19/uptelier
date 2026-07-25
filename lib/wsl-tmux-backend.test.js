// Unit tests for the WSL engine's path boundary (HEARTHBAY_ENGINE=wsl): the
// server lives on Windows, tmux lives inside the distro, and paths must be
// translated in both directions at the seam.
//
//   node --test

const test = require('node:test');
const assert = require('node:assert');

const { toWslPath, toWindowsPath } = require('./wsl-tmux-backend');

test('toWslPath: drive paths become /mnt/<drive>', () => {
  assert.strictEqual(toWslPath('C:\\Users\\x\\repo'), '/mnt/c/Users/x/repo');
  assert.strictEqual(toWslPath('D:\\'), '/mnt/d');
  assert.strictEqual(toWslPath('c:/mixed/seps'), '/mnt/c/mixed/seps');
});

test('toWslPath: POSIX paths pass through untouched', () => {
  assert.strictEqual(toWslPath('/home/you/repo'), '/home/you/repo');
  assert.strictEqual(toWslPath('/'), '/');
});

test('toWslPath: \\\\wsl.localhost UNC paths strip to the distro-side path', () => {
  assert.strictEqual(toWslPath('\\\\wsl.localhost\\Ubuntu\\home\\george'), '/home/you');
  assert.strictEqual(toWslPath('\\\\wsl$\\Ubuntu\\home\\george'), '/home/you');
});

test('toWindowsPath: /mnt/<drive> comes back as a drive path', () => {
  assert.strictEqual(toWindowsPath('/mnt/c/Users/x/repo', 'Ubuntu'), 'C:\\Users\\x\\repo');
  assert.strictEqual(toWindowsPath('/mnt/d', 'Ubuntu'), 'D:\\');
});

test('toWindowsPath: distro-internal paths become \\\\wsl.localhost UNC', () => {
  assert.strictEqual(toWindowsPath('/home/you/repo', 'Ubuntu'), '\\\\wsl.localhost\\Ubuntu\\home\\george\\repo');
});

test('toWindowsPath: non-POSIX input passes through (already host-side)', () => {
  assert.strictEqual(toWindowsPath('C:\\Users\\x', 'Ubuntu'), 'C:\\Users\\x');
  assert.strictEqual(toWindowsPath('', 'Ubuntu'), '');
});

test('round trip: windows -> wsl -> windows is stable for drive paths', () => {
  const win = 'C:\\Users\\x\\repo';
  assert.strictEqual(toWindowsPath(toWslPath(win), 'Ubuntu'), win);
});
