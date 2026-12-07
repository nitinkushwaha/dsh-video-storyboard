/**
 * frames.test.mjs — the extraction layer's concurrency utilities + the batch extractor's
 * **frame-number arithmetic**.
 *
 * 2026-11-01: in-cell expansion (chooseSubGrid / subTileTimes / splitByWeight /
 * extractSubTile) was deleted wholesale, replaced by "tiers + variable grid" — one shot is
 * one cell, no more k×k subdivision inside a cell.
 *
 * Same day added batch extraction (one ffmpeg run grabs multiple frames via `select`; see
 * the frames.js file header).
 * The only places it can genuinely go wrong are two pieces of arithmetic: **frame numbers**
 * and **cropping**. These pure functions are pinned down below, because being one frame off
 * or cropping one extra ring is invisible in the finished sheet — only a byte-by-byte
 * comparison against the per-frame path reveals it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { boxResize, frameAt, frameIndexOf, mapPool } from '../src/storyboard/frames.js';

test('mapPool: preserves output order (regardless of concurrent completion order)', async () => {
  const items = [30, 1, 20, 5, 10];
  const out = await mapPool(items, 3, async (ms, i) => {
    await new Promise((r) => setTimeout(r, ms));
    return i;
  });
  assert.deepEqual(out, [0, 1, 2, 3, 4]);
});

test('mapPool: concurrency limit really applies (at most `limit` in flight)', async () => {
  let running = 0;
  let peak = 0;
  await mapPool(Array.from({ length: 12 }, (_, i) => i), 4, async () => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 5));
    running -= 1;
  });
  assert.equal(peak, 4);
});

test('mapPool: empty array returns empty (must not hang)', async () => {
  assert.deepEqual(await mapPool([], 4, async () => 1), []);
});

test('mapPool: any single failure fails the whole run (must not silently drop a cell)', async () => {
  await assert.rejects(
    () => mapPool([1, 2, 3], 2, async (v) => {
      if (v === 2) throw new Error('boom');
      return v;
    }),
    /boom/,
  );
});

/* ---------------------------------------------------------------- frame-number arithmetic */

test('frameAt: synonymous with `-ss` "first frame ≥ t" (ceil)', () => {
  assert.equal(frameAt(0, 25), 0);
  assert.equal(frameAt(3.0, 25), 75);
  assert.equal(frameAt(3.04, 25), 76);
  assert.equal(frameAt(3.02, 25), 76);
  assert.equal(frameAt(3.5, 25), 88);
  assert.equal(frameAt(7.98, 25), 200);
});

test('frameAt: float error at frame boundaries must not skip an extra frame', () => {
  // Is 199/25 exactly 7.96 in doubles, or 7.959999…? Either way it must land on 199
  for (const k of [1, 3, 7, 25, 199, 1000, 5305]) {
    assert.equal(frameAt(k / 25, 25), k, `k=${k}`);
  }
});

test('frameIndexOf: difference of absolute frame numbers, not "seconds × fps"', () => {
  const fps = 25;
  // Real incident: lo=12.345 (not on a frame boundary), at=16.0
  //   relative formula ceil((16-12.345)*25) = 92 → frame 401 (16.04s)  ❌
  //   absolute diff ceil(16*25) - ceil(12.345*25) = 400-309 = 91 → frame 400 (16.00s) ✅
  assert.equal(frameIndexOf(16.0, 12.345, 25), 91);
  assert.equal(frameAt(16.0, fps) - frameAt(12.345, fps), 91);
  // Every point on the same lo must be self-consistent: lo+k/fps maps back to k
  for (const lo of [12.345, 80.12, 0, 41.0]) {
    const k0 = frameAt(lo, fps);
    for (const d of [0, 1, 7, 50, 478]) {
      const at = (k0 + d) / fps;
      assert.equal(frameIndexOf(at, lo, fps), d, `lo=${lo} d=${d}`);
    }
  }
});

/* ---------------------------------------------------------------- box scaling */

const rgb = (rows) => Buffer.from(rows.flat(2));

test('boxResize: same size returns the input as-is (no copy, content untouched)', () => {
  const src = rgb([[[1, 2, 3], [4, 5, 6]]]);
  assert.equal(boxResize(src, 2, 1, 2, 1), src);
});

test('boxResize: 2×2 → 1×1 averages the four points', () => {
  const src = rgb([
    [[10, 20, 30], [20, 40, 60]],
    [[30, 60, 90], [40, 80, 120]],
  ]);
  assert.deepEqual([...boxResize(src, 2, 2, 1, 1)], [25, 50, 75]);
});

test('boxResize: different ratios **center-crop** (cover), never stretch', () => {
  // 4×2 (2:1) → 1×1 (1:1): should take only the middle columns, not average all four
  const src = rgb([
    [[0, 0, 0], [0, 0, 0], [200, 200, 200], [0, 0, 0]],
    [[0, 0, 0], [0, 0, 0], [200, 200, 200], [0, 0, 0]],
  ]);
  // 2:1 → 1:1 needs a width crop: cw = round(2*1) = 2, cx = (4-2)/2 = 1 → columns 1 and 2
  // column 1 is 0, column 2 is 200 → average 100
  assert.deepEqual([...boxResize(src, 4, 2, 1, 1)], [100, 100, 100]);
});

test('boxResize: vertical crop (wider target) also centers', () => {
  // 1×4 source → 4×1 target is an extreme ratio (real cells sit between 1.5–2.4);
  // this only verifies the crop "takes the middle":
  // ch = max(1, round(1/4)) = 1, cy = floor((4-1)/2) = 1 → row index 1
  const src = rgb([[[0, 0, 0]], [[50, 50, 50]], [[200, 200, 200]], [[0, 0, 0]]]);
  const out = boxResize(src, 1, 4, 4, 1);
  assert.equal(out.length, 4 * 1 * 3);
  // Only 1 source pixel horizontally → every column carries the same row's value
  assert.deepEqual([...out.subarray(0, 3)], [50, 50, 50]);
});

test('boxResize: averaging truncates to int, stays in range (0..255)', () => {
  const src = Buffer.alloc(8 * 8 * 3, 255);
  const out = boxResize(src, 8, 8, 3, 3);
  assert.equal(out.length, 3 * 3 * 3);
  for (const v of out) assert.ok(v >= 0 && v <= 255);
  assert.deepEqual([...out.subarray(0, 3)], [255, 255, 255]);
});

/* ---------------------------------------------------------------- HD extraction's crop rect */

/**
 * This section locks the bug fixed in this round: **the HD stream must not be cropped with
 * a rect from the scan copy's coordinate system**.
 *
 * Two clips are built fresh with real ffmpeg:
 *  - `hd.mp4`  1920×1080, red block top-left + **magenta marker bottom-right** (absent
 *    from the scan copy)
 *  - `scan.mp4` 640×360, only the top-left red block
 * Extraction target cell is 320×180 (same ratio as source; cover won't crop anything extra).
 *
 * Criterion: can the magenta pixels be sampled at the bottom-right corner? The old code
 * applied the 640×360 scan rect to the 1080p stream, keeping only the top-left third —
 * magenta inevitably vanished.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { DEFAULT_FFMPEG } from '../src/storyboard/probe.js';
import { extractFrameWithFallback } from '../src/storyboard/frames.js';

const runFfmpeg = promisify(execFile);
let ffmpegReady = false;
try { await runFfmpeg(DEFAULT_FFMPEG, ['-version']); ffmpegReady = true; } catch { /* no ffmpeg */ }

async function makeMarkedVideo(file, size, marker) {
  const [w, h] = size;
  const filters = [
    // top-left red block: present in both streams, confirms "content is still there"
    `drawbox=x=${Math.round(w * 0.05)}:y=${Math.round(h * 0.05)}:w=${Math.round(w * 0.05)}:h=${Math.round(h * 0.05)}:color=red@1:t=fill`,
  ];
  if (marker) {
    filters.push(`drawbox=x=${w - Math.round(w * 0.05)}:y=${h - Math.round(h * 0.05)}:w=${Math.round(w * 0.04)}:h=${Math.round(h * 0.04)}:color=magenta@1:t=fill`);
  }
  await runFfmpeg(DEFAULT_FFMPEG, [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=white:s=${w}x${h}:r=10:d=2`,
    '-vf', filters.join(','), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file,
  ]);
  return file;
}

/** Whether the bottom-right corner sampled magenta (R, B high; G low), tolerating codec error */
function hasMagentaBottomRight(buffer, width, height) {
  for (let y = Math.floor(height * 0.85); y < height; y += 1) {
    for (let x = Math.floor(width * 0.85); x < width; x += 1) {
      const i = (y * width + x) * 3;
      if (buffer[i] > 140 && buffer[i + 1] < 110 && buffer[i + 2] > 140) return true;
    }
  }
  return false;
}

test('extractFrameWithFallback: HD stream without the scan rect keeps all four corners (core of this fix)', async (t) => {
  if (!ffmpegReady) return t.skip('ffmpeg not available');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-frames-hd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hd = await makeMarkedVideo(join(dir, 'hd.mp4'), [1920, 1080], true);

  const shot = await extractFrameWithFallback({
    input: hd, // with no local low-res copy, `input` can be anything; only the HD branch is under test here
    remote: { uri: hd, http: null },
    at: 0.5, dur: 0, cellW: 320, cellH: 180,
    ffmpegPath: DEFAULT_FFMPEG,
    crop: { x: 0, y: 0, w: 640, h: 360 }, // scan rect: only used by the local fallback
    remoteCrop: null, // the HD stream has no usable rect → don't crop
    remoteFit: 'cover',
  });
  assert.equal(shot.via, 'remote');
  assert.equal(shot.buffer.length, 320 * 180 * 3);
  assert.ok(hasMagentaBottomRight(shot.buffer, 320, 180),
    'The bottom-right marker of the HD frame must be visible (old code kept only the top-left here)');
});

test('extractFrameWithFallback: using the scan rect as the HD rect reproduces the old bug (bottom-right marker vanishes)', async (t) => {
  if (!ffmpegReady) return t.skip('ffmpeg not available');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-frames-bug-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hd = await makeMarkedVideo(join(dir, 'hd.mp4'), [1920, 1080], true);

  const shot = await extractFrameWithFallback({
    input: hd,
    remote: { uri: hd, http: null },
    at: 0.5, dur: 0, cellW: 320, cellH: 180,
    ffmpegPath: DEFAULT_FFMPEG,
    crop: { x: 0, y: 0, w: 640, h: 360 },
    remoteCrop: { x: 0, y: 0, w: 640, h: 360 }, // ← old behavior: scan rect fed straight to the HD stream
    remoteFit: 'cover',
  });
  assert.equal(shot.via, 'remote');
  assert.ok(!hasMagentaBottomRight(shot.buffer, 320, 180),
    'This assertion records the pre-fix failure: a 640×360 rect applied to 1080p loses the bottom-right corner');
});

test('extractFrameWithFallback: HD extraction failure → local-fallback, byte-identical to pure local', async (t) => {
  if (!ffmpegReady) return t.skip('ffmpeg not available');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-frames-fb-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const scan = await makeMarkedVideo(join(dir, 'scan.mp4'), [640, 360], false);
  const missing = join(dir, 'does-not-exist.mp4');

  const localOnly = await extractFrameWithFallback({
    input: scan, remote: null, at: 0.5, dur: 0, cellW: 320, cellH: 180,
    ffmpegPath: DEFAULT_FFMPEG, crop: { x: 0, y: 0, w: 640, h: 360 },
  });
  const fallback = await extractFrameWithFallback({
    input: scan, remote: { uri: missing, http: null }, at: 0.5, dur: 0, cellW: 320, cellH: 180,
    ffmpegPath: DEFAULT_FFMPEG, crop: { x: 0, y: 0, w: 640, h: 360 },
    remoteCrop: { x: 0, y: 0, w: 640, h: 360 }, remoteFit: 'cover',
  });
  assert.equal(localOnly.via, 'local');
  assert.equal(fallback.via, 'local-fallback');
  assert.deepEqual(fallback.buffer, localOnly.buffer, 'fallback must be byte-identical to the pure-local output');
  assert.equal(fallback.t, localOnly.t);
});

test('extractFrameWithFallback: remoteFit="contain" pads with black and preserves the picture', async (t) => {
  if (!ffmpegReady) return t.skip('ffmpeg not available');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-frames-contain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hd = await makeMarkedVideo(join(dir, 'hd.mp4'), [1920, 1080], true);

  // Target cell 4:3, source 16:9 → contain pads top/bottom with black, left/right untouched
  const shot = await extractFrameWithFallback({
    input: hd,
    remote: { uri: hd, http: null },
    at: 0.5, dur: 0, cellW: 320, cellH: 240,
    ffmpegPath: DEFAULT_FFMPEG,
    crop: null,
    remoteCrop: null, remoteFit: 'contain',
  });
  assert.equal(shot.via, 'remote');
  assert.equal(shot.buffer.length, 320 * 240 * 3);
  assert.ok(hasMagentaBottomRight(shot.buffer, 320, 240), 'magenta marker still present (just scaled into the cell)');

  const pixel = (x, y) => {
    const i = (y * 320 + x) * 3;
    return [shot.buffer[i], shot.buffer[i + 1], shot.buffer[i + 2]];
  };
  const top = pixel(160, 2);
  assert.ok(top[0] < 60 && top[1] < 60 && top[2] < 60,
    `contain should pad the top with black, got ${JSON.stringify(top)}`);
});
