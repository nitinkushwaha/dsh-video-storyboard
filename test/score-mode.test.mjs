/**
 * score-mode.test.mjs — guards for the two optional scoring modes.
 *
 * Both paths are off by default (`scoreMode: 'abs'`), but once someone turns them on the
 * failure modes are subtle: a wrong neighborhood search makes "translation" count as a scene
 * change (the very problem it exists to solve), and wrong normalization renders the threshold meaningless.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { mcRatioScore, zScores } from '../src/storyboard/scan.js';

const W = 8;
const H = 6;
const N = W * H;

/** Builds one HSV frame: base color plus optional vertical stripes */
function frame({ hue = 10, stripe = false, offset = 0 } = {}) {
  const a = new Float32Array(N * 3);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 3;
      const on = stripe && ((x + offset) % 2 === 0);
      a[i] = on ? 240 : hue;
      a[i + 1] = 200;
      a[i + 2] = on ? 240 : 120;
    }
  }
  return a;
}

test('mcRatioScore: comparing a frame with itself, no cell should read as "changed"', () => {
  const a = frame({});
  assert.equal(mcRatioScore(a, frame({}), W, H), 0);
});

test('mcRatioScore: full-frame color swap → everything judged changed', () => {
  // hue is treated circularly: 10 and 240 differ by only 25° (adjacent), so pick truly
  // separated ends of the wheel
  const ratio = mcRatioScore(frame({ hue: 10 }), frame({ hue: 130 }), W, H);
  assert.equal(ratio, 1, `every cell should be counted changed, got ${ratio}`);
});

test('mcRatioScore: a one-cell translation is absorbed by the neighborhood (the point of motion compensation)', () => {
  const a = frame({ stripe: true, offset: 0 });
  const b = frame({ stripe: true, offset: 1 });
  // no search = plain per-cell diff: half the cells changed
  const noSearch = mcRatioScore(a, b, W, H, { radius: 0 });
  assert.ok(noSearch > 0.4, `without search most cells should read changed, got ${noSearch}`);
  // radius-1 search: every cell finds a same-colored neighbor → no longer judged changed
  const searched = mcRatioScore(a, b, W, H, { radius: 1 });
  assert.equal(searched, 0, `the translation should be absorbed, got ${searched}`);
});

test('zScores: a flat series has tiny z values, an isolated spike a huge one', () => {
  const flat = new Array(400).fill(5);
  const zf = zScores(flat, 300);
  for (let i = 0; i < flat.length; i += 1) {
    assert.ok(Math.abs(zf[i]) <= 1.5, `a flat series must not produce large z; frame ${i} has ${zf[i]}`);
  }
  // insert a spike in the middle
  const spiked = flat.slice();
  spiked[200] = 120;
  const zs = zScores(spiked, 300);
  assert.ok(zs[200] > 3, `the spike should stand well above the noise, got ${zs[200]}`);
  assert.ok(zs[100] < 1.5, `frames outside the spike must not be dragged along, got ${zs[100]}`);
});

test('zScores: an all-zero series produces no NaN/Infinity', () => {
  const z = zScores(new Array(50).fill(0), 10);
  for (const v of z) assert.ok(Number.isFinite(v), `non-finite value found: ${v}`);
});

// ---- spike gate (used by decideCuts, gated on density) ----
import { applySpikeGate } from '../src/storyboard/scan.js';

const flat = (n, v = 5, dt = 0.04) => Array.from({ length: n }, (_, i) => ({ t: i * dt, score: v }));

test('spike gate: isolated spikes survive, motion plateaus are cut off', () => {
  const dt = 0.04;
  // (1) isolated spike: frame 100 scores 200, both sides are 5
  const a = flat(200);
  a[100].score = 200;
  const cuts = [{ t: a[100].t, score: 200 }];
  assert.equal(applySpikeGate(cuts, a, dt).length, 1, 'the isolated spike should survive');

  // (2) motion plateau: 10 consecutive frames at 60; the representative frame's neighborhood is just as high
  const b = flat(200);
  for (let i = 95; i < 105; i += 1) b[i].score = 60;
  const motion = [{ t: b[100].t, score: 60 }];
  assert.equal(applySpikeGate(motion, b, dt).length, 0, 'the motion plateau should be cut off');

  // (3) with an all-zero neighborhood it must not "let everything through because the denominator is 0" — the floor catches that
  const c = flat(200, 0);
  c[100].score = 3;
  assert.equal(applySpikeGate([{ t: c[100].t, score: 3 }], c, dt).length, 0, 'a weak spike below the floor is not passed');
});

test('spike gate: empty input does not explode; k=0 means no ratio gate (any positive score passes)', () => {
  assert.deepEqual(applySpikeGate([], [], 0.04), []);
  const s = flat(10);
  assert.equal(applySpikeGate([{ t: 0.2, score: 5 }], s, 0.04, { k: 0 }).length, 1);
  // disabling the gate entirely is the caller's job (decideCuts with spikeK=0 skips calling it);
  // this only guards the function itself
});
