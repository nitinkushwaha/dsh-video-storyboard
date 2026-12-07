/**
 * tiers.js — **tiers**: how big a cell each frame gets, and how many pixels to
 * capture for it.
 *
 * All pure arithmetic: given cut-point times and fps, output the tier (1..8) for
 * every frame. No scanning, no frame capture, no disk writes.
 *
 * ## Where the tiers come from
 *
 * The user-provided algorithm (the "frame-tiering" docx; not bundled in this repo):
 * treat cut points as a 0/1
 * function `cut(t)` on the time axis, convolve with a rectangular window of width
 * dt to get "cut-point density" `Ro = (cuts in window) / dt`, then smooth once;
 * use 7 thresholds to slice it into **8 tiers**, with 5% hysteresis (so values
 * don't jitter back and forth right at a threshold).
 *
 *     dt = 100 frames (not seconds): cuts in window / 100 = "per-frame probability of a cut"
 *     thresholds [0.0085, 0.02, 0.03, 0.04, 0.06, 0.08, 0.1]
 *       → 0.0085 ≈ one cut per 3.3s (30fps) → tier 2; 0.1 ≈ 3 cuts/sec → tier 8
 *
 * Tier k has **side length exactly 1/k** (user's wording: "frame size = reciprocal
 * of the tier"). k=1 is full-size, k=8 is a tiny 1/8 block.
 *
 * ## Why thresholds are "per-frame probability" instead of "cuts/sec"
 *
 * They differ by a constant fps factor, and the numbers in the docs are given per
 * frame. On 60fps material a "cuts/sec" reading shifts the criterion by a factor
 * of two, so here we compute strictly per frame and only translate into plain
 * language in comments.
 *
 * ⚠️ **But "strictly per frame" has a cost: the table is only correct for 30fps
 * material.**
 *
 * The window width is `INTEGRAL_FRAMES = 100` (frames) while cut times are in
 * seconds — therefore:
 *
 * | Source fps | Seconds covered by window | Computed probability at 1 cut/sec | Tier assigned |
 * |---|---|---|---|
 * | 24fps | 4.17s | high | tier 5 |
 * | 30fps | 3.33s | medium (calibration baseline) | tier 4 |
 * | 60fps | **1.67s** | **only half** | **tier 2** |
 * | 120fps | 0.83s | one quarter | tier 2 |
 *
 * That means **the same footage at 60fps gets classified two tiers lower (cell
 * area 4× larger than 30fps)** — a page fits only 4 frames, and "denser cuts →
 * smaller cells" breaks outright on high-frame-rate material.
 * 60fps is common in game captures, sports video and high-fps phone recording.
 *
 * So `timeNormalize` was added (on by default): window width, smoothing window and
 * thresholds are all converted together by `fps / 30`. **At 30fps all three
 * factors are 1 and behavior is bit-for-bit unchanged**; non-30fps material is
 * pulled back to the "30fps calibration" meaning. Measured: 24 / 60 / 120fps
 * normalized output matches 30fps exactly.
 *
 * To return to the old behavior (different fps → different tiers), pass
 * `timeNormalize: false`.
 */

/** 7 thresholds → 8 tiers (per-frame cut probability, copied from the docx). */
export const LEVEL_THRESHOLDS = Object.freeze([0.0085, 0.02, 0.03, 0.04, 0.06, 0.08, 0.1]);

/**
 * Second threshold set: **calibrated to human iconic memory** (built first in
 * see-now 0.2.0, synced here).
 *
 * The endpoints are not arbitrary: one cell represents **at most 3 seconds**
 * (Pöppel's "subjective present" spans 2~3s, and film shot lengths themselves
 * cluster around ~3s) and **at least 0.3 seconds** (blinks last 200~500ms; the
 * partial-report advantage of iconic memory fades within 250~500ms — two changes
 * closer together than that are perceived as one). The six middle thresholds form
 * a geometric sequence (ratio 1.4678; duration discrimination follows Weber's law).
 *
 * **Unit conversion is the key**: see-now used "cuts/sec", this file uses
 * "per-frame probability"; they differ by an fps factor. These values are the
 * see-now table divided by 30 — exactly the same conversion as the docx set
 * (0.26/30 = 0.00867 ≈ 0.0085, 3.0/30 = 0.1), so the shape is unchanged; only
 * the endpoints tightened inward.
 *
 * Measured (see-now, 60s of footage, same retained frame count): **image count
 * -14%~-18%, average tier +0.5** (cells one tier smaller). On cut-free footage
 * both sets agree completely. The default is still docx — switch to squeeze tokens.
 */
export const PERCEPTUAL_THRESHOLDS = Object.freeze([
  0.0111, 0.0163, 0.0239, 0.0351, 0.0516, 0.0757, 0.1111,
]);

/** Available threshold tables. Register new ones here; `thresholdsFor()` is the only entry point. */
export const TIER_CURVES = Object.freeze({
  docx: LEVEL_THRESHOLDS,
  perceptual: PERCEPTUAL_THRESHOLDS,
});

/** Accepted values of `storyboard.tierCurve` in `video.json`. */
export const TIER_CURVE_KEYS = Object.freeze(['docx', 'perceptual']);

/**
 * Name → threshold table. **Unrecognized names always fall back to docx**, no
 * throw — a typo in the config must not fail the whole storyboard; better to run
 * the default.
 */
export function thresholdsFor(curve) {
  return TIER_CURVES[String(curve ?? '').trim()] ?? LEVEL_THRESHOLDS;
}
/** Hysteresis: tier-up must cross +(1+h), tier-down must drop below −(1−h), to avoid flapping near a threshold. */
export const HYSTERESIS = 0.05;
/** Integration window for cut-point density (frames). The docx's dt = 100. */
export const INTEGRAL_FRAMES = 100;
/** Smoothing window for the density curve (frames). The docx's movmean width 50. */
export const SMOOTH_FRAMES = 50;

/**
 * The threshold tables are calibrated at **this frame rate** (the docx line
 * "0.0085 ≈ one cut per 3.3s" was computed at 30fps).
 * `timeNormalize` uses it as the baseline for conversion — changing the baseline
 * changes the entire calibration, so don't touch it.
 *
 * The integral threshold is calibrated on the same baseline; `INTEGRAL_BASE_FPS`
 * references this value directly (#90 nit).
 */
export const BASE_FPS = 30;

export const TIER_MIN = 1;
export const TIER_MAX = 8;

/** Tier → side length (fraction of the container width). 0 = free size, no fixed side. */
export const tierSide = (tier) => {
  const t = Math.round(Number(tier));
  if (t === 0) return null;
  return 1 / Math.max(TIER_MIN, Math.min(TIER_MAX, t || 1));
};

/**
 * Canvas caps: **side 1300, area 1300×1300**.
 *
 * Source of truth: official "Image Understanding · Token Usage" (2026-11). Images
 * under ~544×544 get upscaled for billing; larger ones are shrunk to "total pixels
 * roughly equivalent to 1300×1300"; a single image caps at 1024 tokens.
 * The old 800×800 / 384 figures come from a previous doc revision and are
 * outdated — but **the default canvas is still 800×450** (see board.js); this cap
 * only means "you may request a larger canvas yourself", not that the default got
 * more expensive.
 */
export const MAX_CANVAS_SIDE = 1300;
/** Pixel cap for one image (the range the server will not shrink further). */
export const MAX_IMAGE_AREA = MAX_CANVAS_SIDE * MAX_CANVAS_SIDE;

/**
 * Per-image token cap (official 1024; the host computes it on a patch grid, actual max is 994).
 */
const IMAGE_TOKEN_CAP = 1024;
/** Floor: images under 544×544 are **billed** as if upscaled to this area (not actually enlarged when sent). */
export const IMAGE_UPSCALE_AREA = 544 * 544;

/**
 * Default canvas pixel budget = 360k (16:9 → 800×450 ≈ **233 tokens**).
 * **Defined exactly once, here** — board.js only re-exports it. Previously tiers'
 * fitCanvas defaulted to 640k and board's DEFAULT_BUDGET also said 640k, so
 * anything past the 800 side was clipped to 360k and parameters didn't match behavior.
 */
export const DEFAULT_BUDGET = 360_000;

/* ---- pixels → tokens: mirrors the host implementation; no more "pixels÷1650" approximation
 *
 * Origin: the image-tokens module of `@deepseek-ai/dsh-llm-deepseek` (server v41
 * config). It implements the official algorithm in full; we mirror it so that
 * **reported numbers = billed tokens**:
 *
 *   - the image is aligned to 14px patches (rounded **up** to a multiple of 14);
 *   - each axis is then downsampled 3:1 → one token cell = 42×42 px;
 *   - **each row carries 1 extra separator token, plus 2 frame tokens per image**:
 *     tokens = rows × (cols + 1) + 2;
 *   - above 1024, the largest grid that fits the budget is solved from the aspect
 *     ratio (the server shrinks to exactly that).
 *
 * So "pixels÷1650" is only a rough estimate: 800×450 true value is **233** (not
 * 218, and not the old 384); the floor is **192** (not 179); the actual cap is
 * **994** (1300×1300 works out to exactly 994).
 * If you change this, cross-check against the host (`scripts/verify-image-tokens.mjs`).
 */
const IMAGE_PATCH = 14;
const IMAGE_DOWNSAMPLE = 3;
/** Pixel side covered by one token cell (14×3). */
const IMAGE_CELL = IMAGE_PATCH * IMAGE_DOWNSAMPLE;
const intDiv = (v, d) => Math.floor(v / d);
const ceilDiv = (v, d) => Math.floor((v + d - 1) / d);
/** Token cells on this axis after patch alignment (rounded up to a multiple of 14). */
const gridCells = (padded) => ceilDiv(intDiv(padded, IMAGE_PATCH), IMAGE_DOWNSAMPLE);
/** Grid → tokens: 1 separator per row, plus 2 frame tokens. */
const gridTokens = (rows, cols) => rows * (cols + 1) + 2;
const padToPatch = (px) => ceilDiv(px, IMAGE_PATCH) * IMAGE_PATCH;

/** One "align → project" pass: fits as-is, otherwise solve the max grid (the host's closed-form solution). */
function projectSize(W, H, cap) {
  const tw = gridTokens(gridCells(padToPatch(H)), gridCells(padToPatch(W)));
  if (tw <= cap) return { W, H, tokens: tw };
  const aspect = H / W;
  const idealW = Math.sqrt((cap - 2) / aspect + 0.25) - 0.5;
  let solvedW = Math.trunc(idealW);
  let solvedH = Math.trunc(idealW * aspect);
  if (solvedW < 1) { solvedW = 1; solvedH = intDiv(cap - 2, 2); }
  else if (solvedH < 1) { solvedH = 1; solvedW = intDiv(cap - 2, solvedH) - 1; }
  const scale = Math.min((solvedW * IMAGE_CELL) / W, (solvedH * IMAGE_CELL) / H);
  const bw = Math.trunc((W * scale) / IMAGE_PATCH) * IMAGE_PATCH;
  const bh = Math.trunc((H * scale) / IMAGE_PATCH) * IMAGE_PATCH;
  return { W: bw, H: bh, tokens: gridTokens(gridCells(bh), gridCells(bw)) };
}

/**
 * **Pixels → tokens**. The only place in the repo that converts size to money;
 * don't hardcode another number anywhere else.
 *
 * @param {number} w pixel width
 * @param {number} h pixel height
 * @returns {number} estimated tokens (integer, ≤ 1024)
 */
export function imageTokens(w, h) {
  const cap = Number(process.env.DSH_IMAGE_TOKEN_CAP) > 0
    ? Number(process.env.DSH_IMAGE_TOKEN_CAP) : IMAGE_TOKEN_CAP;
  let W = Math.round(Number(w) || 0);
  let H = Math.round(Number(h) || 0);
  if (W <= 0 || H <= 0) return 0;
  // Floor: billing first upscales by area to 544×544 (the host does not enlarge
  // on send; it just bills that way)
  const px = W * H;
  if (px < IMAGE_UPSCALE_AREA) {
    const scale = Math.sqrt(IMAGE_UPSCALE_AREA / px);
    W = Math.max(1, Math.trunc(W * scale));
    H = Math.max(1, Math.trunc(H * scale));
  }
  let cur = projectSize(W, H, cap);
  // The host iterates to a fixed point (projecting after shrinking can change
  // again); do the same here, at most 10 rounds
  for (let i = 0; i < 10; i += 1) {
    const next = projectSize(cur.W, cur.H, cap);
    if (next.tokens === cur.tokens && next.W === cur.W && next.H === cur.H) return next.tokens;
    cur = next;
  }
  return cur.tokens;
}

/**
 * Height of the top timecode header (pixels). **Depends only on image width** —
 * the font size is an integer multiple of the 5×7 bitmap, so wider should be a
 * bit taller.
 *
 * Defined in tiers rather than sheet because `fitCanvas` computes **total height**
 * from it (see the height snapping below): output size = cell area + this header;
 * aligning only the cell area would miss it.
 */
export function headerHeight(width) {
  return Math.max(18, Math.round((Number(width) || 0) * 0.024));
}

/**
 * Snap the cell-area height so that "cell area + header = multiple of 42";
 * **only applies when the overflow is <= 1.8% of the height**.
 *
 * On output a `headerHeight` strip is stacked on top; the real PNG height is the
 * sum of both. Not counting the header leaves the image stuck across a token-row
 * boundary and costs one full extra row:
 *
 *   449 + 19 = 468 → 12 rows → 242 tokens
 *   443 + 19 = 462 → 11 rows → 222 tokens   ← cell area only 1.3% shorter
 *
 * Snapping too aggressively (even for a 30px gap) trades area for tokens — the
 * two are nearly linear, so it's not worth it. Hence a gate.
 *
 * ## The gate is **relative**, not a hardcoded 8px (#91)
 *
 * 8px was calibrated on a landscape canvas 443px tall (1.8%). Hardcoding it as an
 * absolute value breaks on portrait: a 9:16 canvas is 747 tall, 765 with the
 * header, overflow 9px > 8 → no snap → a whole row paid for nothing:
 *
 *   420×747 + 18 = 765 → 19 rows → 211 tokens
 *   420×738 + 18 = 756 → 18 rows → 200 tokens   ← cell area only 1.2% shorter, 5.2% cheaper
 *
 * Landscape has **width** on the long side (already aligned to 42); portrait has
 * **height** on the long side, so this gate only affects portrait — meaning the
 * old canvas sizes were only tuned for landscape. Switching to 1.8% of height
 * keeps it 8px at 443px (unchanged) but allows 13px at 747px, so portrait stops
 * paying a wasted row.
 */
function snapHeightToHeader(height, width) {
  const hh = headerHeight(width);
  const over = (height + hh) % IMAGE_CELL;
  const gate = Math.max(8, Math.round((Number(height) || 0) * 0.018));
  if (over <= 0 || over > gate) return height;
  const next = height - over;
  if (next < 36) return height;
  // **Snap only when it actually saves tokens**: inside the floor region (<544²)
  // any amount of snapping bills the same; losing pixels is pure loss.
  return imageTokens(width, next + hh) < imageTokens(width, height + hh) ? next : height;
}

/**
 * Canvas size: area <= budget, and **neither side above maxSide**.
 *
 * 16:9 + 640k computes to 1066×600, which the 800 cap clips to 800×450 — exactly
 * what a user measured as "bigger is pointless": the host shrinks anything over
 * 800 anyway, and then the cell sizes in the manifest become fiction.
 *
 * ## Why width snaps down to a multiple of 42px
 *
 * The billing grid is `ceil(ceil(px/14)/3)` token cells, one cell = 42px, and each
 * row additionally pays 1 separator token. **Only when W lands on a multiple of 42
 * does a row avoid that extra token.**
 *
 *   800×450 → aligns to 812 → 20 cols → 11×(20+1)+2 = 233
 *   798×450 → 19 cols       → 11×(19+1)+2 = 222   ← area only 0.25% smaller, 4.7% cheaper
 *
 * Applies only when alignment really saves money (the if below): the floor region
 * (<544²) is billed as 544² regardless, alignment just wastes pixels, so it
 * returns unchanged.
 *
 * Height instead snaps **on the total including the header** (`snapHeightToHeader`),
 * not simply to 450.
 */
export function fitCanvas(aspect, { maxSide = MAX_CANVAS_SIDE, budget = DEFAULT_BUDGET } = {}) {
  const a = Math.max(0.2, Math.min(5, Number(aspect) || 16 / 9));
  // **Floor**: images under 544² are billed as 544² no matter what, so drawing
  // smaller saves nothing and only blurs. Raise the area straight to the floor
  // (the manifest will say "upscaled") — don't let callers think they saved money.
  const area = Math.min(MAX_IMAGE_AREA, Math.max(IMAGE_UPSCALE_AREA, Number(budget) || DEFAULT_BUDGET));
  const w = Math.sqrt(area * a);
  const h = w / a;
  const shrink = Math.min(1, maxSide / w, maxSide / h);
  const width = Math.max(64, Math.round(w * shrink));
  const height = snapHeightToHeader(Math.max(36, Math.round(h * shrink)), width);

  const snapped = Math.floor(width / IMAGE_CELL) * IMAGE_CELL;
  if (snapped >= 64) {
    const snapH = snapHeightToHeader(Math.max(36, Math.round(snapped / a)), snapped);
    if (imageTokens(snapped, snapH) < imageTokens(width, height)) {
      return { width: snapped, height: snapH, aspect: a };
    }
  }
  return { width, height, aspect: a };
}

/**
 * How many pixels each tier occupies on this canvas — i.e. **what resolution to
 * capture frames at for that tier**.
 *
 * Capturing larger than the cell only wastes decoding; smaller than the cell is
 * what blurs. So capture exactly at cell pixels.
 * Tier 2+ (1/2 side) tops out at 400×225 on an 800-wide canvas — that's where
 * "capturing 720p is pointless" comes from.
 */
export function tierSizes(canvas) {
  const out = [];
  for (let t = TIER_MIN; t <= TIER_MAX; t += 1) {
    out.push({
      tier: t,
      w: Math.max(2, Math.round(canvas.width / t)),
      h: Math.max(2, Math.round(canvas.height / t)),
    });
  }
  return out;
}

/**
 * Cut-point density curve + per-frame tier sequence.
 *
 * @param {{duration:number, fps:number, cuts:number[],
 *          thresholds?:number[], hysteresis?:number,
 *          integralFrames?:number, smoothFrames?:number}} o
 * @returns {{fps:number, frames:number, density:Float64Array, smoothed:Float64Array,
 *            levels:Uint8Array}}
 */
export function levelCurve({
  duration, fps, cuts = [],
  thresholds = LEVEL_THRESHOLDS,
  hysteresis = HYSTERESIS,
  integralFrames = INTEGRAL_FRAMES,
  smoothFrames = SMOOTH_FRAMES,
  timeNormalize = true,
} = {}) {
  if (!(duration > 0)) throw new RangeError(`duration must be > 0, got ${duration}`);
  const rate = Number(fps) > 0 ? Number(fps) : 30;
  const n = Math.max(1, Math.ceil(duration * rate));

  // 1) Put cut points into frame buckets; prefix sums give O(1) window queries
  const bin = new Float64Array(n);
  for (const c of cuts) {
    if (!Number.isFinite(c) || c < 0 || c >= duration) continue;
    bin[Math.min(n - 1, Math.max(0, Math.round(c * rate)))] += 1;
  }
  const cum = new Float64Array(n + 1);
  for (let i = 0; i < n; i += 1) cum[i + 1] = cum[i] + bin[i];

  /**
   * Frame-rate normalization: window width and thresholds both convert by
   * `rate / BASE_FPS`.
   *
   * - window **frame count** × K (more frames, but the same seconds covered)
   * - thresholds ÷ K (the same "cuts/sec" is a smaller probability in a wider window)
   *
   * At 30fps K = 1 and both formulas are identities — existing behavior is
   * bit-for-bit unchanged.
   */
  const K = timeNormalize ? rate / BASE_FPS : 1;
  const th = timeNormalize ? thresholds.map((v) => v / K) : thresholds;
  const framesK = (v) => Math.max(1, Math.round(v * K));

  // 2) Convolution = cuts in window / window width (frames) → "per-frame cut probability"
  const W = Math.max(1, Math.min(n, framesK(integralFrames)));
  const density = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const hi = Math.min(n, i + Math.ceil(W / 2));
    const lo = Math.max(0, hi - W);
    density[i] = (cum[hi] - cum[lo]) / W;
  }

  // 3) movmean smoothing
  const S = Math.max(1, Math.min(n, framesK(smoothFrames)));
  const pre = new Float64Array(n + 1);
  for (let i = 0; i < n; i += 1) pre[i + 1] = pre[i] + density[i];
  const smoothed = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const lo = Math.max(0, i - Math.floor(S / 2));
    const hi = Math.min(n, lo + S);
    smoothed[i] = (pre[hi] - pre[lo]) / (hi - lo);
  }

  // 4) State machine with hysteresis (mirrors the docx's calc_levels_and_jumps)
  const up = th.map((v) => v * (1 + hysteresis));
  const down = th.map((v) => v * (1 - hysteresis));
  const countAtLeast = (val, arr) => {
    let k = 0;
    for (const v of arr) if (val >= v) k += 1;
    return k;
  };
  const levels = new Uint8Array(n);
  let cur = 1 + countAtLeast(smoothed[0], up);
  levels[0] = cur;
  for (let i = 1; i < n; i += 1) {
    const val = smoothed[i];
    if (cur < TIER_MAX && val > up[cur - 1]) {
      cur = 1 + countAtLeast(val, up);
    } else if (cur > TIER_MIN && val < down[cur - 2]) {
      cur = 1 + countAtLeast(val, down);
    }
    levels[i] = Math.max(TIER_MIN, Math.min(TIER_MAX, cur));
  }
  return { fps: rate, frames: n, density, smoothed, levels, thresholds: th, timeNormalize };
}

/** Tier at a given moment (nearest frame). */
export function levelAt(curve, t) {
  if (!curve || !curve.levels?.length) return TIER_MIN;
  const i = Math.round((Number(t) || 0) * curve.fps);
  return curve.levels[Math.min(curve.levels.length - 1, Math.max(0, i))] ?? TIER_MIN;
}

/* ------------------------------------------------------------------ tier up/down */

/**
 * Four cost/quality orientations. **They modify tiers, not layout** — layout
 * always optimizes on the real (post-strategy) tiers.
 *
 *   quality  performance: bump every frame one tier up (1/2 → 1/1); tier 1 is
 *            already the clearest, so no further bumping
 *   balanced middle ground: squeeze tier-1 frames down to tier 2 (1/2 size) —
 *            one frame hogging the entire sheet is a luxury
 *   saver    savings: drop every frame one tier
 *   frugal   bare bones: drop every frame three tiers
 */
export const STRATEGIES = Object.freeze({
  full: { bump: -1, floor: 1, label: 'Full size', note: 'Bump every frame one tier up (tier 1 stays)' },
  standard: { bump: 0, floor: 2, label: 'Standard', note: 'Squeeze tier-1 frames to 1/2 size' },
  compact: { bump: 1, label: 'Compact', note: 'Drop every frame one tier' },
  /**
   * Native: **move nothing** — use exactly whatever tier the density computed.
   *
   * Difference from `standard` is only floor — standard squeezes tier 1 to 1/2
   * (`floor: 2`), native keeps tier-1 frames full-size. It exists as the **base
   * layer for per-tier customization**: a custom mapping table is applied after
   * the strategy, so the base must be "as computed"; otherwise a user's `1→3`
   * mapping would operate on an already-shifted tier.
   */
  native: { bump: 0, label: 'Native', note: 'Use the density-computed tiers as-is' },
  // Skim: **everything at tier 8 + no pseudo-cut-points + merge cuts by minimum
  // gap during scanning**.
  // The goal is not "see clearly" but "spend the fewest tokens to learn roughly
  // what happened in these 90 seconds".
  skim: {
    fixed: 8, label: 'Skim', note: 'All tier 8, no pseudo-cuts, cuts merged at 0.35s',
    noIntegral: true, defaultScanGap: 0.35,
  },
  // Brief: **adaptive minimum gap to compress the whole span into one image**.
  // The gap grows until frame count <= capacity of a tier-8 sheet (8×8=64, take
  // 56 with margin). Even a 5-minute video fits in one 384-token image.
  brief: {
    fixed: 8, label: 'Brief', note: 'All tier 8, adaptive cut-point gap until everything fits one sheet',
    noIntegral: true, fitOneSheet: true,
  },
});

/**
 * Old names → new names. Before 0.6.0 these were quality / balanced / saver /
 * frugal / thrifty / ultra — names that were half a joke ("pauper", "gongxi
 * facai") with no semantic link to "how big each frame gets".
 * Now unified into five size-ordered words: full / standard / compact / skim / brief.
 * Old names accepted for a year: no error, just internally remapped.
 */
export const STRATEGY_ALIASES = Object.freeze({
  quality: 'full',
  balanced: 'standard',
  saver: 'compact',
  frugal: 'compact',      // three tiers down → merged into compact (use skim to go cheaper)
  thrifty: 'skim',
  ultra: 'brief',
});

/** Resolve a possibly outdated strategy name to its current form; unknown names pass through unchanged (upper layers report the error). */
export function resolveStrategy(name) {
  const key = String(name ?? '').trim();
  return STRATEGY_ALIASES[key] ?? key;
}

export const STRATEGY_NAMES = Object.freeze(Object.keys(STRATEGIES));

/**
 * Cost of "opening one more image" under each strategy (`pack.solve`'s binCost).
 *
 * This number sets the **tier fidelity vs image count** tradeoff:
 *   - 1.02 (standard): rather squeeze cells to half size than open another image —
 *     one image is a fixed 384 tokens;
 *   - 0.55 (full): four full-size cells (area 4) beat one squashed cell (area 1);
 *     tiers barely shrink;
 *   - 2.5 (skim/brief): make "one more image" expensive, try to fit everything in
 *     one sheet even if cells get tiny.
 */
export const BIN_COST = Object.freeze({
  full: 0.55,       // rather open another image than shrink cell size
  standard: 1.02,
  compact: 1.5,
  /**
   * `native` isn't offered to auto (absent from `AUTO_CANDIDATES`) but this value
   * applies when the user passes it explicitly.
   * Same fidelity as `standard` (both leave tiers alone), except tier 1 isn't squeezed.
   * Without this entry it would fall to the `BIN_COST[name] ?? 1.02` fallback —
   * same value, but by coincidence, not design.
   */
  native: 1.02,
  skim: 2.5,        // price "one more image" high; try to fit one sheet
  brief: 2.5,
});
/** Default moved from "standard" to "compact": measured on the same 5-minute footage, 19 images → 10, still legible. */
export const DEFAULT_STRATEGY = 'compact';

/**
 * What `pack.solve()` uses when no binCost is given.
 *
 * **Single source of truth is the table above**: pack.js's default, pipeline's
 * fallback and BIN_COST.standard used to each hardcode `1.02` — same value by
 * coincidence, so changing one left the other two stale.
 */
export const DEFAULT_BIN_COST = BIN_COST.standard;

/* ------------------------------------------------------------------ auto strategy */

/**
 * `auto` is **not a size strategy** but a decision maker: it lays out the same
 * batch of frames once per candidate and picks "smallest cell still legible, and
 * fewest images".
 *
 * Why it exists: the schema listed `full` first and the model actually picked
 * `full` (reported 2026-11-01: a single 90s PV costed three times the money it
 * should). As long as the default is "the safe one", the model has no reason to guess.
 *
 * Candidates are only full / standard / compact: `skim` / `brief` change sampling
 * (drop integral frames, merge cuts), so their output isn't the same batch of
 * frames — comparing "image counts" between them is meaningless. They are out of
 * the candidate list and must be named explicitly.
 */
export const AUTO_STRATEGY = 'auto';
/** From cheapest to priciest. auto picks only among these. */
export const AUTO_CANDIDATES = Object.freeze(['compact', 'standard', 'full']);
/** auto's floor: the smallest cell must reach at least this tier, otherwise even "is this the same shot?" can't be judged. */
const AUTO_MIN_READABILITY = 'shot';

const READABILITY_RANK = Object.freeze({ composition: 0, shot: 1, scene: 2, text: 3 });
/** Readability from worst to best. Use this when comparing "legible enough"; don't hand-roll a string array. */
export const READABILITY_ORDER = Object.freeze(['composition', 'shot', 'scene', 'text']);

/**
 * auto's **image-count budget**: how many sheets a video spreads over is decided
 * by duration alone, independent of cut density.
 *
 * This is the user's 2026-11-01 wording: "a fixed-length video should have a
 * roughly constant number of chunks — about one image per 5 minutes, or per 2~3
 * minutes". The default of 240s ≈ 4 min/image sits mid-range in that window:
 * 10 minutes → 3 images, 30 minutes → 8, a 2.5-hour film → 37 (whole-film overview).
 *
 * Why budget "by duration" rather than "an image-count cap": cut density varies by
 * an order of magnitude (a 5-minute fast-cut PV can have 300 cuts; a 5-minute
 * lecture has 3). The same "max 8 images" means completely different money and
 * completely different pictures on either side. Budgeting by duration keeps the
 * user's per-run cost predictable.
 */
const AUTO_SECONDS_PER_IMAGE = 240;

/**
 * Duration → max images for this window (used by auto). Tunable via env
 * `DSH_STORYBOARD_SECONDS_PER_IMAGE`.
 * @returns {number} integer in 1..max
 */
export function autoSheetCap(duration, { secondsPerImage = AUTO_SECONDS_PER_IMAGE, max = 64 } = {}) {
  const per = Number(secondsPerImage) > 0 ? Number(secondsPerImage) : AUTO_SECONDS_PER_IMAGE;
  const d = Number(duration);
  if (!(d > 0)) return 1;
  return Math.max(1, Math.min(max, Math.round(d / per)));
}

/**
 * Has the uncapped image count gone **out of control** (forcing the budget even
 * at smaller cells)?
 *
 * Normal logic is "legibility first": failing to fit the budget falls back to
 * uncapped. But some footage (BBC's Mountains: 49 minutes, 316 cuts, 305 of them
 * tier-1 big cells) needs **344 images ≈ 80k tokens** uncapped — that's not "one
 * image more", that's runaway. Above `max(64, 8×budget)` treat it as out of control.
 *
 * 64 is the absolute floor: a 5-minute PV legitimately wanting 60 images is not
 * runaway (that's its real shot count).
 */
export function shouldForceSheetCap(naturalBins, targetCap) {
  const n = Number(naturalBins);
  const l = Number(targetCap);
  if (!(n > 0) || !(l > 0)) return false;
  return n > Math.max(64, l * 8);
}

/**
 * Pick one of the candidates. Pure function for easy unit testing.
 *
 * Ordering criteria (**cost first, information second**):
 *   1. Fewer images — one image ≈ 384 tokens, the only dimension that actually
 *      costs money;
 *   2. Tied on images, **more frames** wins — same money, more moments seen;
 *   3. Still tied, follow candidate order (cheaper tier first) so results are
 *      reproducible.
 *
 * In other words: as long as "the smallest cell stays legible", always take the
 * cheapest option. **No "clarity first"** — paying double for an image that was
 * already good enough is exactly the disease this fixes.
 *
 * @param {Array<{name:string, bins:number, frames?:number, minW:number, minH:number}>} variants
 * @returns {string|null} chosen strategy name; null when there are no candidates
 */
export function pickAutoStrategy(variants = []) {
  const ok = (Array.isArray(variants) ? variants : [])
    .filter((v) => v && AUTO_CANDIDATES.includes(v.name) && Number.isFinite(v.bins));
  if (ok.length === 0) return null;
  const rank = (v) => READABILITY_RANK[readabilityOf(v.minW, v.minH)] ?? 0;
  const fits = ok.filter((v) => rank(v) >= READABILITY_RANK[AUTO_MIN_READABILITY]);
  const order = (v) => AUTO_CANDIDATES.indexOf(v.name);
  // When nothing is legible, **check cost first, cell size second**.
  //
  // Pitfall learned here: falling back by "largest smallest-cell area" always
  // chose full — because full keeps tier-1 frames as-is (one frame owning the whole
  // canvas), so its cells are numerically largest, yet one image only fits one frame.
  // Measured on 5 minutes of footage with 191 cuts: full **59 images**, compact 9,
  // skim 3 — a 6.5× price difference, and none of the three reaches shot
  // readability anyway. If it will be blurry either way, blur on the cheaper tier.
  if (fits.length === 0) {
    return [...ok].sort((a, b) => (a.bins - b.bins)
      || ((b.minW * b.minH) - (a.minW * a.minH))
      || (order(a) - order(b)))[0].name;
  }
  return [...fits].sort((a, b) => (a.bins - b.bins)
    || ((b.frames ?? 0) - (a.frames ?? 0))
    || (order(a) - order(b)))[0].name;
}

export function applyStrategy(tiers, strategy = DEFAULT_STRATEGY) {
  const s = STRATEGIES[resolveStrategy(strategy)] ?? STRATEGIES[DEFAULT_STRATEGY];
  // Fixed tier: whatever the density computed, push everything to one tier (brief is all-1/8)
  if (s.fixed) return tiers.map((t) => (Number(t) === 0 ? 0 : s.fixed));
  return tiers.map((t) => {
    const n = Number(t);
    // 0 = free-size padding frame: no tier to adjust, keep as-is
    if (n === 0) return 0;
    let v = (Number.isFinite(n) ? n : TIER_MIN) + s.bump;
    if (s.floor) v = Math.max(s.floor, v);
    return Math.max(TIER_MIN, Math.min(TIER_MAX, v));
  });
}

/* ------------------------------------------------------------------ integral sampling */

/**
 * The **absolute** reference score for the integral threshold: how much change a
 * frame of "medium-intensity footage" should carry (0–255 scale).
 *
 * Calibrated from clean-segment means of real footage (samples that actually
 * participate in integration after excluding ±0.35s around real cuts):
 * slow animation 0.79 / live action 2.92 / continuous motion 3.37 / fast cutting
 * 4.75 / slow dissolves 7.33.
 * Choosing 4 puts "ordinary live-action motion" near the original equivSeconds
 * and only spreads the extremes apart.
 */
export const INTEGRAL_REF_SCORE = 4;

/**
 * The integral threshold is calibrated at **this frame rate** (`T = 4 × 30 × 6`
 * lands exactly on the designed "one sample point per 6 seconds").
 *
 * This used to say "actual fps", so T grew linearly with frame rate, while `acc`'s
 * per-frame scores are already inversely proportional to fps (shorter frame gaps →
 * smaller differences) — **Σscore is fps-independent**. Multiplying the two meant
 * high frame rates never accumulated enough (measured on the same 60s footage at
 * 120 score/sec: 12fps gave 24 sample points, 30fps gave 10, 60fps only 5).
 *
 * **Same number as `BASE_FPS`** (#90 nit): the threshold table and integral
 * threshold are both calibrated at 30fps; changing the baseline invalidates the
 * whole calibration, and changing only one desynchronizes the two decisions. So
 * reference it directly instead of writing another literal.
 */
export const INTEGRAL_BASE_FPS = BASE_FPS;

/**
 * **Integral sample points (pseudo-cut-points)**: accumulate the picture-change
 * rate along time; once it crosses a threshold, record a point and reset.
 *
 * This is the user-requested "integral frame sampling"; it runs **after real cut
 * points**:
 *   - real cuts define boundaries first (they are hard cuts, not to be moved);
 *   - pseudo-cuts only fill between real cuts, and are skipped when too close to
 *     one (a real cut is already a boundary).
 *
 * **The threshold must be absolute**: `T = INTEGRAL_REF_SCORE × INTEGRAL_BASE_FPS
 * × equivSeconds`.
 * Note it multiplies the **baseline frame rate (30), not the actual fps** —
 * per-frame scores scale inversely with fps and Σscore is fps-independent; using
 * the actual fps makes sample points vanish outright on high-frame-rate material
 * (see `INTEGRAL_BASE_FPS`'s comment).
 *
 * An earlier version wrote `T = footage-wide average change/sec × equivSeconds` —
 * wrong: the more violently the picture moves, the higher both the average score
 * and thus the threshold rise; they cancel out, so no matter how fast or slow the
 * footage was, you always got a point every `equivSeconds` (measured: change rates
 * from 2/s to 64/s all output 19 points with a constant 6.0s gap). Integration
 * degenerated into uniform sampling and "sample more where things move" was lost
 * entirely. Relative speed differences within one clip survived then; what was
 * lost is the **absolute pace of the whole clip**.
 *
 * With an absolute threshold: slow footage accumulates longer (fewer frames,
 * bigger cells), fast footage fills quickly (more frames, smaller cells) — that
 * is the "follows the picture" behavior the user asked for.
 *
 * @param {{duration:number, series:Array<{t:number,score:number}>, cuts?:number[],
 *          start?:number, equivSeconds?:number, minGap?:number, skipNearCut?:number,
 *          fps?:number}} o
 * @returns {number[]} sample times (absolute seconds, ascending)
 */
export function integralMarks({ duration, ...rest } = {}) {
  return integralAccum({ duration, ...rest }).marks;
}

/**
 * The integrator's **full trajectory**: the output points plus "how much has
 * accumulated" for every frame.
 *
 * `integralMarks` is just this function's `.marks` — **one accumulation
 * implementation only**. It was split out for training: if the `q` head learns
 * only the binary "output point = 1, rest = 0", it can cheat with the shortcut
 * "whichever frame changes most" (threshold crossings often coincide with change
 * spikes) and never learn the true accumulation phase — measured across segments
 * split by output points, the coefficient of variation of accumulated change was
 * 3~10× that of the integrator. Using `frac` as the regression target makes the
 * ranking defined by accumulated amount itself, which can't be gamed.
 *
 * @returns {{marks:number[], frac:Float64Array, t:Float64Array, T:number}}
 *   `frac[i]` is `min(1, acc/T)` at the i-th valid sample point (after `clean`
 *   filtering), zeroing and re-accumulating on trigger — i.e. "how much has
 *   accumulated since the previous output point".
 */
export function integralAccum({
  duration, series = [], cuts = [], start = 0,
  equivSeconds = 6, minGap = 0.8, skipNearCut = 0.35, fps, timeNormalize = true,
} = {}) {
  if (!(duration > 0)) throw new RangeError(`duration must be > 0, got ${duration}`);
  const pts = (Array.isArray(series) ? series : [])
    .filter((s) => Number.isFinite(s?.t) && s.t >= start && s.t < start + duration)
    .sort((a, b) => a.t - b.t);
  const real = [...cuts].filter((c) => Number.isFinite(c)).sort((a, b) => a - b);
  // Scores near real cuts don't participate in accumulation: that frame's score is
  // the difference of "crossing this cut" (40~100); mixing it in would raise the
  // threshold to "only continuous frantic cutting qualifies".
  const clean = pts.filter((s) => !real.some((c) => Math.abs(c - s.t) < skipNearCut));
  // The threshold depends only on "reference footage + time"; **it has nothing to
  // do with this clip's own average change** (see the note above).
  // By default infer fps from the series' own sampling rate: stats arrive per
  // frame, so the gap is 1/fps.
  const rate = Number(fps) > 0
    ? Number(fps)
    : (pts.length > 1 && pts[pts.length - 1].t > pts[0].t
      ? (pts.length - 1) / (pts[pts.length - 1].t - pts[0].t)
      : 12);
  // Conversion: use the baseline frame rate, not actual fps (turning off
  // timeNormalize falls back to the old behavior)
  const T = INTEGRAL_REF_SCORE * (timeNormalize ? INTEGRAL_BASE_FPS : rate) * equivSeconds;

  const marks = [];
  const n = clean.length;
  const frac = new Float64Array(n);
  const t = new Float64Array(n);
  for (let i = 0; i < n; i += 1) t[i] = clean[i].t;
  if (!(T > 0)) return { marks, frac, t, T: 0 };

  let acc = 0;
  let last = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const p = clean[i];
    acc += Math.max(0, Number(p.score) || 0);
    frac[i] = Math.min(1, acc / T);
    if (acc < T) continue;
    acc = 0;                                   // on trigger: reset to zero, start accumulating again
    // Note: the minGap / near-real-cut checks only mean "this point isn't recorded";
    // **the reset has already happened** — that's established production behavior.
    // Don't "tidy it up" into check-then-reset; that would raise overall density.
    if (p.t - last < minGap) continue;
    if (real.some((c) => Math.abs(c - p.t) < skipNearCut)) continue;
    marks.push(+p.t.toFixed(3));
    last = p.t;
  }
  return { marks, frac, t, T };
}

/* ------------------------------------------------------------------ frame sequence */

/**
 * Boundaries → frame list (one frame per segment).
 *
 * Boundaries = real cuts + integral pseudo-cuts + both ends. Segments shorter
 * than `minLen` merge into the previous one: a 0.03s "segment" yields no
 * meaningful picture and just spends an extra ffmpeg run.
 *
 * `maxFrames <= 0` = **uncapped** (default). With a positive number the list
 * shrinks by "merge the shortest segments": fast-cut regions have short segments
 * and adjacent frames look most alike, so merging them loses the least; a long
 * shot has exactly one frame per segment — touching it erases the whole segment.
 *
 * Each segment carries `via`, saying what cut it out:
 *   'cut'   after a real cut — an independent shot
 *   'mark'  after an integral pseudo-cut — the picture is **continuously
 *           changing**; integration triggered and cut here
 *   'start' the very first segment of the video
 * Pseudo-cut segments should get smaller cells (see `applyMarkBoost`).
 *
 * @returns {Array<{from:number,to:number,t:number,cut:boolean,via:'cut'|'mark'|'start'}>}
 */
export function framesFromBounds({
  duration, cuts = [], marks = [], maxFrames = 0, minLen = 0.08, start = 0,
} = {}) {
  if (!(duration > 0)) throw new RangeError(`duration must be > 0, got ${duration}`);
  const rawCap = Number(maxFrames);
  // 0 / negative / non-number = uncapped. **Do not** fall back with `|| 1`: that
  // would turn "no limit" into "at most one frame"
  const cap = Number.isFinite(rawCap) && rawCap > 0 ? Math.max(1, Math.round(rawCap)) : Infinity;
  const cutSet = new Set(cuts.map((c) => +Number(c).toFixed(3)));
  const markSet = new Set(marks.map((c) => +Number(c).toFixed(3)));
  const all = [...cuts, ...marks]
    .filter((t) => Number.isFinite(t) && t > start && t < start + duration)
    .sort((a, b) => a - b);

  const bounds = [start];
  for (const t of all) {
    if (t - bounds[bounds.length - 1] >= minLen) bounds.push(t);
  }
  bounds.push(start + duration);

  let segs = [];
  for (let i = 0; i < bounds.length - 1; i += 1) {
    const from = bounds[i];
    const to = bounds[i + 1];
    if (!(to > from)) continue;
    const key = +from.toFixed(3);
    segs.push({
      from, to,
      t: (from + to) / 2,
      cut: cutSet.has(key),
      via: cutSet.has(key) ? 'cut' : (markSet.has(key) ? 'mark' : 'start'),
    });
  }
  if (segs.length === 0) {
    return [{ from: start, to: start + duration, t: start + duration / 2, cut: false, via: 'start' }];
  }

  // Merge shortest segments → until within the cap
  while (segs.length > cap) {
    let k = 0;
    for (let i = 1; i < segs.length; i += 1) {
      if (segs[i].to - segs[i].from < segs[k].to - segs[k].from) k = i;
    }
    const left = k > 0 ? segs[k - 1] : null;
    const right = k < segs.length - 1 ? segs[k + 1] : null;
    const pickLeft = left && (!right
      || (left.to - left.from) <= (right.to - right.from));
    if (pickLeft) {
      segs.splice(k - 1, 2, {
        from: left.from, to: segs[k].to, t: (left.from + segs[k].to) / 2, cut: left.cut, via: left.via,
      });
    } else if (right) {
      segs.splice(k, 2, {
        from: segs[k].from, to: right.to, t: (segs[k].from + right.to) / 2, cut: segs[k].cut, via: segs[k].via,
      });
    } else break;
  }
  return segs;
}

/**
 * **Density fallback for static long shots** (issue #87).
 *
 * The disease: density is driven by cut points alone. In a PPT / slide deck /
 * single-camera lecture there may be only 1 cut in the whole video, so it's
 * treated as "one shot" — pinned at 1 frame/cell with a 40-second cell. A dozen
 * pages flipped through in between become invisible, and the manifest gives no
 * hint, so callers believe it "succeeded".
 *
 * This isn't "cut detection not sensitive enough": slide transitions are
 * **content replacement**, not shot changes; the scanner's area threshold
 * (`cutAbs` / mc 80) was tuned for filmed footage. So what's implemented here is a
 * **time-based floor**, not threshold tuning: when cuts can't produce enough
 * density, keep at least one frame every `STATIC_SHOT_MAX_SEC` seconds.
 *
 * Only applies when "the whole window has ≤1 real cut", and frames are capped at
 * `STATIC_SHOT_MAX_FRAMES` — a 40-minute single-camera lecture must not be sliced
 * into 80 frames by time alone.
 */
export const STATIC_SHOT_MAX_SEC = 30;
export const STATIC_SHOT_MAX_FRAMES = 8;
/** Windows shorter than this get no fallback: a ten-second single shot is rightly one frame */
export const STATIC_SHOT_MIN_SEC = 60;

/**
 * Does this window need the time floor (pure function, easy to test)?
 *
 * @param {{segs?:Array<{from:number,to:number,cut?:boolean}>, duration?:number,
 *          minSec?:number, maxSec?:number}} o
 * @returns {boolean}
 */
export function needsTimeFloor({ segs = [], duration = 0, minSec = STATIC_SHOT_MIN_SEC,
  maxSec = STATIC_SHOT_MAX_SEC } = {}) {
  if (!(duration >= minSec)) return false;
  const realCuts = segs.filter((s) => s?.cut === true).length;
  if (realCuts > 1) return false;                       // density is computable, don't interfere
  return segs.some((s) => (Number(s.to) - Number(s.from)) > maxSec);
}

/**
 * Split over-long segments by time (pure function; input untouched).
 *
 * Each round picks the **currently longest** segment and splits it once into
 * "just enough equal parts", until all are ≤ `maxSec` or total frames hit `cap`.
 * New segments get `via: 'time'` (the manifest uses it to say "this segment came
 * from the time floor"); only the first part inherits the original `cut` flag.
 *
 * **Why not "halve every time"** (issue #89): bisection stops at "≤ maxSec **or**
 * cap hit", and hitting the cap leaves oversized cells — while the manifest keeps
 * claiming `≤maxSec each`. A measured 39.6s cell means a downstream model doing
 * math on that claim gets its accounting wrong. Need-based even splitting: a 90s
 * segment to be ≤30s is split into 3 in one go — not 45+45 first then each once
 * more (4 parts); it satisfies the cap while spending one slot less, so hitting
 * the cap is rarer. If it does get hit, that's fine: `splitStaticShots` only
 * promises best effort and the manifest reports **the actually longest cell**.
 *
 * @param {Array<{from:number,to:number,cut?:boolean,via?:string}>} segs
 * @param {{maxSec?:number, cap?:number}} [o]
 */
export function splitStaticShots(segs, { maxSec = STATIC_SHOT_MAX_SEC,
  cap = STATIC_SHOT_MAX_FRAMES } = {}) {
  if (!Array.isArray(segs) || segs.length === 0) return segs;
  const limit = Math.max(1, Math.min(Number(cap) || segs.length, 64));
  if (segs.length >= limit) return segs;
  const out = segs.map((s) => ({ ...s }));
  let guard = 0;
  while (out.length < limit && guard < 64) {
    guard += 1;
    let k = -1;
    for (let i = 0; i < out.length; i += 1) {
      const len = out[i].to - out[i].from;
      if (len > maxSec && (k === -1 || len > out[k].to - out[k].from)) k = i;
    }
    if (k === -1) break;                                 // no oversized segments left
    const s = out[k];
    const len = s.to - s.from;
    if (!(len > 0)) break;
    // How many parts this segment needs to get ≤ maxSec (at least 2); when short
    // of budget, use whatever is left
    const want = Math.max(2, Math.min(Math.ceil(len / maxSec - 1e-9), limit - out.length + 1));
    out.splice(k, 1, ...evenSplit(s, want));
  }
  return out;
}

/** Split one segment into `k` equal parts; endpoints keep their exact values so rounding error doesn't accumulate into total duration */
function evenSplit(s, k) {
  const parts = [];
  const step = (s.to - s.from) / k;
  for (let j = 0; j < k; j += 1) {
    const from = j === 0 ? s.from : s.from + step * j;
    const to = j === k - 1 ? s.to : s.from + step * (j + 1);
    parts.push({
      ...s, from, to,
      t: (from + to) / 2,
      cut: j === 0 ? s.cut : false,
      via: 'time',
    });
  }
  return parts;
}

/**
 * **Frames cut by integral pseudo-cut-points get their tier raised by
 * `MARK_BOOST` (3).**
 *
 * A real cut means "shot change"; a pseudo-cut means "this stretch kept changing
 * and integration had to trigger" — the latter has no hard boundary, so one frame
 * represents very little time; give it a smaller cell (1/1 → 1/4, 1/4 → 1/7).
 *
 * Applied **before** `applyStrategy`: strategies are a global bias (quality bumps
 * everything one tier), while the pseudo-cut bonus is content-driven. Stacking the
 * two keeps "moving segments" finer than their surroundings under any strategy.
 */
export const MARK_BOOST = 3;

export function applyMarkBoost(tiers, segs, boost = MARK_BOOST) {
  return tiers.map((t, i) => {
    const n = Number(t);
    if (n === 0) return 0;                     // free-size padding frames don't take the tier bonus
    const extra = segs[i]?.via === 'mark' ? boost : 0;
    return Math.max(TIER_MIN, Math.min(TIER_MAX, (Number.isFinite(n) ? n : TIER_MIN) + extra));
  });
}

/**
 * **Tier mapping table**: the model says directly, "put original tier-1 frames at
 * tier 3, and treat everything from tier 5 up as tier 4".
 *
 * This is the final gate, applied after `applyStrategy` — the earlier chain
 * (cut density → tiers → strategy) is the algorithm's own judgment; this is the
 * caller's override and its word is final:
 *
 *     { 1: 3, 2: 2, 5: 4, 6: 4, 7: 4, 8: 4 }   // enlarge long shots, merge all fast cuts to 1/4
 *     { 1: 1, 2: 1 }                            // keep only two tiers, leave the rest
 *
 * **Tiers not listed stay as-is** (they don't "disappear"); padding frames
 * (tier 0) are not mapped.
 * Mapping several tiers to one = merging visual sizes; mapping everything to 1 =
 * every frame full-size (image count explodes, and the manifest will report it).
 *
 * @param {number[]} tiers
 * @param {Record<number|string, number>|null} map
 * @returns {number[]}
 */
export function applyTierMap(tiers, map) {
  if (!map || typeof map !== 'object') return tiers;
  const norm = {};
  for (const [k, v] of Object.entries(map)) {
    const from = Math.round(Number(k));
    const to = Math.round(Number(v));
    if (from >= TIER_MIN && from <= TIER_MAX && to >= TIER_MIN && to <= TIER_MAX) norm[from] = to;
  }
  if (Object.keys(norm).length === 0) return tiers;
  return tiers.map((t) => {
    const n = Math.round(Number(t));
    if (n === 0) return 0;                    // free-size frames are not mapped
    return norm[n] ?? n;
  });
}

/** Tier distribution, for the manifest: `{1:2, 3:8, 4:5}`. */
export function tierHistogram(tiers) {
  const out = {};
  for (const t of tiers) out[t] = (out[t] ?? 0) + 1;
  return out;
}

/**
 * Readability classes: the manifest uses them to say "can you read this cell",
 * not just report two numbers.
 * The measure is **pixels**, not ratios — changing the canvas size must not change
 * the "illegible" verdict.
 *
 *   text        480×270 and up, text is legible
 *   scene       320×180 and up, faces and actions recognizable
 *   shot        160×90 and up, "same shot or not" distinguishable
 *   composition anything smaller is just color blocks
 */
export function readabilityOf(w, h) {
  const area = (Number(w) || 0) * (Number(h) || 0);
  if (w >= 480 && h >= 270) return 'text';
  if (area >= 320 * 180) return 'scene';
  if (area >= 160 * 90) return 'shot';
  return 'composition';
}
