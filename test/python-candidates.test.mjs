import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { pythonCandidates, pythonInstallDirs } from '../src/storyboard/python.js';
import { pythonStatus } from '../src/settings/deps.js';

const tmp = (prefix = 'storyboard-py-') => mkdtempSync(join(tmpdir(), prefix));
const only = (paths) => (path) => paths.includes(path);

test('pythonInstallDirs: macOS puts Homebrew first, system Python last as fallback', () => {
  const dirs = pythonInstallDirs({ env: { HOME: '/Users/me' }, platform: 'darwin' });
  assert.equal(dirs[0], '/opt/homebrew/bin', 'Homebrew on Apple Silicon must come first');
  assert.ok(dirs.includes('/usr/local/bin'), 'Intel Homebrew / python.org symlinks');
  assert.ok(dirs.includes('/Users/me/.pyenv/shims'));
  assert.ok(dirs.includes('/Users/me/miniconda3/bin'));
  assert.equal(dirs.at(-1), '/usr/bin', 'the system copy is only a fallback');
  assert.equal(new Set(dirs).size, dirs.length, 'no duplicate dirs allowed');
});

test('pythonInstallDirs: Linux covers /usr/local/bin, /usr/bin and ~/.local/bin', () => {
  const dirs = pythonInstallDirs({ env: { HOME: '/home/me' }, platform: 'linux' });
  assert.deepEqual(dirs.slice(0, 3), ['/usr/local/bin', '/usr/bin', '/home/me/.local/bin']);
  assert.ok(dirs.includes('/home/me/.pyenv/shims'));
});

test('pythonInstallDirs: Windows scans version dirs, newest first by version number', () => {
  const root = tmp();
  const programs = join(root, 'Programs', 'Python');
  for (const name of ['Python38', 'Python312', 'Python27', 'not-python']) {
    mkdirSync(join(programs, name), { recursive: true });
  }
  const dirs = pythonInstallDirs({ env: { LOCALAPPDATA: root }, platform: 'win32' });
  assert.deepEqual(dirs, [join(programs, 'Python312'), join(programs, 'Python38')],
    '3.12 must rank ahead of 3.8, and Python2 does not count');
});

test('pythonCandidates: explicit config > env vars > asr.json > common dirs > PATH', () => {
  const home = tmp();
  const asr = join(home, 'asr-python');
  writeFileSync(asr, '');
  writeFileSync(join(home, 'asr.json'), JSON.stringify({ manage: { start: [asr] } }));
  const brew = '/opt/homebrew/bin/python3';
  const intel = '/usr/local/bin/python3';

  const cands = pythonCandidates({
    config: { ocr: { python: '/custom/python3' } },
    env: { HOME: home, DSH_HOME: home, DSH_OCR_PYTHON: '/env/python3' },
    platform: 'darwin',
    probe: only([brew, intel]),
  });

  assert.deepEqual(cands, ['/custom/python3', '/env/python3', asr, brew, intel, 'python3', 'python']);
});

test('pythonCandidates: only real existing absolute paths; PATH names always kept', () => {
  const cands = pythonCandidates({
    env: { HOME: '/Users/me' },
    platform: 'darwin',
    probe: () => false,
  });
  assert.deepEqual(cands, ['python3', 'python'], 'when nothing exists only the PATH candidates remain; no pile of guaranteed ENOENTs');
});

test('pythonCandidates: Windows uses python.exe; PATH keeps python and py', () => {
  const root = tmp();
  const dir = join(root, 'Programs', 'Python', 'Python312');
  mkdirSync(dir, { recursive: true });
  const exe = join(dir, 'python.exe');
  const cands = pythonCandidates({
    // DSH_HOME must be pinned to the temp dir: otherwise asrPython() falls back to the real
    // home, reads the dev machine's ~/.dsh/asr.json and invents an extra candidate
    // (here: the D:/asr-local venv).
    env: { LOCALAPPDATA: root, DSH_HOME: join(root, 'no-dsh') },
    platform: 'win32',
    probe: only([exe]),
  });
  assert.deepEqual(cands, [exe, 'python', 'py']);
});

test('pythonStatus: reports version and path when python3 is found', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp();
  const fake = join(dir, 'python3');
  writeFileSync(fake, '#!/bin/sh\necho "Python 3.12.4"\n');
  chmodSync(fake, 0o755);

  const status = await pythonStatus({}, { candidates: [fake] });
  assert.equal(status.ok, true);
  assert.match(status.detail, /Python 3\.12\.4/);
  assert.equal(status.command, fake);
});

test('pythonStatus: Python 2 does not count as installed', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp();
  const fake = join(dir, 'python');
  writeFileSync(fake, '#!/bin/sh\necho "Python 2.7.18"\n');
  chmodSync(fake, 0o755);

  const status = await pythonStatus({}, { candidates: [fake] });
  assert.equal(status.ok, false, 'rapidocr needs 3.8+; treating python2 as usable would mislead users');
});

test('pythonStatus: reports not found when nothing matches, stating how many were tried', async () => {
  const status = await pythonStatus({}, { candidates: ['definitely-not-a-python-xyz', 'nope-python-xyz'] });
  assert.equal(status.ok, false);
  assert.match(status.detail, /not found/);
  assert.match(status.detail, /2 interpreters/);
});
