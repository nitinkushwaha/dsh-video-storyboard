/**
 * ytdlp-discovery.test.mjs — the yt-dlp discovery code must "return null when nothing is
 * found", never "silently crash".
 *
 * Origin (2026-10-30): `findPipScript()` used `readdir()`, but the file only imported
 * `readFile` at the top. `readdir` was undefined → ReferenceError → swallowed by
 * `catch { continue }` → the function silently returned null. Symptom: on Windows, yt-dlp
 * installed via pip was always "not found", while PATH / DSH_YTDLP_PATH both worked, so
 * nobody suspected "a missing import". Users reported "my local dsh can't find yt again".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { findPipScript } from '../src/storyboard/ytdlp.js';

const EXE = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';

test('findPipScript: returns null when the directory is missing, no throw (its most-taken path)', async () => {
  const out = await findPipScript({ APPDATA: join(tmpdir(), 'definitely-not-here') });
  assert.equal(out, null);
});

test('findPipScript: scans %APPDATA%/Python/Python3xx/Scripts (win32)', {
  skip: process.platform !== 'win32' ? 'only Windows takes the APPDATA branch' : false,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ytdlp-scan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scripts = join(root, 'Python', 'Python313', 'Scripts');
  await mkdir(scripts, { recursive: true });
  const exe = join(scripts, EXE);
  await writeFile(exe, '');

  const out = await findPipScript({ APPDATA: root });
  assert.equal(out, exe, 'should find the pip Scripts directory; a null means the traversal step crashed again');
});

test('findPipScript: returns null when a Python dir exists but has no yt-dlp', {
  skip: process.platform !== 'win32' ? 'only Windows takes the APPDATA branch' : false,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ytdlp-empty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'Python', 'Python313', 'Scripts'), { recursive: true });

  const out = await findPipScript({ APPDATA: root });
  assert.equal(out, null);
});
