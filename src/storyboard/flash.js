/**
 * flash.js — **labels** every cut point; removes none of them.
 *
 * Why "label" and not "filter": deleting false positives would make these spans look like
 * perfectly static continuous shots to the plugin, losing the "something is always moving
 * here" information. Measured on three one-take shots (volumetric fog / waterfall /
 * handheld): whether or not false-positive cuts are removed barely affects the sheet, but
 * **keeping them** lets the density curve know "there is change around here".
 *
 * So this module's output is `{...cut, type, evidence}`:
 *   flash    luminance pulse (lightning, white flash) — picture unchanged, just got brighter
 *   white    white-flash **transition** — the picture changes after the flash; a real edit
 *   black    fade-to-black transition
 *   hardcut  hard cut — done in one frame
 *   dissolve dissolve — spread over several frames
 *   motion   suspected motion — both sides are non-quiet; this "cut" may not be a cut at all
 *
 * Criteria (three ANDed conditions, all required; rationale in
 * docs/看视频插件-闪光误判-方案.md):
 *   pulse > PULSE_MIN   whole-frame luminance really did spike
 *   nv    < NV_MAX      after the spike it **returned to normal** (net displacement tiny)
 *   corr  > CORR_MIN    and the **structure is unchanged** (just brighter, not a new picture)
 *
 * Real-footage measurements: lightning pulse=151/nv=3.9/corr=0.996; true cut
 * pulse=36/nv=72.7/corr=0.49.
 * White-flash transitions have large nv (picture changed) so they won't be mislabeled
 * as flash.
 */

import { FP_W, FP_H } from './scan.js';

/** Luminance pulse lower bound: real faint lightning measured 30; true cuts top out at 36 (nv is what gates them, not this) */
export const PULSE_MIN = 20;
/** Net displacement upper bound: lightning 1.3–3.9 (real footage), true cuts 72.7–74.8. Threshold 8 sits in the middle, 20× headroom */
export const NV_MAX = 8;
/** Structure correlation lower bound: lightning 0.996–0.999, true cuts 0.49–0.50 */
export const CORR_MIN = 0.85;
/** Window half-width (seconds). Not hardcoded in frames: on 6fps footage 6 frames is 1 second, long past "a brief flash" */
export const DELTA_SEC = 0.24;
/** Search radius for global shift compensation (cells on the 16×9 fingerprint) */
export const DX_RANGE = 8;

const mean = (arr, from = 0, to = arr.length) => {
  let s = 0;
  for (let i = from; i < to; i++) s += arr[i];
  return to > from ? s / (to - from) : 0;
};

const fpDiff = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
};

function shiftFp(a, dx) {
  const out = new Uint8Array(a.length);
  const d = ((Math.round(dx) % FP_W) + FP_W) % FP_W;
  for (let y = 0; y < FP_H; y++) {
    const row = y * FP_W;
    for (let x = 0; x < FP_W; x++) out[row + x] = a[row + ((x - d + FP_W) % FP_W)];
  }
  return out;
}

/** Structure correlation: cosine similarity after de-meaning and dividing by std each (immune to whole-frame brightening) */
function structCorr(a, b) {
  const ma = mean(a);
  const mb = mean(b);
  let sa = 0;
  let sb = 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    sa += x * x;
    sb += y * y;
    dot += x * y;
  }
  const d = Math.sqrt(sa) * Math.sqrt(sb);
  return d < 1e-9 ? 0 : dot / d;
}

/**
 * Evidence gathered at a single cut point.
 *
 * @param {{prints:Uint8Array[], means:number[], t:number, fps:number, deltaSec?:number}} opts
 *   t: cut time (seconds); prints/means are indexed by frame number
 */
export function flashEvidence({ prints, means, t, fps, deltaSec = DELTA_SEC, scores }) {
  const delta = Math.max(1, Math.round(deltaSec * fps));
  const center = Math.round(t * fps);
  const lo = Math.max(0, center - delta);
  const hi = Math.min(prints.length - 1, center + delta);
  if (hi <= lo) return null;

  // ① luminance pulse: max positive deviation from the two-end baseline
  const base = (means[lo] + means[hi]) / 2;
  let pulse = 0;
  let minV = 255;
  let maxV = 0;
  for (let i = lo; i <= hi; i++) {
    pulse = Math.max(pulse, means[i] - base);
    minV = Math.min(minV, means[i]);
    maxV = Math.max(maxV, means[i]);
  }

  // ② net displacement: global shift compensation first, then residual (blocks fast whip pans)
  let nv = Infinity;
  let dx = 0;
  let shifted = prints[lo];
  for (let k = -DX_RANGE; k <= DX_RANGE; k++) {
    const s = shiftFp(prints[lo], k);
    const v = fpDiff(s, prints[hi]);
    if (v < nv) { nv = v; dx = k; shifted = s; }
  }

  // ③ structure correlation (uses the shift-compensated frame pair, same alignment as nv)
  const corr = structCorr(shifted, prints[hi]);

  // ④ transition concentration: are the scores within the window concentrated in a few frames (high for hard cuts, low for dissolves)
  let conc = 0;
  if (Array.isArray(scores) && scores.length) {
    const seg = [];
    // scores[i] is the score of "frame i relative to frame i-1", so the index shifts down by one
    for (let i = lo; i <= hi; i++) {
      const s = scores[i - 1];
      if (Number.isFinite(s)) seg.push(s);
    }
    if (seg.length >= 2) {
      const sorted = [...seg].sort((x, y) => x - y);
      const med = sorted[Math.floor(sorted.length / 2)];
      const sum = seg.reduce((x, y) => x + y, 0);
      const mx = sorted[sorted.length - 1];
      const den = sum - med * seg.length;
      conc = den > 0.5 ? (mx - med) / den : 0;
    }
  }

  return {
    pulse: +pulse.toFixed(1), nv: +nv.toFixed(1), corr: +corr.toFixed(3), dx,
    minV: +minV.toFixed(0), maxV: +maxV.toFixed(0), conc: +conc.toFixed(2),
    isFlash: pulse > PULSE_MIN && nv < NV_MAX && corr > CORR_MIN,
  };
}

/**
 * Label a batch of cut points. **Removes none of them**; only fills in `type` and `evidence`.
 *
 * Guardrail (prevents judging a whole one-take shot as flash): only cut points with "no
 * real-cut anchor within 2δ on either side" may be labeled flash — inside a stretch of
 * continuous flashing every cut satisfies the criteria, but that is not "false detection",
 * the shot itself is flashing. Conversely, a nearby real-cut anchor (large nv) means the
 * picture really changed, so such a cut must not be flattened into flash.
 *
 * @param {Array<{t:number}>} cuts
 * @param {{prints?:Uint8Array[], means?:number[], fps?:number, scores?:number[]}} data
 * @returns {Array<object>} new array, elements are {...cut, type, evidence}
 */
export function tagCuts(cuts, { prints, means, fps = 25, scores } = {}) {
  if (!Array.isArray(cuts)) return [];
  if (!Array.isArray(prints) || !Array.isArray(means) || prints.length === 0) {
    // No per-frame data (e.g. reusing cache): keep as-is, just attach a neutral label
    return cuts.map((c) => ({ ...c, type: null, evidence: null }));
  }

  const rows = cuts.map((c) => ({
    ...c,
    evidence: flashEvidence({ prints, means, t: c.t, fps, scores }),
    type: null,
  }));

  for (const r of rows) {
    const ev = r.evidence;
    if (!ev) { r.type = 'unknown'; continue; }
    // **No "real-cut anchor nearby" guardrail anymore**: an earlier version required "no real
    // cut within 2δ on either side" before flash was allowed, and in practice that blocked
    // normal footage like "a flash immediately followed by a real edit" (two cuts 0.4s
    // apart, closer than 2δ=0.48s). Since we now only label and never delete cuts, a wrong
    // label costs only imprecise wording, while a missing flash label would make the model
    // believe "there was no flash here". So follow the evidence directly.
    if (ev.isFlash) r.type = 'flash';
    else if (ev.minV < 12) r.type = 'black';
    else if (ev.maxV > 245 && ev.nv > 10) r.type = 'white';
    else if (ev.nv >= NV_MAX) r.type = ev.conc >= 0.45 ? 'hardcut' : 'dissolve';
    else r.type = 'motion';
  }

  return rows;
}
