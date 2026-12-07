/**
 * pack.test.mjs — variable-grid packing.
 *
 * Two iron rules (the two over-reported-area lessons from handover doc §7):
 *   1. bins/fill/area are always back-computed from the **rebuilt geometry**, never from DP
 *      bookkeeping;
 *   2. every change must re-run "overlaps = 0 + aspect deviation <= 0.2".
 * Hence every geometric assertion below measures rects directly, ignoring the numbers solve
 * reports about itself.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  UNIT, bounds, bestPlan, DEFAULT_GROW, DEFAULT_STRETCH, rowOptions, solve, toRects,
} from '../src/storyboard/pack.js';

const overlaps = (rects) => {
  let n = 0;
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i];
      const b = rects[j];
      if (a.px < b.px + b.pw && b.px < a.px + a.pw && a.py < b.py + b.ph && b.py < a.py + a.ph) n += 1;
    }
  }
  return n;
};

test('solve: one cell fills the whole image', () => {
  const p = solve([1]);
  assert.equal(p.bins, 1);
  assert.equal(p.cells.length, 1);
  assert.equal(p.fill, 1);
  assert.deepEqual([p.cells[0].x, p.cells[0].y, p.cells[0].w, p.cells[0].h], [0, 0, 1, 1]);
});

test('solve: four tier-1 cells → 2×2 in one image (not split into four full-frame images)', () => {
  const p = solve([1, 1, 1, 1]);
  assert.equal(p.bins, 1, 'one fewer image is 384 tokens saved');
  assert.equal(p.cells.length, 4);
  assert.ok(Math.abs(p.fill - 1) < 1e-6);
});

test('solve: frame timing never moves (seq increases, tier follows along)', () => {
  const tiers = [4, 4, 4, 3, 5, 6, 4, 4];
  const p = solve(tiers);
  assert.deepEqual(p.cells.map((c) => c.seq), tiers.map((_, i) => i));
  assert.deepEqual(p.cells.map((c) => c.t), tiers);
});

test('solve: not a single frame dropped', () => {
  for (const tiers of [[2], [2, 2, 2], [8, 8, 8, 8, 8], [1, 2, 3, 4, 5, 6, 7, 8]]) {
    assert.equal(solve(tiers).cells.length, tiers.length);
  }
});

test('bounds: tier 1 may only shrink to 1/2, tier 2 only shrinks, from tier 3 on one adjacent tier is allowed', () => {
  assert.deepEqual(bounds(1), [UNIT / 2, UNIT]);
  assert.deepEqual(bounds(2), [UNIT / 3, UNIT / 2]);
  assert.deepEqual(bounds(3), [UNIT / 4, UNIT / 2]);
  assert.deepEqual(bounds(8), [UNIT / 9, UNIT / 7]);
});

test('toRects: no overlap, aspect deviation within tolerance, numbering increases globally', () => {
  const p = solve([4, 4, 4, 3, 5, 6, 4, 4, 2, 2, 7, 8]);
  const rects = toRects(p.cells, { width: 800, height: 450 });
  assert.equal(overlaps(rects), 0, 'adjacent cells must not overlap');
  const target = 800 / 450;
  // the threshold tracks DEFAULT_STRETCH: that constant defines "how much a cell may distort at most".
  // extra 0.05 headroom: pixel rounding shifts things a few more points (a 400-sequence fuzz
  // measured up to 33.6% at τ=0.3; theory says exactly 30%, the remaining 3.6 comes from toRects
  // repairing 1px seams).
  const tol = DEFAULT_STRETCH + 0.05;
  for (const r of rects) {
    assert.ok(Math.abs(r.pw / r.ph / target - 1) <= tol, `${r.index}: ${r.pw}x${r.ph} distorts too much`);
    assert.ok(r.px >= 0 && r.py >= 0 && r.px + r.pw <= 800 && r.py + r.ph <= 450, `${r.index} out of bounds`);
  }
  assert.deepEqual(rects.map((r) => r.index), rects.map((_, i) => i + 1));
  assert.equal(new Set(rects.map((r) => r.index)).size, rects.length, 'indices must not repeat');
});

test('toRects: picking a single bin still numbers continuously across bins', () => {
  const p = solve([8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8,
    8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8]);
  assert.ok(p.bins >= 1);
  const all = p.cells.map((c) => c.seq + 1);
  const seen = [];
  for (let b = 0; b < p.bins; b += 1) {
    const rects = toRects(p.cells, { width: 800, height: 450, bin: b });
    seen.push(...rects.map((r) => r.index));
    assert.equal(overlaps(rects), 0);
  }
  assert.deepEqual(seen.sort((a, b) => a - b), all, 'the indices on both sides must piece together 1..N');
});

test('toRects: mixed tiers in one row must not overlap by 1px', () => {
  // within the [2,0,1,0,0,0] row the tier-0 filler cell is only 38px tall while its tier-1
  // neighbor is 225px. the old implementation keyed row grouping on h too; once split into two
  // groups, the 1px horizontal rounding gap could never be repaired.
  const p = solve([2, 0, 1, 0, 0, 0]);
  const rects = toRects(p.cells, { width: 800, height: 450 });
  assert.equal(overlaps(rects), 0, 'cells of different heights in the same row must not overlap either');
  for (const r of rects) {
    assert.ok(r.px >= 0 && r.py >= 0 && r.px + r.pw <= 800 && r.py + r.ph <= 450, `${r.index} out of bounds`);
  }
});

test('toRects: after rounding the last row must not overrun the canvas', () => {
  // with [5,1,0] at 800x450 the last row reaches py+ph = 451; the old implementation left a 1px
  // bottom edge behind.
  const p = solve([5, 1, 0]);
  const rects = toRects(p.cells, { width: 800, height: 450 });
  for (const r of rects) {
    assert.ok(r.px >= 0 && r.py >= 0, `${r.index} top-left out of bounds`);
    assert.ok(r.px + r.pw <= 800, `${r.index} right edge out of bounds`);
    assert.ok(r.py + r.ph <= 450, `${r.index} bottom edge out of bounds`);
  }
});

test('rowOptions: the row fills the width; row height is the tallest cell', () => {
  const opts = rowOptions([4, 4, 4]);
  assert.ok(opts.length >= 1);
  // candidates include both "original size, not filling" and "flattened to fill"; at least one
  // must fill the width
  assert.ok(opts.some((o) => Math.abs(o.s.reduce((a, b) => a + b, 0) - UNIT) < 1e-6), 'a candidate that fills the width must exist');
  for (const o of opts) {
    const total = o.s.reduce((a, b) => a + b, 0);
    assert.ok(total <= UNIT + 1e-6, `row width must not exceed 1, got ${total}`);
    assert.ok(Math.abs(o.c - Math.max(...o.s)) < 1e-6 || o.flat, 'row height must be the tallest cell in the row');
  }
});

test('bestPlan: 16 cells yields "four full-frame images", so the normal path must use solve(tiers)', () => {
  const best = bestPlan(16);
  assert.ok(best.fill > 0.99);
  // exactly handover doc §6's warning: bestPlan only looks at occupancy, not image count
  assert.ok(best.bins >= 1);
  const p = solve(new Array(16).fill(4));
  assert.equal(p.bins, 1, 'the same 16 cells at a uniform 1/4 tier fit in one image');
});

test('perf: 96 frames (feature-overview scale) solve in < 50ms', () => {
  const tiers = Array.from({ length: 96 }, (_, i) => 2 + (i % 5));
  const t0 = performance.now();
  const p = solve(tiers);
  const ms = performance.now() - t0;
  assert.equal(p.cells.length, 96);
  assert.ok(ms < 50, `solving took ${ms.toFixed(1)}ms, too slow`);
});

/* ---------------------------------------------------------------- cache key (#64) */

test('rowOptions: different stretch values must not share the cache (flat row height depends directly on it)', () => {
  // stretching can only appear when there is a crop budget (letterboxing); without one both tau
  // values degrade to "squares only"
  const budget = { cropX: 0.4, cropY: 0.4 };
  const a = rowOptions([3, 3], DEFAULT_GROW, 0.2, true, budget);
  const b = rowOptions([3, 3], DEFAULT_GROW, 0.3, true, budget);
  assert.notDeepEqual(a, b, 'stretch 0.2 and 0.3 must produce different row heights');
  // compute 0.2 again: it must still return the 0.2 result (not overwritten by 0.3)
  const again = rowOptions([3, 3], DEFAULT_GROW, 0.2, true, budget);
  assert.deepEqual(again, a, 'recomputing 0.2 must return the 0.2 result again');
});

test('rowOptions: grow participates in the cache key (it decides whether growing up is allowed)', () => {
  const allow = rowOptions([3, 3], DEFAULT_GROW, 0.2, true);
  const deny = rowOptions([3, 3], DEFAULT_GROW.map(() => 0), 0.2, true);
  assert.notDeepEqual(allow, deny, 'different grow values must produce different candidates');
});

/* ---------------------------------------------------------------- three new packing premises (2026-11-04) */
/*
 * These three were added late: reverting DEFAULT_STRETCH / the flat criterion / partial stretch to
 * their old behavior one by one leaves **every one of the 517 tests above green** — meaning none
 * of these three wins had any guard.
 * After adding them, mutation testing verified that each regression gets caught.
 */

test('DEFAULT_STRETCH is 0.3, and it really packs tighter than 0.2 (given a crop budget)', () => {
  assert.equal(DEFAULT_STRETCH, 0.3, 'this goes red if the tolerance was rolled back');
  // under 0.2 this sequence needs 2 images (44.3%); under 0.3, 1 image (89.7%). chosen because the
  // two differ by a whole image, not by a decimal-place fill difference — that kind of assertion
  // drifts across platforms.
  // stretching only exists when "cropping the picture is allowed" (default crop is 0, i.e. never
  // crop a cell).
  const budget = { cropX: 0.9, cropY: 0.9 };
  const seq = [3, 4, 4, 4, 7, 7, 7, 2, 2];
  const now = solve(seq, { crop: budget });
  const old = solve(seq, { stretch: 0.2, crop: budget });
  assert.equal(old.bins, 2, 'at 0.2 tolerance these 9 frames should not fit');
  assert.equal(now.bins, 1, 'at 0.3 tolerance they should fit exactly one image');
  assert.ok(now.fill > old.fill + 0.2, `occupancy should be clearly higher: ${now.fill} vs ${old.fill}`);
});

test('flat only appears when widest/narrowest <= (1+τ)² in that row (no sneaky over-stretching)', () => {
  // [2,4,4,4]'s water-level solution is s = [1/3, 2/9, 2/9, 2/9], wmax/wmin = 1.5.
  //   τ=0.2: bound (1.2)² = 1.44 → 1.5 exceeds it, flat not allowed.
  //          the old (1+τ)/(1−τ) = 1.5 would pass it, stretching the narrowest cell to 1.25 (+25%),
  //          a quarter more than the promised "at most 20% distortion" — exactly what to block.
  //   τ=0.3: bound (1.3)² = 1.69 → 1.5 passes.
  const budget = { cropX: 0.4, cropY: 0.4 };
  const tight = rowOptions([2, 4, 4, 4], DEFAULT_GROW, 0.2, true, budget);
  assert.equal(tight.some((o) => o.flat), false, 'at 20% tolerance this row must have no flat candidate');
  const loose = rowOptions([2, 4, 4, 4], DEFAULT_GROW, 0.3, true, budget);
  assert.equal(loose.some((o) => o.flat), true, 'at 30% tolerance it should be allowed');
});

test('partial stretch: shorter cells are raised, but never past the row height nor past (1+τ)×', () => {
  // in [1,4,4] the widths differ 2× within the row; flat is infeasible (over (1+τ)²), so only
  // per-cell stretching remains.
  const tau = 0.3;
  // stretching = cropping the picture; the caller must provide a "this much letterbox may be eaten" budget
  const p = solve([1, 4, 4], { stretch: tau, crop: { cropX: 0.25, cropY: 0.25 } });
  const stretched = p.cells.filter((c) => c.h > c.w + 1e-9);
  assert.ok(stretched.length > 0, 'a row with unequal widths and no flat candidate should have cells stretched taller');
  for (const c of p.cells) {
    assert.ok(c.h <= c.w * (1 + tau) + 1e-9, `stretch exceeds the tolerance: ${c.w.toFixed(3)} -> ${c.h.toFixed(3)}`);
    assert.ok(Math.abs(c.h * c.stretch - c.w) < 1e-9, 'the h / stretch fields must stay self-consistent (rendering back-computes width from st)');
  }
});

/* ---------------------------------------------------------------- never crop the real picture (8.0) */

test('default crops nothing: without a crop budget every cell keeps its exact aspect', () => {
  // stretching means "cropping part of the picture to meet the row height". by default cropping is
  // forbidden — mixed tiers instead rely on bounds() shrinking/growing adjacent tiers to a shared
  // size (1/2 and 1/3 can meet at 1/3).
  for (const seq of [[1, 4, 4], [2, 4, 4, 4], [1, 1, 3, 3, 4, 5, 5, 6], [2, 3, 4]]) {
    const p = solve(seq);
    for (const c of p.cells) {
      assert.ok(Math.abs(c.stretch - 1) < 1e-9,
        `${seq.join(',')} produced a non-square cell: ${c.stretch.toFixed(3)} (that means the picture got cropped)`);
      assert.ok(Math.abs(c.h - c.w) < 1e-9);
    }
  }
});

test('a crop budget is a ceiling too: cropY only allows up to the budget', () => {
  // [2,3,3]'s flat solution would stretch a 1/3 cell to 1/2 height — cropping 1/3 horizontally,
  // over the 5% budget
  const tight = solve([2, 3, 3], { stretch: 0.3, crop: { cropX: 0.05, cropY: 0.05 } });
  for (const c of tight.cells) {
    const cut = 1 - Math.min(c.w, c.h) / Math.max(c.w, c.h);
    assert.ok(cut <= 0.05 + 1e-9, `cropped too much: ${(cut * 100).toFixed(1)}% > 5%`);
  }
});
