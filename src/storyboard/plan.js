/**
 * plan.js - **window planning only** (the CLI's `--plan` preview and `--batch` splitting).
 *
 * 2026-11-01: this file used to also carry "cell-count advice / layout / readability /
 * music-driven verdicts"; that entire set was superseded by tiers (tiers.js) and packing
 * (pack.js) and has been deleted. It now answers exactly one question: splitting the video
 * every `step` seconds yields how many windows, with how many frames each.
 */

import { fitCanvas, imageTokens } from './tiers.js';

/**
 * Cost of one image on the default canvas (16:9 + default budget = 800x450), for `--plan`
 * estimates only. Real renders bill each image at its own size (`imageTokens`); never treat
 * this number as a constant elsewhere.
 */
export const PLAN_IMAGE_TOKENS = imageTokens(fitCanvas(16 / 9).width, fitCanvas(16 / 9).height);

/** Duration -> a common cell count (legacy rough estimate, `--plan` preview only). */
export function snapCells(n) {
  const SNAP = [4, 6, 9, 12, 16];
  const v = Math.max(1, Math.round(Number(n) || 1));
  return SNAP.reduce((best, x) => (Math.abs(x - v) < Math.abs(best - v) ? x : best), SNAP[0]);
}

export function planWindows(duration, step = 300, {
  cells, maxWindows = 12, boundaries = [], snapRatio = 0.2,
} = {}) {
  if (!(duration > 0)) throw new RangeError(`duration must be > 0, got ${duration}`);
  if (!(step > 0)) throw new RangeError(`step must be > 0, got ${step}`);
  // When the segment count exceeds the cap, do not chop the tail - stretch every segment
  // so the whole video stays covered
  let span = step;
  let total = Math.ceil(duration / span);
  let stepAdjusted = false;
  if (total > maxWindows) {
    span = duration / maxWindows;
    total = maxWindows;
    stepAdjusted = true;
  }
  total = Math.max(1, total);
  // A tail shorter than 30 s merges into the previous window: cutting 92 s by 30 s leaves a
  // 2.18 s window fit for one cell - an extra image (~233 tokens) for a nearly
  // information-free picture. The threshold is absolute, not proportional, so a 50 s tail
  // like 650 s / 300 s is not merged needlessly.
  if (total > 1) {
    const tail = duration - (total - 1) * span;
    if (tail < 30) total -= 1;
  }
  const windows = [];
  for (let i = 0; i < total; i++) {
    const from = +(i * span).toFixed(2);
    // the last window absorbs everything left over (including a merged tail)
    const to = i === total - 1 ? +duration.toFixed(2) : +Math.min(duration, from + span).toFixed(2);
    const len = to - from;
    const n = cells ?? snapCells(Math.max(4, Math.round(len / 20)));
    const images = 1;
    windows.push({
      index: i + 1, from, to, duration: +len.toFixed(2),
      cells: n, images, approxTokens: images * PLAN_IMAGE_TOKENS,
    });
  }
  // Snap window boundaries to the nearest cut: clock-based splits can cleave a sentence in
  // half, while content-based boundaries keep each window to "a few complete shots". Snap
  // only within step*snapRatio; farther points are left alone (or window lengths would run
  // wild).
  let snapped = 0;
  if (boundaries.length > 0 && windows.length > 1) {
    const sorted = [...boundaries].filter((t) => t > 0 && t < duration).sort((a, b) => a - b);
    const limit = span * snapRatio;
    for (let i = 1; i < windows.length; i++) {
      const target = windows[i].from;
      let best = null;
      let bestD = limit;
      for (const t of sorted) {
        const d = Math.abs(t - target);
        if (d < bestD) { best = t; bestD = d; }
      }
      if (best === null) continue;
      const prevFrom = windows[i - 1].from;
      if (best - prevFrom < span * 0.3) continue;      // never squeeze a window too short
      windows[i].from = +best.toFixed(2);
      windows[i - 1].to = +best.toFixed(2);
      windows[i].duration = +(windows[i].to - windows[i].from).toFixed(2);
      windows[i - 1].duration = +(windows[i - 1].to - windows[i - 1].from).toFixed(2);
      snapped += 1;
    }
  }

  return {
    total,
    snapped,
    step: +span.toFixed(2),
    requestedStep: step,
    stepAdjusted,
    covered: +windows.reduce((sum, w) => sum + w.duration, 0).toFixed(2),
    windows,
    approxTokens: windows.reduce((sum, w) => sum + w.approxTokens, 0),
  };
}
