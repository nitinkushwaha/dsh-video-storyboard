/**
 * pack.js — variable-size storyboard packing: lay N cells onto a square canvas at 1/k tiers,
 * maximizing occupancy.
 *
 * Each cell may take a different size (1/1…1/8, continuously scalable to an adjacent tier), laid out
 * row by row in a streaming fashion; the last row can end short without wasting whole cell slots.
 * **Frame timing never moves**: cell i holds frame i.
 *
 * Geometry conventions (identical to the Python prototype pack_squares/):
 *   - squares are packed inside a **normalized square container** [0,1]²; a cell's side s is its
 *     "share of the container width"
 *   - row height = the largest side in that row; cells align to the row's top edge
 *   - tier k has side 1/k, scalable within [1/(k+1), 1/(k-1)]; 1/2 never grows, 1 only shrinks to 1/2
 *
 * Back to pixels: cells are squares → multiplying by width/height turns them into width:height
 * rectangles. So as long as **source aspect = canvas aspect**, cells stay undistorted; any other
 * ratio is just a different width/height away.
 *
 * ## Why portrait works too (measured in #91)
 *
 * Packing happens entirely inside a **normalized square**; the canvas ratio is only multiplied in at
 * the last step, `toRects`: cells are square and the whole square container is stretched to
 * width:height — every cell goes through the same linear transform, so aspect ratios are conserved.
 * Hence at any canvas ratio: each cell's pixel aspect always equals the canvas ratio (= source
 * aspect, no distortion), and occupancy/bin count depend only on the tier sequence. Measured on
 * synthetic footage of a 64s clip, 8 frames at tier 1/2 ×8:
 *
 *   16:9 → 798×443, 1 bin, 97.4% occupancy, smallest cell 399×222
 *   9:16 → 420×738, 1 bin, 97.4% occupancy, smallest cell 210×369   ← aspect ratios simply swap
 *
 * Conversely, a **non-square grid is impossible here**: laying 9:16 cells out as m columns × n rows
 * gives 9:16 cells only when m=n (otherwise the frame must be cropped). So "row-streaming + square
 * cells" is not laziness — it is the only aspect-preserving solution.
 * What actually depends on aspect ratio is **canvas size** (how the billing grid lands), and that
 * lives in `tiers.fitCanvas`.
 */

import { DEFAULT_BIN_COST } from './tiers.js';


/** Tiers allowed to "grow" (1 and 1/2 never grow: they are already "full-frame"). */
export const DEFAULT_GROW = Object.freeze([3, 4, 5, 6, 7, 8]);
/** Height-grid precision: how many shares the container width is split into. 840 = lcm(1..8) so every tier stays integral. */
export const UNIT = 840;

/**
 * Aspect-ratio tolerance: the widest cell in a row may be squeezed to `1/(1+τ)` and the narrowest
 * stretched to `1/(1−τ)` while still counting as "the same cell".
 *
 * 0.3 was set from measurement: on mixed-tier footage, going 0.2 → 0.3 cuts the bin count by 4.7%
 * and 0.35 can reach -15%, while at 0.3 the flattest cell is 1.3:1 (barely noticeable to the eye).
 * Going further (0.5 / 0.6) would cut bins more, but cells flatten to 1.5~1.6:1 and visibly distort —
 * that trade-off belongs to the caller.
 */
export const DEFAULT_STRETCH = 0.3;

/**
 * Side-length interval for tier k (in UNIT units).
 *
 *   k=1  [1/2, 1]     — the full frame may only shrink to half (two tier-1 cells sit exactly side by side)
 *   k=2  [1/3, 1/2]   — may only shrink (1/2 is the "still legible" ceiling)
 *   k≥3  [1/(k+1), 1/(k-1)] — continuous values between adjacent tiers
 */
/** Free size (for filler cells): the side may take any value between 1/12 and 1/1, decided by the packer. */
export const FREE = 0;

export function bounds(k, grow = DEFAULT_GROW) {
  // FREE tier: there is no "tier" here — only a physical floor (smaller and the picture becomes
  // unreadable) and a ceiling (the whole frame).
  // The floor is set very small: filler cells exist to plug gaps, filling whatever sliver remains
  // (1/24 ≈ 33px; any smaller and the picture is unreadable).
  // The ceiling is capped at 1/2: a free cell allowed to grow full-frame grabs space elsewhere in
  // the layout (observed in practice).
  if (k === FREE) return [UNIT / 24, UNIT / 2];
  const lo = UNIT / (k + 1);
  const up = k >= 3 && grow.includes(k) ? UNIT / (k - 1) : UNIT / k;
  return [lo, up];
}

/**
 * Candidate layouts for one row (a run of consecutive cells).
 * @param {number[]} tiers tier of each cell in this row
 * @param {number[]} grow tiers allowed to grow one step up
 * @param {number} stretch per-cell stretch factor (only takes effect within the `cropX/cropY` budget)
 * @param {boolean} fillRows when false, do not force-fill the remaining width
 * @param {{cropX:number, cropY:number}} crop allowed **cropping** budget (as a fraction of one cell)
 * @returns {Array<{c:number, A:number, s:number[]}>} c=row height (UNIT), A=in-row area, s=side of each cell
 */
const ROW_CACHE = new Map();
const ROW_CACHE_MAX = 20000;

export function rowOptions(tiers, grow = DEFAULT_GROW, stretch = DEFAULT_STRETCH, fillRows = true,
  crop = DEFAULT_CROP) {
  // **Clamp stretch into the crop budget first**, then build the cache key: the same stretch with a
  // different budget is not the same candidate.
  // (This mapping matches see-now's pack.js exactly — both packages carry their own copy, and the
  // semantics must stay identical word for word.)
  const st = effectiveStretch(stretch, crop);
  // **The key must cover every parameter that affects the result** (#64): it used to encode only
  // the boolean "stretch > 0.15" and left `grow` out entirely — so a call allowing growth and one
  // disallowing it hit the same cached candidate and got a row height computed for other settings
  // (flat row height depends directly on the exact stretch value).
  // Incidentally: the old numeric key `key = key * 9 + tiers[i]` kept multiplying, and at 60 cells
  // it blew past Number's safe-integer range long before — collisions were only a matter of time.
  // Switched to a string key; correctness first.
  const key = `${tiers.join(',')}|${grow.join(',')}|${st}|${fillRows ? 1 : 0}`;
  const hit = ROW_CACHE.get(key);
  if (hit !== undefined) return hit;
  const val = rowOptionsRaw(tiers, grow, st, fillRows);
  if (ROW_CACHE.size > ROW_CACHE_MAX) ROW_CACHE.clear();
  ROW_CACHE.set(key, val);
  return val;
}

/** Default: no cell may be cropped at all. For stretching to apply, the caller must provide a "how much may be cropped" budget. */
export const DEFAULT_CROP = Object.freeze({ cropX: 0, cropY: 0 });

/**
 * Crop budget → allowed stretch factor.
 *
 * Stretching a cell `s`× taller means cover-cropping `1 − 1/(1+s)`. So "crop at most c" ⇔ "stretch
 * at most c/(1−c)": 0.1 → 0.111, 0.3 → 0.429. **A budget of 0 always yields 0** — that is the
 * default "never crop a cell".
 *
 * Why convert instead of "generate rows, then discard over-budget ones": discarding kills the whole
 * row (its within-budget layouts included), so with a 0.1 budget the same tier sequence fits only
 * 7 frames — worse than not cropping at all (9). Clamping stretch up front keeps the row and just
 * stretches it less — monotonic and explainable.
 */
export function stretchForCrop(crop) {
  const c = Math.max(0, Math.min(0.9, Math.max(Number(crop?.cropX) || 0, Number(crop?.cropY) || 0)));
  return c / (1 - c);
}

/** **crop is a hard ceiling**: however large a stretch the caller passes, actual stretching never exceeds the budget. */
export function effectiveStretch(stretch, crop = DEFAULT_CROP) {
  return Math.max(0, Math.min(Number(stretch) || 0, stretchForCrop(crop)));
}

function rowOptionsRaw(tiers, grow, stretch, fillRows = true) {
  const cs = tiers.map((k) => (k === FREE ? UNIT / 4 : UNIT / k));
  const los = tiers.map((k) => bounds(k, grow)[0]);
  const his = tiers.map((k) => bounds(k, grow)[1]);
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  if (sum(los) > UNIT + 1e-9) return [];

  const out = [];
  if (sum(cs) <= UNIT) out.push({ c: Math.max(...cs), A: sum(cs.map((x) => x * x)), s: cs });
  // `fillRows=false`: **do not force this row to fill the width**. Cells keep their tier sizes and
  // whatever width is left stays empty; just wrap to the next row (the top-to-bottom, left-to-right
  // streaming layout the user asked for). Only the "original size" candidate remains in this case.
  if (!fillRows) return out;

  // Binary-search the row height, pulling shorter cells up to it so the total width is exactly UNIT
  let s;
  if (sum(his) < UNIT - 1e-9) {
    s = his.slice();                        // even at max size they cannot fill the width
  } else {
    let a = 0, b = Math.max(...his);
    for (let i = 0; i < 24; i += 1) {
      const m = (a + b) / 2;
      const tot = tiers.reduce((acc, _, j) => acc + Math.min(Math.max(m, los[j]), his[j]), 0);
      if (tot < UNIT) a = m; else b = m;
    }
    s = tiers.map((_, j) => Math.min(Math.max(b, los[j]), his[j]));
    const tot = sum(s);
    if (tot > UNIT) s = s.map((v) => (v * UNIT) / tot);
  }
  const c = Math.max(...s);
  const A = sum(s.map((v) => v * v));
  if (!out.length || Math.abs(out[0].c - c) > 1e-9 || Math.abs(out[0].A - A) > 1e-9) {
    out.push({ c, A, s });
  }

  // 3) **In-row stretch**: each cell is stretched vertically up to the row height (aspect change
  //    <= stretch). Feasibility condition: "widest cell / narrowest cell <= (1+stretch)²":
  //      the widest is squeezed to h/w = 1/(1+τ) (exactly exhausting τ)
  //      the narrowest is stretched to h/w = (wmax/wmin)/(1+τ), which must stay <= 1+τ
  //      ⇒ wmax/wmin <= (1+τ)²
  //    It used to be written (1+τ)/(1−τ): at τ=0.2 that is 1.5 > 1.44, and the narrowest cell
  //    actually got stretched to 1.25 (+25%); at τ=0.3 it reached 1.43 (+43%) — half again more
  //    than the promised "at most 30% distortion".
  //    Tightened after fuzzing 400 random tier sequences that measured up to 33.6%.
  if (stretch > 0 && s.length > 1) {
    const wmax = Math.max(...s), wmin = Math.min(...s);
    const lim = (1 + stretch) * (1 + stretch);
    if (wmax <= wmin * lim + 1e-9) {
      const c2 = wmax / (1 + stretch);
      const A2 = c2 * sum(s);                    // area = row height × actually occupied width (never over-report when not full-width)
      if (!out.some((o) => Math.abs(o.c - c2) < 1e-9 && Math.abs(o.A - A2) < 1e-9)) {
        out.push({ c: c2, A: A2, s, flat: true });
      }
    }
  }
  return out;
}

/** Precompute: ropt[i][ln-1] = candidates for the row seq[i..i+ln). The DP inner loop only looks up. */
export function precompute(tiers, grow = DEFAULT_GROW, stretch = DEFAULT_STRETCH, fillRows = true,
  crop = DEFAULT_CROP) {
  const n = tiers.length;
  const ropt = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i += 1) {
    for (let ln = 1; ln <= 8 && i + ln <= n; ln += 1) {
      const opts = rowOptions(tiers.slice(i, i + ln), grow, stretch, fillRows, crop);
      if (!opts.length) break;                 // a longer row would only be wider
      ropt[i].push(opts);
    }
  }
  return ropt;
}

/**
 * Exact DP: given a tier sequence, find the row-based layout with the highest occupancy.
 *
 * The objective is `Σarea − binCount × areaPerBin × binCost`.
 * That binCost is **the cost of the bin itself**: every extra image costs another image's price
 * (billed by pixels; see tiers.imageTokens).
 * Values live in `tiers.BIN_COST` (per strategy); when not passed, `DEFAULT_BIN_COST` = the
 * `standard` tier applies.
 * These numbers are still tuned against the old accounting (384/image); re-estimating under
 * pixel-based pricing is future work (plan P3) — leave them alone for now.
 * So when two layouts tie on occupancy, the one with fewer bins must win. Without it,
 * `[1,1]` packs as "two images at 100% each", while the right answer is "two 1/2 side by side in
 * one image".
 *
 * @returns {{bins:number, fill:number, area:number,
 *            cells:Array<{x:number,y:number,w:number,h:number,t:number,f:number,bin:number}>}}
 *          x/y/w/h are normalized coordinates (0..1, y relative to this bin), t=tier, f=actual scale factor
 */
export function solve(tiers, {
  grow = DEFAULT_GROW, mu = 1, stretch = DEFAULT_STRETCH, binCost = DEFAULT_BIN_COST, fillRows = true,
  crop = DEFAULT_CROP,
} = {}) {
  const n = tiers.length;
  if (!n) return { bins: 0, fill: 0, cells: [], area: 0 };
  // **Rebuild geometry with the same stretch used to generate candidates**: clamping only one side
  // produces images where "the DP thinks 10% is cropped while 30% actually is".
  const st = effectiveStretch(stretch, crop);
  const ropt = precompute(tiers, grow, st, fillRows, crop);
  const CAP = UNIT;                     // square container: total row height <= 1
  const BIN = UNIT * UNIT;              // area of one bin
  const CLOSE = BIN * binCost;          // the real cost of closing a bin

  /** dp[i] = Map(cumulative row height -> [score, areaSum, back]) */
  const dp = Array.from({ length: n + 1 }, () => new Map());
  dp[0].set(0, [0, 0, null]);

  for (let i = 0; i < n; i += 1) {
    const cur = dp[i];
    if (!cur.size) continue;
    // close a bin in place
    let bc = -Infinity, bestA = 0, bC = null;
    for (const [C, [v, a]] of cur) {
      const v2 = v - CLOSE;
      if (v2 > bc) { bc = v2; bestA = a; bC = C; }
    }
    if (bC !== null && !cur.has(0)) cur.set(0, [bc, bestA, { close: bC }]);

    for (const [C, [v, a]] of [...cur]) {
      for (let ln = 1; ln <= ropt[i].length; ln += 1) {
        const j = i + ln;
        const tgt = dp[j];
        for (const opt of ropt[i][ln - 1]) {
          const ci = Math.round(opt.c);
          let nC = C + ci;
          let nv = v + mu * opt.A;
          const na = a + opt.A;
          if (nC > CAP) { nv -= CLOSE; nC = ci; }
          const old = tgt.get(nC);
          if (!old || nv > old[0]) tgt.set(nC, [nv, na, { i, C, s: opt.s, flat: !!opt.flat, c: opt.c }]);
        }
      }
    }
  }

  let bestV = -Infinity, bestRec = null;
  for (const [C, [v, a]] of dp[n]) {
    const v2 = v - CLOSE;
    if (v2 > bestV) { bestV = v2; bestRec = [v2, a, C]; }
  }
  const [, aSum] = bestRec;
  let C = bestRec[2];

  // backtrack
  const rows = [];
  let i = n;
  while (i > 0) {
    const st = dp[i].get(C)?.[2];
    if (!st) break;
    if (st.close !== undefined) { C = st.close; continue; }
    rows.push({ i0: st.i, s: st.s, flat: st.flat, c: st.c });
    i = st.i;
    C = st.C;
  }
  rows.reverse();

  const cells = [];
  let binH = 0;
  let bin = 0;
  rows.forEach(({ i0, s, flat, c }) => {
    const rowH = flat ? c : Math.max(...s);          // stretched row: uniformly raised to the row height
    const cN = rowH / UNIT;
    if (binH + cN > 1 + 1e-9) { binH = 0; bin += 1; }
    let x = 0;
    s.forEach((sv, k) => {
      const tier = tiers[i0 + k];
      // **Per-cell partial stretch**: row height unchanged, each cell may stretch up to
      // (1+stretch)× its own size, and whatever still falls short of the row height stays empty.
      // Previously there were only two modes, "whole row flat / whole row unstretched", so rows
      // whose width ratio exceeded (1+τ)/(1−τ) could not reclaim any gap — and in mixed tiers
      // those rows are where most of the gaps live.
      // This is **pure post-processing**: it changes neither row partitioning nor bin count; it
      // only fills in whitespace that already exists.
      const hh = flat ? rowH : Math.min(rowH, sv * (1 + st));
      cells.push({
        x: x / UNIT,
        y: binH,
        w: sv / UNIT,
        h: hh / UNIT,
        s: sv / UNIT,                                 // legacy field kept for compatibility
        stretch: sv / hh,                             // width/height (1 = square cell)
        t: tier,
        f: (sv * tier) / UNIT,
        bin,                                          // which image (0-based)
        seq: cells.length,                            // timing (= frame index - 1)
      });
      x += sv;
    });
    binH += cN;
  });

  // Bin count and occupancy are always computed from the **rebuilt real geometry**, so DP
  // bookkeeping can never disagree with rendering
  const binsReal = cells.length ? Math.max(...cells.map((c) => c.bin)) + 1 : 0;
  const areaReal = cells.reduce((acc, c) => acc + c.w * c.h, 0);
  return {
    bins: binsReal, fill: binsReal ? areaReal / binsReal : 0, cells, area: areaReal,
  };
}

/**
 * Auto-pick a tier sequence: for a fixed cell count, enumerate combinations of "several large
 * tiers + several small tiers" and keep the one with the highest occupancy (both orders tried:
 * large-first / small-first).
 * @param {number} n number of cells
 * @param {object} [opts]
 * @param {number[]} [opts.tiers] pick only among these tiers (default 2..8)
 */
export function bestPlan(n, { grow = DEFAULT_GROW, tiers = [2, 3, 4, 5, 6, 7, 8] } = {}) {
  let best = null;
  const push = (seq, tag) => {
    const plan = solve(seq, { grow });
    if (!best || plan.fill > best.fill + 1e-12) best = { ...plan, seq, tag };
  };
  // 1) all cells in the same tier
  for (const k of tiers) push(new Array(n).fill(k), `all-1/${k}`);
  // 2) two adjacent tiers mixed (large-first / small-first)
  for (let ki = 0; ki < tiers.length - 1; ki += 1) {
    const big = tiers[ki];
    const small = tiers[ki + 1];
    for (let a = 1; a < n; a += 1) {
      push([...new Array(a).fill(big), ...new Array(n - a).fill(small)], `mix-${a}x1/${big}`);
      push([...new Array(n - a).fill(small), ...new Array(a).fill(big)], `mix-${a}x1/${big}-tail`);
    }
  }
  return best;
}

/**
 * Normalized cells → pixel rects.
 * @param {Array} cells the cells from solve() (may pass just one bin's worth)
 * @param {{width:number, height:number, gutter?:number, bin?:number|null}} o
 *        width/height set the canvas size; their ratio = each cell's picture aspect
 *        when bin is given, only that bin's cells are taken
 */
export function toRects(cells, { width, height, gutter = 0, bin = null } = {}) {
  const list = bin === null ? cells : cells.filter((c) => c.bin === bin);
  const out = list.map((c, idx) => ({
    ...c,
    // numbering is **global**: continuous across bins; bin 2 keeps counting from cell 17
    index: Number.isInteger(c.seq) ? c.seq + 1 : idx + 1,
    px: Math.round(c.x * width) + gutter,
    py: Math.round(c.y * height) + gutter,
    pw: Math.max(1, Math.round((c.w ?? c.s) * width)),
    ph: Math.max(1, Math.round((c.h ?? c.s) * height)),
  }));
  // Rounding can leave adjacent cells 1px apart (overlap/gap). Fix each direction once, touching
  // only 1~2px:
  //   horizontal — snap each cell's left edge to the previous cell's right edge within a row;
  //   vertical — snap the next row's top edge to this row's bottom edge (otherwise adjacent rows
  //   overlap by 1px and the later-drawn row paints over the earlier one).
  const rows = new Map();
  out.forEach((c) => {
    // Group cells of the same visual row by their **rounded top edge** (same rule as the vertical
    // pass below); h must NOT be part of the key: within a mixed-tier row every cell has a
    // different height, so keying on h would split tier-0 filler cells from their big neighbors
    // into two groups and the 1px overlap left by rounding could never be repaired.
    const k = c.py;
    if (!rows.has(k)) rows.set(k, []);
    rows.get(k).push(c);
  });
  for (const row of rows.values()) {
    row.sort((a, b) => a.px - b.px);
    for (let i = 1; i < row.length; i += 1) {
      const prev = row[i - 1];
      const cur = row[i];
      const edge = prev.px + prev.pw;
      if (Math.abs(cur.px - edge) <= 2) {
        cur.pw = Math.max(1, cur.pw + cur.px - edge);
        cur.px = edge;
      }
    }
  }
  const tops = [...new Set(out.map((c) => c.py))].sort((a, b) => a - b);
  let prevBottom = null;
  for (const top of tops) {
    const line = out.filter((c) => c.py === top);
    if (prevBottom !== null && top < prevBottom && prevBottom - top <= 2) {
      const shift = prevBottom - top;
      for (const c of line) {
        c.py += shift;
        c.ph = Math.max(1, c.ph - shift);
      }
    }
    prevBottom = Math.max(...line.map((c) => c.py + c.ph));
  }
  // Even after the row-height/rounding fixes, the last row can still overrun the canvas by 1px
  // because of Math.round; rendering would then clip the bottom/right edge. Clamp everything back
  // inside the canvas, keeping at least 1px of width/height.
  const maxW = Math.max(1, Math.floor(width));
  const maxH = Math.max(1, Math.floor(height));
  for (const c of out) {
    c.px = Math.max(0, Math.min(maxW - 1, c.px));
    c.py = Math.max(0, Math.min(maxH - 1, c.py));
    c.pw = Math.max(1, Math.min(c.pw, maxW - c.px));
    c.ph = Math.max(1, Math.min(c.ph, maxH - c.py));
  }
  return out;
}
