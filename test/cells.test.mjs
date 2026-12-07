/**
 * cells.test.mjs — cellId addressing + configurable thresholds.
 *
 * The point of cellId: the model must not copy timecodes by hand — one window change and they are
 * off. Three things locked here: the **absolute time** is recorded correctly (issue #37: t_start
 * was already absolute, never add the window start again); dirty tables from old versions are not
 * addressed at all; and a miss returns null explicitly instead of guessing a window.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { lookupCell, saveCells } from '../src/storyboard/cells.js';
import { validateZoomArgs } from '../src/tool-spec.js';

test('cells: what was saved is looked back up by id with the absolute time', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cells-'));
  const env = { DSH_VIDEO_CACHE_DIR: dir };
  try {
    await saveCells('D:/v/a.mp4', [
      { i: 1, from: 0, to: 9.33 },
      { i: 2, from: 9.33, to: 19.17 },
    ], { env });
    const hit = await lookupCell('D:/v/a.mp4', 2, { env });
    assert.deepEqual(hit, { i: 2, from: 9.33, to: 19.17 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cells: differing path case/slashes still hit (real-world Windows)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cells2-'));
  const env = { DSH_VIDEO_CACHE_DIR: dir };
  try {
    const sep = String.fromCharCode(92);   // backslash: hardcoding it in source invites escaping bugs
    await saveCells(['D:', 'Videos', 'A.mp4'].join(sep), [{ i: 3, from: 1, to: 2 }], { env });
    assert.ok(await lookupCell('d:/videos/a.mp4', 3, { env }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cells: legacy dirty tables (no v) are not addressed — issue #37 double-added the window start', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cells4-'));
  const env = { DSH_VIDEO_CACHE_DIR: dir };
  try {
    // simulate a table written by <= 0.5.3: no v, and from is already wrong
    await writeFile(join(dir, 'cells.json'), JSON.stringify({
      'd:/v/old.mp4': { at: 1, cells: [{ i: 5, from: 102.71, to: 110 }] },
    }), 'utf8');
    assert.equal(await lookupCell('D:/v/old.mp4', 5, { env }), null,
      'a legacy table\'s absolute times cannot be trusted; better to fall back to from/to');
    // a fresh table is hit as usual
    await saveCells('D:/v/old.mp4', [{ i: 5, from: 52.71, to: 60 }], { env });
    assert.deepEqual(await lookupCell('D:/v/old.mp4', 5, { env }), { i: 5, from: 52.71, to: 60 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cells: nothing recorded → null (the caller reports the error; no window guessing)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cells3-'));
  const env = { DSH_VIDEO_CACHE_DIR: dir };
  try {
    assert.equal(await lookupCell('D:/v/none.mp4', 1, { env }), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('validateZoomArgs: a cellId lifts the from/to requirement; an out-of-range cellId is rejected', () => {
  assert.deepEqual(validateZoomArgs({ input: 'a.mp4', from: 12, to: 15 }), []);
  assert.deepEqual(validateZoomArgs({ input: 'a.mp4', cellId: 3 }), []);
  assert.ok(validateZoomArgs({ input: 'a.mp4' }).some((p) => /cellId/.test(p)));
  assert.ok(validateZoomArgs({ input: 'a.mp4', cellId: 0 }).some((p) => /cellId/.test(p)));
});
