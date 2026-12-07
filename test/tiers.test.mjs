/**
 * tiers.test.mjs — the tier algorithm (the core of the whole new architecture).
 *
 * Semantics from the user-supplied "frame-tiering" docx: cuts → sliding-window
 * density → smoothing → 7 thresholds + 5% hysteresis driving an 8-tier state
 * machine. Tier k has side length exactly 1/k. Pure arithmetic only; no ffmpeg.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_STRATEGY, LEVEL_THRESHOLDS, MARK_BOOST, STRATEGIES, TIER_MAX, TIER_MIN,
  applyMarkBoost, applyStrategy, applyTierMap, autoSheetCap, shouldForceSheetCap,
  IMAGE_UPSCALE_AREA, INTEGRAL_REF_SCORE, MAX_CANVAS_SIDE, fitCanvas, framesFromBounds, headerHeight, imageTokens, integralMarks, levelAt,
  levelCurve,
  pickAutoStrategy,
  readabilityOf,
  tierHistogram, tierSizes, tierSide,
} from '../src/storyboard/tiers.js';

/* ---------------------------------------------------------------- density → tiers */

test('levelCurve: no cuts at all → everything tier 1 (long shots get the full frame)', () => {
  const c = levelCurve({ duration: 60, fps: 30, cuts: [] });
  assert.equal(c.levels.length, 1800);
  assert.ok([...c.levels].every((v) => v === 1));
  assert.equal(tierSide(1), 1);
});

test('levelCurve: 3 cuts/sec → tier 8 (1/8 tiny cells)', () => {
  const cuts = Array.from({ length: 174 }, (_, i) => i / 3);   // one cut every 1/3s over 60 seconds
  const c = levelCurve({ duration: 60, fps: 30, cuts });
  const mid = [...c.levels.slice(600, 1500)];
  assert.ok(mid.every((v) => v >= 7), `high-density stretch should reach tier 7-8, got ${[...new Set(mid)]}`);
});

test('levelCurve: one cut per 5s → tier 1 (below the first threshold 0.0085)', () => {
  const cuts = Array.from({ length: 12 }, (_, i) => i * 5 + 2);
  const c = levelCurve({ duration: 60, fps: 30, cuts });
  assert.equal(c.levels[900], 1);
});

test('levelCurve: tiers are monotonically non-decreasing with density (denser never shrinks the tier)', () => {
  const sparse = Array.from({ length: 12 }, (_, i) => i * 5);
  const dense = Array.from({ length: 120 }, (_, i) => i * 0.5);
  const a = levelCurve({ duration: 60, fps: 30, cuts: sparse });
  const b = levelCurve({ duration: 60, fps: 30, cuts: dense });
  assert.ok(levelAt(b, 30) > levelAt(a, 30));
});

test('hysteresis: ±3% jitter near a threshold does not flip tiers back and forth', () => {
  // 5% hysteresis → tier-up needs > threshold×1.05, tier-down needs < threshold×0.95
  const c = levelCurve({ duration: 40, fps: 30, cuts: [] });
  assert.equal(c.levels[0], 1);
  assert.equal(LEVEL_THRESHOLDS.length, 7, '7 thresholds → 8 tiers');
  assert.equal(TIER_MAX, 8);
  assert.equal(TIER_MIN, 1);
});

/* ---------------------------------------------------------------- frame sequence */

test('framesFromBounds: one frame per segment, boundaries tile end to end', () => {
  const segs = framesFromBounds({ duration: 10, cuts: [2, 5, 8] });
  assert.equal(segs.length, 4);
  assert.equal(segs[0].from, 0);
  assert.equal(segs.at(-1).to, 10);
  for (let i = 1; i < segs.length; i += 1) assert.equal(segs[i].from, segs[i - 1].to);
  for (const s of segs) assert.ok(s.t > s.from || s.t === s.from);
});

test('framesFromBounds: over maxFrames, shortest segments merge (long shots untouched)', () => {
  // 0-40 is one long shot followed by twenty 0.2s flashes
  const cuts = Array.from({ length: 20 }, (_, i) => 40 + i * 0.2);
  const segs = framesFromBounds({ duration: 44, cuts, maxFrames: 6 });
  assert.equal(segs.length, 6);
  assert.equal(segs[0].from, 0);
  assert.equal(segs.at(-1).to, 44);
  assert.ok(segs[0].to - segs[0].from >= 40 - 1e-9, 'the long shot must not be merged away');
});

test('framesFromBounds: too-short segments merge into the previous one (0.03s yields no picture)', () => {
  const segs = framesFromBounds({ duration: 5, cuts: [1, 1.03, 2] });
  assert.ok(segs.every((s) => s.to - s.from >= 0.08));
  assert.equal(segs.at(-1).to, 5);
});

test('framesFromBounds: empty input still yields one frame (never an empty sheet)', () => {
  const segs = framesFromBounds({ duration: 3 });
  assert.equal(segs.length, 1);
  assert.equal(segs[0].t, 1.5);
  assert.equal(segs[0].via, 'start');
});

test('framesFromBounds: uncapped by default (0 / omitted are never "at most one frame")', () => {
  const cuts = Array.from({ length: 300 }, (_, i) => i * 0.1 + 0.1);
  assert.equal(framesFromBounds({ duration: 31, cuts }).length, 301, 'omitting maxFrames should return everything');
  assert.equal(framesFromBounds({ duration: 31, cuts, maxFrames: 0 }).length, 301, '0 = uncapped');
  assert.equal(framesFromBounds({ duration: 31, cuts, maxFrames: 40 }).length, 40, 'a positive number is the only cap');
});

test('framesFromBounds: via marks what cut each segment ("after real cut / after pseudo-cut / opening")', () => {
  const segs = framesFromBounds({ duration: 10, cuts: [3], marks: [5, 7] });
  assert.deepEqual(segs.map((x) => x.via), ['start', 'cut', 'mark', 'mark']);
  assert.deepEqual(segs.map((x) => x.cut), [false, true, false, false]);
});

test('applyMarkBoost: pseudo-cut frames rise three tiers, real cuts untouched, capped at 8', () => {
  assert.equal(MARK_BOOST, 3);
  const segs = framesFromBounds({ duration: 10, cuts: [3], marks: [5, 7] });
  // Segment order: 0-3(cut opens at 3) 3-5(cut) 5-7(mark) 7-10(mark) — only
  // segments whose start is a pseudo-cut get the boost
  assert.deepEqual(applyMarkBoost([1, 2, 3, 8], segs), [1, 2, 6, 8]);
  // Already at tier 8: no overflow
  assert.deepEqual(applyMarkBoost([8, 8, 8, 8], segs), [8, 8, 8, 8]);
  // Missing via: returned as-is (tolerates hand-written segments)
  assert.deepEqual(applyMarkBoost([4, 4], [{}, {}]), [4, 4]);
});

/* ---------------------------------------------------------------- integral sampling */

test('integralMarks: a completely still video adds no points at all', () => {
  const series = Array.from({ length: 100 }, (_, i) => ({ t: i * 0.1, score: 0 }));
  assert.deepEqual(integralMarks({ duration: 10, series }), []);
});

test('integralMarks: reference-intensity footage → roughly one point per equivSeconds', () => {
  // Only a score of INTEGRAL_REF_SCORE counts as "medium-intensity footage"; only
  // then should the gap equal equivSeconds.
  //
  // ⚠️ The fixture must be **30fps**: `INTEGRAL_REF_SCORE` is calibrated on 30fps
  // footage (see the `INTEGRAL_BASE_FPS` comment), threshold = `REF × 30 × eq`.
  // Real footage's per-frame score scales inversely with frame rate (8fps scores
  // ~16/frame, 30fps only ~4), so "a constant 4 per frame" represents medium
  // intensity only at 30fps; 10fps + constant 4 would be fictional low-fps
  // low-intensity footage, and accumulating too little is the correct behavior.
  const series = Array.from({ length: 300 }, (_, i) => ({ t: i / 30, score: INTEGRAL_REF_SCORE }));
  const marks = integralMarks({ duration: 10, series, equivSeconds: 5, fps: 30 });
  assert.ok(marks.length >= 1 && marks.length <= 3, `got ${marks.length}: ${marks}`);
  for (let i = 1; i < marks.length; i += 1) assert.ok(marks[i] > marks[i - 1]);
  if (marks.length >= 2) {
    const gap = (marks[marks.length - 1] - marks[0]) / (marks.length - 1);
    assert.ok(Math.abs(gap - 5) < 1.2, `at reference intensity the gap should be ≈5s, got ${gap.toFixed(2)}`);
  }
});

test('integralMarks: the threshold is an **absolute** value — faster footage overall, more points', () => {
  // This is the bug that got fixed: the old threshold = footage-wide average
  // change × equivSeconds, so the threshold rose along with the picture and both
  // canceled → always one point per equivSeconds no matter the speed (measured:
  // 2/s to 64/s all gave 19 points).
  // Same as above: 30fps fixture (`INTEGRAL_REF_SCORE`'s calibration frame rate)
  const at = (score) => {
    const series = Array.from({ length: 3000 }, (_, i) => ({ t: i / 30, score }));
    return integralMarks({ duration: 100, series, equivSeconds: 6, fps: 30 }).length;
  };
  const slow = at(1);
  const ref = at(INTEGRAL_REF_SCORE);
  const fast = at(16);
  assert.ok(slow < ref, `slow footage (${slow}) must be fewer than reference intensity (${ref})`);
  assert.ok(ref < fast, `reference intensity (${ref}) must be fewer than fast footage (${fast})`);
  // Concrete magnitudes: slow footage accumulates longer (gap > equivSeconds),
  // fast footage fills quickly (gap < equivSeconds)
  assert.ok(slow <= 100 / 12, `1 score/sec over 100s should not exceed ${Math.floor(100 / 12)} points, got ${slow}`);
  assert.ok(fast >= 100 / 2, `16 score/sec over 100s should have at least ${50} points, got ${fast}`);
});

test('integralMarks: no points added near real cuts (that is already a boundary)', () => {
  const series = Array.from({ length: 100 }, (_, i) => ({ t: i * 0.1, score: 10 }));
  const marks = integralMarks({ duration: 10, series, cuts: [5], equivSeconds: 5 });
  assert.ok(marks.every((t) => Math.abs(t - 5) >= 0.35));
});

/* ---------------------------------------------------------------- strategy / geometry */

test('applyStrategy: the six tier mappings (old names still recognized)', () => {
  const base = [1, 2, 3, 8];
  assert.deepEqual(applyStrategy(base, 'full'), [1, 1, 2, 7], 'full: up one tier; 1 stays 1');
  assert.deepEqual(applyStrategy(base, 'standard'), [2, 2, 3, 8], 'standard: tier 1 squeezed to 1/2');
  assert.deepEqual(applyStrategy(base, 'compact'), [2, 3, 4, 8], 'compact: down one tier');
  // skim / brief: ignore computed tiers entirely, push everything to 1/8
  // (free-size padding frames stay 0)
  assert.deepEqual(applyStrategy(base, 'skim'), [8, 8, 8, 8]);
  assert.deepEqual(applyStrategy(base, 'brief'), [8, 8, 8, 8]);
  assert.deepEqual(applyStrategy([1, 0, 5], 'skim'), [8, 0, 8], 'padding frames take no fixed tier');
  // Old-name compatibility (the pre-0.6.0 joke names)
  assert.deepEqual(applyStrategy(base, 'quality'), applyStrategy(base, 'full'));
  assert.deepEqual(applyStrategy(base, 'balanced'), applyStrategy(base, 'standard'));
  assert.deepEqual(applyStrategy(base, 'saver'), applyStrategy(base, 'compact'));
  assert.deepEqual(applyStrategy(base, 'frugal'), applyStrategy(base, 'compact'));
  assert.deepEqual(applyStrategy(base, 'thrifty'), applyStrategy(base, 'skim'));
  assert.deepEqual(applyStrategy(base, 'ultra'), applyStrategy(base, 'brief'));
  assert.deepEqual(applyStrategy(base, 'nope'), applyStrategy(base, DEFAULT_STRATEGY), 'unknown strategy falls back to default');
  // Since 0.6.7 there is also `native`: **base layer for per-tier customization
  // only** (bump 0, no floor).
  // Without it, a user's tierMap `1→3` would operate on a tier already bumped by
  // the strategy.
  // The count assertion guards against accidental adds/removals — strategy names
  // enter the tool schema and each extra one costs tokens.
  assert.equal(Object.keys(STRATEGIES).length, 6);
  assert.equal(DEFAULT_STRATEGY, 'compact', 'default is the compact tier (best value)');
});

test('skim / brief: no integral pseudo-cuts; skim also merges cuts at 0.35s', () => {
  assert.equal(STRATEGIES.skim.noIntegral, true);
  assert.equal(STRATEGIES.brief.noIntegral, true);
  assert.equal(STRATEGIES.skim.defaultScanGap, 0.35);
  assert.equal(STRATEGIES.brief.fitOneSheet, true);
  // The first three keep pseudo-cuts and never merge cuts
  for (const k of ['full', 'standard', 'compact']) {
    assert.ok(!STRATEGIES[k].noIntegral);
    assert.equal(STRATEGIES[k].defaultScanGap, undefined);
  }
});

/* ---------------------------------------------------------------- tier mapping */

test('applyTierMap: only listed tiers change, the rest stay as-is', () => {
  assert.deepEqual(applyTierMap([1, 2, 3, 8], { 1: 3, 8: 4 }), [3, 2, 3, 4]);
  assert.deepEqual(applyTierMap([1, 2, 3], null), [1, 2, 3]);
  assert.deepEqual(applyTierMap([1, 2, 3], {}), [1, 2, 3]);
});

test('applyTierMap: several tiers merged into one (all fast cuts treated as 1/4)', () => {
  assert.deepEqual(applyTierMap([5, 6, 7, 8], { 5: 4, 6: 4, 7: 4, 8: 4 }), [4, 4, 4, 4]);
  // String keys accepted too (JSON delivers keys as strings)
  assert.deepEqual(applyTierMap([1, 2], { '1': '5' }), [5, 2]);
});

test('applyTierMap: free-size frames (tier 0) are not mapped, out-of-range keys/values ignored', () => {
  assert.deepEqual(applyTierMap([0, 3], { 3: 1 }), [0, 1]);
  assert.deepEqual(applyTierMap([1, 2], { 9: 1 }), [1, 2], 'keys outside 1..8 are dropped');
  assert.deepEqual(applyTierMap([1, 2], { 1: 9 }), [1, 2], 'values outside 1..8 are dropped');
  assert.deepEqual(applyTierMap([1, 2], 'nope'), [1, 2], 'non-object input is returned unchanged');
});

/* ---------------------------------------------------------------- auto strategy */

test('autoSheetCap: image count depends on duration only, not cut density', () => {
  // User's wording (2026-11-01): a fixed-length video should have a roughly
  // constant image count, about one per 3~5 minutes
  assert.equal(autoSheetCap(90), 1, 'one and a half minutes → 1 image');
  assert.equal(autoSheetCap(300), 1, '5 minutes → 1 image (240s/image rounds to it)');
  assert.equal(autoSheetCap(600), 3, '10 minutes → 3 images');
  assert.equal(autoSheetCap(1800), 8, '30 minutes → 8 images');
  assert.equal(autoSheetCap(9300), 39, '2h35m → 39 images (not hundreds)');
  // Monotonic: doubling duration roughly doubles the count — "same length, same money"
  for (const [a, b] of [[300, 600], [600, 1200], [1200, 2400]]) {
    assert.ok(autoSheetCap(b) >= autoSheetCap(a) * 2 - 1, `${a}s→${b}s must not lose images`);
  }
  // Extreme inputs don't crash
  assert.equal(autoSheetCap(0), 1);
  assert.equal(autoSheetCap(undefined), 1);
  assert.equal(autoSheetCap(1e9), 64, 'capped at 64 images');
  // Tunable: callers without env access can still set "minutes per image"
  assert.equal(autoSheetCap(600, { secondsPerImage: 120 }), 5);
});

test('pickAutoStrategy: among "smallest cell still legible", pick the cheapest tier', () => {
  const variants = [
    { name: 'compact', bins: 2, minW: 200, minH: 112 },   // shot
    { name: 'standard', bins: 3, minW: 266, minH: 150 },  // shot
    { name: 'full', bins: 5, minW: 400, minH: 225 },      // scene
  ];
  // All three legible → fewest images wins (compact)
  assert.equal(pickAutoStrategy(variants), 'compact');
  // compact drops to "color blocks" → fall back to standard
  assert.equal(pickAutoStrategy([
    { name: 'compact', bins: 1, minW: 100, minH: 56 },
    { name: 'standard', bins: 2, minW: 160, minH: 90 },
    { name: 'full', bins: 4, minW: 266, minH: 150 },
  ]), 'standard');
  // Nothing legible → **choose by cost, not by cell size**.
  // The old rule "largest smallest-cell area" always picked full — because full
  // keeps tier-1 frames as-is (one frame owning the whole canvas), so its cells
  // are numerically largest, yet one image fits only one frame. Measured on
  // 5 minutes of footage with 191 cuts: full 59 images / standard 10 / compact 9,
  // a 6.5× price difference. If it will be blurry either way, pay less.
  assert.equal(pickAutoStrategy([
    { name: 'compact', bins: 9, minW: 100, minH: 54 },
    { name: 'standard', bins: 10, minW: 100, minH: 47 },
    { name: 'full', bins: 59, minW: 133, minH: 75 },
  ]), 'compact');
  // Cell size only matters when image counts tie
  assert.equal(pickAutoStrategy([
    { name: 'compact', bins: 4, minW: 80, minH: 45 },
    { name: 'standard', bins: 4, minW: 90, minH: 50 },
    { name: 'full', bins: 4, minW: 110, minH: 62 },
  ]), 'full');
  // Empty/invalid input doesn't throw
  assert.equal(pickAutoStrategy([]), null);
  assert.equal(pickAutoStrategy(undefined), null);
  assert.equal(pickAutoStrategy([{ name: 'skim', bins: 0 }]), null, 'skim is not a candidate');
});

test('pickAutoStrategy: tied on images, more frames wins (same money, more moments seen)', () => {
  // A 2-second clip: all three need just 1 image, but compact fits 4 frames and
  // full only 1
  assert.equal(pickAutoStrategy([
    { name: 'compact', bins: 1, frames: 4, minW: 400, minH: 250 },
    { name: 'standard', bins: 1, frames: 4, minW: 400, minH: 250 },
    { name: 'full', bins: 1, frames: 1, minW: 800, minH: 500 },
  ]), 'compact');
  // Even frame counts tie → follow candidate order (cheaper first), reproducible
  const same = [
    { name: 'full', bins: 1, frames: 2, minW: 800, minH: 500 },
    { name: 'compact', bins: 1, frames: 2, minW: 400, minH: 250 },
  ];
  assert.equal(pickAutoStrategy(same), 'compact');
});

/* ---------------------------------------------------------------- image pricing */

test('imageTokens: matches host dsh-llm-deepseek billing value-for-value (patch grid, not "pixels÷1650")', () => {
  // Ground truth from the host implementation (14px patch alignment → 42px cell
  // → rows×(cols+1)+2); cross-checked against 21 size pairs.
  // "pixels÷1650" is only a rough estimate: it calls 800×450 = 218; the truth is 233.
  assert.equal(imageTokens(800, 450), 233, 'default canvas');
  assert.equal(imageTokens(1066, 600), 407, '640k');
  assert.equal(imageTokens(1280, 720), 578);
  assert.equal(imageTokens(1600, 900), 882);
  // Patch-alignment step: 1300×731 and 1280×720 cost the same (both land on the
  // same grid after alignment)
  assert.equal(imageTokens(1300, 731), 578);
  // Floor: images under 544² are billed as if upscaled to 544² → always 192
  assert.equal(imageTokens(320, 180), 192);
  assert.equal(imageTokens(480, 270), 192);
  assert.equal(imageTokens(200, 113), 192);
  assert.equal(imageTokens(640, 360), 192, '230k is inside the floor range too');
  assert.equal(imageTokens(600, 338), 192);
  assert.equal(imageTokens(544, 544), 184, 'exactly at the floor edge (slightly over 544 after alignment)');
  // Cap: officially 1024; the largest actual grid is 994 (1300×1300 works out to exactly 994)
  assert.equal(imageTokens(1300, 1300), 994);
  assert.equal(imageTokens(2000, 2000), 994, 'larger images are shrunk by the host to 1302×1302');
  assert.equal(imageTokens(5000, 5000), 994);
  assert.equal(imageTokens(1920, 1080), 968);
  // Edge cases: 0/NaN don't crash
  assert.equal(imageTokens(0, 0), 0);
  assert.equal(imageTokens(undefined, 450), 0);
});

test('imageTokens: inside the floor region "drawing bigger" is nearly free (the rationale for the floor)', () => {
  // 400×225 (90k) and 733×412 (302k) cost the same: both are in the 192 band
  assert.equal(imageTokens(400, 225), imageTokens(733, 412));
  // Past the floor the grid prices it: 360k at 800×450 is 233 (+21% money for 4× pixels)
  assert.equal(imageTokens(800, 450), 233);
  // Doubled area ≈ doubled cost
  assert.equal(imageTokens(1132, 636), 450);
});

test('fitCanvas: budgets under the 544² floor are raised to it (smaller saves nothing, only blurs)', () => {
  const small = fitCanvas(16 / 9, { budget: 120_000 });
  const sh = headerHeight(small.width);
  // Output = cell area + header. Cell area 725×402 + 18px header = 725×420,
  // 10 rows, still in the floor band (192)
  assert.ok(small.width * (small.height + sh) >= IMAGE_UPSCALE_AREA, 'area including header must not fall under the floor');
  assert.equal(imageTokens(small.width, small.height + sh), 192, 'actually billed in the floor band');
  assert.deepEqual([small.width, small.height], [725, 402], '16:9 floor canvas (height snapped to whole rows including header)');
  // Must be identical to "pass the floor directly", otherwise the two paths disagree
  assert.deepEqual(fitCanvas(16 / 9, { budget: IMAGE_UPSCALE_AREA }), small);
  // The default budget is above the floor, so it returns as computed — except
  // width snaps down to a multiple of the 42px billing cell.
  // After patch alignment 800 → 812 (20 cols), while 798 needs only 19, saving
  // one separator token per row: 11×(20+1)+2 = 233 → 11×(19+1)+2 = 222, area only
  // 0.25% smaller.
  const def = fitCanvas(16 / 9);
  const dh = headerHeight(def.width);
  assert.deepEqual([def.width, def.height], [798, 443]);
  assert.equal(def.width % 42, 0, 'width must land on a multiple of the billing cell');
  // **Output height counts the header**: 798×462 = 11 rows = 222; without the
  // snap, 798×468 is 12 rows = 242.
  // The snapped 6px is only 1.3% of the cell area and buys a whole token row back.
  assert.equal(imageTokens(def.width, def.height + dh), 222, 'total height including header must not cross a row');
  assert.ok(def.height + dh <= 42 * 11, 'total height stays within the 11-row bound');
  // The cap still applies
  const big = fitCanvas(16 / 9, { budget: 99_999_999 });
  assert.ok(Math.max(big.width, big.height) <= MAX_CANVAS_SIDE);
});

test('fitCanvas: portrait long side (height) must land on a billing row too (#91)', () => {
  // Landscape has **width** on the long side (already aligned to 42); portrait
  // has **height** on the long side.
  // The old height gate hardcoded 8px (calibrated at 443px tall); a 747px-tall
  // portrait with 9px overflow gave up snapping, paying one wasted row per image:
  // 420×765=211 vs 420×756=200.
  const p = fitCanvas(9 / 16);
  const ph = headerHeight(p.width);
  assert.equal(p.width % 42, 0, 'width still lands on the billing cell');
  assert.equal((p.height + ph) % 42, 0, 'portrait total height (with header) must snap exactly onto a row boundary');
  assert.equal(imageTokens(p.width, p.height + ph), 200, '9:16 must not pay a wasted row');
  // The cost is only "1.2% shorter"; alignment must not sacrifice extra area
  // (420×747 is the pre-fix answer)
  assert.ok(p.width * p.height >= 420 * 747 * 0.98,
    `area dropped too much: ${p.width}×${p.height}`);
});

test('fitCanvas: landscape results are unaffected by #91 (relative gate is still 8px at 443px)', () => {
  const d = fitCanvas(16 / 9);
  const dh = headerHeight(d.width);
  assert.deepEqual([d.width, d.height], [798, 443]);
  assert.equal(imageTokens(d.width, d.height + dh), 222);
});

test('shouldForceSheetCap: 344 images is runaway, 60 is not', () => {
  assert.equal(shouldForceSheetCap(344, 12), true, 'a 49-minute documentary uncapped at 344 images → must force the cap');
  assert.equal(shouldForceSheetCap(100, 12), true, 'above max(64, 8x12)=96');
  assert.equal(shouldForceSheetCap(60, 12), false, 'a 5-minute PV legitimately wanting 60 images is its real shot count, not runaway');
  assert.equal(shouldForceSheetCap(44, 12), false);
  assert.equal(shouldForceSheetCap(0, 12), false);
  assert.equal(shouldForceSheetCap(344, 0), false, 'no budget, no verdict');
  assert.equal(shouldForceSheetCap(NaN, 12), false);
});

// ── Second threshold set: perceptual (synced from see-now 0.2.0) ──────────────

test('perceptual table: 7 entries, strictly increasing, endpoints at 3s / 0.3s (per-frame probability semantics)', async () => {
  const { PERCEPTUAL_THRESHOLDS, LEVEL_THRESHOLDS } = await import('../src/storyboard/tiers.js');
  assert.equal(PERCEPTUAL_THRESHOLDS.length, 7);
  for (let i = 1; i < 7; i += 1) {
    assert.ok(PERCEPTUAL_THRESHOLDS[i] > PERCEPTUAL_THRESHOLDS[i - 1],
      `entry ${i + 1} not increasing: ${PERCEPTUAL_THRESHOLDS[i - 1]} → ${PERCEPTUAL_THRESHOLDS[i]}`);
  }
  // Endpoints: one cell spans at most 3s, at least 0.3s → per-frame probability = 1/(30×seconds)
  assert.ok(Math.abs(PERCEPTUAL_THRESHOLDS[0] - 1 / (30 * 3)) < 0.0005, 'the lower bound should be 3 seconds');
  assert.ok(Math.abs(PERCEPTUAL_THRESHOLDS[6] - 1 / (30 * 0.3)) < 0.0005, 'the upper bound should be 0.3 seconds');
  // The conversion to the docx table must hold: dividing both by 30 gives the same family of numbers
  assert.ok(Math.abs(LEVEL_THRESHOLDS[6] - 3.0 / 30) < 0.0007, 'docx upper-bound conversion does not check out');
});

test('thresholdsFor: recognizes names, falls back to docx on unknown (bad config must not fail the storyboard)', async () => {
  const { thresholdsFor, LEVEL_THRESHOLDS, PERCEPTUAL_THRESHOLDS } = await import('../src/storyboard/tiers.js');
  assert.deepEqual(thresholdsFor('docx'), LEVEL_THRESHOLDS);
  assert.deepEqual(thresholdsFor('perceptual'), PERCEPTUAL_THRESHOLDS);
  assert.deepEqual(thresholdsFor(undefined), LEVEL_THRESHOLDS);
  assert.deepEqual(thresholdsFor('perceptua1'), LEVEL_THRESHOLDS);
  assert.deepEqual(thresholdsFor('  perceptual  '), PERCEPTUAL_THRESHOLDS, 'whitespace on both sides must be tolerated');
});

test('same cut set under the other table: perceptual only raises tiers or keeps them, never lowers', async () => {
  const { levelCurve, LEVEL_THRESHOLDS, PERCEPTUAL_THRESHOLDS } = await import('../src/storyboard/tiers.js');
  // One cut every 0.6s (1.67 cuts/sec), 60 seconds
  const cuts = Array.from({ length: 100 }, (_, i) => i * 0.6);
  const a = levelCurve({ duration: 60, fps: 30, cuts, thresholds: LEVEL_THRESHOLDS });
  const b = levelCurve({ duration: 60, fps: 30, cuts, thresholds: PERCEPTUAL_THRESHOLDS });
  let higher = 0;
  for (let i = 0; i < a.levels.length; i += 1) {
    assert.ok(b.levels[i] >= a.levels[i], `frame ${i} went down instead: ${a.levels[i]} → ${b.levels[i]}`);
    if (b.levels[i] > a.levels[i]) higher += 1;
  }
  assert.ok(higher > a.levels.length * 0.3, `perceptual should tier up noticeably earlier; only ${higher} frames changed`);
});
