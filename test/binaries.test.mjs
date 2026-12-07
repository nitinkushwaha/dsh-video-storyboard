import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  describeMediaSearch, mediaCandidates, resolveMediaBinary,
} from '../src/storyboard/binaries.js';

function touch(path) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'not really an executable');
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-bin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('binaries: explicit env vars win even when the file is missing', () => {
  const path = join(tmpdir(), 'configured-ffmpeg');
  assert.equal(resolveMediaBinary('ffmpeg', {
    env: { DSH_FFMPEG_PATH: path }, platform: 'linux',
  }), path);
});

test('binaries: checks $DSH_HOME/tools/ffmpeg/bin before $DSH_HOME/bin', (t) => {
  const home = fixture(t);
  const tools = join(home, 'tools', 'ffmpeg', 'bin', 'ffmpeg');
  const bin = join(home, 'bin', 'ffmpeg');
  touch(bin);
  touch(tools);

  const found = resolveMediaBinary('ffmpeg', {
    env: { DSH_HOME: home }, platform: 'linux',
  });
  assert.equal(found, tools);
  assert.ok(mediaCandidates('ffmpeg', {
    env: { DSH_HOME: home }, platform: 'linux',
  }).some((c) => c.path === bin));
});

test('binaries: honors the DSH install root (one level above $DSH_HOME)', (t) => {
  const root = fixture(t);
  const home = join(root, '.dsh-home');
  const installRoot = join(root, 'app');
  const path = join(installRoot, 'tools', 'ffmpeg', 'bin', 'ffmpeg');
  touch(path);

  const found = resolveMediaBinary('ffmpeg', {
    env: { DSH_HOME: join(installRoot, '.dsh-home') }, platform: 'linux',
  });
  assert.equal(found, path);
});

test('binaries: appends the .exe suffix on Windows', (t) => {
  const home = fixture(t);
  const path = join(home, 'bin', 'ffmpeg.exe');
  touch(path);

  assert.equal(resolveMediaBinary('ffmpeg', {
    env: { DSH_HOME: home }, platform: 'win32',
  }), path);
});

test('binaries: falls back to the bare command and lists searched paths in the description', (t) => {
  const home = fixture(t);
  assert.equal(resolveMediaBinary('ffprobe', {
    env: { DSH_HOME: home }, platform: 'linux',
  }), null);
  const text = describeMediaSearch('ffprobe', {
    env: { DSH_HOME: home }, platform: 'linux',
  });
  assert.match(text, /ffprobe not found; tried:/);
  assert.match(text, /tools\/ffmpeg\/bin/);
});

// issue #76: inside a sandbox existsSync swallows EACCES into false and reports "not found".
// The two cases must stay distinguishable, or users keep reinstalling ffmpeg forever.
test('binaries: unreadable (EACCES) and missing are reported distinctly', (t) => {
  const home = fixture(t);
  const opts = {
    env: { DSH_HOME: home },
    platform: 'linux',
    probe: () => ({ ok: false, code: 'EACCES' }),
  };
  const text = describeMediaSearch('ffprobe', opts);
  assert.match(text, /cannot read it: EACCES/);
  assert.match(text, /sandbox/);
  assert.match(text, /DSH_FFPROBE_PATH/);
});

test('binaries: with all-ENOENT, no "unreadable" hint appears', (t) => {
  const home = fixture(t);
  const text = describeMediaSearch('ffprobe', {
    env: { DSH_HOME: home },
    platform: 'linux',
    probe: () => ({ ok: false, code: 'ENOENT' }),
  });
  assert.doesNotMatch(text, /cannot read/);
});

test('binaries: the session workspace\'s tools/ffmpeg/bin is also a candidate', (t) => {
  const home = fixture(t);
  const workspace = join(home, 'ws');
  const path = join(workspace, 'tools', 'ffmpeg', 'bin', 'ffmpeg');
  touch(path);
  assert.equal(resolveMediaBinary('ffmpeg', {
    env: { DSH_HOME: home }, platform: 'linux', cwd: workspace,
  }), path);
});
