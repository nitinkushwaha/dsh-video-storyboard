/**
 * features.js — compresses one 64×36 HSV frame into 14 dimensions.
 *
 * ## Why not CNN / CLIP
 *
 * The deployment target is **in-process, zero dependencies, real-time 12fps**. Any vision
 * backbone is out (weight size + deps + latency). And scene splitting needs "change", not
 * "semantics":
 *
 *   In a 64×36 downsampled frame, what distinguishes "did the middle change or the edges" is
 *   exactly a block-level change field (6×4) — precisely what the current 20 hand-tuned
 *   `cutBg*` / `cutIsolated*` / `cutFuture*` thresholds describe: **the same information,
 *   moved from thresholds into features**.
 *
 * This is not a fallback — it reuses computation already being spent: to compute one scalar
 * score, `scan.js` has already converted the whole frame to HSV. Block stats and histograms
 * are a second read of that same buffer; marginal cost is near zero.
 *
 * ## Where the 14 dimensions come from
 *
 *   #   Name        Source                       Why kept
 *   1   s_adj       Adjacent-frame diff          The only criterion in use today; must stay as the "baseline signal"
 *   2   s_long      Long-lag diff (0.4s)         Dissolves are invisible between adjacent frames; must be viewed at a distance
 *   3   s_mc        Motion-compensated diff      Suppression signal for fast pans (0 when disabled)
 *   4   v_mean      Brightness mean              Context for dark/black scenes
 *   5   fp_dist     Block fingerprint distance   "Did structure change", kept separate from "did color change"
 *   6   blk_mean    Block-change mean            More stable than the whole-frame mean (noise spread over 24 blocks)
 *   7   blk_std     Block-change std dev         The dividing line between **local swap vs global flash**
 *   8   blk_max     Block-change max             Small-area hard cuts (picture-in-picture, title cards)
 *   9   blk_frac    Fraction of changed blocks   "How many cells changed"
 *   10  hist_h      Hue histogram distance       Same brightness, different colors (where scdet dies)
 *   11  hist_sv     Saturation+brightness dist.  Same hue, different lightness
 *   12  bar         Black-bar fraction           Letterbox distorts the whole-frame mean
 *   13  dt          Frame interval               **Required input for CfC**; behavior must track sampling-rate changes on its own
 *   14  age         Time since last discharge    Refractory period held in state, not an external markMinGap constant
 *
 * The first 12 dimensions are all "picture"; the last 2 are "time". This boundary must hold:
 * time quantities must not leak into picture stats, otherwise the model learns "sampling
 * rate" instead of "content".
 *
 * ## Order is the contract
 *
 * The `FEATURES` array order is the order in the binary weight file, and also the order of
 * normalization parameters. **Reordering invalidates all old weights**. New features may only
 * be appended, with `featureVersion` bumped in the json.
 */

/** Grid for block-level change. 6×4 on 64×36 gives roughly 10×9 pixels per block — finer grids drown in encoder noise. */
export const BLK_W = 6;
export const BLK_H = 4;

/**
 * Feature names. **Order is the contract: append-only, never reorder.**
 *
 * ⚠️ A v4 was once tried: appending 24 **absolute** block-brightness values at the end (a
 * 6×4 brightness thumbnail) to add the static "what is in the frame right now" layer.
 * **Measured gain for this task: zero** — logistic regression 85.9 → 85.8, CfC 96.4 → 96.1
 * (both 5-fold; within noise). The reason is simple: cut detection is a "change" task, and
 * static composition carries no information for it. If some future task is "pick frames with
 * content" (subtitles/UI/posters), those 24 dims are the right tool; recover them from the
 * v4 commit in `git log` at that point (`out[i+14] = curBlk[i]`).
 */
export const FEATURES = Object.freeze([
  's_adj', 's_long', 's_mc', 'v_mean', 'fp_dist',
  'blk_mean', 'blk_std', 'blk_max', 'blk_frac',
  'hist_h', 'hist_sv',
  'bar', 'dt', 'age',
]);

export const DIM = FEATURES.length;

/**
 * Feature table version. Bump on order/semantics changes; weight loading rejects mismatches.
 *
 * v2: `s_mc` changed from constant 0 to a real motion-compensation score (in v1 samples it
 *     was one constant column, effectively a missing dimension).
 * v3: **`s_adj` / `s_long` started being actually written** (both columns were constant 0 in
 *     v1/v2 samples; see the note inside `push()`). v1/v2 `.feat` caches must be re-extracted,
 *     and v2 weights can no longer load.
 * v4: **fixes the `s_long` ring-buffer warm-up bug** (see the "read before write" note inside
 *     `push()`). In v3 samples, at every segment start the frames `lag .. 2*lag-2`
 *     (frames 10–18 at 25fps) compared `s_long` against an **all-zero buffer**: magnitude
 *     ~50 versus 5–20 for normal `s_adj` — the model got a burst of "fake huge changes" at
 *     every segment start. **Semantics changed, so all v3 caches and weights are invalid**.
 *
 * Tried once before v4 and reverted: 24 absolute block-brightness dims (measured zero gain
 * for cut detection; see the comment above `FEATURES`).
 */
export const FEATURE_VERSION = 4;

/** Hue histogram bin count. 12 bins (every 30°) separate "color-family changes"; more fill with encoder noise. */
export const HUE_BINS = 12;
/** Saturation / brightness: 4 bins each. */
export const SV_BINS = 4;

/** Black-bar threshold: a row counts as black when its mean V is below this. Same origin as scan.js's `BAR_MEAN`. */
export const BAR_MEAN = 16;

/** Initial `age` (seconds). A large "discharged long ago" number so the first frame is not suppressed by the refractory period. */
const AGE_INIT = 10;

/**
 * @param {{w?:number, h?:number, fps?:number, longSec?:number, scorePair?:Function}} o
 *   `scorePair` is passed in to guarantee **exactly the same metric as scan.js** — duplicate
 *   implementations are guaranteed to drift.
 */
export function createFeatures({
  w = 64, h = 36, fps = 12, longSec = 0.4, scorePair = null,
  mcScore = null, mcOpts = null,
} = {}) {
  if (!(w > 0 && h > 0)) throw new RangeError('w/h must be positive');
  const n = w * h;
  const blkCells = BLK_W * BLK_H;
  const hueBins = HUE_BINS;
  const svBins = SV_BINS * 2;

  /**
   * ---- Tables computed once at construction ------------------------------------------------
   *
   * These three mappings used to be computed **per pixel** (`Math.floor((x * BLK_W) / w)` etc.):
   * 2304 pixels × every frame = thousands of divisions and roundings per frame. Size is constant for one clip,
   * so there is no reason to recompute per frame. The three tables match the original formulas bit for bit (same formula, same Math.floor).
   */
  const byOf = new Int32Array(h);
  for (let y = 0; y < h; y += 1) byOf[y] = Math.min(BLK_H - 1, Math.floor((y * BLK_H) / h));
  const bxOf = new Int32Array(w);
  for (let x = 0; x < w; x += 1) bxOf[x] = Math.min(BLK_W - 1, Math.floor((x * BLK_W) / w));
  /** Pixel count per block. The original counted it with `+= 1` in a hot loop; it only depends on the size. */
  const blkCnt = new Float64Array(blkCells);
  for (let y = 0; y < h; y += 1) {
    const base = byOf[y] * BLK_W;
    for (let x = 0; x < w; x += 1) blkCnt[base + bxOf[x]] += 1;
  }
  /**
   * Right boundary of each block column (3× pixel coords within a row).
   *
   * It lets one row be read as a "continuous per-block run": the cursor `i` just advances, with no more per-pixel
   * `bi = by * BLK_W + bx` and no `(y*w+x)*3`.
   */
  const xStop3 = new Int32Array(BLK_W);
  let xCursor = 0;
  for (let bx = 0; bx < BLK_W; bx += 1) {
    for (let x = 0; x < w; x += 1) if (bxOf[x] === bx) xCursor = x + 1;
    // Empty blocks (possible when BLK_W > w) reuse the previous block's right edge, keeping the cursor monotonic
    xStop3[bx] = xCursor * 3;
  }
  /** `bins / 255` folded into one multiplication; `| 0` replaces `Math.floor` (hh/ss/vv are all non-negative). */
  const KH = hueBins / 255;
  const KS = SV_BINS / 255;
  const hLast = hueBins - 1;
  const svLast = SV_BINS - 1;
  const edge = Math.max(1, Math.round(h * 0.08));

  const prev = new Float32Array(n * 3);
  let hasPrev = false;

  const lag = Math.max(1, Math.round(longSec * fps));
  const ring = Array.from({ length: lag }, () => new Float32Array(n * 3));
  let ringIdx = 0;
  let ringWarm = 0;

  const prevHue = new Float32Array(hueBins);
  const prevSv = new Float32Array(svBins);
  const curHue = new Float32Array(hueBins);
  const curSv = new Float32Array(svBins);

  const prevBlk = new Float32Array(blkCells);
  const curBlk = new Float32Array(blkCells);
  /** Block diffs. Used to be `new Float32Array(blkCells)` every frame — 25 small allocations per second. */
  const diffs = new Float64Array(blkCells);

  const out = new Float32Array(DIM);
  let lastT = null;
  let lastDischarge = null;

  /**
   * HSV → histograms + block brightness. One pass, two outputs.
   *
   * Structure: `row → block column → the pixels that block covers in this row`. Three benefits:
   *   1. Block index `bi` is a loop variable, not computed per pixel;
   *   2. The pixel index is just a cursor advancing by 3 (`i`);
   *   3. One `rowSum` per row; black-bar detection no longer needs a `rowV[h]` array.
   * Traversal order matches "per-pixel row-major" exactly, so accumulation order is unchanged and results are bit-identical.
   */
  function analyze(buf) {
    curHue.fill(0);
    curSv.fill(0);
    curBlk.fill(0);
    let vSum = 0;
    let darkRows = 0;
    let i = 0;
    for (let y = 0; y < h; y += 1) {
      const rowBase = y * w * 3;
      const byBase = byOf[y] * BLK_W;
      let rowSum = 0;
      for (let bx = 0; bx < BLK_W; bx += 1) {
        const stop = rowBase + xStop3[bx];
        let acc = 0;
        while (i < stop) {
          const hh = buf[i];
          const ss = buf[i + 1];
          const vv = buf[i + 2];
          i += 3;
          acc += vv;

          let hb = (hh * KH) | 0;
          if (hb > hLast) hb = hLast;
          curHue[hb] += 1;
          let sb = (ss * KS) | 0;
          if (sb > svLast) sb = svLast;
          curSv[sb] += 1;
          let vb = (vv * KS) | 0;
          if (vb > svLast) vb = svLast;
          curSv[SV_BINS + vb] += 1;
        }
        curBlk[byBase + bx] += acc;
        rowSum += acc;
      }
      vSum += rowSum;
      // Black bars: count only the top/bottom edge rows. Black in the middle doesn't count (stage plays, night scenes would false-positive).
      if (y < edge || y >= h - edge) {
        if (rowSum / w < BAR_MEAN) darkRows += 1;
      }
    }

    for (let k = 0; k < blkCells; k += 1) curBlk[k] /= (blkCnt[k] || 1);
    for (let k = 0; k < hueBins; k += 1) curHue[k] /= n;
    for (let k = 0; k < svBins; k += 1) curSv[k] /= n;

    return { vMean: vSum / n, bar: darkRows / (edge * 2) };
  }

  /** L1 distance between two histograms, normalized to 0..1. */
  function histDist(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i += 1) s += Math.abs(a[i] - b[i]);
    return s / 2;   // two normalized distributions: half the L1 is the "total change fraction"
  }

  return {
    dim: DIM,
    names: FEATURES,

    /**
     * Feed one frame. `hsv` must be HSV of length w*h*3 (H/S/V each 0..255).
     *
     * @returns {Float32Array} The same buffer, reused — **callers must use it immediately or copy**
     */
    push(hsv, t) {
      if (!hsv || hsv.length !== n * 3) throw new RangeError(`frame length should be ${n * 3}, got ${hsv?.length}`);
      const { vMean, bar } = analyze(hsv);

      let sAdj = 0;
      let sLong = 0;
      let fpDist = 0;
      let blkMean = 0;
      let blkStd = 0;
      let blkMax = 0;
      let blkFrac = 0;
      let histH = 0;
      let histSv = 0;

      if (hasPrev) {
        // Adjacent frames: delegated to the caller-supplied scorePair (same metric as scan.js)
        sAdj = scorePair ? scorePair(prev, hsv) : fallbackPair(prev, hsv);

      /**
       * Ring buffer: **written unconditionally**, read before write.
       *
       * ## A real bug was fixed here (v4, 2026-11-22)
       *
       * The original code was
       *   `if (warm) ring[idx].set(); else warm += 1; if (warm >= lag) ring[idx].set();`
       * During warm-up **not a single frame was written**, but reading started as soon as `ringWarm` filled — so for frames
       * `lag .. 2*lag-2`, `s_long` was computed against an **all-zero buffer**:
       * magnitude ≈ `(mean_S + mean_V)/3 ≈ 50`, while normal `s_adj` is only 5–20.
       * In other words, the first 0.4s of every segment fed the model a burst of "fake huge changes".
       *
       * The same logic in `scan.js` always wrote unconditionally, so **it never had this problem** (its `longStats` is correct).
       *
       * ## Why "read before write" reads exactly the frame lag steps back
       *
       * When processing frame f, `ringIdx === f % lag`, and `ring[f % lag]` was last written at frame `f-lag`
       * (`(f-lag) % lag === f % lag`). So read-then-write yields exactly `hsv_{f-lag}`.
       */
      if (ringWarm >= lag) {
        const old = ring[ringIdx];
        sLong = scorePair ? scorePair(old, hsv) : fallbackPair(old, hsv);
      }

        // Block level: compute each block's V diff first, then the four statistics.
        // The two-pass scan (mean first, then variance) is from the original implementation; here only
        // the per-frame `new Float32Array` is replaced by a reused buffer, and `** 2` becomes `z * z`.
        let sum = 0;
        for (let i = 0; i < blkCells; i += 1) {
          const d = Math.abs(curBlk[i] - prevBlk[i]);
          diffs[i] = d;
          sum += d;
          if (d > blkMax) blkMax = d;
        }
        blkMean = sum / blkCells;
        let varSum = 0;
        let changed = 0;
        for (let i = 0; i < blkCells; i += 1) {
          const d = diffs[i];
          const z = d - blkMean;
          varSum += z * z;
          if (d > 12) changed += 1;                  // 12 = the floor for "a block clearly changed"
        }
        blkStd = Math.sqrt(varSum / blkCells);
        blkFrac = changed / blkCells;

        /**
         * Fingerprint distance `fp_dist` and `blk_mean` **are the same number**: both are
         * `Σ|curBlk[i] - prevBlk[i]| / 24`; it was just being computed twice.
         *
         * (So of the 14 dims only 13 are actually distinct; this does not affect trained weights —
         * a duplicated column is just "the same information at two positions" to the network; removing it would break the contract.)
         * Reuse it directly here and skip a third pass of 24 absolute values.
         */
        fpDist = blkMean;

        histH = histDist(curHue, prevHue);
        histSv = histDist(curSv, prevSv);
      }

      const dt = lastT === null ? 1 / fps : clamp(t - lastT, 1 / (fps * 4), 1.0);
      /**
       * `age` must **grow over time**, even when nothing has ever discharged.
       *
       * It used to be `lastDischarge === null ? AGE_INIT : t - lastDischarge`, so with no discharge ever
       * it was constant 10 — the model saw a constant, i.e. "this dimension carries no information". Frame 1 and frame 10000
       * had the same age, so the network could not learn things like "openings rarely have cut points".
       *
       * Now = initial value + t: monotonically increasing and already large at the start (does not suppress the first cut point).
       */
      const age = lastDischarge === null ? AGE_INIT + t : t - lastDischarge;

      /**
       * `s_mc`: motion-compensation score. **This dimension was added after the probe runs.**
       *
       * The probe (`bench/eval/probe/`) conclusion is blunt: without motion compensation in the 14 dims,
       * BBC oracle F1 was only 83.3% (baseline mc 90.1%) and SHOT only 64.4% (baseline 69.1%) —
       * even with the true cut count revealed, Top-K could not beat existing algorithms. What is missing is exactly this dim:
       * the `mc` mode separates camera motion from real cut points by "finding, near the next frame, the best-matching spot for each cell", scoring 90.1.
       *
       * It costs 3–5× more than `s_adj` (25 neighborhood comparisons per block), so it is off by default:
       * enable it only for evaluation/training. If the whole pipeline moves to CfC in production, this dim becomes essential.
       */
      /**
       * ⚠️ **The first two dims were once dead (fixed 2026-11-20)**.
       *
       * `sAdj` / `sLong` were only ever computed into locals and **never written to `out`** — so `FEATURES[0]`,
       * `FEATURES[1]` were constant 0, and only 12 of the 14 dims actually lived.
       *
       * Why it went unnoticed: unit tests only covered "the first frame" and "two identical frames"; in both cases s_adj
       * should legitimately be 0, so asserting 0 passed. Downstream it was harder to spot — a constant column is just "no information" for BCE,
       * and cut-point F1 could still reach 90 (thanks to `blk_*` / `hist_*`). What it really killed was the `q` head:
       * its teacher is `acc += s_adj`; accumulating a column of 0s gives an all-zero target,
       * so the model was trained to "always output 0", showing up as "membrane potential never learns".
       *
       * Order is the contract, so **this cannot be fixed by moving positions**; adding the assignments + bumping `FEATURE_VERSION` is the only correct fix.
       */
      out[0] = sAdj;
      out[1] = sLong;
      out[2] = (hasPrev && mcScore) ? mcScore(prev, hsv, w, h, mcOpts ?? {}) * 255 : 0;
      out[3] = vMean;
      out[4] = fpDist;
      out[5] = blkMean;
      out[6] = blkStd;
      out[7] = blkMax;
      out[8] = blkFrac;
      out[9] = histH;
      out[10] = histSv;
      out[11] = bar;
      out[12] = dt;
      out[13] = age;


      // Rotate
      prev.set(hsv);
      prevBlk.set(curBlk);
      prevHue.set(curHue);
      prevSv.set(curSv);
      hasPrev = true;
      /**
       * Ring buffer: **written unconditionally**, and only once.
       * The original skipped writes during warm-up (the root cause of the bug above), and after
       * warm-up two `if` conditions held at once, wasting two 27 KB copies per frame. Now one set.
       */
      ring[ringIdx].set(hsv);
      ringIdx = (ringIdx + 1) % lag;
      if (ringWarm < lag) ringWarm += 1;
      lastT = t;

      return out;
    },

    /** Event feedback: call after a discharge to reset `age` to zero. */
    discharge(t) {
      lastDischarge = t;
    },

    reset() {
      hasPrev = false;
      ringWarm = 0;
      ringIdx = 0;
      lastT = null;
      lastDischarge = null;
    },
  };
}

/** Fallback when no scorePair is supplied. **Unit tests only** — production must pass the real one. */
function fallbackPair(a, b) {
  let sum = 0;
  for (let i = 0; i < b.length; i += 3) {
    const dh = Math.abs(b[i] - a[i]);
    sum += Math.min(dh, 255 - dh) * 0.34 + Math.abs(b[i + 1] - a[i + 1]) * 0.33 + Math.abs(b[i + 2] - a[i + 2]) * 0.33;
  }
  return sum / (b.length / 3);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
