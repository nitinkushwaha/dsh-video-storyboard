/**
 * cfc-theta.test.mjs — semantic tests for the adaptive threshold `pickTheta`.
 *
 * It answers one very concrete question: **for a given probability sequence, where should
 * the threshold sit**.
 * The point is not "computes fast" but three semantics:
 *   1. quiet video → threshold hugs the floor (otherwise noise gets mistaken for cuts);
 *   2. noisy video → threshold rises with it (otherwise everything crosses the line);
 *   3. **locally** noisy also raises it — when a fast-cut passage sits inside a slow video,
 *      that passage must not get sliced apart wholesale.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { pickTheta } from '../src/storyboard/cfc.js';

const FPS = 25;

/** Builds a probability series: `base` normally, a `peak` every `gap` frames (simulating one cut). */
function series({ frames, base, peaks = [], peak = 0.99 }) {
  const p = new Float32Array(frames).fill(base);
  for (const f of peaks) p[f] = peak;
  return p;
}

test('empty / all-zero series: falls to the floor, no NaN', () => {
  assert.equal(pickTheta(new Float32Array(0)), 0.5);
  assert.equal(pickTheta(series({ frames: 1000, base: 0 })), 0.5);
});

test('quiet video: noise p95 very low → threshold hugs the floor (0.5)', () => {
  // One cut every 300 frames (12 s per shot); remaining frames nearly zero
  const peaks = [];
  for (let f = 300; f < 3000; f += 300) peaks.push(f);
  const p = series({ frames: 3000, base: 0.01, peaks });
  assert.equal(pickTheta(p, { fps: FPS }), 0.5);
});

test('noisy video: noise p95 high → threshold rises, and above the quiet case', () => {
  const quiet = series({ frames: 3000, base: 0.01 });
  const noisy = series({ frames: 3000, base: 0.8 });
  const tq = pickTheta(quiet, { fps: FPS });
  const tn = pickTheta(noisy, { fps: FPS });
  assert.ok(tn > tq, `noisy should be higher: ${tn} vs ${tq}`);
  assert.ok(tn >= 0.8, `with noise at 0.8 the threshold must not sit below it: ${tn}`);
});

test('monotonic: more noise never lowers the threshold', () => {
  let prev = -1;
  for (const base of [0.0, 0.1, 0.3, 0.5, 0.8, 0.95]) {
    const t = pickTheta(series({ frames: 4000, base }), { fps: FPS });
    assert.ok(t >= prev, `at base=${base}, ${t} < ${prev}`);
    prev = t;
  }
});

test('upper clamp: even noise 1.0 never lifts θ to 1 (otherwise no cut could ever pass)', () => {
  const t = pickTheta(series({ frames: 2000, base: 1 }), { fps: FPS });
  assert.equal(t, 0.95);
});

test('local: fast-cut passage inside a slow video → threshold set by the noisiest segment', () => {
  // 0–30s quiet (p95≈0.01), 30–60s noisy (0.85), quiet again after
  const frames = 150 * FPS;
  const p = new Float32Array(frames).fill(0.01);
  for (let f = 30 * FPS; f < 60 * FPS; f += 1) p[f] = 0.85;
  const t = pickTheta(p, { fps: FPS });
  assert.ok(t >= 0.85, `should be set by the noisiest segment (0.85), got ${t}`);
});

test('shorter than one window: whole series computed at once, no crash', () => {
  const p = series({ frames: 100, base: 0.7 });
  const t = pickTheta(p, { fps: FPS });
  assert.ok(Number.isFinite(t) && t >= 0.5 && t <= 0.95);
});

test('k and clamp are adjustable, and really take effect', () => {
  const p = series({ frames: 2000, base: 0.4 });
  const a = pickTheta(p, { fps: FPS, k: 1.0 });
  const b = pickTheta(p, { fps: FPS, k: 1.5 });
  assert.ok(b > a, 'larger k should give a larger threshold');
  assert.equal(pickTheta(p, { fps: FPS, k: 9, hi: 0.97 }), 0.97);
  assert.equal(pickTheta(p, { fps: FPS, lo: 0.6, hi: 0.6 }), 0.6);
});
