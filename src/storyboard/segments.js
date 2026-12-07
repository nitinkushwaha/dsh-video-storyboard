/**
 * segments.js - derives content segments from cut points and tunes them to a target cell
 * count. Pure functions.
 *
 * Three rules (order matters):
 *  1. cuts -> intervals, dropping too-short segments (flash / shake false positives)
 *  2. more segments than target: merge the shortest adjacent pair (protects long takes and
 *     key segments)
 *  3. fewer segments than target: split the longest segment in half (the only way out for
 *     single-take videos)
 */

/** cuts -> ordered, gap-free intervals (`from` covers the "inspect one span only" case) */
export function segmentsFromCuts(duration, cuts, minLen = 0.4, from = 0) {
  if (!(duration > 0)) throw new RangeError(`duration must be > 0, got ${duration}`);
  const lo = from + minLen;
  const hi = from + duration - minLen;
  const inner = cuts
    .filter((c) => c > lo && c < hi)
    .sort((a, b) => a - b);
  const bounds = [from, ...inner, from + duration];
  const segs = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    if (bounds[i + 1] - bounds[i] >= minLen) segs.push([bounds[i], bounds[i + 1]]);
  }
  // The window itself may be shorter than minLen (say, the model zooms into 0.2 s):
  // every segment then fails the length gate -> an empty array here, and fitSegments
  // downstream would destructure undefined and crash. A short window is one segment by
  // definition, so hand back exactly that.
  if (segs.length === 0 && duration > 0) return [[from, from + duration]];
  return mergeTail(segs);
}

/** Safety net: after filtering, if gaps appear (dropped cuts), fold a tail segment back
 * into its predecessor so intervals stay contiguous */
function mergeTail(segs) {
  if (segs.length === 0) return [];
  const out = [segs[0].slice()];
  for (let i = 1; i < segs.length; i++) {
    const prev = out[out.length - 1];
    if (Math.abs(segs[i][0] - prev[1]) < 1e-6) out.push(segs[i].slice());
    else prev[1] = segs[i][1];
  }
  return out;
}

export const segDur = (seg) => seg[1] - seg[0];
export const totalDur = (segs) => segs.reduce((s, seg) => s + segDur(seg), 0);

/**
 * Merge segments shorter than minGap into their shorter neighbor.
 *
 * Why: a 0.3 s shot at a fast cut occupying one full cell is pointless (its representative
 * frame is nearly identical to the neighbor's), while each cell has a fixed opportunity
 * cost. After merging, adjacent sampling points are never closer than minGap - equivalent
 * to a minimum interval for frame extraction.
 */
function mergeShorterThan(out, minGap) {
  if (!(minGap > 0)) return out;
  let guard = 0;
  while (out.length > 1 && guard++ < 10000) {
    const idx = out.findIndex((s) => segDur(s) < minGap);
    if (idx === -1) break;
    const left = idx > 0 ? segDur(out[idx - 1]) : Infinity;
    const right = idx < out.length - 1 ? segDur(out[idx + 1]) : Infinity;
    if (left <= right && idx > 0) {
      out.splice(idx - 1, 2, [out[idx - 1][0], out[idx][1]]);
    } else if (right < left && idx < out.length - 1) {
      out.splice(idx, 2, [out[idx][0], out[idx + 1][1]]);
    } else {
      break;
    }
  }
  return out;
}

/** Median segment duration: judges the finest granularity this footage can offer. */
function medianDuration(segs) {
  const d = segs.map(segDur).sort((a, b) => a - b);
  if (d.length === 0) return 0;
  const mid = Math.floor(d.length / 2);
  return d.length % 2 ? d[mid] : (d[mid - 1] + d[mid]) / 2;
}

/**
 * Tune the segment count to k while keeping every segment at least minGap long.
 * Order matters: merge short segments first (guarantees sampling interval), then
 * merge/split toward k.
 * - above k: repeatedly merge the adjacent pair with the smallest post-merge length
 * - below k: repeatedly halve the longest segment (stop before any half drops under minGap)
 */
export function fitSegments(segs, k, { minGap = 0 } = {}) {
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`k must be a positive integer, got ${k}`);
  let out = segs.map((s) => [Number(s[0]), Number(s[1])]);
  // minGap is a preference and must not exceed the granularity the material offers:
  // on footage of nothing but 1 s shots, forcing a 1.2 s merge would collapse 6 segments
  // into 3 and actually leave the target cell count unreachable.
  const gap = minGap > 0 ? Math.min(minGap, Math.max(0.2, medianDuration(out) * 0.9)) : 0;

  out = mergeShorterThan(out, gap);

  while (out.length > k) {
    let bestIdx = 0;
    let bestSum = Infinity;
    for (let i = 0; i < out.length - 1; i++) {
      const sum = segDur(out[i]) + segDur(out[i + 1]);
      if (sum < bestSum) { bestSum = sum; bestIdx = i; }
    }
    const merged = [out[bestIdx][0], out[bestIdx + 1][1]];
    out.splice(bestIdx, 2, merged);
  }

  let guard = 0;
  while (out.length < k) {
    if (guard++ > 1000) break;
    let idx = 0;
    for (let i = 1; i < out.length; i++) if (segDur(out[i]) > segDur(out[idx])) idx = i;
    const [a, b] = out[idx];
    const floor = Math.max(0.2, gap);             // neither half may end up below minGap
    if (b - a < floor * 2) break;
    const mid = (a + b) / 2;
    out.splice(idx, 1, [a, mid], [mid, b]);
  }
  return out;
}
