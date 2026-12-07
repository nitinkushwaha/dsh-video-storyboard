/**
 * cuts.js — the **single** orchestration point of the cut-point pipeline.
 *
 * Why a separate file: between `scanShots`' raw output and "final labeled cuts" there
 * are five stages, and **the first three all gate admission on `cuts.length`**. They
 * must run in a fixed order, and that order is implicit in the code — anyone who
 * inserts a new stage in the wrong spot silently raises later stages' thresholds.
 *
 * Measured cost 2026-11-03: merging the "abs spike catch-up" inside `scanShots` dropped
 * shot 27's segment by 3.2 points (one segment's still-material path was skipped
 * entirely, another's fine-scan results were discarded). Moved to the pipeline tail,
 * it returned to −0.3.
 *
 * Stage table (order is immutable):
 *
 *   ┌ 0. Coarse scan        scanShots already produced cuts (not handled here)
 *   ├ 1. Still-fill spikes  entered only when perSec < 0.1; **replaces** all cuts
 *   ├ 2. Burst fine scan    adopted only if fine.length > coarse.length; **replaces the whole window**
 *   ├ 3. Thrifty merge      triggered only when cuts+1 > 56; **widens the interval each round** until it fits
 *   └ 4. Tagging            only adds type/evidence; **never adds or removes**
 *
 * **New "add-cut" or "drop-cut" stages may only sit after stage 3 and before stage 4.**
 * Placed before 1–3 they raise those stages' thresholds; placed after 4 they drop type labels.
 */

import {
  refineCutsByWindow, spikeCuts, suppressClose,
} from './scan.js';
import { tagCuts } from './flash.js';
import { STRATEGIES } from './tiers.js';

/** Entry density for still material: below this, the segment counts as nearly static (PPT / code screencast / fixed camera) */
export const STILL_PER_SEC = 0.1;
/** Score floor for still-fill spikes: 4 suffices in abs mode; mc mode needs far more (the scale is a ratio) */
export const STILL_MIN_ABS = { abs: 4, mc: 25 };
/** Max cells per sheet (the 1/8 tier is 8×8=64; keep margin at 56 — cells can float to 1/7, which has only 49) */
export const ONE_SHEET_CAP = 56;

/**
 * Whether still-fill spikes should be adopted.
 *
 * This gate was fixed in 0.6.x: it used to accept spikes whenever "more cuts were
 * found", which replaced BBC episode 1's 503 cuts with 8792 (precision dropped to
 * 6%). Now both conditions must hold:
 *   (1) it really did find more cuts;
 *   (2) the post-fill density is still within what "static material" should have
 *       (≤0.3 cuts/sec) — entry already classified this as PPT/screencast, which
 *       cannot change the frame 3 times per second.
 * Plus a novelty check: a substantial share of the filled cuts must be **far from
 * every coarse cut** (>2s); otherwise it is re-detection of the same cut and meaningless.
 */
export function shouldTakeSpikes({
  coarse = 0, spikes = 0, winDur = 0, spikeTimes = null, coarseTimes = null,
  novelGap = 2.0, minNovel = 0.4,
} = {}) {
  if (!(spikes > coarse)) return false;
  if (spikes / Math.max(1e-6, winDur) > 0.3) return false;
  if (Array.isArray(spikeTimes) && Array.isArray(coarseTimes) && spikeTimes.length >= 4) {
    let novel = 0;
    for (const t of spikeTimes) {
      let near = false;
      for (const c of coarseTimes) {
        if (Math.abs(t - c) <= novelGap) { near = true; break; }
      }
      if (!near) novel += 1;
    }
    if (novel / spikeTimes.length < minNovel) return false;
  }
  return true;
}

/**
 * Thrifty-tier fit-one-sheet: adaptively widen the minimum interval until the whole segment fits on one sheet.
 *
 * It is a separate function because **both detection pipelines need it**: the hsv
 * cut points (`resolveCuts`) and the model-produced cuts (`liquid`). It belongs to
 * "fitting cuts onto one sheet", not to "how to find cuts" — so even when `liquid`
 * changes how it finds cuts, this step still runs; otherwise the thrifty tier would
 * open a pile of sheets.
 *
 * @param {Array<{t:number, score?:number}>} cuts
 * @param {{strategy?:string, capGap?:number}} o
 * @returns {{cuts:Array, trace:string|null}} `trace` is non-null only when a merge was recorded
 */
export function capToOneSheet(cuts, { strategy, capGap = 0 } = {}) {
  if (!STRATEGIES[strategy]?.fitOneSheet || cuts.length + 1 <= ONE_SHEET_CAP) {
    return { cuts, trace: null };
  }
  let gap = capGap > 0 ? capGap : 0.2;
  let fitted = suppressClose(cuts, gap);
  let rounds = 0;
  while (fitted.length + 1 > ONE_SHEET_CAP && gap < 120 && rounds < 60) {
    gap *= 1.3;
    fitted = suppressClose(cuts, gap);
    rounds += 1;
  }
  if (fitted.length >= cuts.length) return { cuts, trace: null };
  return { cuts: fitted, trace: `merge:${cuts.length}->${fitted.length}@${gap.toFixed(1)}s` };
}

/**
 * Runs the full cut-point pipeline.
 *
 * @param {object} o
 * @param {object} o.scan           return value of `scanShots()`
 * @param {string} o.scanMode       'mc' | 'abs' (determines the still-fill score floor)
 * @param {number} o.capGap         minimum interval from the scan phase (0 = no merging)
 * @param {string} o.strategy       tier name (thrifty reads fitOneSheet)
 * @param {boolean} o.refineBursts  whether to run the burst fine scan
 * @param {boolean} o.textOnly      text-only mode: skips every image-related stage
 * @param {boolean} o.precomputed   reuse an existing scan result: **returned as-is**, no stage runs
 * @param {number} o.fps
 * @param {number} o.winStart       window start (seconds)
 * @param {number} o.winDur         window length (seconds)
 * @param {Array}  [o.prints]       per-frame fingerprints (for tagging)
 * @param {Array}  [o.means]        per-frame luminance means (for tagging)
 * @returns {{cuts: Array, refinedBursts: Array, trace: string[]}}
 */
export function resolveCuts({
  scan, scanMode = 'mc', capGap = 0, strategy, refineBursts = true,
  textOnly = false, precomputed = null, fps, winStart, winDur,
  prints = null, means = null,
}) {
  const trace = [];
  let cuts = scan.cuts ?? [];
  // When reusing a cached result, apply no transformations: those stages already ran;
  // rerunning would only behave differently because stats is missing
  if (precomputed) return { cuts, refinedBursts: [], trace };

  // ---- 1. Still-fill spikes: absolute thresholds miss page turns that "change only a few pixels"
  if ((scan.stats?.length ?? 0) > 20) {
    const perSec = cuts.length / Math.max(1, winDur);
    if (perSec < STILL_PER_SEC) {
      const minAbs = STILL_MIN_ABS[scanMode] ?? STILL_MIN_ABS.abs;
      const spikes = suppressClose(spikeCuts(scan.stats, { k: 4, minAbs, halfWindow: 12 }), capGap);
      if (shouldTakeSpikes({
        coarse: cuts.length, spikes: spikes.length, winDur,
        spikeTimes: spikes.map((c) => c.t), coarseTimes: cuts.map((c) => c.t),
      })) {
        trace.push(`still:${cuts.length}->${spikes.length}`);
        cuts = spikes;
      }
    }
  }

  // ---- 2. Burst fine scan: the coarse scan cannot see cuts below 0.35s
  let refinedBursts = [];
  if (refineBursts && !textOnly) {
    const r = refineCutsByWindow({
      stats: scan.stats, coarseCuts: cuts, fps, winStart, winDur,
      coarseThreshold: scan.threshold ?? 0,
    });
    cuts = r.cuts;
    refinedBursts = r.refined;
    for (const x of r.refined) trace.push(`refine:${x.from}-${x.to}s ${x.coarse}->${x.fine}`);
  }

  // ---- 3. Thrifty tier: adaptively widen the minimum interval until the whole segment fits on one sheet
  // (implementation moved to `capToOneSheet()`: the liquid pipeline uses it too; two copies would drift)
  {
    const capped = capToOneSheet(cuts, { strategy, capGap });
    if (capped.trace) trace.push(capped.trace);
    cuts = capped.cuts;
  }

  // ---- 4. Tagging: **remove nothing** (dropping false positives would make this segment look "fully static" to the plugin)
  if (!textOnly && Array.isArray(prints) && prints.length) {
    cuts = tagCuts(cuts, {
      prints, means, fps, scores: scan.stats?.map((s) => s.score),
    });
  }

  return { cuts, refinedBursts, trace };
}
