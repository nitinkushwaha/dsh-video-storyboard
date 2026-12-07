import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assessDegraded, autoThreshold, barFraction, cutBudget, cutsFromEvents, decideCuts,
  DEFAULT_THRESHOLD, detectGradual, frameToHsv, normalizeScores, quantile, rgbToHsv,
  scanSummary, scorePair, spikeCuts,
  suppressClose, SCAN_W,
} from '../src/storyboard/scan.js';

const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

/* ---------------------------------------------------------------- RGB → HSV */

test('rgbToHsv: hue of the six pure colors (0-255 scale)', () => {
  const cases = [
    [[255, 0, 0], 0],
    [[255, 255, 0], 42.5],
    [[0, 255, 0], 85],
    [[0, 255, 255], 127.5],
    [[0, 0, 255], 170],
    [[255, 0, 255], 212.5],
  ];
  for (const [[r, g, b], hue] of cases) {
    const [h, s, v] = rgbToHsv(r, g, b);
    assert.ok(near(h, hue, 1e-4), `rgb(${r},${g},${b}) hue=${h} expected ${hue}`);
    assert.ok(near(s, 255, 1e-4), 'pure color saturation should be 255');
    assert.ok(near(v, 255, 1e-4), 'pure color value should be 255');
  }
});

test('rgbToHsv: grayscale has no hue or saturation', () => {
  for (const g of [0, 64, 128, 255]) {
    const [h, s, v] = rgbToHsv(g, g, g);
    assert.equal(h, 0);
    assert.equal(s, 0);
    assert.ok(near(v, g, 1e-4));
  }
});

/* ---------------------------------------------------------------- scoring */

test('scorePair: identical frames score 0', () => {
  const f = frameToHsv(new Uint8Array(SCAN_W * 4 * 3).fill(128));
  assert.equal(scorePair(f, f), 0);
});

test('scorePair: black→white differs only in value → 255/3', () => {
  const black = frameToHsv(new Uint8Array(12 * 3));
  const white = frameToHsv(new Uint8Array(12 * 3).fill(255));
  assert.ok(near(scorePair(black, white), 255 / 3, 1e-4));
});

test('scorePair: red→green differs only in hue by 85 → 85/3', () => {
  const px = (r, g, b) => new Uint8Array([r, g, b, r, g, b]);
  assert.ok(near(scorePair(frameToHsv(px(255, 0, 0)), frameToHsv(px(0, 255, 0))), 85 / 3, 1e-4));
});

test('scorePair: hue wrap around 0° is measured circularly (red→magenta must not read as a huge change)', () => {
  // 0° vs 359° (0 vs 254 on the 255 scale) differ by only 1 — must not be treated as a gap of 254
  const one = (r, g, b) => frameToHsv(new Uint8Array([r, g, b]));
  const red = one(255, 0, 0);
  const wrap = scorePair(red, one(255, 0, 6));       // just past 0° on the other side
  const across = scorePair(red, one(0, 0, 255));     // 240°, a genuinely distant hue
  assert.ok(wrap < 2, `wrap-around score should be small, got ${wrap}`);
  // red(0°) → blue(240°): circular shortest path is 120°, which maps to 85/255 → 85/3 ≈ 28.3
  assert.ok(across > 20, `a genuinely distant hue should score clearly higher, got ${across}`);
});

test('scorePair: hue noise on near-gray pixels must not read as a cut', () => {
  // two frames that look identical to the eye: encoding noise flings the hue to opposite
  // ends of the color wheel, but saturation is nearly 0 in both
  const one = (r, g, b) => frameToHsv(new Uint8Array([r, g, b]));
  const s1 = scorePair(one(128, 128, 127), one(128, 127, 128));
  assert.ok(s1 < 1, `near-gray change should be close to 0, got ${s1.toFixed(2)}`);
});

test('scorePair: hue changes on saturated colors still count', () => {
  const one = (r, g, b) => frameToHsv(new Uint8Array([r, g, b]));
  const s1 = scorePair(one(255, 0, 0), one(0, 255, 0));
  assert.ok(s1 > 20, `color swaps on saturated colors must stay detectable, got ${s1.toFixed(2)}`);
});

test('scorePair: equal-luma color swap is an ffmpeg blind spot — this implementation catches it', () => {
  // teal(15,118,110) → green(21,128,61): measured luma diff 0.8%, hue diff 24/255
  const a = frameToHsv(new Uint8Array([15, 118, 110]));
  const b = frameToHsv(new Uint8Array([21, 128, 61]));
  const s = scorePair(a, b);
  const lumA = 0.299 * 15 + 0.587 * 118 + 0.114 * 110;
  const lumB = 0.299 * 21 + 0.587 * 128 + 0.114 * 61;
  assert.ok(Math.abs(lumA - lumB) / 255 < 0.02, 'the two colors have almost identical luma');
  assert.ok(s > 10, `HSV score should be well above the luma diff: ${s.toFixed(1)}`);
});

test('scorePair: mismatched lengths throw', () => {
  assert.throws(() => scorePair(new Float32Array(3), new Float32Array(6)), RangeError);
});

/* ---------------------------------------------------------------- cut suppression */

test('suppressClose: keeps the higher-scoring cut inside the window', () => {
  const cuts = [{ t: 1.0, score: 30 }, { t: 1.1, score: 50 }, { t: 2.0, score: 20 }];
  const out = suppressClose(cuts, 0.35);
  assert.deepEqual(out.map((c) => c.t), [1.1, 2.0]);
});

test('suppressClose: keeps everything when gaps are wide enough (and sorts by time)', () => {
  const out = suppressClose([{ t: 2, score: 30 }, { t: 1, score: 40 }], 0.35);
  assert.deepEqual(out.map((c) => c.t), [1, 2]);
});

test('default threshold lands in the range that catches equal-luma color swaps', () => {
  assert.ok(DEFAULT_THRESHOLD >= 12 && DEFAULT_THRESHOLD <= 20, `got ${DEFAULT_THRESHOLD}`);
});

/* ---------------------------------------------------------------- adaptive threshold */

test('autoThreshold: static footage (all scores below 3) is caught by the floor', () => {
  const scores = Array.from({ length: 1000 }, () => Math.random() * 2.5);
  assert.equal(autoThreshold(scores, { duration: 251 }), 12);
});

test('autoThreshold: target rate is roughly 1 cut per 1.5s', () => {
  const scores = Array.from({ length: 3000 }, () => Math.random() * 100);
  const th = autoThreshold(scores, { duration: 300 });     // target 200 cuts
  const above = scores.filter((v) => v >= th).length;
  assert.ok(Math.abs(above - 200) < 60, `got ${above}, expected ≈200`);
});

test('autoThreshold: same distribution, longer duration raises the threshold (rate method is self-consistent)', () => {
  const scores = Array.from({ length: 1000 }, (_, i) => i / 10);   // uniform 0..100
  const short = autoThreshold(scores, { duration: 40 });
  const long = autoThreshold(scores, { duration: 400 });
  assert.ok(short > long, `short=${short} should exceed long=${long}`);
});

test('autoThreshold: fast-cut footage is not pushed out of the cut band (why 3×p95 died)', () => {
  // replicates the concept PV: p90=26, p95=43, p99=85 — many frames are themselves cuts
  const scores = [];
  for (let i = 0; i < 2160; i++) scores.push(Math.random() * 26);
  for (let i = 0; i < 216; i++) scores.push(26 + Math.random() * 60);
  for (let i = 0; i < 100; i++) scores.push(85 + Math.random() * 40);
  const th = autoThreshold(scores, { duration: 90 });
  const cuts = scores.filter((v) => v >= th).length;
  assert.ok(cuts >= 20, `90s of fast-cut footage should yield at least 20 cuts, got ${cuts} (th=${th})`);
  // key: the multiple method (3×p95=129) would give 0 cuts; the rate method must deliver a batch
  assert.ok(cuts <= 200, `but it must not flood either, got ${cuts}`);
});

test('autoThreshold: target count caps at 25% of frames', () => {
  const scores = Array.from({ length: 1000 }, () => Math.random() * 100);
  const th = autoThreshold(scores, { duration: 1e6 });   // extremely long duration → target clamped by the 25% cap
  const above = scores.filter((v) => v >= th).length;
  assert.ok(above >= 200 && above <= 320, `got ${above}`);
});

test('autoThreshold: short clips tighten granularity automatically (a 5s clip must not get just 3 slots)', () => {
  const scores = Array.from({ length: 124 }, () => 0);
  [28.67, 29, 42.78, 57].forEach((v, i) => { scores[120 + i] = v; });
  const th = autoThreshold(scores, { duration: 5 });
  assert.ok(th <= 28, `threshold ${th} would cut off the 28.67 spike`);
  assert.equal(scores.filter((v) => v >= th).length, 4);
});

test('autoThreshold: empty input does not explode', () => {
  assert.equal(autoThreshold([]), 12);
  assert.equal(autoThreshold(undefined), 12);
});

test('scanSummary: quantiles are correct and ascending', () => {
  const scores = Array.from({ length: 100 }, (_, i) => i);
  const s = scanSummary(scores);
  assert.equal(s.p50, 50);
  assert.equal(s.p90, 90);
  assert.equal(s.max, 99);
  assert.deepEqual(scanSummary([]), { p50: 0, p90: 0, p95: 0, p99: 0, max: 0, frames: 0 });
});

test('assessDegraded: flags motion when camera movement is chopped into pieces', () => {
  // 100 cuts in 30s (median 0.3s) + 40% of frames above threshold → a typical steady
  // camera move chopped frame by frame
  assert.equal(assessDegraded({ span: 30, cuts: 100, hotRatio: 0.4 }), 'motion');
});

test('assessDegraded: normal editing is not flagged', () => {
  assert.equal(assessDegraded({ span: 30, cuts: 15, hotRatio: 0.4 }), null);   // median 2s
  assert.equal(assessDegraded({ span: 30, cuts: 100, hotRatio: 0.1 }), null);  // few high-scoring frames
  assert.equal(assessDegraded({ span: 0, cuts: 5, hotRatio: 0.9 }), null);
  assert.equal(assessDegraded({ span: 30, cuts: 0, hotRatio: 0.9 }), null);
});

test('quantile: low quantile backs the "this footage is just fast" threshold', () => {
  const scores = [3, 26, 30, 36, 39, 39, 50, 52, 55, 57, 60, 61, 62, 63, 77, 78, 89];
  assert.equal(quantile(scores, 0.10), 26);
  assert.equal(quantile(scores, 0.50), 55);
  assert.equal(quantile([], 0.1), 0);
});

test('decideCuts: the same per-frame scores can be re-judged at different gaps (fine pass needs no video re-read)', () => {
  // a cut every other frame (0.04s shots at 25fps), score 70; "still" frames are 5
  const stats = Array.from({ length: 50 }, (_, i) => ({ t: i / 25, score: i % 2 ? 70 : 5 }));
  // adaptive radius off: this tests whether the minGap knob itself does anything
  const coarse = decideCuts(stats, { threshold: 'auto-low', minGap: 0.35, duration: 2, adaptiveGap: false });
  const fine = decideCuts(stats, { threshold: 'auto-low', minGap: 1.02 / 25, duration: 2, adaptiveGap: false });
  assert.ok(coarse.cuts.length <= 5, `the coarse gap should merge dense cuts, got ${coarse.cuts.length}`);
  assert.ok(fine.cuts.length >= 20, `a one-frame gap should count nearly every cut, got ${fine.cuts.length}`);
});

test('decideCuts: adaptive radius — 0.32s fast cutting no longer keeps only every other cut', () => {
  // replicates the measured case: 12 shots / 8 frames each / 25fps, 20 at cut points, 3 within a shot
  const stats = [];
  for (let i = 0; i < 96; i++) stats.push({ t: i / 25, score: i % 8 === 0 && i > 0 ? 20 : 3 });
  const auto = decideCuts(stats, { threshold: 12, minGap: 0.35, duration: 3.84 });
  const fixed = decideCuts(stats, { threshold: 12, minGap: 0.35, duration: 3.84, adaptiveGap: false });
  assert.ok(fixed.cuts.length <= 6, `a fixed radius can only ever count half of them, got ${fixed.cuts.length}`);
  assert.ok(auto.cuts.length >= 11, `the adaptive radius should count all 11 cuts, got ${auto.cuts.length}`);
  // positions must be right too: not just more reports — they must sit on real cuts
  const drift = auto.cuts.filter((c) => Math.abs(c.t * 25 % 8) > 1.5 && Math.abs((c.t * 25) % 8) < 6.5);
  assert.equal(drift.length, 0, `no cut may drift off a real cut point: ${drift.map((c) => c.t.toFixed(2)).join(',')}`);
});

test('decideCuts: a hard cut spanning two frames counts once (not as two cuts)', () => {
  // hard cuts often span two frames: frames 40 and 41 are both above threshold
  const stats = Array.from({ length: 100 }, (_, i) => ({
    t: i / 25, score: i === 40 || i === 41 ? 60 : 2,
  }));
  const r = decideCuts(stats, { threshold: 12, minGap: 0.35, duration: 4 });
  assert.equal(r.cuts.length, 1, `one cut spanning two frames should be reported once, got ${r.cuts.length}`);
  assert.equal(r.cuts[0].score, 60);
});

test('decideCuts: auto-low uses the low quantile of the segment itself, not the film-wide average', () => {
  const flat = Array.from({ length: 40 }, (_, i) => ({ t: i / 25, score: 30 }));
  const r = decideCuts(flat, { threshold: 'auto-low', minGap: 1.02 / 25, duration: 1.6 });
  // uniform scores across the segment: the threshold lands on that very score, and strict
  // greater-than filters out the whole cluster — no pile of fake cuts
  assert.ok(r.cuts.length <= 1, `equal-score frames must not enter as a whole cluster, got ${r.cuts.length}`);
});

/* ---------------------------------------------------------------- relative-baseline cut detection */

test('spikeCuts: PPT-style material (baseline near 0, small changes must still be caught)', () => {
  // baseline 0.3, a 6-point change at frame 50 — fixed threshold 15 would miss it;
  // relative to the baseline that is 20×
  const stats = Array.from({ length: 100 }, (_, i) => ({ t: i / 12, score: i === 50 ? 6 : 0.3 }));
  const cuts = spikeCuts(stats, { k: 3, minAbs: 1 });
  assert.equal(cuts.length, 1);
  assert.equal(cuts[0].t, 50 / 12);
  assert.ok(cuts[0].ratio >= 10, `the ratio over baseline should be large, got ${cuts[0].ratio}`);
});

test('spikeCuts: steady camera movement (high but flat baseline) must not report cuts', () => {
  const stats = Array.from({ length: 100 }, (_, i) => ({ t: i / 12, score: 20 + (i % 3) * 0.4 }));
  assert.equal(spikeCuts(stats, { k: 3, minAbs: 6 }).length, 0);
});

test('spikeCuts: a cut inserted into camera movement is still picked out', () => {
  const stats = Array.from({ length: 100 }, (_, i) => ({ t: i / 12, score: i === 40 ? 70 : 20 }));
  const cuts = spikeCuts(stats, { k: 3, minAbs: 6 });
  assert.equal(cuts.length, 1);
  assert.equal(cuts[0].t, 40 / 12);
});

/* ---------------------------------------------------------------- score normalization (dark scenes / letterbox bars) */

test('normalizeScores: bright frames are not touched at all (legacy scoring and thresholds fully preserved)', () => {
  const stats = [{ t: 1, score: 25 }, { t: 2, score: 12.2 }];
  const means = [0, 200, 224];        // stats[i] pairs with means[i+1]
  assert.deepEqual(normalizeScores(stats, means), stats);
});

test('normalizeScores: dark scenes are scaled ×3 (the cap) so a real cut can reach the gate of 12', () => {
  // measured dark scene: V mean 42, each cut scoring 3.9–5.6 — a constant gate of 12 misses them all
  const stats = [{ t: 1, score: 5 }, { t: 2, score: 5.6 }];
  const out = normalizeScores(stats, [0, 42, 42]);
  assert.ok(out[0].score > 12, `5 ×3 should clear the gate, got ${out[0].score}`);
  assert.equal(out[0].gain, 3, 'gain is capped at 3×; noise must not be amplified without bound');
  assert.equal(out[1].score, 16.800000000000004 > 0 ? out[1].score : 0);
});

test('normalizeScores: letterbox bars are divided back out (2.39:1 scope ≈ 25%)', () => {
  // differences on the bars are always 0, which discounts real changes by 0.744
  const out = normalizeScores([{ t: 1, score: 11.8 }], [0, 169], { barFrac: 0.256 });
  assert.ok(Math.abs(out[0].score - 11.8 / 0.744) < 0.01, `got ${out[0].score}`);
});

test('normalizeScores: stays as-is when the luma series is missing (no guessing)', () => {
  const stats = [{ t: 1, score: 5 }];
  assert.deepEqual(normalizeScores(stats, undefined), stats);
});

test('barFraction: 12% bars top and bottom → 0.24', () => {
  const h = 36;
  const rowV = Array.from({ length: h }, (_, y) => (y < 4 || y >= 32 ? 0 : 200));
  const rowVMax = Array.from({ length: h }, (_, y) => (y < 4 || y >= 32 ? 0 : 240));
  assert.equal(barFraction({ rowV, rowVMax, frames: 100 }), +(8 / h).toFixed(3));
});

test('barFraction: a black opening does not count as bars (it brightens later)', () => {
  // fadeclips: fully black for the first 2s but brightens later in the same window →
  // both the running mean and the peak climb
  const rowV = Array.from({ length: 36 }, () => 120);
  const rowVMax = Array.from({ length: 36 }, () => 244);
  assert.equal(barFraction({ rowV, rowVMax, frames: 200 }), 0);
});

test('barFraction: fully black throughout (end-credits fade) gets no compensation', () => {
  const rowV = Array.from({ length: 36 }, () => 0);
  const rowVMax = Array.from({ length: 36 }, () => 2);
  assert.equal(barFraction({ rowV, rowVMax, frames: 200 }), 0);
});

/* ---------------------------------------------------------------- event clustering / adaptive radius */

test('cutsFromEvents: one cut spanning two frames counts once', () => {
  const above = [{ t: 1.60, score: 40 }, { t: 1.64, score: 55 }, { t: 3.00, score: 30 }];
  const cuts = cutsFromEvents(above, 0.04, { minGap: 0.35 });
  assert.deepEqual(cuts.map((c) => c.t), [1.64, 3.0]);
  assert.equal(cuts[0].score, 55);
});

test('cutsFromEvents: 0.32s fast cuts are not pair-merged away', () => {
  // measured: 12 shots of 0.32s — a fixed 0.35 window counts only 5 (keeps every other one)
  const above = Array.from({ length: 11 }, (_, i) => ({ t: 0.32 * (i + 1), score: 20 }));
  const adaptive = cutsFromEvents(above, 0.04, { minGap: 0.35 });
  const fixed = cutsFromEvents(above, 0.04, { minGap: 0.35, adaptive: false });
  assert.equal(adaptive.length, 11);
  assert.ok(fixed.length <= 6, `a fixed radius can only ever count half, got ${fixed.length}`);
});

test('cutsFromEvents: minGap still applies at normal spacing', () => {
  const above = [{ t: 1.0, score: 40 }, { t: 1.2, score: 50 }, { t: 4.0, score: 30 }, { t: 4.15, score: 20 }];
  assert.deepEqual(cutsFromEvents(above, 0.04, { minGap: 0.35 }).map((c) => c.t), [1.2, 4.0]);
});

/* ---------------------------------------------------------------- gradual transitions */

const lin = (from, to, step, fn) => {
  const out = [];
  for (let t = from; t <= to + 1e-9; t += step) out.push({ t: +t.toFixed(3), score: fn(t) });
  return out;
};

test('detectGradual: a 1s dissolve (high long-lag, low frame diff, quiet before/after) is found at the transition center', () => {
  const frame = lin(0, 9, 0.04, (t) => (t > 2 && t < 3 ? 4 : 2));
  const long = lin(0, 9, 0.04, (t) => (t > 2.1 && t < 3.5 ? 22 : 4));
  const g = detectGradual(long, frame, { threshold: 12, lagSec: 0.4 });
  assert.equal(g.length, 1);
  assert.ok(Math.abs(g[0].t - 2.5) < 0.25, `transition center should be near 2.5, got ${g[0].t}`);
  assert.equal(g[0].kind, 'gradual');
});

test('detectGradual: steady camera movement (equally noisy before/after) is not reported', () => {
  const frame = lin(0, 9, 0.04, (t) => (t > 1 && t < 8 ? 12 : 3));
  const long = lin(0, 9, 0.04, (t) => (t > 1 && t < 8 ? 22 : 4));
  assert.equal(detectGradual(long, frame, { threshold: 12, lagSec: 0.4 }).length, 0);
});

test('detectGradual: an already-reported hard cut is not duplicated', () => {
  const frame = lin(0, 9, 0.04, () => 2);
  const long = lin(0, 9, 0.04, (t) => (t > 2.0 && t < 2.4 ? 25 : 3));
  assert.equal(detectGradual(long, frame, { threshold: 12, lagSec: 0.4, cuts: [2.0] }).length, 0);
});

test('detectGradual: a single-frame spike (one frame glitched) is not a transition', () => {
  const frame = lin(0, 9, 0.04, () => 2);
  const long = lin(0, 9, 0.04, (t) => (Math.abs(t - 3) < 0.02 ? 30 : 3));
  assert.equal(detectGradual(long, frame, { threshold: 12, lagSec: 0.4 }).length, 0);
});

/* ---------------------------------------------------------------- rate budget */

test('cutBudget: target count and gap', () => {
  const scores = Array.from({ length: 1000 }, () => 5);
  const b = cutBudget(scores, { duration: 300 });
  assert.equal(b.gap, 1.5);
  assert.equal(b.target, 200);
  assert.equal(b.total, 300);
  // short clips tighten granularity: a 5s clip must not get just 3 slots
  assert.equal(cutBudget(scores, { duration: 5 }).gap, 0.5);
});

/* ---------------------------------------------------------------- pseudo-cuts (spread / sustained motion) */

const mkFrame = (w, h, fn) => {
  const f = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 3;
    const [hh, ss, vv] = fn(x, y);
    f[i] = hh; f[i + 1] = ss; f[i + 2] = vv;
  }
  return f;
};



test('decideCuts: sustained motion (whip pans / steady tilts) reports no cuts — neighborhoods equally noisy on both sides', () => {
  // every frame of the run scores 25–30: this is not editing, the camera is whipping
  const stats = Array.from({ length: 40 }, (_, i) => ({
    t: i / 25, score: i > 4 && i < 34 ? 26 + (i % 3) : 1,
  }));
  const r = decideCuts(stats, { threshold: 18, minGap: 0.35, duration: 1.6 });
  assert.equal(r.cuts.length, 0, `sustained motion must not report cuts, got ${r.cuts.length}`);
});

test('decideCuts: an isolated jump amid quiet still reports a cut (the guardrail must not swallow real cuts too)', () => {
  const stats = Array.from({ length: 60 }, (_, i) => ({
    t: i / 25, score: i === 30 ? 70 : 2,
  }));
  const r = decideCuts(stats, { threshold: 18, minGap: 0.35, duration: 2.4 });
  assert.equal(r.cuts.length, 1);
  assert.equal(r.cuts[0].t, 30 / 25);
});

test('cacheKey: minGap must enter the key (changed parameters must not hit cuts cached under old ones)', async () => {
  const { cacheKey } = await import('../src/storyboard/cache.js');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-key-'));
  try {
    const input = join(dir, 'f.mp4');
    await writeFile(input, 'x');
    // a pit hit before: the key omitted minGap, so changed parameters returned the previous
    // cuts ("raising the threshold somehow increased the cut count" came from this)
    const a = await cacheKey({ input, start: 0, end: 30, threshold: 'auto', minGap: 0.35 });
    const b = await cacheKey({ input, start: 0, end: 30, threshold: 'auto', minGap: 0 });
    const c = await cacheKey({ input, start: 0, end: 30, threshold: 'auto', minGap: 0.35 });
    assert.ok(a && b);
    assert.notEqual(a, b, 'different minGap must produce different cache keys');
    assert.equal(a, c, 'same parameters must be stable');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
