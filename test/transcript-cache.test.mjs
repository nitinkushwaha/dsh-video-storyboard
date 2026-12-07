/**
 * transcript-cache.test.mjs — ASR runs once; every later sub-window reuses it for free.
 *
 * Two guarantees: ① only a **full cover** counts as a hit (a half transcription passing as complete = the model thinks this stretch has no dialogue);
 * ② once the backend changes (model / chunk length / hotwords), results must not be reused, or the old model's mishearing poses as a new result.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { cachedTranscript, rememberTranscript } from '../src/storyboard/transcript-cache.js';

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-tc-'));
  const prev = process.env.DSH_VIDEO_CACHE_DIR;
  process.env.DSH_VIDEO_CACHE_DIR = dir;
  t.after(async () => {
    if (prev === undefined) delete process.env.DSH_VIDEO_CACHE_DIR;
    else process.env.DSH_VIDEO_CACHE_DIR = prev;
    await rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'a.mp4');
  await writeFile(file, 'not really a video');
  return file;
}

test('per-media cache: hits only on full window coverage, and sliced segments stay inside the window', async (t) => {
  const file = await setup(t);
  await rememberTranscript(file, {
    from: 0, to: 120,
    segments: [
      { from: 10, to: 12, text: '一' },
      { from: 50, to: 55, text: '二' },
      { from: 100, to: 102, text: '三' },
    ],
    backend: 'b1',
  });

  const hit = await cachedTranscript(file, { from: 48, to: 60, backend: 'b1' });
  assert.ok(hit, '0-120 should cover 48-60');
  assert.equal(hit.segments.length, 1);
  assert.equal(hit.segments[0].text, '二');
  assert.equal(hit.segments[0].from, 50, 'segment starts inside the window, it must not be trimmed');

  const clipped = await cachedTranscript(file, { from: 52, to: 60, backend: 'b1' });
  assert.equal(clipped.segments[0].from, 52, 'a segment straddling the window start must be clipped into it');

  assert.equal(await cachedTranscript(file, { from: 0, to: 200, backend: 'b1' }), null,
    'a window past the transcribed range is not a hit — half a result must never pose as the whole');
  assert.equal(await cachedTranscript(file, { from: 0, to: 120, backend: 'b2' }), null,
    'a different backend must not reuse results');
});

test('per-media cache: a new stretch that contains an old one leaves no duplicate segments', async (t) => {
  const file = await setup(t);
  await rememberTranscript(file, {
    from: 0, to: 60, segments: [{ from: 1, to: 2, text: '旧' }], backend: 'b1',
  });
  await rememberTranscript(file, {
    from: 0, to: 120, segments: [{ from: 1, to: 2, text: '新' }], backend: 'b1',
  });
  const hit = await cachedTranscript(file, { from: 0, to: 120, backend: 'b1' });
  assert.equal(hit.segments[0].text, '新');
});
