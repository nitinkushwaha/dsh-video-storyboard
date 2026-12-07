/**
 * features.test.mjs — behavioral checks for the 14-dim feature vector.
 *
 * The point is not "the math is right" (that's math), it's **semantic correctness**: the same
 * physical event must land on the same dimension, otherwise whatever gets trained later is
 * unexplainable and undiagnosable in production.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FEATURES, DIM, createFeatures, BLK_W, BLK_H, HUE_BINS, SV_BINS,
} from '../src/storyboard/features.js';

const W = 64;
const H = 36;

function solid(hue = 0, sat = 0, val = 100) {
  const a = new Float32Array(W * H * 3);
  for (let i = 0; i < W * H; i += 1) {
    a[i * 3] = hue;
    a[i * 3 + 1] = sat;
    a[i * 3 + 2] = val;
  }
  return a;
}

/** Change the V of exactly one block (block bx,by in the 6×4 grid). */
function patchBlock(base, bx, by, val) {
  const a = new Float32Array(base);
  // Must use the **exact same mapping** as analyze(): `x*BLK_W/W`.
  // An early version back-derived boundaries via `bx*W/BLK_W`; on non-divisible sizes like
  // 64/6 it spilled into the neighboring block, so "change one block" changed two and the
  // test failed spuriously.
  for (let y = 0; y < H; y += 1) {
    if (Math.floor((y * BLK_H) / H) !== by) continue;
    for (let x = 0; x < W; x += 1) {
      if (Math.floor((x * BLK_W) / W) !== bx) continue;
      a[(y * W + x) * 3 + 2] = val;
    }
  }
  return a;
}

const idx = (name) => FEATURES.indexOf(name);
const get = (x, name) => x[idx(name)];

/**
 * **Order is the contract**: old weights, old caches, and report column names all align to it.
 *
 * A v4 once tried appending 24 absolute block-brightness dims at the end to add the static
 * "what is in the frame right now" layer; measured zero gain for cut detection
 * (LR 85.9→85.8, CfC 96.4→96.1) and it was reverted. See the comment in `features.js`:
 * cut detection is a "change" task; static composition carries no information for it.
 */
test('feature table: 14 dims, order is the contract', () => {
  assert.equal(DIM, 14);
  assert.deepEqual(FEATURES, [
    's_adj', 's_long', 's_mc', 'v_mean', 'fp_dist',
    'blk_mean', 'blk_std', 'blk_max', 'blk_frac',
    'hist_h', 'hist_sv', 'bar', 'dt', 'age',
  ]);
});

test('first frame: every diff feature is 0, no NaN', () => {
  const f = createFeatures({ w: W, h: H, fps: 12 });
  const x = f.push(solid(0, 0, 100), 0);
  for (const name of ['s_adj', 's_long', 'fp_dist', 'blk_mean', 'blk_std', 'blk_max', 'blk_frac', 'hist_h', 'hist_sv']) {
    assert.equal(get(x, name), 0, `${name} should be 0`);
  }
  // The return is a Float32Array; 1/12 gets truncated to float32 — must compare approximately
  assert.ok(Math.abs(get(x, 'v_mean') - 100) < 1e-6);
  assert.ok(Math.abs(get(x, 'dt') - 1 / 12) < 1e-6, `dt=${get(x, 'dt')}`);
  assert.ok(get(x, 'age') > 5, 'initial age should be large so the first frame is not suppressed by the refractory period');
});

test('two identical frames: all diff features are 0', () => {
  const f = createFeatures({ w: W, h: H });
  const a = solid(30, 40, 120);
  f.push(a, 0);
  const x = f.push(a, 0.1);
  for (const name of ['s_adj', 's_long', 'fp_dist', 'blk_mean', 'blk_std', 'blk_max', 'hist_h', 'hist_sv']) {
    assert.equal(get(x, name), 0, `${name} should be 0`);
  }
});

test('whole frame brightens: blk_frac = 1 (every block changed)', () => {
  const f = createFeatures({ w: W, h: H });
  f.push(solid(0, 0, 50), 0);
  const x = f.push(solid(0, 0, 200), 0.1);
  assert.equal(get(x, 'blk_frac'), 1);
  assert.ok(get(x, 'blk_mean') > 100);
  assert.equal(get(x, 'blk_std'), 0, 'uniform change means all blocks agree; variance is 0');
});

/**
 * **This one was added to catch a real bug: `s_adj` / `s_long` were once constant 0 with all
 * 12 unit tests green.**
 *
 * The old suite only tested "the first frame" and "two identical frames" — both should
 * legitimately be 0, so "never written into the array" and "correctly computed as 0" were
 * indistinguishable at the assertion level. What was missing was the **non-zero** half.
 *
 * The damage wasn't "a slightly lower score": the `q` head's teacher is `acc += s_adj`;
 * accumulating a column of 0s gives a constant target, and that is exactly how the whole
 * "self-emergent integration frame picker" went mute.
 */
test('diff features must actually land in the array: brightening → s_adj nonzero, same direction as the change', () => {
  const small = createFeatures({ w: W, h: H });
  small.push(solid(0, 0, 50), 0);
  const a = small.push(solid(0, 0, 60), 0.1);

  const big = createFeatures({ w: W, h: H });
  big.push(solid(0, 0, 50), 0);
  const b = big.push(solid(0, 0, 200), 0.1);

  assert.ok(get(a, 's_adj') > 0, `small change: s_adj should be > 0, got ${get(a, 's_adj')}`);
  assert.ok(get(b, 's_adj') > get(a, 's_adj') * 3,
    `large change should be clearly larger: ${get(b, 's_adj')} vs ${get(a, 's_adj')}`);
});

test('long-lag diff: a gradual ramp is invisible between adjacent frames, s_long catches it', () => {
  const fps = 10;
  const f = createFeatures({ w: W, h: H, fps, longSec: 0.4 });   // lag = 4 frames
  // Each frame adds only 3 V; over 4 frames that's 12 — the adjacent-frame diff is tiny,
  // while across 0.4s it's obvious
  const seq = [];
  for (let i = 0; i < 8; i += 1) seq.push(solid(0, 0, 60 + i * 3));
  let x = f.push(seq[0], 0);
  for (let i = 1; i < seq.length; i += 1) x = f.push(seq[i], i / fps);

  assert.ok(get(x, 's_adj') > 0, 'the adjacent-frame diff should be visible');
  assert.ok(get(x, 's_long') > get(x, 's_adj') * 3,
    `accumulated change over 0.4s should far exceed a single frame: s_long=${get(x, 's_long')} s_adj=${get(x, 's_adj')}`);
});

test('single-block change: blk_max large but blk_frac small — the boundary between "local swap" and "global flash"', () => {
  const f = createFeatures({ w: W, h: H });
  const base = solid(0, 0, 50);
  f.push(base, 0);
  const x = f.push(patchBlock(base, 2, 1, 250), 0.1);
  assert.ok(get(x, 'blk_max') > 150, `blk_max=${get(x, 'blk_max')}`);
  assert.ok(get(x, 'blk_frac') <= 1 / (BLK_W * BLK_H) + 1e-6, `blk_frac=${get(x, 'blk_frac')}`);
  assert.ok(get(x, 'blk_std') > 10, 'one block standing out must stretch the variance');
});

test('same brightness, different color: hist_h catches it, v_mean unmoved', () => {
  const f = createFeatures({ w: W, h: H });
  f.push(solid(10, 200, 150), 0);
  const x = f.push(solid(200, 200, 150), 0.1);
  assert.equal(get(x, 'v_mean'), 150);
  assert.ok(get(x, 'hist_h') > 0.9, `hist_h=${get(x, 'hist_h')}; a full hue flip should be ~1`);
  assert.equal(get(x, 'blk_mean'), 0, 'V unchanged so block-level change is 0 — exactly where scdet goes blind');
});

test('same hue, different lightness: hist_sv catches it, hist_h unmoved', () => {
  const f = createFeatures({ w: W, h: H });
  f.push(solid(90, 200, 40), 0);
  const x = f.push(solid(90, 200, 220), 0.1);
  assert.ok(get(x, 'hist_sv') > 0.5, `hist_sv=${get(x, 'hist_sv')}`);
  assert.ok(get(x, 'hist_h') < 0.05, `hist_h=${get(x, 'hist_h')}; hue did not move`);
});

test('black bars: bar approaches 1 when top/bottom are crushed to black', () => {
  const f = createFeatures({ w: W, h: H });
  const a = solid(0, 0, 180);
  // Crush 4 rows at top and bottom (edge=3 when h=36, so 4 rows is enough)
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < W; x += 1) {
      a[(y * W + x) * 3 + 2] = 0;
      a[((H - 1 - y) * W + x) * 3 + 2] = 0;
    }
  }
  const x = f.push(a, 0);
  assert.equal(get(x, 'bar'), 1);
});

test('dt tracks the sampling interval and is clamped to a sane range', () => {
  const f = createFeatures({ w: W, h: H, fps: 12 });
  f.push(solid(), 0);
  assert.ok(Math.abs(get(f.push(solid(), 0.5), 'dt') - 0.5) < 1e-6);
  // Too small → clamped to 1/(fps*4)
  assert.ok(Math.abs(get(f.push(solid(), 0.505), 'dt') - 1 / 48) < 1e-6, `dt=${get(f.push(solid(), 0.505), 'dt')}`);
  // Too large → clamped to 1.0
  assert.ok(Math.abs(get(f.push(solid(), 9), 'dt') - 1.0) < 1e-6);
});

test('discharge resets age to zero', () => {
  const f = createFeatures({ w: W, h: H });
  f.push(solid(), 0);
  f.push(solid(), 2);
  assert.ok(Math.abs(get(f.push(solid(), 3), 'age') - 13) < 1e-5, 'initial AGE_INIT=10, so 3s later it is 13');
  f.discharge(3);
  assert.ok(Math.abs(get(f.push(solid(), 3.5), 'age') - 0.5) < 1e-6);
});

test('returns a reused buffer: callers must consume it immediately', () => {
  const f = createFeatures({ w: W, h: H });
  const a = f.push(solid(0, 0, 10), 0);
  const b = f.push(solid(0, 0, 20), 0.1);
  assert.equal(a, b, 'the same Float32Array — intentional, to avoid a per-frame allocation');
});

test('wrong size throws instead of silently producing garbage', () => {
  const f = createFeatures({ w: W, h: H });
  assert.throws(() => f.push(new Float32Array(100), 0), /frame length/);
  assert.throws(() => createFeatures({ w: 0, h: 0 }), /w\/h/);
});

// ---------------------------------------------------------------- s_long ring buffer (v4)

/**
 * This group covers a **real bug**: the `s_long` ring buffer used to **skip writes during
 * warm-up** while `ringWarm` started reading as soon as it filled — so for frames
 * `lag .. 2*lag-2` the `s_long` was computed against an **all-zero buffer** (magnitude ~50,
 * versus 5–20 for normal `s_adj`).
 *
 * The old unit test only checked a frame "after running long enough" (by then the ring was
 * full), so everything stayed green while the bug slipped through.
 * The same logic in `scan.js` always wrote unconditionally and never had this problem.
 */

test('s_long warm-up: must be 0 until lag frames accumulate; never compare against an unwritten buffer', () => {
  const fps = 10;
  const lag = 4;                                   // 0.4s × 10fps
  const f = createFeatures({ w: W, h: H, fps, longSec: 0.4 });
  // One solid color throughout: any "lag frames apart" comparison should be 0
  const frame = solid(0, 0, 120);
  const seen = [];
  for (let i = 0; i <= lag; i += 1) seen.push(get(f.push(frame, i / fps), 's_long'));
  // The first lag frames have no "lag frames ago" yet, so they must be 0
  for (let i = 0; i < lag; i += 1) assert.equal(seen[i], 0, `frame ${i}: s_long should be 0, got ${seen[i]}`);
  // Frame lag has a "lag frames ago" (the same frame); it must still be 0 — the old implementation produced ~53 here
  assert.equal(seen[lag], 0, `frame ${lag} compared against an all-zero buffer, meaning the ring never wrote; got ${seen[lag]}`);
});

test('s_long distance: compares against the frame lag steps back, not the previous frame', () => {
  const fps = 10;
  const lag = 4;
  const f = createFeatures({ w: W, h: H, fps, longSec: 0.4 });
  f.push(solid(0, 0, 50), 0);                      // frame 0: dark
  // frames 1..lag: bright and completely unchanged
  let x;
  for (let i = 1; i <= lag; i += 1) x = f.push(solid(0, 0, 200), i / fps);
  assert.equal(get(x, 's_adj'), 0, 'identical adjacent frames: s_adj must be 0');
  assert.ok(get(x, 's_long') > 20,
    `lag frames ago it was dark; s_long should catch this jump, got ${get(x, 's_long')}`);
});
