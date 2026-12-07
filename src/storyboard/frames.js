/**
 * frames.js — **pixel extraction**: local / HD direct-link paths, fixed concurrency.
 *
 * Split out of pipeline.js. This layer does exactly one thing: given a timestamp and cell
 * dimensions, hand back an RGB buffer.
 * It knows nothing about the transcript, layout, or sheet manifest — so it can be
 * load-tested in isolation.
 *
 * 2026-11-01 removals: `chooseSubGrid` / `subTileTimes` / `splitByWeight` / `extractSubTile`
 * — the in-cell expansion scheme (packing k×k small frames into one cell) was replaced by
 * "tiers": **one shot = one cell**. Fast regions get a higher tier and smaller cells; the
 * layouter packs dozens of cells per sheet, with no further subdivision inside a cell.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { extractFrameRaw, extractSharpest } from './sheet.js';
import { DEFAULT_FFMPEG } from './probe.js';

const runFile = promisify(execFile);

/**
 * Grab one frame: if an HD direct link exists, go remote first; on failure fall back to
 * the local low-res copy.
 *
 * **Default pick='mid'**: in the new architecture each cell is only 100–800 px wide, so
 * the 3× cost of sharpest-frame selection (3 decodes per cell) buys no visible gain;
 * pass `pick:'sharp'` explicitly only when actually needed.
 *
 * The remote path drops candidate frames to 1: one HTTP seek measured at 1.92 s; even
 * concurrent, 3 candidates cost 3–4 s per cell.
 *
 * ## Two crop rectangles, not the same one
 *
 * `crop` is the letterbox rect in **the local scan copy's coordinate system** (computed by
 * pipeline from the scan copy's dimensions). `remoteCrop` is a rect in **the HD stream's
 * own coordinate system** and can only be re-detected on the HD stream itself.
 * Sharing `crop` across both paths — as an earlier version did — meant cropping
 * 1920×1080 with a 640×360 rect: only the top-left corner survived
 * (see bug report: portrait 2.25×, landscape 3.00× magnification).
 *
 * `remoteFit='contain'` means the letterbox cannot be verified on the HD stream: don't
 * crop; scale proportionally into the cell and pad with black.
 */
export async function extractFrameWithFallback({
  input, remote, at, dur, cellW, cellH, ffmpegPath, pick = 'mid', crop = null,
  remoteCrop = null, remoteFit = 'cover',
}) {
  const grab = (src, http, candidates, frameCrop, fit) => {
    if (pick === 'sharp') {
      return extractSharpest({
        input: src, at, dur, cellW, cellH, ffmpegPath, http, candidates, crop: frameCrop, fit,
      });
    }
    return extractFrameRaw({
      input: src, at, dur, cellW, cellH, ffmpegPath, http, crop: frameCrop, fit,
      mode: pick === 'thumb' ? 'thumb' : 'mid',
    });
  };
  if (remote?.uri) {
    try {
      return { ...(await grab(remote.uri, remote.http, 1, remoteCrop, remoteFit)), via: 'remote' };
    } catch {
      /* Expired direct link or CDN jitter: don't fail the whole call, fall back to the local low-res copy */
    }
  }
  return {
    ...(await grab(input, null, pick === 'sharp' ? 3 : 1, crop, 'cover')),
    via: remote?.uri ? 'local-fallback' : 'local',
  };
}

/**
 * Fixed-concurrency map: preserves output order; any failure fails the whole run (frame
 * extraction failures must not be silently skipped, or cells would go missing from the sheet).
 * Why not Promise.all: spawning 16 ffmpeg instances at once drives an HDD to a crawl and
 * pushes memory usage up.
 */
export async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const n = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: n }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

/* ---------------------------------------------------------------- batch extraction */

/**
 * **Extract many frames per ffmpeg run** (`select='eq(n,k)+…'`), returning every target
 * frame in the block.
 *
 * ## Why it pays off
 *
 * On Windows a single ffmpeg spawn costs **240 ms** (85 MB executable; measured `-version`
 * over 30 runs all landed at 236–248 ms), while decoding one 133×63 frame is nearly free.
 * So with "one process per frame" the cost **is almost all process startup**: 154 frames
 * serially = 36 s; only 12-way concurrency got it down to 5.8 s.
 * One process decoding a 20 s span emits 14 frames, amortizing that startup cost:
 * measured 5.8 s → 1.6 s.
 *
 * ## How frame numbers are computed (one frame off here misnumbers the entire sheet)
 *
 * `-ss T -frames:v 1` grabs **the first frame ≥ T**, i.e. absolute frame number
 * `ceil(T*fps)`; whereas `n` in `select='eq(n,k)'` counts from 0 after `-ss lo`. Both must
 * use the same semantics, so k = `ceil((at - lo) * fps)` with a tiny epsilon subtracted to
 * absorb float error (measured: `(103.3-95)*25` is 207.49999999999994 in JS, and
 * `Math.round` turns that into 207 — one frame off → select emits one fewer frame → every
 * later frame shifts).
 *
 * ## Why a single output size
 *
 * Each cell has its own size (1/2 tier 400×225, 1/3 tier 267×150…), but one filter chain
 * can only emit one size. So we take **the largest cell size in the block**, then shrink
 * to each cell with `boxResize` in JS: two box averages ≈ one box average, visually
 * identical. The only extra is bytes in the pipe.
 *
 * If the output frame count doesn't match, **the whole block falls back to the per-frame
 * path** — slow is acceptable; shifted numbering is not.
 */

const MAX_SPAN_SEC = 20;
const MAX_FRAMES_PER_CALL = 40;

/** Frame-number conversion: `-ss T` grabs **the first frame ≥ T**, i.e. absolute frame number `ceil(T*fps)` */
export function frameAt(sec, fps) {
  return Math.max(0, Math.ceil(Number(sec) * fps - 1e-9));
}

/**
 * k in `select='eq(n,k)'`: the **difference of absolute frame numbers**, not "seconds
 * since lo × fps".
 *
 * The two formulas differ by one frame when lo lands between frames, and in fast-cut
 * spans that means "the entire cell shows the wrong picture"
 * (measured `lo=12.345, at=16.0`: the relative formula gives 92 (frame 401 / 16.04s),
 * the absolute difference gives 91 (frame 400 / 16.00s); only the latter matches `-ss 16.0`).
 */
export function frameIndexOf(at, lo, fps) {
  return frameAt(at, fps) - frameAt(lo, fps);
}

/**
 * Box-average downscale **with cover cropping**: center-crop the excess side to the
 * target aspect ratio first, then scale.
 *
 * Scaling without cropping **stretches the image** — cell aspect ratios are not uniform
 * (regular cells are 16:9; the free-size frames used as fillers have their own ratio),
 * and the batch path's source size is "the largest cell in this block", usually a
 * different ratio from the target cell. This is also the acceptance criterion for
 * batch ≈ per-frame: skip the crop and mean pixel error hits 7/255 (visibly skewed).
 *
 * `dw × dh` must be ≤ the corresponding source dimension (the batch path only
 * downscales: its source is the largest cell).
 */
export function boxResize(src, sw, sh, dw, dh) {
  if (sw === dw && sh === dh) return src;
  // cover: target ratio wins; center-crop the source
  const targetAspect = dw / dh;
  const srcAspect = sw / sh;
  let cx = 0; let cy = 0; let cw = sw; let ch = sh;
  if (srcAspect > targetAspect) {
    cw = Math.max(1, Math.round(sh * targetAspect));
    cx = Math.floor((sw - cw) / 2);
  } else if (srcAspect < targetAspect) {
    ch = Math.max(1, Math.round(sw / targetAspect));
    cy = Math.floor((sh - ch) / 2);
  }
  const out = Buffer.allocUnsafe(dw * dh * 3);
  // source intervals covered by each target pixel (precomputed to avoid inner-loop multiplication)
  const xs = new Int32Array(dw + 1);
  for (let x = 0; x <= dw; x += 1) xs[x] = cx + Math.floor((x * cw) / dw);
  const ys = new Int32Array(dh + 1);
  for (let y = 0; y <= dh; y += 1) ys[y] = cy + Math.floor((y * ch) / dh);
  for (let y = 0; y < dh; y += 1) {
    const y0 = ys[y];
    const y1 = Math.max(y0 + 1, ys[y + 1]);
    for (let x = 0; x < dw; x += 1) {
      const x0 = xs[x];
      const x1 = Math.max(x0 + 1, xs[x + 1]);
      let r = 0; let g = 0; let b = 0;
      let cnt = 0;
      for (let yy = y0; yy < y1; yy += 1) {
        let si = (yy * sw + x0) * 3;
        for (let xx = x0; xx < x1; xx += 1) {
          r += src[si]; g += src[si + 1]; b += src[si + 2];
          si += 3; cnt += 1;
        }
      }
      const di = (y * dw + x) * 3;
      out[di] = (r / cnt) | 0; out[di + 1] = (g / cnt) | 0; out[di + 2] = (b / cnt) | 0;
    }
  }
  return out;
}

/** One block: the frames inside a `[lo, hi)` time window (all taken from the same decode) */
function planBatches(jobs, { maxSpan, maxFrames }) {
  const sorted = [...jobs].sort((a, b) => a.at - b.at);
  const batches = [];
  let cur = [];
  for (const j of sorted) {
    if (cur.length && (cur.length >= maxFrames || j.at - cur[0].at > maxSpan)) {
      batches.push(cur); cur = [];
    }
    cur.push(j);
  }
  if (cur.length) batches.push(cur);
  return batches;
}

/**
 * Batch frame extraction. `jobs` = `[{ at, cellW, cellH, key }]`; returns `Map<key, {buffer, t}>`.
 *
 * Any block that cannot decode the expected frame count is handed back to `fallback`
 * (per-frame) — this layer has exactly one correctness criterion: **deliver frames
 * identical to the per-frame path**.
 *
 * @returns {Promise<Map<any, {buffer:Buffer, t:number, via:string}>>}
 */
export async function extractFramesBatched({
  input, jobs, fps, ffmpegPath = DEFAULT_FFMPEG, srcW = 0, srcH = 0, hwaccel = null,
  maxSpan = MAX_SPAN_SEC, maxFrames = MAX_FRAMES_PER_CALL,
  concurrency = 4, fallback, crop = null,
}) {
  const out = new Map();
  if (!jobs.length) return out;
  const batches = planBatches(jobs, { maxSpan, maxFrames });
  // Too few frames per block on average (sparse long videos): batching is then slower
  // than per-frame — one process decoding a 20 s span emits just 1 frame, so the 240 ms
  // startup cost never amortizes. Below 4 frames/block, go per-frame entirely.
  //
  // **But it must run concurrently**: writing this as `for … await fallback()` would turn
  // sparse scenarios like `--frames 12` into 12 serial ffmpeg runs (measured extract
  // 5.3s, twice the batched 2.0s), while the per-frame path was designed for
  // concurrency in the first place.
  if (jobs.length / batches.length < 4) {
    const shots = await mapPool(jobs, Math.max(2, concurrency * 3), (j) => fallback(j));
    for (let i = 0; i < jobs.length; i += 1) out.set(jobs[i].key, { ...shots[i], via: shots[i]?.via ?? 'local' });
    return out;
  }

  await mapPool(batches, concurrency, async (batch) => {
    // ---- Step 1 size: **preserve the source aspect ratio, crop nothing**
    //
    // This is the one easy-to-botch spot in the whole batch path. The first version wrote
    // "scale to this block's largest cell = `scale=W:H:
    // force_original_aspect_ratio=increase,crop=W:H`", which made step 1 crop the image to
    // **the largest cell's ratio**, and then `boxResize` cropped again when covering to
    // the target cell — the image got cropped twice. Measured on the 213×100 tier
    // (target ratio 1.6; largest cell 400×225 is 1.78): mean pixel error 38.6/255 — the
    // top and bottom each lost 8% of the picture.
    //
    // Correct approach: step 1 scales only and never crops (`scale=W:-2`, -2 = even
    // height at proportional scale), so `boxResize`'s cover is the **only crop** and the
    // geometry matches the per-frame path exactly.
    //
    // Take W large enough that every target cell can be covered:
    // W ≥ max(cellW) and W ≥ max(cellH × source ratio).
    const srcAspect = crop
      ? crop.w / crop.h
      : ((srcW && srcH) ? srcW / srcH : 16 / 9);
    const needW = Math.max(...batch.map((j) => Math.max(j.cellW, Math.ceil(j.cellH * srcAspect))));
    // Even: yuv-family encoders need even dimensions; rgb24 doesn't, but always-even avoids keeping two rule sets in mind
    const W = Math.max(2, needW + (needW % 2));
    // **Align lo to a frame boundary**: n=0 deterministically equals frame K0, without
    // depending on ffmpeg's between-frames drop policy
    const K0 = frameAt(batch[0].at, fps);
    const lo = K0 / fps;
    const hi = batch[batch.length - 1].at;
    const span = Math.max(0.5, hi - lo + 1);
    const ks = batch.map((j) => Math.max(0, frameIndexOf(j.at, lo, fps)));
    // Two cells may land on **the same frame** (adjacent midpoints of a very short span):
    // select emits each n only once, so query by unique frame number and share one
    // buffer among those cells.
    const uniq = [...new Set(ks)].sort((a, b) => a - b);
    // Letterbox crop goes **first**: the later `scale=W:-2` still scales without cropping, so boxResize remains the single cover
    const cropPrefix = crop
      ? `crop=${Math.max(2, Math.round(crop.w))}:${Math.max(2, Math.round(crop.h))}`
        + `:${Math.max(0, Math.round(crop.x))}:${Math.max(0, Math.round(crop.y))},`
      : '';
    const filter = `select='${uniq.map((k) => `eq(n,${k})`).join('+')}',`
      + `${cropPrefix}scale=${W}:-2:flags=area`;
    let stdout;
    try {
      ({ stdout } = await runFile(ffmpegPath, [
        '-hide_banner', '-v', 'error', '-nostdin',
        // A batch block is **continuous decoding** (a 20 s block, hundreds of frames),
        // same nature as scanning, so hardware decoding pays off here too; it is the
        // single-frame seek case ("a new CUDA context every time") that doesn't fit (see
        // hwaccel.js).
        ...(hwaccel ? ['-hwaccel', hwaccel] : []),
        '-ss', String(lo), '-t', String(span), '-i', input,
        '-an', '-sn', '-vf', filter, '-vsync', '0',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
      ], { maxBuffer: Math.max(64 << 20, W * 2 * 3 * uniq.length * 8 + (8 << 20)), encoding: 'buffer' }));
    } catch {
      stdout = null;
    }
    // Wrong frame count / row width = frame-number semantics disagree with ffmpeg's actual behavior. Fall back to per-frame for the whole block; never let numbering shift.
    const H = stdout ? Math.round(stdout.length / uniq.length / (W * 3)) : 0;
    if (!stdout || H <= 0 || stdout.length !== W * H * 3 * uniq.length) {
      for (const j of batch) out.set(j.key, { ...(await fallback(j)), via: 'local' });
      return;
    }
    const atK = new Map(uniq.map((k, i) => [k, i]));
    for (let i = 0; i < batch.length; i += 1) {
      const j = batch[i];
      const src = stdout.subarray(atK.get(ks[i]) * W * H * 3, (atK.get(ks[i]) + 1) * W * H * 3);
      out.set(j.key, {
        buffer: boxResize(src, W, H, j.cellW, j.cellH),
        // The batch path can compute the **true frame time** (the per-frame path reports the seek position, off by half a frame)
        t: lo + ks[i] / fps,
        via: 'local',
      });
    }
  });
  return out;
}
