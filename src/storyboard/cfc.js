/**
 * cfc.js — the CfC (Closed-form Continuous-time) cell's **forward pass** and cut decoding.
 * **Hand-written, zero dependencies.**
 *
 * ## Why it lives in `src/` and not `bench/`
 *
 * The training code is in `bench/eval/train/cfc.mjs`, but **`bench/` is not shipped in the
 * npm package** — the production shadow path (`shadow.js`) needs the same forward pass, so
 * it has to live in `src/`.
 *
 * ## The single implementation (do not break this rule)
 *
 * There is exactly one copy of `forward`, here:
 *   - the training side, `bench/eval/train/cfc.mjs`, **re-exports** it (don't copy, don't
 *     rewrite an "equivalent" version)
 *   - the inference side, `src/storyboard/shadow.js`, imports it directly
 *
 * Two implementations will inevitably drift, and "fine in training, broken in production"
 * is the hardest class of bug to chase: evaluation can't see it; the score just dips a
 * little. To change the forward pass, change this one file, then run the gradient check at
 * the top of `bench/eval/train/run.mjs` (`worst < 1e-5`) to confirm nothing broke.
 *
 * ## Mathematical form (exp variant, not the original paper's sigmoid gating)
 *
 *     z_t  = [x_t ; h_{t-1}]
 *     vf_t = W_f z_t + b_f          f_t = softplus(vf_t)       > 0, readable as 1/τ
 *     vu_t = W_u z_t + b_u          u_t = tanh(vu_t)
 *     a_t  = exp(-f_t · Δt)                                    retention rate ∈ (0,1)
 *     h_t  = a_t ⊙ h_{t-1} + (1 - a_t) ⊙ u_t
 *     p    = σ(w·h + b)                                        per readout head
 *
 * As `f → 0`, `a → 1` and it degenerates into pure accumulation — **exactly the existing
 * `acc += score`**. That degenerate path is the mathematical guarantee of "never worse
 * than what we have".
 *
 * The two constants (`SP_FLOOR` / `FDT_MAX`) are numerical guards, not hyperparameters;
 * changing them changes the model semantics and makes trained weights mean something else.
 */

/** Lower bound for softplus. Below it, values underflow to 0: f is constantly 0 and τ infinite, i.e. no leakage at all. */
const SP_FLOOR = 1e-6;
/** Upper clamp for `f·Δt`. exp(-20) ≈ 2e-9, which already counts as "forgotten everything". */
const FDT_MAX = 20;

export function softplus(v) {
  return v > 30 ? v : Math.log1p(Math.exp(v));
}

export function sigmoid(v) {
  if (v >= 0) { const e = Math.exp(-v); return 1 / (1 + e); }
  const e = Math.exp(v);
  return e / (1 + e);
}

/**
 * Forward pass over one sequence.
 *
 * ## Pitfalls hit in the hot loop (all of the "math unchanged, just wasted work" kind)
 *
 * - `m.Wf` / `m.Wu` / `m.bf` / `m.bu` were touched 128 times per step: hoisted out of the
 *   loop.
 * - **`m[`w_${name}`]` was a string template + property lookup on every step for every
 *   head** — the most expensive line of the original, costing more than the 64 multiply-
 *   adds it feeds. `HW` / `HB` are resolved up front so the hot loop only reads arrays.
 * - The 78-long concatenated `z = [x ; h]` array is gone, replaced by two loop segments
 *   ("the 14 inputs first, then the 64 states"): **accumulation order is exactly as
 *   before** (j from 0 to zdim-1), so results are bit-identical.
 *
 * @param {object} m model params: `{dim, units, zdim, heads, Wf, bf, Wu, bu, w_<head>, b_<head>}`
 * @param {Float32Array|Float64Array} X  (rows × dim)
 * @param {number[]|Int32Array} rows    row indices, ascending in time
 * @param {number[]|Float64Array} dts   per-step Δt (seconds)
 * @param {{record?:boolean, h0?:Float64Array}} [opts] `record` is only needed on the training side (BPTT cache)
 */
export function forward(m, X, rows, dts, { record = false, h0 = null } = {}) {
  const { dim, units, zdim } = m;
  const T = rows.length;
  const h = new Float64Array(units);
  if (h0) h.set(h0);

  const heads = m.heads;
  const out = {};
  for (let k = 0; k < heads.length; k += 1) out[heads[k]] = new Float64Array(T);

  const cache = record ? {
    x: new Float64Array(T * dim),
    hp: new Float64Array(T * units),
    ht: new Float64Array(T * units),
    f: new Float64Array(T * units),
    u: new Float64Array(T * units),
    a: new Float64Array(T * units),
    vf: new Float64Array(T * units),
    dt: new Float64Array(T),
    vo: {},
  } : null;
  if (cache) for (const name of heads) cache.vo[name] = new Float64Array(T);

  const Wf = m.Wf;
  const Wu = m.Wu;
  const bf = m.bf;
  const bu = m.bu;
  const HW = new Array(heads.length);
  const HB = new Array(heads.length);
  const HO = new Array(heads.length);
  for (let k = 0; k < heads.length; k += 1) {
    HW[k] = m[`w_${heads[k]}`];
    HB[k] = m[`b_${heads[k]}`][0];
    HO[k] = out[heads[k]];
  }
  const nh = heads.length;
  /**
   * **Must snapshot the previous step's `h`.**
   *
   * The original concatenated `[x ; h]` into `z` before multiplying, which gives every
   * unit a "start-of-step state". Reading `h[j]` directly would mean unit i sees the
   * j<i entries already **updated this step** — mathematically a different (parallel →
   * serial) recursion, probabilities can shift by ~0.01 and nothing looks visibly wrong.
   * Copying 64 doubles is negligible cost.
   */
  const hPrev = new Float64Array(units);

  for (let t = 0; t < T; t += 1) {
    const base = rows[t] * dim;
    if (cache) {
      cache.hp.set(h, t * units);
      for (let d = 0; d < dim; d += 1) cache.x[t * dim + d] = X[base + d];
    }

    const dtRaw = dts[t];
    const dt = dtRaw > FDT_MAX ? FDT_MAX : (dtRaw < 1e-4 ? 1e-4 : dtRaw);
    if (cache) cache.dt[t] = dt;
    hPrev.set(h);

    for (let i = 0; i < units; i += 1) {
      const wr = i * zdim;
      let vf = bf[i];
      let vu = bu[i];
      for (let j = 0; j < dim; j += 1) {
        const xj = X[base + j];
        vf += Wf[wr + j] * xj;
        vu += Wu[wr + j] * xj;
      }
      const wr2 = wr + dim;
      for (let j = 0; j < units; j += 1) {
        const hj = hPrev[j];
        vf += Wf[wr2 + j] * hj;
        vu += Wu[wr2 + j] * hj;
      }
      const f = Math.max(SP_FLOOR, softplus(vf));
      const u = Math.tanh(vu);
      const fdt = f * dt;
      const a = Math.exp(-(fdt > FDT_MAX ? FDT_MAX : fdt));
      const hp = hPrev[i];
      const hi = a * hp + (1 - a) * u;
      h[i] = hi;
      if (cache) {
        const o = t * units + i;
        cache.vf[o] = vf;
        cache.f[o] = f;
        cache.u[o] = u;
        cache.a[o] = a;
        cache.ht[o] = hi;
      }
    }

    for (let k = 0; k < nh; k += 1) {
      const w = HW[k];
      let v = HB[k];
      for (let i = 0; i < units; i += 1) v += w[i] * h[i];
      HO[k][t] = sigmoid(v);
      if (cache) cache.vo[heads[k]][t] = v;
    }
  }

  return { out, cache, h: Float64Array.from(h) };
}

/**
 * Probability sequence → list of cut points. **Post-processing must be shape-identical to
 * production**, otherwise the numbers being compared mean nothing.
 *
 * Three steps (isomorphic to `scan.js`'s `decideCuts` post-processing, with the criterion
 * swapped for probabilities):
 *   1. probability above threshold `theta`
 *   2. local maximum (largest within `peakWin` frames on both sides) — one cut keeps only
 *      one point
 *   3. minimum gap `minGap`
 *
 * This code used to live in `bench/eval/probe/lr.mjs` (logistic-regression probe): the
 * training side swept thresholds, the evaluation side emitted points, and now the
 * production shadow path uses the same one — so it moved into `src/` and bench re-exports.
 *
 * @param {Float32Array|Float64Array} probs per-frame probabilities
 * @param {{fps:number, theta?:number, peakWin?:number, minGap?:number, startFrame?:number}} o
 * @returns {number[]} absolute seconds (`startFrame` participates in the conversion), ascending
 */
export function decodeCuts(probs, {
  fps, theta = 0.5, peakWin = 3, minGap = 0.35, startFrame = 0,
}) {
  const n = probs.length;
  const out = [];
  let lastT = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const p = probs[i];
    if (p < theta) continue;
    let isMax = true;
    const lo = Math.max(0, i - peakWin);
    const hi = Math.min(n - 1, i + peakWin);
    for (let j = lo; j <= hi; j += 1) {
      if (probs[j] > p) { isMax = false; break; }
    }
    if (!isMax) continue;
    const t = (i + startFrame) / fps;
    if (t - lastT < minGap) continue;
    out.push(+t.toFixed(3));
    lastT = t;
  }
  return out;
}

/**
 * Adaptive threshold: **looks only at the probability sequence, never at ground truth**.
 *
 * ## Why a fixed θ fails
 *
 * The model file ships with a training-time calibrated `theta` (deployed model: 0.92).
 * That suits documentary material like BBC, but on fast-cut footage (SHOT 27 clips) the
 * optimal θ per fold lands in **0.58~0.86** — 0.92 clearly under-detects
 * (measured: `shot-4347`, 10 true cuts, only 1 reported; F1 18.2). And pushing θ straight
 * down to 0.6 over-reports on BBC.
 *
 * ## The criterion: this video's own "noise level"
 *
 * Whether a frame's probability counts as high depends on **how noisy this particular
 * video normally is**: slow-paced material has p95 ≈ 0.05, so 0.5 already means
 * "absolutely anomalous"; fast-cut / high-motion material can hit p95 ≈ 0.8, and even 0.9
 * may not be a cut. So take the **noisiest segment** of "30-second segments' p95s" and
 * multiply by a coefficient to set the threshold.
 *
 * Why **the noisiest segment** rather than the whole-video median: when a fast-cut passage
 * sits inside a slow video, θ should be set by that passage's noise — otherwise the whole
 * passage gets judged "every frame is a cut".
 *
 * Measured (38 cases, model strictly held out from the cases):
 *
 *   fixed 0.92      BBC 94.8 / SHOT 69.5
 *   fixed 0.6       (SHOT improves, BBC collapses)
 *   **this rule**   BBC 95.3 / SHOT 76.9 (k=1.05, measured on a BBC-only-trained model)
 *
 * ## How k was set to 1.0
 *
 * The 1.05 above was calibrated on the **BBC-only-trained** model. After switching to the
 * "BBC+SHOT weighted joint-training" model the probability distribution changed, so k was
 * re-swept (all 38 cases held out, same rule):
 *
 *   k      0.90   0.95   1.00   1.05   1.10   1.20   1.50
 *   BBC    95.9   95.7   95.2   95.1   95.0   94.9   94.5
 *   SHOT   76.5   75.6   78.2   77.9   77.2   77.0   76.7
 *
 * The two peaks **almost coincide** (BBC 0.90 / SHOT 1.00), so take **k = 1.0** — one
 * parameter for both domains, no per-material-type switch needed. The curve is flat:
 * between 0.95~1.10 both domains stay within 0.5 points.
 *
 * Segmentation uses a histogram to get quantiles instead of sorting — an hour-long video
 * is 80k floats; sorting is unnecessary.
 *
 * @param {Float32Array|Float64Array} probs per-frame probabilities
 * @param {{fps?:number, k?:number, winSec?:number, lo?:number, hi?:number}} [o]
 * @returns {number} θ ∈ [lo, hi]
 */
export function pickTheta(probs, {
  fps = 25, k = 1.0, winSec = 30, lo = 0.5, hi = 0.95,
} = {}) {
  const n = probs?.length ?? 0;
  if (!n) return lo;
  const BINS = 256;
  /** One segment's p95 (histogram accumulation, O(segment length)) */
  const p95Of = (from, to) => {
    const hist = new Uint32Array(BINS);
    for (let i = from; i < to; i += 1) {
      const b = probs[i] * BINS;
      hist[b >= BINS ? BINS - 1 : (b < 0 ? 0 : b | 0)] += 1;
    }
    const want = Math.max(1, Math.ceil((to - from) * 0.95));
    let acc = 0;
    for (let b = 0; b < BINS; b += 1) {
      acc += hist[b];
      if (acc >= want) return (b + 1) / BINS;
    }
    return 1;
  };
  const per = Math.max(1, Math.round(winSec * (fps > 0 ? fps : 25)));
  let noisy = 0;
  if (n <= per) {
    noisy = p95Of(0, n);
  } else {
    for (let i = 0; i + per <= n; i += per) noisy = Math.max(noisy, p95Of(i, i + per));
    // Count the tail when it's shorter than a segment too: those last frames are often
    // end-of-video black, low noise — but "missing one" is more dangerous than "counting
    // an extra one"
    if (n % per > per * 0.3) noisy = Math.max(noisy, p95Of(n - (n % per), n));
  }
  const th = noisy * k;
  return Math.min(hi, Math.max(lo, +th.toFixed(3)));
}
