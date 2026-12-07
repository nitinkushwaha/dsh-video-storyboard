/**
 * scan.js — HSV-weighted shot segmentation (standalone implementation of the
 * PySceneDetect ContentDetector idea).
 *
 * Why not `ffmpeg scdet`: it computes MAFD (luminance-based) and is blind to
 * “same-brightness color changes”. On the same test clip: scdet's default
 * threshold recalls 4/9 cuts, this implementation 9/9 with zero false hits.
 *
 * Approach: ffmpeg downscales the frame to 64×36 rawvideo (2304 px/frame, tiny
 * decode load), converts each pixel to HSV, and takes the mean absolute diff
 * of all three channels vs. the previous frame for a 0–255 score.
 *
 * Two **optional** scoring modes (default 'abs', identical behavior to the
 * historical version):
 *
 *   scoreMode: 'mc'  — motion compensation: each cell searches the next frame's
 *                       ±r neighborhood for its best match; a cell only counts as
 *                       “changed” if even the best match exceeds τ. Score =
 *                       changed cells ×255. Based on Nagasaka & Tanaka 1992
 *                       (pixel counting + dual thresholds) and Shahraray 1995
 *                       (block matching before comparison). Independent
 *                       implementation, no code taken.
 *                       Measured (SHOT 27 segments / BBC 11 episodes):
 *                       69.8 → 74.4 / 86.1 → 89.4.
 *   normalize: 'z'   — robust normalization: scores become “how many σ above
 *                       this clip's own noise” (median + IQR/1.349).
 *                       Goal: one threshold shared by documentaries and short
 *                       videos; costs SHOT about 3 points.
 *
 * Finer measurements and failed attempts: docs/REFERENCES.md and
 * bench/signal-processing.md.
 */

import { spawn } from 'node:child_process';

import { DEFAULT_FFMPEG } from './probe.js';
import { describeMediaSearch } from './binaries.js';

export const SCAN_W = 64;
export const SCAN_H = 36;
/** Fingerprint size (for flash.js flash detection): 16×9 = 144 bytes/frame; ~13 MB for a 60-minute video */
export const FP_W = 16;
export const FP_H = 9;
export const DEFAULT_THRESHOLD = 15;
export const HUE_WEIGHT = 1;
export const SAT_WEIGHT = 1;
export const VAL_WEIGHT = 1;

/**
 * Brightness reference for score normalization (0–255).
 *
 * `scorePair` computes the **absolute** HSV diff: a cut on a bright frame
 * scores ~25 but only ~5 in a night scene, while the threshold of 12 is a
 * constant — so dark/low-contrast footage inevitably slips through (measured:
 * 8 hard cuts in dark scenes, 0/7 recalled, scores 3.9–5.6). This scales the
 * score back up by “how bright the frame is”, so a score of 12 means the same
 * thing in dark and bright scenes. 160 because common film/lecture footage has
 * a V (max-channel) mean around 140–180, giving normal clips a gain ≈1 —
 * i.e. unchanged.
 */
export const REF_V = 160;
/** Gain cap: no more than 3× even in the dark, otherwise codec noise in near-black frames gets amplified into cuts */
export const GAIN_MAX = 3;
/** Brightness reference floor: below this V mean, stop amplifying */
export const V_FLOOR = 40;
/** Absolute floor for one cut: anything below counts as noise (fine-scan auto-low can go as low as 4) */
export const MIN_CUT_SCORE = 12;
/** Letterbox test: every row's whole-window V mean < BAR_MEAN and the row was never bright (< BAR_MAX) */
export const BAR_MEAN = 16;
export const BAR_MAX = 24;
/** Letterbox fraction cap: above this it is probably an all-black segment; no compensation applied */
export const BAR_CAP = 0.35;
/** Long-lag window (seconds). Adjacent-frame diffs cannot see gradual transitions (crossfades/fade in/out); only visible at this distance */
export const LONG_SEC = 0.4;
/** RGB(0-255) → HSV, each channel normalized to 0-255 (H scaled from angle to 0-255) */
export function rgbToHsv(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return [(h / 360) * 255, (max === 0 ? 0 : d / max) * 255, max * 255];
}

/**
 * Lookup table for `i / 255`. **Must be bit-for-bit equal to `i / 255`**, not
 * “approximately equal”.
 *
 * On the hot path it replaces 3 divisions: one each for `rn/gn/bn`. A division
 * is ~20 cycles on this machine; 2304 pixels means ~7k of them — measured at
 * more than half of `frameToHsv`. The table stores **exactly the same float
 * the division produces**, so switching to the lookup cannot drift a feature
 * by even 1 ulp.
 *
 * Only valid for **integer** subscripts. HSV S/V come out as `(d/max)*255`,
 * usually non-integer; there the only fallback is multiplying by `1/255`
 * (see `scorePair`).
 */
const INV255 = new Float64Array(256);
/** `1 / (i / 255)`, likewise bit-aligned with `1 / max` (index 0 unused: max=0 takes a separate branch). */
const INV255_RECIP = new Float64Array(256);
for (let i = 0; i < 256; i += 1) {
  INV255[i] = i / 255;
  INV255_RECIP[i] = i === 0 ? 0 : 1 / INV255[i];
}
/** `255/360`: constant folding for `(h/360)*255`. */
const HUE_TO_255 = 255 / 360;

/**
 * Convert a whole-frame RGB buffer into an HSV buffer. `out` is reusable to
 * avoid per-frame allocation.
 *
 * This is the hottest function in the pipeline (runs on every frame during live
 * scans). Optimizations, and “why it is still the same number”:
 *
 *   1. **max/min compared on integers**. `/255` is monotonic, so argmax/argmin
 *      agree exactly with the float comparison — ties break the same way too
 *      (`r>g? (r>b?r:b) : (g>b?g:b)` is isomorphic to the original ternary chain).
 *   2. **`/255` replaced by a lookup** (`INV255`, bit-identical).
 *   3. **`(gn-bn)/d`: three divisions folded into one reciprocal**. `d` has only
 *      255 possible values, but `1/(maxI/255 - minI/255)` is not the same float
 *      as `1/d`, so here we **honestly do one division** — once per pixel
 *      instead of three times.
 *   4. **`% 6` removed**. `(gn-bn)/d ∈ [-1,1]`, so `% 6` is an identity there;
 *      dropping it changes nothing.
 *   5. `d/max` uses the `1/(i/255)` table (`INV255_RECIP`).
 *
 * @param {Uint8Array|Buffer} rgb length = pixels*3
 * @param {Float32Array} [out]    length = pixels*3
 */
export function frameToHsv(rgb, out = new Float32Array((rgb.length / 3) * 3)) {
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 3) {
    const ri = rgb[i];
    const gi = rgb[i + 1];
    const bi = rgb[i + 2];
    const maxI = ri > gi ? (ri > bi ? ri : bi) : gi > bi ? gi : bi;
    const minI = ri < gi ? (ri < bi ? ri : bi) : gi < bi ? gi : bi;
    const max = INV255[maxI];
    const d = max - INV255[minI];
    let h = 0;
    if (d !== 0) {
      const invD = 1 / d;
      if (maxI === ri) h = (INV255[gi] - INV255[bi]) * invD;
      else if (maxI === gi) h = (INV255[bi] - INV255[ri]) * invD + 2;
      else h = (INV255[ri] - INV255[gi]) * invD + 4;
      h *= 60;
      if (h < 0) h += 360;
    }
    out[j] = h * HUE_TO_255;
    out[j + 1] = maxI === 0 ? 0 : d * INV255_RECIP[maxI] * 255;
    out[j + 2] = max * 255;
  }
  return out;
}

/** `1/255`. HSV S/V are not integers, so no table lookup — multiply by the reciprocal instead (≤1 ulp vs. division). */
const INV_255F = 1 / 255;

/** Weighted mean absolute HSV diff between two frames, 0–255. When total weight > 1, normalized by the weight sum. */
export function scorePair(prev, cur) {
  const len = cur.length;
  if (prev.length !== len) throw new RangeError('frames must have the same length');
  let sum = 0;
  for (let i = 0; i < len; i += 3) {
    // Hue is **circular**: 0° and 359° differ by only 1°, but naive subtraction
    // computes a diff of 359. Without this step, red fading to magenta (across
    // 0°) would count as one huge “frame change”, adding phantom cut points on
    // night neon, sunsets and color-wheel transitions.
    const dh = cur[i] - prev[i];
    const adh = dh < 0 ? -dh : dh;
    const hueDiff = adh < 255 - adh ? adh : 255 - adh;
    // Hue of low-saturation pixels is meaningless: codec noise can throw a
    // near-gray hue to the opposite side of the color wheel. Measured:
    // rgb(128,128,127) → rgb(128,127,128) (visually identical) gives a hue diff
    // of 85 and a whole-frame score of 28, while common thresholds are only
    // 12–58 — so “nothing changed” gets recorded as a cut. Weight the hue term
    // by the lower of the two frames' saturations: gray areas get no say in hue,
    // saturated areas behave normally.
    const cs = cur[i + 1];
    const ps = prev[i + 1];
    /**
     * **This must stay a division — do not replace it with multiplying by `1/255`.**
     *
     * Tried it (saves 2304 divisions/frame), but measured: about 1 in 1000
     * frames gets a `longStats` value off by 1 ulp (8.88e-16). That number feeds
     * `quantile` for thresholding; landing on a boundary adds/removes one cut —
     * the “nothing looks wrong but it is” kind of bug. The saving is 0.5% of
     * scan time; not worth it.
     */
    const hueWeight = (cs < ps ? cs : ps) / 255;
    const dv = cur[i + 2] - prev[i + 2];
    sum += hueDiff * hueWeight * HUE_WEIGHT
      + (cs < ps ? ps - cs : cs - ps) * SAT_WEIGHT
      + (dv < 0 ? -dv : dv) * VAL_WEIGHT;
  }
  const totalWeight = HUE_WEIGHT + SAT_WEIGHT + VAL_WEIGHT;
  return sum / ((len / 3) * totalWeight);
}

/**
 * Neighborhood offset table, ordered **spiral-wise “center outward”**, cached
 * per radius.
 *
 * The test only asks “is there a match ≤ tau”, so order does not change the
 * result, but it **changes when we can stop early**: starting from the top-left
 * corner (-r,-r) as before, a static frame/slow pan wasted 24 comparisons
 * before reaching the center; now the first candidate is the cell itself — a
 * static frame finishes in one comparison.
 *
 * Stored as two parallel Int32Arrays (not an array of `[dx,dy]` arrays): every
 * secondary indirection saved in the hot loop is 2304×25 ≈ 57.6k per call.
 * Cached by radius because `radius` is constant within one clip, while
 * rebuilding the table per call would make the `radius≠2` path allocate for
 * nothing every time.
 */
const MC_OFFSET_CACHE = new Map();
function mcOffsets(radius) {
  const hit = MC_OFFSET_CACHE.get(radius);
  if (hit) return hit;
  const dx = [];
  const dy = [];
  for (let r = 0; r <= radius; r += 1) {
    for (let oy = -r; oy <= r; oy += 1) {
      for (let ox = -r; ox <= r; ox += 1) {
        if (Math.max(ox < 0 ? -ox : ox, oy < 0 ? -oy : oy) !== r) continue;
        dx.push(ox); dy.push(oy);
      }
    }
  }
  const t = { dx: Int32Array.from(dx), dy: Int32Array.from(dy), k: dx.length };
  MC_OFFSET_CACHE.set(radius, t);
  return t;
}
/** r=2 (the only tier used in production) is pre-generated once so the first call does not land inside a timing window. */
mcOffsets(2);

/**
 * **Motion-compensated difference**: returns the fraction of “changed pixels”
 * (0–1).
 *
 * For each cell, find its best match in the next frame's (2r+1)² neighborhood;
 * the cell counts as “changed” only if even that best match exceeds `tau`.
 * Rationale: continuous motion carries content to nearby positions, while a
 * cut finds no counterpart in the neighborhood — exactly the case whole-frame
 * mean differencing cannot separate.
 *
 * **Early exit**: the test only cares “is there a match ≤ tau”, so finding one
 * ends that cell's search. Measured at 64×36, r=2: 1.0 ms → 0.155 ms, and the
 * computed ratio is **exactly identical** to computing the full minimum.
 *
 * All optimizations **leave the result unchanged** (the test is “exists ≤ tau”,
 * independent of evaluation order):
 *   - neighborhood **center-first** (`MC_R2`): a static frame hits on the first
 *     comparison;
 *   - the center cell's prev three channels are hoisted out of the loop;
 *   - **interior pixels take a dedicated bounds-check-free path** (83% of
 *     60×32); only boundary pixels go through the clamped loop;
 *   - `x*3` and `y*width*3` precomputed, so neighborhood addressing degenerates
 *     to a single addition `pc + off3[k]`;
 *   - `* 1/3` instead of `/3`.
 */
export function mcRatioScore(prev, cur, width, height, { tau = 15, radius = 2 } = {}) {
  const n = width * height;
  const third = 1 / 3;
  const { dx: ODX, dy: ODY, k: K } = mcOffsets(radius);

  // Row starts (3× pixel coords) and each neighborhood offset's ×3 pixel delta
  const row3 = new Int32Array(height);
  for (let y = 0; y < height; y += 1) row3[y] = y * width * 3;
  const off3 = new Int32Array(K);
  for (let k = 0; k < K; k += 1) off3[k] = ODY[k] * width * 3 + ODX[k] * 3;

  const R = radius;
  let changed = 0;
  for (let y = 0; y < height; y += 1) {
    const pRow = row3[y];
    const interiorY = y >= R && y < height - R;
    for (let x = 0; x < width; x += 1) {
      const pc = pRow + x * 3;
      const pv0 = prev[pc];
      const pv1 = prev[pc + 1];
      const pv2 = prev[pc + 2];
      let matched = false;
      if (interiorY && x >= R && x < width - R) {
        for (let k = 0; k < K; k += 1) {
          const qc = pc + off3[k];
          const cs = cur[qc + 1];
          const dh = cur[qc] - pv0;
          const adh = dh < 0 ? -dh : dh;
          const ds = cs - pv1;
          const dv = cur[qc + 2] - pv2;
          const d = ((adh < 255 - adh ? adh : 255 - adh) * ((cs < pv1 ? cs : pv1) * INV_255F)
            + (ds < 0 ? -ds : ds)
            + (dv < 0 ? -dv : dv)) * third;
          if (d <= tau) { matched = true; break; }
        }
      } else {
        for (let k = 0; k < K; k += 1) {
          const xx = x + ODX[k];
          const yy = y + ODY[k];
          if (xx < 0 || xx >= width || yy < 0 || yy >= height) continue;
          const qc = row3[yy] + xx * 3;
          const cs = cur[qc + 1];
          const dh = cur[qc] - pv0;
          const adh = dh < 0 ? -dh : dh;
          const ds = cs - pv1;
          const dv = cur[qc + 2] - pv2;
          const d = ((adh < 255 - adh ? adh : 255 - adh) * ((cs < pv1 ? cs : pv1) * INV_255F)
            + (ds < 0 ? -ds : ds)
            + (dv < 0 ? -dv : dv)) * third;
          if (d <= tau) { matched = true; break; }
        }
      }
      if (!matched) changed += 1;
    }
  }
  return changed / n;
}

/**
 * **Robust normalization** of a score series: z = (s − rolling median) / (IQR / 1.349).
 *
 * Absolute thresholds need retuning per content type (documentaries 15, short
 * videos 30); z means “how many multiples of this clip's own noise”, independent
 * of content. IQR/1.349 estimates σ under normality; quantiles instead of
 * mean/std make it immune to outliers such as flashes. The histogram method
 * keeps quantiles updatable at O(1) per frame — measured 0.004 ms.
 */
export function zScores(scores, window = 300, bins = 64) {
  const n = scores.length;
  const out = new Float64Array(n);
  const hist = new Int32Array(bins);
  const binOf = (v) => Math.max(0, Math.min(bins - 1, Math.floor((v / 256) * bins)));
  const quant = (frac) => {
    let total = 0;
    for (let b = 0; b < bins; b++) total += hist[b];
    if (total === 0) return 0;
    const target = Math.max(1, Math.round(frac * total));
    let acc = 0;
    for (let b = 0; b < bins; b++) { acc += hist[b]; if (acc >= target) return ((b + 0.5) / bins) * 256; }
    return 256;
  };
  let q25 = 0; let q50 = 0; let q75 = 0;
  for (let i = 0; i < n; i++) {
    hist[binOf(scores[i])] += 1;
    if (i >= window) hist[binOf(scores[i - window])] -= 1;
    if (i % 5 === 0 || i === n - 1) { q25 = quant(0.25); q50 = quant(0.5); q75 = quant(0.75); }
    const sigma = Math.max(1, (q75 - q25) / 1.349);
    out[i] = (scores[i] - q50) / sigma;
  }
  return out;
}


/**
 * Letterbox fraction: how many of the whole window's top/bottom rows are
 * “always black”.
 *
 * Why needed: scores average over the **whole frame** of 2304 pixels; a 2.39:1
 * video has ~12% black bars top and bottom that always differ by 0 — like
 * stuffing 25% of constant into the denominator. Measured: with bars added to
 * identical content, 9 hard cuts fell from 9/9 to 7/9 (the two weakest dropped
 * from 12.2 to 11.8, right below the floor of 12).
 *
 * The test requires “always black”, not just “this frame is black”: an intro
 * like `fadeclips` has every row black at the start, but it brightens later,
 * so it is not treated as letterbox (running means get pulled up and peaks
 * exceed BAR_MAX).
 *
 * @param {{rowV:Float64Array|number[], rowVMax:Float64Array|number[], frames:number}} o
 *   per-row V sums / per-row V peaks / frame count
 * @returns {number} letterbox fraction of full frame height (0–BAR_CAP); 0 when not compensating
 */
export function barFraction({ rowV, rowVMax, frames, cap = BAR_CAP } = {}) {
  if (!rowV || !rowVMax || !(frames > 0)) return 0;
  const h = rowV.length;
  const dark = (y) => rowV[y] / frames < BAR_MEAN && rowVMax[y] < BAR_MAX;
  let top = 0;
  while (top < h && dark(top)) top += 1;
  let bottom = 0;
  while (bottom < h - top && dark(h - 1 - bottom)) bottom += 1;
  const frac = (top + bottom) / h;
  // When the whole frame is black (end-credits blackout), top+bottom fills up; “compensation” means nothing then
  return frac >= cap || frac >= 0.999 ? 0 : +frac.toFixed(3);
}

/**
 * Convert absolute-diff scores into “scores at equal brightness”.
 *
 * Both compensations are pure multiplication, each with its own rationale:
 *  - **Brightness**: `gain = clamp(REF_V / meanV, 1, 3)`. A dark-scene score of
 *    5 ×3 → 15, just enough to reach the threshold of 12. Only amplifies when
 *    the V mean is below REF_V; on bright footage (the common case) gain = 1
 *    and scores stay bit-identical to the old version.
 *  - **Letterbox**: `/(1 - barFraction)`. Diffs on the bars are always 0, i.e.
 *    real change is discounted by the bar fraction; dividing it back restores
 *    the true magnitude.
 *
 * `stats[i]` is the score of “frame i+1 vs. frame i” (see the push timing in
 * scanShots), so brightness uses `means[i + 1]` — picking the wrong frame can
 * shift a cut at fast cutting points.
 *
 * @param {Array<{t:number, score:number}>} stats
 * @param {number[]} [means] per-frame V means (indexed by frame)
 * @param {{barFrac?:number, refV?:number, gainMax?:number, vFloor?:number, offset?:number}} [opts]
 */
export function normalizeScores(stats, means, {
  barFrac = 0, refV = REF_V, gainMax = GAIN_MAX, vFloor = V_FLOOR, offset = 1,
} = {}) {
  if (!Array.isArray(stats) || stats.length === 0) return [];
  const content = Math.max(0.05, 1 - (barFrac || 0));
  const hasMeans = Array.isArray(means) && means.length > 0;
  return stats.map((s, i) => {
    const v = hasMeans ? (means[i + offset] ?? means[i]) : NaN;
    const gain = Number.isFinite(v) ? Math.min(gainMax, Math.max(1, refV / Math.max(vFloor, v))) : 1;
    if (gain === 1 && content === 1) return s;
    // Keep `raw`: thresholds must be computed on the **original scale**. 0.5.4's
    // 47 is a raw quantile; taking a quantile again over amplified scores raises
    // the threshold — a real cut in bright scenes (raw 48) would drop below it
    // (that is exactly how the concept-PV cut at 22.25s was lost: both versions
    // scored 48 on that frame, but the threshold rose from 47 to 79).
    return { ...s, raw: s.score, score: (s.score * gain) / content, gain: +gain.toFixed(2) };
  });
}

/** Per-frame fingerprints are thinned to this many fps before going into the cache. One frame per 0.125s = enough for 4 samples even in the shortest cell (0.5s). */
export const PRINT_FPS = 8;

/**
 * Compress per-frame fingerprints into a **sparse sequence + base64** for the
 * cache.
 *
 * Why compress: storing 7500 `Uint8Array`s verbatim makes `JSON.stringify` emit
 * `{“0”:12,“1”:34,…}` — tens of MB for a 60-minute video, and the types are
 * lost on read-back (noted in the cache comments). After thinning to 8fps:
 * 144 B × 8fps × 7200s ≈ 8 MB raw, 11 MB as base64 — and this is the sole
 * source for the `frameDiv` test. **Not storing it would mean “the first run
 * and the second run spread cuts differently”** — the hardest kind of bug.
 *
 * @param {Uint8Array[]} prints per-frame 16×9
 * @param {number} fps source video frame rate
 */
export function packPrints(prints, fps) {
  if (!Array.isArray(prints) || prints.length === 0) return null;
  const step = Math.max(1, Math.round((fps || 25) / PRINT_FPS));
  const kept = [];
  for (let i = 0; i < prints.length; i += step) {
    if (prints[i]?.length === FP_W * FP_H) kept.push(prints[i]);
  }
  if (kept.length === 0) return null;
  const buf = Buffer.alloc(kept.length * FP_W * FP_H);
  kept.forEach((p, i) => buf.set(p, i * FP_W * FP_H));
  // The step must be **actually** recorded: after unpacking, fps = original fps / step; one digit off and the whole timeline drifts.
  return { step, fps: +(fps || 25).toFixed(3), data: buf.toString('base64') };
}

/** Unpack back to `Uint8Array[]` (the thinned version; actual fps = packed.fps / packed.step). */
export function unpackPrints(packed) {
  if (!packed?.data) return null;
  const buf = Buffer.from(String(packed.data), 'base64');
  const size = FP_W * FP_H;
  const n = Math.floor(buf.length / size);
  if (n === 0) return null;
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = new Uint8Array(buf.subarray(i * size, (i + 1) * size));
  return out;
}

/** Actual frame rate after thinning (for frameDiversityOf's time → index conversion) */
export function packedFps(packed, fallback = 0) {
  if (!packed) return fallback;
  const step = Math.max(1, Number(packed.step) || 1);
  return (Number(packed.fps) || fallback) / step;
}

/**
 * Find cut points “relative to a local baseline”: a score (= percent change
 * between adjacent frames) counts as a cut only when it is suddenly **much
 * higher than its nearby norm**.
 *
 * Why needed: a fixed threshold has no answer for two content types —
 *  - PPT/lectures: idle change is 0.6; a page flip spikes to 40. A fixed
 *    threshold of 15 catches the page flip, but a small edit like “one more
 *    bullet point” only scores 5 and gets blocked; yet 5 is 8× the baseline
 *    (0.6).
 *  - Steady camera motion/long takes: every frame changes and the baseline
 *    itself is ~20; a fixed threshold either passes everything or blocks
 *    everything. Finding an edit inside such footage requires “how much above
 *    this segment's own norm”.
 *
 * So the test changed from “score > 15” to “score > max(absolute floor,
 * k × local median)”. Each returned cut carries a ratio (multiple over the
 * baseline) that expresses “how confident this cut is”.
 *
 * @param {Array<{t:number, score:number}>} stats per-frame scores
 * @param {{k?:number, minAbs?:number, halfWindow?:number}} opts
 * @returns {Array<{t:number, score:number, ratio:number}>}
 */
export function spikeCuts(stats, { k = 3, minAbs = 6, halfWindow = 15 } = {}) {
  if (!Array.isArray(stats) || stats.length < 3) return [];
  const scores = stats.map((s) => s.score);
  const sorted = [...scores].sort((a, b) => a - b);
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)))];
  // The baseline is the smaller of “local median” and “whole-clip median”: use
  // local when it is quiet, fall back to whole-clip when the neighborhood is
  // already noisy (camera motion), so a moving norm does not become the baseline
  // and hide real cuts.
  const global = q(0.5);
  const out = [];
  for (let i = 0; i < stats.length; i++) {
    const lo = Math.max(0, i - halfWindow);
    const hi = Math.min(stats.length, i + halfWindow + 1);
    // The old form `slice(lo,hi).slice(0,i-lo).concat(slice(i-lo+1, hi-lo))`
    // picked elements 16..30 of the **whole array** when lo > 0 (instead of the
    // neighbors within 63..hi), so cut i was missed.
    const around = scores.slice(lo, i).concat(scores.slice(i + 1, hi));
    const local = around.length ? around.sort((a, b) => a - b)[Math.floor(around.length / 2)] : global;
    const base = Math.max(0.2, Math.min(local, global));
    const need = Math.max(minAbs, base * k);
    if (scores[i] > need) {
      out.push({ ...stats[i], ratio: +(scores[i] / base).toFixed(1) });
    }
  }
  return out;
}

/** Suppress too-close cuts: keep only the highest-scoring one within the same window */
export function suppressClose(cuts, minGap = 0.35) {
  const sorted = [...cuts].sort((a, b) => a.t - b.t);
  const kept = [];
  for (const cut of sorted) {
    const last = kept[kept.length - 1];
    if (last && cut.t - last.t < minGap) {
      if (cut.score > last.score) kept[kept.length - 1] = cut;
    } else {
      kept.push(cut);
    }
  }
  return kept;
}

/**
 * “How many cuts this video should have, and how far apart at minimum” — the
 * rate-based budget.
 *
 * Extracted because it has two consumers: `autoThreshold` uses it to pick the
 * quantile, and `decideCuts` uses it as the cap for “when over budget keep only
 * the strongest few”. The cap line used to read `autoThreshold(...).target`,
 * but that returns a number (`undefined.target` → cap always Infinity), so it
 * never actually took effect.
 *
 * @param {number[]} scores
 * @param {{duration?:number, minGap?:number}} opts
 * @returns {{target:number, gap:number, total:number}}
 */
export function cutBudget(scores, { duration, minGap } = {}) {
  const n = Array.isArray(scores) ? scores.length : 0;
  const total = duration > 0 ? duration : n / 25;
  // Short clips need finer granularity: for a 5s clip, one cut per 1.5s leaves only 3 slots and would drop real fast cuts
  const gap = typeof minGap === 'number' ? minGap : Math.min(1.5, Math.max(0.5, total / 60));
  const target = Math.max(1, Math.min(n * 0.25, total / gap));   // cap at 25% of frames
  return { target, gap, total };
}

/** Index of the first element > v in an ascending array */
function upperBound(arr, v) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Adaptive threshold: back-derived from “roughly how many cut points per
 * second”, not from a score multiple.
 *
 * Why “3×p95” was replaced (learned the hard way on 6 real videos):
 *  - B-roll type (p95=12.8) → 3×=38 → 88 cuts, OK
 *  - Fast-cut anime PV (p90=26, p95=43) → 3×=130 → **0 cut points**
 *  - Another 92s PV (p95=32) → 3×=96 → 14 cut points
 * Score multiples push the threshold into the cut band on footage where “cuts
 * are extremely dense” — precisely the footage where every frame differs, and
 * the multiple method collapses there.
 *
 * With the rate method: target ≈ 1 cut per minGap seconds, plus a floor to
 * catch “whole video barely moves” footage (a 251s static single-shot clip
 * with p95=2.5: the rate method would give a threshold of 3 → floor 12 pulls
 * it back, cut points 0).
 *
 * @param {number[]} scores per-frame scores
 * @param {{duration?:number, minGap?:number, floor?:number}} opts
 */
export function autoThreshold(scores, { duration, minGap, floor = 12 } = {}) {
  if (!Array.isArray(scores) || scores.length === 0) return floor;
  const sorted = [...scores].sort((a, b) => a - b);
  const n = sorted.length;
  const { target } = cutBudget(scores, { duration, minGap });
  const idx = Math.max(0, Math.min(n - 1, Math.floor(n - target)));
  // Round down: rather over-report one cut point (merged later) than lose a real cut to rounding
  let v = Math.floor(sorted[idx]);
  // **The tie-run pitfall**: the quantile often lands exactly on “the score of
  // the cut band” (especially static/looping footage where a large batch of
  // frames share one score), while the test is **strictly greater** — so that
  // whole batch of cuts gets blocked together. Measured: in 100 frames, 1/3
  // score 40 and the rest 2 → threshold 40 → 0 cut points. Fall back to the
  // strictly smaller value; since scores are float means, one step down can
  // only over-report a cut, never flood.
  if (n - upperBound(sorted, v) === 0 && idx > 0) {
    let j = upperBound(sorted, v) - 1;
    while (j > 0 && sorted[j - 1] === sorted[j]) j -= 1;
    v = sorted[Math.max(0, j - 1)];
  }
  return Math.max(floor, v);
}

/**
 * Merge “consecutive above-threshold frames” into **events**, then suppress by
 * spacing.
 *
 * Two old problems lived here:
 *  1. One hard cut often spans 2 frames (both transition frames are above the
 *     threshold); under time-window suppression they squeeze each other — the
 *     higher score stays, the lower frame is deleted. The position is right,
 *     but “the same cut counted twice” kept lurking;
 *  2. In genuine fast cutting (one shot per 0.3s) **every cut is legitimate**,
 *     but a fixed 0.35s window merges them pairwise, keeping every other cut.
 *     Measured: a 12-shot 0.32s fast-cut sequence counted only 5 cuts, at
 *     exactly 0.64 / 1.28 / 1.92 / 2.56 / 3.52 — a regular halving, not random
 *     misses.
 *
 * So: first cluster frames “closer than 1.5 frame gaps” into one cut (keeping
 * the cluster's max score and its timestamp), then look at these events'
 * **typical spacing** — if it is denser than the caller's minGap, the minGap
 * assumption was wrong (the content really is fast cutting); shrink the radius
 * to 0.8× typical spacing so every cut survives.
 *
 * @param {Array<{t:number, score:number}>} above above-threshold frames (ascending by time)
 * @param {number} step time gap between adjacent frames (= 1/fps)
 * @param {{minGap?:number, adaptive?:boolean}} opts
 */
export function cutsFromEvents(above, step, { minGap = 0.35, adaptive = true } = {}) {
  if (!Array.isArray(above) || above.length === 0) return [];
  const dt = step > 0 ? step : 0.04;
  const events = [];
  let lastT = -Infinity;
  for (const s of above) {
    if (s.t - lastT > dt * 1.5) events.push({ ...s });
    else if (s.score > events[events.length - 1].score) events[events.length - 1] = { ...s };
    lastT = s.t;
  }
  // Below 6 cuts the “typical spacing” has no statistical meaning; do not let it override the caller's minGap
  if (events.length < 6 || !(minGap > 0) || !adaptive) return suppressClose(events, minGap);
  const gaps = events.slice(1).map((e, i) => e.t - events[i].t).sort((a, b) => a - b);
  // Take the 25% quantile, not the median: occasional “flash pairs” in normal
  // footage produce two very close gaps that would drag the median down; real
  // fast-cut material has **all** gaps dense, so the 25% quantile is dense too.
  const typical = gaps[Math.floor(gaps.length * 0.25)];
  const effGap = typical > 0 && typical < minGap ? Math.max(dt * 1.2, typical * 0.8) : minGap;
  return suppressClose(events, effGap);
}

/** Summary of the score distribution, for suggest() to judge “how dense is the content” */
/**
 * “Decide cut points” from per-frame scores. Pure function: the same stats can
 * be re-judged repeatedly with different parameters, no need to read the video
 * again.
 *
 * This is exactly what “fine scan” needs — the coarse scan has already computed
 * every frame's score (stats kept in full); re-deciding just swaps the
 * threshold/gap set, zero IO.
 *
 * @param {Array<{t:number, score:number}>} stats per-frame scores
 * @param {{threshold?:number|'auto'|'auto-low', minGap?:number, duration?:number,
 *          adaptiveGap?:boolean}} opts
 */
/**
 * Spike gate: keep only candidates “clearly higher than their neighboring
 * frames on both sides”.
 *
 * A real cut is “quiet → spike → quiet”; camera motion, particles and subtitles
 * only change locally — their neighborhoods are equally high-scoring, so the
 * ratio never rises. For **fast cutting** it is a net loss (the neighborhood is
 * noisy to begin with), so the caller gates it by density.
 *
 * @param {Array<{t:number, score:number}>} cuts candidates
 * @param {Array<{t:number, score:number}>} stats per-frame scores (evenly spaced)
 * @param {number} step time step of stats
 * @param {{k?:number, floor?:number}} o k = multiple threshold, floor = denominator floor (prevents all-pass when the neighborhood is 0)
 */
export function applySpikeGate(cuts, stats, step, { k = 2.5, floor = 2 } = {}) {
  if (!Array.isArray(cuts) || cuts.length === 0 || !Array.isArray(stats) || stats.length === 0) return cuts;
  const at = (i) => (i >= 0 && i < stats.length ? stats[i].score : 0);
  const t0 = stats[0].t;
  return cuts.filter((c) => {
    const i = Math.round((c.t - t0) / step);
    return at(i) > k * Math.max(floor, at(i - 1), at(i + 1));
  });
}

export function decideCuts(stats, {
  threshold = 'auto', minGap = 0.35, duration, adaptiveGap = true, floor = MIN_CUT_SCORE,
  // Spike gate: a candidate's score must be clearly higher than the
  // **neighboring frames on both sides**. A real cut is “quiet → spike → quiet”,
  // while camera motion/particles/subtitles only change locally, so the frame
  // diff gets held down by equally high neighbors. 0 = off. Note it is a net
  // loss for **fast cutting** (measured SHOT 76.4 → 72.6), so it only engages
  // when candidates are sparse (≤spikeMaxPerSec) — see the gating below.
  spikeK = 0,
  spikeMaxPerSec = 0.5,
  spikeFloor = 2,
} = {}) {
  const scores = stats.map((s) => s.score);
  const used = threshold === 'auto'
    ? autoThreshold(stats.map((s) => s.raw ?? s.score), { duration, floor })
    : threshold === 'auto-low'
      // Keep the low floor of 4 (0.5.4's choice). Tried raising it to “1/5 of
      // this window's auto threshold”, with counterintuitive results: a higher
      // bar raises the average score of surviving cuts, which lets **more**
      // windows pass the `mean >= minScore` adoption gate (concept PV: 78 → 91
      // cuts). The two thresholds are coupled — do not move one alone.
      ? Math.max(4, quantile(scores, 0.10))
      : threshold;
  const eps = 1e-6;
  // A high score is not enough — **a real cut must change half the picture**:
  // on twos in animation, local explosions/subtitles and particles the frame
  // diff can reach 30–60 while only a small region moves (measured: the spinning
  // coin in the concept PV was counted as 20 cuts).
  const above = stats.filter((s) => s.score > used + eps);
  // The cap only applies to auto: an explicit threshold is the caller's clear
  // intent. Fixed an old bug here: it used to read `autoThreshold(...).target`,
  // which returns a number → the cap was always Infinity.
  const cap = threshold === 'auto' ? cutBudget(scores, { duration }).target : Infinity;
  // Only trim when “over budget by 2×”; do not casually drop the batch sitting right at the line
  const picked = Number.isFinite(cap) && cap > 0 && above.length > cap * 2
    ? [...above].sort((a, b) => b.score - a.score).slice(0, cap).sort((a, b) => a.t - b.t)
    : above;
  const step = stats.length > 1 ? stats[1].t - stats[0].t : 0.04;
  // **Whip-pan guard**: a cut is “quiet → spike → quiet”; whip pans/fast pans
  // are just as noisy before and after the cut. So both side neighborhoods of a
  // candidate (each spanning 0.08–0.22s) must have median scores clearly below
  // the bar before it counts as a cut. Measured: a 6-second back-and-forth whip
  // pan (300px-scale shift per frame) counted 11 cuts on score alone. Test for
  // “continuously moving”, not “a peak exists in the neighborhood”, and compare
  // **relative to this cut's own score**: a whip pan's neighborhood scores as
  // high as the cut itself (29 vs 29), while fast-cut neighborhoods are calm
  // (3 vs 70). Using the threshold as the base fails — fine-scan auto-low can
  // be as low as 4, so a calm frame's score of 3 would count as “noisy”. The
  // timeline is evenly spaced: bisect for the [from,to] index range first, then
  // scan within the window. Previously every candidate scanned the whole clip
  // with `for (const s2 of stats)` — 90k frames × thousands of candidates =
  // hundreds of millions of comparisons.
  const tAt = (i) => stats[i].t;
  const lowerBoundT = (t) => {
    let lo = 0; let hi = stats.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (tAt(mid) < t) lo = mid + 1; else hi = mid; }
    return lo;
  };
  const neighborhoodQuiet = (t, from, to, self) => {
    let loud = 0;
    let total = 0;
    const bar = Math.max(1.5, self * 0.5);
    for (let i = lowerBoundT(from); i < stats.length && tAt(i) <= to; i += 1) {
      total += 1;
      if (stats[i].score >= bar) loud += 1;
    }
    if (total === 0) return true;
    return loud / total < 0.6;
  };
  const events = cutsFromEvents(picked, step, { minGap, adaptive: adaptiveGap });
  // When dense enough to “cut every 2 frames”, the neighborhood is never quiet
  // and this guard has nothing to judge — skip it. (If footage really reaches
  // 12 cuts per second, only the later fine scan can arbitrate.)
  // events is already ascending by time: the nearest neighbor can only be the
  // adjacent one on either side (the old version was an O(n²) double loop)
  const nearest = (i) => {
    let d = Infinity;
    if (i > 0) d = Math.min(d, events[i].t - events[i - 1].t);
    if (i + 1 < events.length) d = Math.min(d, events[i + 1].t - events[i].t);
    return d;
  };
  const kept = events.filter((c, i) => nearest(i) < 0.15
    || (neighborhoodQuiet(c.t, c.t - 0.18, c.t - 0.06, c.score)
      && neighborhoodQuiet(c.t, c.t + 0.06, c.t + 0.18, c.score)));
  // Spike gate (density-gated): on slow-paced footage it lifts BBC from 89.4 to
  // 94.7 (kept for validation), but on fast-cut footage candidates are already
  // dense and neighborhoods noisy — the gate only hurts recall (SHOT 76.4 → 72.6).
  let cuts = kept;
  if (spikeK > 0 && duration > 0 && kept.length / duration <= spikeMaxPerSec) {
    cuts = applySpikeGate(kept, stats, step, { k: spikeK, floor: spikeFloor });
  }
  const hotRatio = stats.length > 0 ? above.length / stats.length : 0;
  // Coefficient of variation of the score series: separates “a cut every frame” from “steady camera motion”
  const mean = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
  const scoreCv = mean > 0
    ? Math.sqrt(scores.reduce((a, b) => a + (b - mean) ** 2, 0) / scores.length) / mean
    : 0;
  return {
    cuts,
    threshold: used,
    degraded: assessDegraded({ span: duration, cuts: cuts.length, hotRatio, scoreCv, scoreMean: mean }),
  };
}

/**
 * Is the cut count untrustworthy? Continuous camera motion gets chopped into
 * “cut points” frame by frame, so cuts=N becomes a number without rhythmic
 * meaning.
 *
 * Test: median shot < 0.5s AND more than 30% of frames above threshold — real
 * cutting never looks like that; only steady motion/whip pans/handheld shake do.
 *
 * @returns {'motion'|null}
 */
export function assessDegraded({ span, cuts, hotRatio, scoreCv, scoreMean }) {
  if (!(span > 0) || !(cuts > 0)) return null;
  const medianShot = span / cuts;
  if (medianShot >= 0.5 || hotRatio <= 0.3) return null;
  // **Key addition**: cut-every-frame footage also shows “extremely dense cuts
  // + many high-scoring frames”, identical in shape to camera motion. The
  // difference is the smoothness of the score series: motion changes a little
  // every frame (very low coefficient of variation), while cut-every-frame is
  // “this cut changes 80, the next 20” (high CV). Only “the whole window scores
  // high” (every frame changes a lot) can be cut-every-frame; low mean + high
  // CV is just “a spike once in a while” — genuine camera-motion footage, still
  // judged motion.
  if (typeof scoreCv === 'number' && scoreCv >= 0.4 && (scoreMean ?? 0) >= 30) return null;
  return 'motion';
}

/** Take a quantile (0..1). Used for the low threshold when “this video is just fast”: derived from the clip's own score distribution, not a global multiple. */
export function quantile(scores, q) {
  if (!Array.isArray(scores) || scores.length === 0) return 0;
  const s = [...scores].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.floor(s.length * q)));
  return s[i];
}

export function scanSummary(scores) {
  if (!Array.isArray(scores) || scores.length === 0) {
    return { p50: 0, p90: 0, p95: 0, p99: 0, max: 0, frames: 0 };
  }
  const s = [...scores].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(s.length * p))];
  return {
    p50: +q(0.5).toFixed(2), p90: +q(0.9).toFixed(2), p95: +q(0.95).toFixed(2),
    p99: +q(0.99).toFixed(2), max: +s[s.length - 1].toFixed(2), frames: s.length,
  };
}

/**
 * Decode arguments — **the scan pass and the model pass must be identical,
 * character for character**.
 *
 * A comment in `shadow.js` once said: “spawn args must match scan.js:scanShots
 * exactly … change one argument and the model sees a different set of pixels;
 * the disagreement rate drifts for no visible reason”. But that rule could only
 * be checked by hand. Extracting it into a function turns “identical” into a
 * structural constraint: change here means change there.
 *
 * Covers only the part “before entering rawvideo”; `frames.js` has its own
 * crop/scale logic for frame grabbing and does not go through here.
 *
 * @param {{input:string, start?:number, end?:number, width:number, height:number,
 *          hwaccel?:string|null}} o
 * @returns {string[]} arguments ready to be spread into argv
 */
export function frameDecodeArgs({ input, start = 0, end, width, height, hwaccel = null }) {
  return [
    '-hide_banner', '-v', 'error', '-nostdin',
    ...(start > 0 ? ['-ss', String(start)] : []),
    ...(Number.isFinite(end) ? ['-t', String(Math.max(0.1, end - start))] : []),
    // **Hardware decoding must come before -i**, and only for sequential-decode
    // scenarios (see hwaccel.js's tradeoffs). cuda leaves frames in VRAM; the
    // scale filter below gets hwdownload auto-inserted by ffmpeg — measured,
    // writing `hwdownload,format=nv12` explicitly instead fails on AV1's
    // yuv420p mismatch with “Impossible to convert between the formats”.
    ...(hwaccel ? ['-hwaccel', hwaccel] : []),
    // **Disable the h264/hevc deblocking filter**: the scan only wants 64×36
    // thumbnail frames; deblocking detail is invisible after a ~30× downscale,
    // yet costs ~17% of decode time (measured 3936ms → 3268ms). A harmless
    // no-op for other codecs.
    '-skip_loop_filter', 'all',
    '-i', input, '-an', '-sn',
    // **flags=area**: scaling 1080p → 64×36 with the default bicubic takes
    // 2.9s (6639ms vs 3727ms) — nearly half of the whole scan. area is box
    // averaging; at such an extreme downscale its low-frequency behavior matches
    // bicubic almost exactly, and measured verdicts are identical (all 6 false-
    // cut categories at 0, recall unchanged). (Do not use neighbor: point
    // sampling introduces heavy aliasing noise and the scores jitter.)
    '-vf', `scale=${width}:${height}:flags=area,format=rgb24`, '-f', 'rawvideo', '-',
  ];
}

/**
 * Scan an entire video; returns cut points and per-frame scores.
 * @param {{input:string, fps:number, ffmpegPath?:string, width?:number, height?:number,
 *          threshold?:number|'auto', minGap?:number, signal?:AbortSignal, onProgress?:Function,
 *          hwaccel?:'cuda'|'d3d11va'|null}} opts
 *   threshold='auto' adapts via p95×3 (recommended; works for real and synthetic footage)
 * @returns {Promise<{cuts:Array<{t:number,score:number}>, stats:Array<{t:number,score:number}>,
 *                    frames:number, threshold:number}>}
 */
export function scanShots(opts) {
  const {
    input,
    fps,
    ffmpegPath = DEFAULT_FFMPEG,
    width = SCAN_W,
    height = SCAN_H,
    threshold = 'auto',
    minGap = 0.35,
    // Long-lag window (seconds). 0.4s is home turf for crossfades/fade-in-outs
    // (0.5–1.5s in film/TV); raising it sees slower transitions, but camera-
    // motion scores grow too — run the synthetic-footage comparison before changing.
    longSec = LONG_SEC,
    start = 0,
    end,
    signal,
    // Hardware decoding (see hwaccel.js): handles **continuous decode** only.
    // null = software decode. The caller owns probing (it can fail); no probing
    // here, not even once.
    hwaccel = null,
    onProgress,
    // Scoring mode: 'abs' = whole-frame mean diff (default, 0–255);
    // 'mc' = motion-compensated fraction of “changed cells” ×255. Measured: mc
    // on SHOT (short videos) 71.0→74.4, on BBC 86.1→89.4 (same judging suite).
    // Default unchanged.
    scoreMode = 'abs',
    mcTau = 15,
    mcRadius = 2,
    // Robustly normalize scores (z = multiples of σ relative to this clip's own noise). When on, thresholds/floors are in σ units.
    normalize = false,
    zWindow = 300,
    /**
     * **Read-only frame tap**: invoked once per decoded frame (the argument is
     * `cur`, a reused HSV buffer).
     *
     * It exists so the model pass does **not have to decode again**
     * (`shadow.js`). Three disciplines:
     *   1. the callback must **only read** — no mutating, no keeping; the next
     *      frame overwrites it;
     *   2. a callback throw **only closes the tap**; the scan still runs to
     *      completion (`tapError` in the result records why);
     *   3. not passing it means `null` — no extra lines, no extra branches (the
     *      default `hsv` path is completely unaffected).
     */
    onFrame = null,
  } = opts;

  // The cut floor follows the scoring mode: abs=12 (historical value),
  // mc=adaptive to the noise floor (see below), z=10 (10× noise). Do not copy
  // abs's magnitude: mc is a fraction scale, and the same “looks about right”
  // number would max recall while collapsing precision. All 11 BBC episodes
  // (copying the pipeline derivation): 40 → 79.8%, 60 → 85.2%, **80 → 88.4%**,
  // abs baseline 85.2%. SHOT 27 segments: 60 → 77.8%, 80 → 77.2% (−0.6, in
  // exchange for BBC +3.2 — a good trade).
  let minCutScore = opts.minCutScore ?? (normalize === 'z' ? 10 : scoreMode === 'mc' ? 80 : MIN_CUT_SCORE);
  // The spike gate default follows the scoring mode: on for mc (2.5× neighborhood), off for abs (worth only +1.2 there, and it would need re-calibration).
  const spikeK = opts.spikeK ?? (scoreMode === 'mc' ? 2.5 : 0);

  if (!(fps > 0)) throw new RangeError(`fps must be > 0, got ${fps}`);
  const n = width * height;
  const frameBytes = n * 3;

  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpegPath,
      frameDecodeArgs({ input, start, end, width, height, hwaccel }),
      { stdio: ['ignore', 'pipe', 'pipe'], signal, windowsHide: true },
    );

    let pending = Buffer.alloc(0);
    let prev = new Float32Array(n * 3);
    let cur = new Float32Array(n * 3);
    let hasPrev = false;
    let frame = 0;
    /** Frame tap. Set to null once the callback throws — no defect of model/feature code may infect the scan. */
    let tap = typeof onFrame === 'function' ? onFrame : null;
    let tapError = null;
    const stats = [];
    // Also collect two nearly free quantities for flash.js to detect “a
    // brightness blink that comes back”:
    //   means[i]  whole-frame V mean (panning/whip motion does not change it)
    //   prints[i] 16×9 V fingerprint (a bit more spatial info than means, to
    //             confirm “the structure did not change”)
    // Measured cost: decoding takes 95–98%; these two take 1–2%.
    const means = [];
    const prints = [];
    // Per-row V sums/peaks: used by letterbox detection (see barFraction). The
    // letterbox rows' means stay low and their peaks stay low too — separable
    // from “this frame happens to be black”.
    const rowV = new Float64Array(height);
    const rowVMax = new Float64Array(height);
    /**
     * Column/row mapping tables for the 16×9 fingerprint + per-cell pixel count.
     *
     * Previously every pixel computed `Math.floor((x * FP_W) / width)` once
     * (2304 divisions/frame), and the `acc`/`cnt` arrays were allocated per
     * frame. Sizes are constant for a given clip — hoist all of it out.
     */
    const fpX = new Int32Array(width);
    for (let x = 0; x < width; x++) fpX[x] = Math.min(FP_W - 1, Math.floor((x * FP_W) / width));
    const fpY = new Int32Array(height);
    for (let y = 0; y < height; y++) fpY[y] = Math.min(FP_H - 1, Math.floor((y * FP_H) / height));
    const fpCnt = new Float64Array(FP_W * FP_H);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) fpCnt[fpY[y] * FP_W + fpX[x]] += 1;
    }
    for (let i = 0; i < fpCnt.length; i++) if (!fpCnt[i]) fpCnt[i] = 1;
    const fpAcc = new Float64Array(FP_W * FP_H);
    // Long lag: adjacent-frame diff cannot see a crossfade (a 1s change spread
    // over 25 frames is only 1.6 points/frame), but viewed 0.4s apart a full
    // transition is still a full-scale diff. The ring buffer costs only
    // lag×9KB, plus one extra scorePair per frame (≈2× scoring cost, 1–2% of
    // total runtime).
    const lag = Math.max(1, Math.round((longSec > 0 ? longSec : LONG_SEC) * fps));
    const ring = Array.from({ length: lag }, () => new Float32Array(n * 3));
    let ringIdx = 0;
    let ringWarm = 0;
    const longStats = [];
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      while (pending.length >= frameBytes) {
        const slice = pending.subarray(0, frameBytes);
        pending = pending.subarray(frameBytes);
        frameToHsv(slice, cur);
        if (tap !== null) {
          try { tap(cur, frame); } catch (e) { tap = null; tapError = String(e?.message ?? e).slice(0, 200); }
        }
        const t = start + frame / fps;
        if (hasPrev) {
          // mc mode returns a 0–1 fraction; ×255 keeps downstream (adaptive threshold/fine scan/guards) working in the 0–255 scale
          stats.push({ t, score: scoreMode === 'mc'
            ? mcRatioScore(prev, cur, width, height, { tau: mcTau, radius: mcRadius }) * 255
            : scorePair(prev, cur) });
        }
        // Long lag: ring[ringIdx] holds the frame from lag frames ago
        if (ringWarm >= lag) {
          longStats.push({ t, score: scorePair(ring[ringIdx], cur) });
        } else {
          ringWarm += 1;
        }
        ring[ringIdx].set(cur);
        ringIdx = (ringIdx + 1) % lag;
        {
          let sum = 0;
          const acc = fpAcc;
          acc.fill(0);
          for (let y = 0; y < height; y++) {
            const byBase = fpY[y] * FP_W;
            let rowSum = 0;
            let rowMax = 0;
            const i0 = y * width * 3;
            for (let x = 0; x < width; x++) {
              const i = i0 + x * 3;
              const v = Math.max(slice[i], slice[i + 1], slice[i + 2]);
              sum += v;
              rowSum += v;
              if (v > rowMax) rowMax = v;
              acc[byBase + fpX[x]] += v;
            }
            rowV[y] += rowSum / width;
            if (rowMax > rowVMax[y]) rowVMax[y] = rowMax;
          }
          const fp = new Uint8Array(FP_W * FP_H);
          // Per-cell pixel count is constant (previously recounted per frame with a Uint16Array)
          for (let i = 0; i < FP_W * FP_H; i++) fp[i] = Math.round(acc[i] / fpCnt[i]);
          means.push(sum / n);
          prints.push(fp);
        }
        // Swap buffers to avoid per-frame allocation
        const tmp = prev;
        prev = cur;
        cur = tmp;
        hasPrev = true;
        frame += 1;
      }
      onProgress?.({ frames: frame, lastScore: stats.length ? stats[stats.length - 1].score : 0 });
    });

    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => reject(new Error(
      `ffmpeg spawn failed: ${err.message} (${describeMediaSearch('ffmpeg')})`,
    )));
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`ffmpeg exited ${code}: ${stderr.trim().split('\n').slice(-3).join(' | ')}`));
        return;
      }
      const span = end !== undefined ? end - start : frame / fps;
      // ---- Normalization: convert “absolute diff” into “diff at equal
      // brightness”, then remove the letterbox's share of the denominator. Must
      // happen before deciding — otherwise dark/letterboxed footage is
      // systematically missed by the constant floor of 12.
      const bar = barFraction({ rowV, rowVMax, frames: frame });
      const normMeans = bar > 0 ? means.map((m) => m / (1 - bar)) : means;
      const normStats = normalizeScores(stats, means, { barFrac: bar });
      const normLong = normalizeScores(longStats, means, { barFrac: bar, offset: lag });
      // **The floor follows this clip's noise floor**: the same 80 is “high
      // enough” on quiet footage but “too low” on grainy/dark/constantly-moving
      // footage (measured: the BBC “Caves” episode has p75=19.7; at 80 precision
      // was only 62%). Linear mapping on p75 (measured calibration points on the
      // mc scale: p75≈2.5 → 80; p75≈6.6 → 140), clamped to [80,150]. Applies to
      // mc only; if the caller passed minCutScore explicitly, respect that.
      if (opts.minCutScore == null && scoreMode === 'mc' && normalize !== 'z') {
        const p75 = quantile(normStats.map((st) => st.score), 0.75);
        minCutScore = Math.min(150, Math.max(80, Math.round(80 + 14.6 * (p75 - 2.5))));
      }
      // Robust normalization: switch to “multiples of σ above this clip's own noise” (thresholds/floors become σ units)
      if (normalize === 'z') {
        const z = zScores(normStats.map((st) => st.score), zWindow);
        for (let i = 0; i < normStats.length; i++) normStats[i].score = z[i];
      }
      const decided = decideCuts(normStats, { threshold, minGap, duration: span, floor: minCutScore, spikeK });
      // ---- Gradual transitions (crossfade/fade-in-out): appended to the cut list, only where there are no cuts yet
      const gradual = detectGradual(normLong, normStats, {
        threshold: decided.threshold,
        lagSec: lag / Math.max(1, fps),
        cuts: decided.cuts.map((c) => c.t),
      });
      const merged = gradual.length
        ? [...decided.cuts, ...gradual].sort((a, b) => a.t - b.t)
        : decided.cuts;

      resolve({
        cuts: merged,
        stats: normStats,
        longStats: normLong,
        frames: frame,
        threshold: decided.threshold,
        degraded: decided.degraded,
        summary: scanSummary(normStats.map((s) => s.score)),
        scoring: { mode: scoreMode, normalized: normalize === 'z', minCutScore },
        // Per-frame brightness means and 16×9 fingerprints (for flash.js /
        // transition classification). Old callers that ignore them are unaffected.
        means: normMeans,
        prints,
        // Letterbox fraction (0 = none detected). The manifest can use this to state “this is a 2.39:1 letterboxed video”
        bars: bar,
        // Why the frame tap was closed (callback threw). Normally null; callers use this to decide whether to decode again themselves.
        tapError,
      });
    });
  });
}

const MIN_REFINE_SCORE = 25;
// Whole-window mean above this → “almost every frame changes hugely”
// (cut-every-frame). Measured: true cut-every-frame 44.5; concept PV fast-cut
// windows 12–18, so 30 separates the two.
const PER_FRAME_MEAN = 30;
/**
 * Per-window re-judging: **compute frame differences first, then let each
 * window decide how fine a gap to count cuts with.**
 *
 * The earlier version used `findBursts` to find bursts and then fine-judge —
 * with a fatal flaw: when the whole video is fast, “equally fast everywhere”
 * means no bursts, so the entire clip got flattened by the 0.35s gap (measured:
 * 3 seconds of 18 shots counted only 4 cuts).
 *
 * Switched to per-2s-window judgment; the question becomes “**can this window's
 * cuts be seen at a coarse gap?**” — local and absolute, independent of the
 * clip-wide average. Three adoption conditions:
 *   1) fine judging (one-frame gap) really finds more cuts
 *   2) not judged motion (continuous motion changes every frame, but slightly)
 *   3) mean score of these cuts ≥ 25 (a real cut swaps the picture at once;
 *      motion nudges it a little per frame)
 *
 * Fine judging needs no re-reading: both suites run on the same per-frame
 * scores.
 *
 * @returns {{cuts:Array, refined:Array<{from:number,to:number,coarse:number,fine:number}>}}
 */
export function refineCutsByWindow({
  stats, fps, coarseCuts, winStart = 0, winDur, winSec = 2, minScore = MIN_REFINE_SCORE,
  coarseThreshold = 0,
}) {
  // Choose the gap by content:
  //   - ordinary flash cuts: a gap slightly above one frame (1.02/fps), so
  //     adjacent frames of the same shot are not counted as two cuts;
  //   - **cut every frame**: whole-window mean very high (measured 44; ordinary
  //     flash only 12–18) — only then shrink the gap below one frame, else 23
  //     cuts come out as 9.
  // A fixed small gap would inflate ordinary anime fast shots to 19 cuts/second
  // (measured concept PV 48 → 164), so windows must be routed by content.
  const out = [];
  const refined = [];
  let open = null;
  let finalGap = Math.max(1.02 / Math.max(1, fps), 0.04);   // gap for the final merge (shrinks when cut-every-frame)

  // Slice windows by index: stats is evenly spaced, so slice() beats per-window
  // full filters by orders of magnitude (a 60-minute video: 90k frames, 1800
  // windows; the old full scan per window = 160 million comparisons)
  const perWin = Math.max(4, Math.round(winSec * Math.max(1, fps)));
  for (let i0 = 0; i0 < stats.length; i0 += perWin) {
    const windowStats = stats.slice(i0, i0 + perWin);
    const from = windowStats[0].t;
    const to = windowStats[windowStats.length - 1].t + 1 / Math.max(1, fps);
    const coarse = coarseCuts.filter((c) => c.t >= from && c.t < to);
    if (windowStats.length < 4) { out.push(...coarse); continue; }

    // Both gates use **raw scores** (same scale as 0.5.4): brightness
    // normalization exists to “let dark scenes pass the line more easily” and
    // must not also raise the “is this whole window changing every frame” test —
    // that would over-adopt fine scan on dark-base footage.
    const rawOf = (x) => (x.raw ?? x.score);
    const meanScoreAll = windowStats.reduce((a, s) => a + rawOf(s), 0) / windowStats.length;
    const perFrame = meanScoreAll >= PER_FRAME_MEAN;            // the whole window changes hugely almost every frame
    const gap = perFrame
      ? Math.max(0.9 / Math.max(1, fps), 0.03)              // below one frame: catches even cut-every-frame
      : Math.max(1.02 / Math.max(1, fps), 0.04);            // slightly above one frame: don't double-count adjacent frames of one shot
    if (perFrame) finalGap = Math.min(finalGap, gap);
    const fineRaw = decideCuts(windowStats, { threshold: 'auto-low', minGap: gap, duration: to - from });
    // The fine-scan threshold is “this window's low quantile” and can be as low
    // as 4 — which would take a 4-point ghost for a cut (measured on the concept
    // PV: cuts like 57.3s/57.4s scoring 4 where the picture never changed). The
    // cut itself must pass the global floor, else it is rejected. Fine-scan cuts
    // must also **reach 3/4 of the coarse threshold**: judged purely on “this
    // window's low quantile”, 2–4-point jitter gets admitted too — measured on
    // the concept PV, four “cuts” at 23.9/24.0/35.9/55.0 barely changed the
    // picture (a redraw inside the same shot).
    const fineFloor = Math.max(MIN_CUT_SCORE, coarseThreshold * 0.75);
    const fine = { ...fineRaw, cuts: fineRaw.cuts.filter((c) => (c.raw ?? c.score ?? 0) >= fineFloor) };
    const mean = fine.cuts.reduce((a, c) => a + rawOf(c), 0) / Math.max(1, fine.cuts.length);
    // The adoption bar **stays an absolute threshold** (minScore=25), not
    // “relative to this window's baseline”. Tried the relative test (`max(6,
    // 3×in-window median score)`): it saves a few cuts in dark/low-contrast fast
    // cutting, at the cost of **frame-by-frame animation (on twos/threes)
    // collapsing across the board** — on the concept PV fine scan went from 44
    // cuts to 122; sampling 8 of the new points frame-to-frame, 6 were a
    // different drawing inside the same shot (the coin spinning in hand, a white
    // silhouette posing), not cuts. Adjacent-frame diffs cannot separate “full-
    // frame scene change” from “local redraw”; tuning the bar just wobbles both
    // ways. Relaxing it will require **spatial evidence** first (how many
    // cells/pixels changed) — a job for the next version.
    const need = minScore;
    // **The frame-by-frame animation pitfall** (measured on the concept PV):
    // animation often shoots “on twos/threes”, changing the picture every 2–3
    // frames, so the frame diff shows a sizable peak every couple of frames.
    // The window is not “every frame changes hugely” (meanScoreAll is only 5–8),
    // and a relative threshold would count that whole peak run as cut points —
    // 20 cuts in 8 seconds, while those frames are really the coin in the
    // character's hand moving (sampled and checked). So non-perFrame windows
    // require fine-scan cuts to be **at least 3.5 frames apart**: live-action
    // editing never cuts every 2 frames.
    const gaps = fine.cuts.slice(1).map((c, i) => c.t - fine.cuts[i].t).sort((a, b) => a - b);
    const medianGap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : null;
    const minShot = Math.max(0.13, 3.5 / Math.max(1, fps));
    const tooTight = !perFrame && medianGap !== null && medianGap < minShot;
    const adopt = fine.cuts.length > coarse.length
      && fine.degraded !== 'motion'
      && !tooTight
      && mean >= need;

    if (adopt) {
      out.push(...fine.cuts);
      const n = out.length;
      if (open && Math.abs(open.to - from) < 1e-6) { open.to = to; open.fine = n; }
      else {
        if (open) refined.push({ from: open.from, to: open.to, coarse: open.coarse, fine: open.count });
        open = { from, to, coarse: coarse.length, count: 0, fine: 0 };
      }
      open.count += fine.cuts.length;
    } else {
      out.push(...coarse);
      if (open) { refined.push({ from: open.from, to: open.to, coarse: open.coarse, fine: open.count }); open = null; }
    }
  }
  if (open) refined.push({ from: open.from, to: open.to, coarse: open.coarse, fine: open.count });

  return {
    // Merge once more at the end: cuts across a window boundary can sit very
    // close. The gap is “the minimum any window used”, otherwise cut-every-frame
    // results get merged back here (measured 21 → 9).
    cuts: suppressClose(out.sort((a, b) => a.t - b.t), finalGap),
    refined: refined.map((r) => ({
      from: +r.from.toFixed(2), to: +r.to.toFixed(2), coarse: r.coarse, fine: r.fine,
    })),
  };
}

/**
 * Gradual transitions (crossfade / fade-in-out / wipe) — the class adjacent-
 * frame diffs **structurally** cannot see.
 *
 * Why `stats` alone never catches them: a 1s crossfade spreads one full scene
 * change across 25 frames, ~1.6 points per frame, while the median score of
 * within-shot motion is already 2.3 — a ratio of 1.3×, inseparable by any
 * threshold (measured: three 1s crossfades, adjacent-frame test 0/3; lowering
 * `spikeCuts` to k=2 recovered only 1).
 *
 * The long lag (`score(i, i-lag)` computed alongside in `scanShots`,
 * lag≈0.4s) separates them: across a transition it is full-scale, and however
 * fast the within-shot motion, its 0.4s diff is far smaller than a scene
 * change.
 *
 * Four AND conditions (the first three exclude “camera motion”, the main
 * artifact):
 *  1. long ≥ threshold (the same threshold as the frame test — no special
 *     treatment)
 *  2. long ≥ RATIO × the frame diff at the same moment — change “accumulates”
 *     rather than “changes constantly”
 *  3. the 0.25s before and after must both be **quiet**: a transition is “a
 *     passage between two stable states”, while whip pans/steady motion are
 *     just as noisy around it — this is the key discriminator; tests 1–2 alone
 *     get fooled by whip pans
 *  4. no already-decided cut within `dedupe` seconds nearby (hard cuts were
 *     already reported; no duplicates)
 *
 * @param {Array<{t:number, score:number}>} longStats long-lag series
 * @param {Array<{t:number, score:number}>} frameStats adjacent-frame diff series (used for both “quiet” and “accumulation”)
 * @param {{threshold?:number, lagSec?:number, ratio?:number, quiet?:number, margin?:number,
 *          dedupe?:number, cuts?:number[]}} opts
 * @returns {Array<{t:number, score:number, kind:'gradual', width:number}>}
 */
export function detectGradual(longStats, frameStats, {
  threshold = 12, lagSec = LONG_SEC, ratio = 2, quiet, margin = 0.25, dedupe = 0.6, cuts = [],
} = {}) {
  if (!Array.isArray(longStats) || longStats.length < 4) return [];
  if (!Array.isArray(frameStats) || frameStats.length === 0) return [];
  // The long-lag curve's **baseline varies by content**: after dark-scene
  // normalization it is amplified 3×, and its own jitter can reach 12. So the
  // threshold is the stricter of “absolute threshold” and “1.5× this clip's
  // long-lag median” (same idea as spikeCuts).
  const baseLong = quantile(longStats.map((s) => s.score), 0.5);
  const longThr = Math.max(8, threshold, baseLong * 1.5);
  const quietMax = quiet ?? Math.max(3, threshold * 0.55);
  const step = longStats.length > 1 ? longStats[1].t - longStats[0].t : 0.04;
  const at = (t) => {
    const i = Math.round((t - frameStats[0].t) / step);
    return i >= 0 && i < frameStats.length ? frameStats[i].score : null;
  };
  const med = (from, to) => {
    const vals = [];
    for (let t = from; t <= to + 1e-9; t += step) {
      const v = at(t);
      if (Number.isFinite(v)) vals.push(v);
    }
    if (vals.length === 0) return null;
    vals.sort((a, b) => a - b);
    return vals[Math.floor(vals.length / 2)];
  };

  const out = [];
  let run = null;
  const flush = () => {
    if (!run) return;
    const { from, to, peak, peakT } = run;
    run = null;
    const width = to - from + step;
    // ① At least two frames wide. A single-frame spike is “one frame jitters”,
    //    not a transition — without this rule, steady motion produced 5 false
    //    transitions (each 0.04s wide).
    if (width < step * 1.5) return;
    if (width > Math.max(2.5, lagSec * 4)) return;        // too wide: sustained motion, not one transition
    const before = med(from - margin - step, from - step);
    const after = med(to + step, to + margin + step);
    const here = med(from, to);
    if (before === null || after === null || here === null) return;
    // ② Both sides must be quiet (±0.25s). This is the main test separating
    //    “transition” from “whip pan/steady motion”: motion is just as noisy
    //    during and around the transition, while a transition is “a passage
    //    between two stable states”.
    if (before > quietMax || after > quietMax) return;
    // ③ The adjacent-frame diff during the transition must be **low**
    //    (< 0.45×threshold). Crossfades score 3–5; camera motion 9–15. Judging
    //    only “long-lag is large” gets fooled by motion: a 0.4s displacement is
    //    large in both cases.
    if (here > Math.max(3, threshold * 0.45)) return;
    // ④ The long-lag score must clearly exceed the local frame diff — the change is “accumulated”
    if (peak < ratio * Math.max(1.5, here)) return;
    // A short transition (width ≈ lag) has its run center half a lag later than
    // the true transition center; same for long ones (run ≈ [a, a+d+lag] →
    // center = a+d/2 + lag/2; always subtract half a lag to get back).
    const center = (from + to) / 2 - lagSec / 2;
    const wide = width > lagSec * 1.6;                    // wide = gradual; narrow = a low-scoring hard cut
    out.push({
      t: +center.toFixed(3), score: +peak.toFixed(1),
      kind: wide ? 'gradual' : 'cut', width: +width.toFixed(2),
    });
  };
  for (const s of longStats) {
    if (s.score >= longThr) {
      if (run && s.t - run.to <= step * 1.5) {
        run.to = s.t;
        if (s.score > run.peak) { run.peak = s.score; run.peakT = s.t; }
      } else {
        flush();
        run = { from: s.t, to: s.t, peak: s.score, peakT: s.t };
      }
    } else if (run) {
      flush();
    }
  }
  flush();
  if (out.length === 0) return [];
  // Drop ones overlapping already-reported cuts (a hard cut is also a
  // “transition” on the long-lag curve); dedupe among themselves at 0.4s too
  // (when noise splits one transition in two, keep only the strongest)
  const kept = out.filter((g) => !cuts.some((c) => Math.abs(c - g.t) <= dedupe));
  const out2 = [];
  for (const g of kept.sort((a, b) => a.t - b.t)) {
    const last = out2[out2.length - 1];
    if (last && g.t - last.t < 0.4) {
      if (g.score > last.score) out2[out2.length - 1] = g;
    } else out2.push(g);
  }
  return out2;
}


/**
 * Find **black runs** (intro black screen, transition black, the black before
 * end credits).
 *
 * Why needed: a black run scores almost 0 (everything around is black, no
 * “change”), so it never becomes a cut point. It then shares one cell with the
 * following logo/feature — that segment's representative frame is its midpoint,
 * which lands right in the black: the whole cell becomes a pure black image and
 * the intro's content is lost.
 *
 * Measured on the concept PV: brightness is only 1 for the first 5 seconds
 * (all black); the first cut point comes at 5.71s (logo appears), and the
 * midpoint of the 0–37.6s cell, 18.8s, has brightness 0 — the whole cell is
 * black.
 *
 * @param {number[]} means per-frame brightness means (0–255)
 * @param {{threshold?:number, minFrames?:number, fps?:number}} opts
 *   threshold: below this counts as black (default 12)
 *   minFrames: must last at least this many frames to count as a black run
 *   (default 0.4s), so dark-scene shots are not misjudged
 * @returns {Array<{from:number, to:number}>} black runs (seconds)
 */
export function detectDarkRuns(means, { threshold = 12, minFrames = 10, fps = 25 } = {}) {
  if (!Array.isArray(means) || means.length === 0) return [];
  const runs = [];
  let start = -1;
  for (let i = 0; i <= means.length; i++) {
    const dark = i < means.length && means[i] < threshold;
    if (dark && start < 0) start = i;
    if (!dark && start >= 0) {
      if (i - start >= minFrames) runs.push({ from: start / fps, to: i / fps });
      start = -1;
    }
  }
  return runs;
}
