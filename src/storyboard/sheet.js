/**
 * sheet.js — collage: paste already-captured frames onto the canvas as **variable
 * rectangles**, then burn in numbering.
 *
 * Zero image libraries: everything happens on rawvideo RGB buffers.
 *
 * Why not ffmpeg's `tile` + `drawtext`:
 *  - drawtext needs a font file + fontconfig + platform-specific path escaping —
 *    it blows up as soon as it lands on someone else's machine;
 *  - we only need to draw 0-9 and a dash; the built-in bitmap font is more
 *    controllable and survives low-resolution compression without blurring.
 *
 * Layout contract (same as pack.js):
 *  - each cell is cover-scaled and cropped (no distortion, overflow trimmed) —
 *    scaling happens **at the frame-capture step**;
 *  - this file only shuttles pixels: a captured buffer's size equals its cell size;
 *  - cells are separated by a 1px seam (the canvas background shows through),
 *    otherwise small cells would merge into one blob.
 */

import { spawn } from 'node:child_process';

import { httpInputArgs } from './http-input.js';
import { DEFAULT_FFMPEG } from './probe.js';
import { headerHeight } from './tiers.js';

// Re-exported from its old location: external consumers (including existing
// tests) have always imported this function from sheet.js.
export { httpInputArgs };

export const BACKGROUND = [18, 18, 20];
export const PAD_FILL = [42, 42, 46];
export const PAD_GLYPH = [110, 110, 116];
export const BADGE_FG = [255, 235, 59];
/** Seam between cells (pixels). 1px is enough to separate adjacent small cells; any wider eats into the picture. */
export const SEAM = 1;

/** 5×7 bitmap font: only 0-9 and the `:` `/` needed by timecodes. scale must be an integer so edges stay sharp when scaled up. */
export const DIGITS = {
  0: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11111', '00010', '00100', '00010', '00001', '10001', '01110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  ':': ['00000', '00100', '00100', '00000', '00100', '00100', '00000'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
};

export const DIGIT_W = 5;
export const DIGIT_H = 7;

/**
 * Height of the top timecode header (pixels). **The formula lives in tiers.js** —
 * `fitCanvas` must add it when computing total height (image = cell area + this
 * header). Two implementations would drift, so here we only re-export it and do
 * not define a local copy.
 */
export { headerHeight };

const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v | 0);
/** Fill a rectangle on the RGB canvas (supports alpha blending). */
export function fillRect(buf, width, height, x, y, w, h, color, alpha = 1) {
  const [r, g, b] = color;
  const x0 = Math.max(0, x);
  const y0 = Math.max(0, y);
  const x1 = Math.min(width, x + w);
  const y1 = Math.min(height, y + h);
  for (let py = y0; py < y1; py++) {
    let idx = (py * width + x0) * 3;
    for (let px = x0; px < x1; px++) {
      if (alpha >= 1) {
        buf[idx] = r; buf[idx + 1] = g; buf[idx + 2] = b;
      } else {
        buf[idx] = clamp255(buf[idx] * (1 - alpha) + r * alpha);
        buf[idx + 1] = clamp255(buf[idx + 1] * (1 - alpha) + g * alpha);
        buf[idx + 2] = clamp255(buf[idx + 2] * (1 - alpha) + b * alpha);
      }
      idx += 3;
    }
  }
}

/** Draw a string with the bitmap font (0-9 plus `-` `:` `/`; spaces only advance the cursor), returns the actual rendered size. */
export function drawGlyphs(buf, width, height, text, x, y, scale, color) {
  let cursor = x;
  for (const ch of String(text)) {
    if (ch === ' ') { cursor += (DIGIT_W + 1) * scale; continue; }
    if (ch === '-') {
      fillRect(buf, width, height, cursor, y + Math.floor(DIGIT_H * scale * 0.6),
        DIGIT_W * scale, Math.max(1, scale), color);
      cursor += (DIGIT_W + 1) * scale;
      continue;
    }
    const glyph = DIGITS[ch];
    if (!glyph) continue;
    for (let row = 0; row < DIGIT_H; row++) {
      for (let col = 0; col < DIGIT_W; col++) {
        if (glyph[row][col] === '1') {
          fillRect(buf, width, height, cursor + col * scale, y + row * scale, scale, scale, color);
        }
      }
    }
    cursor += (DIGIT_W + 1) * scale;
  }
  return { width: cursor - x, height: DIGIT_H * scale };
}

/**
 * Font size of the numbering (integer multiples of the bitmap font).
 *
 * Blind-test conclusion from the handover doc: **scale 3 is the reliable floor**;
 * scale 2 reads 86 as 88 (in the built-in 5×7 font, 6 and 8 differ by only two
 * pixels). So even an 800-wide canvas gets at least scale 3.
 * Cap is 5 — anything larger dominates the small cells.
 */
export function badgeScale(width) {
  return Math.max(3, Math.min(5, Math.round(width / 280)));
}

/**
 * Bitmap glyphs with an outline: draw a dark copy in 8 directions first, then
 * overlay the colored one, so it stays legible on both bright and dark frames.
 * Used for numbering "small cells without a black plate" — a black plate is too
 * visually noisy on small cells, but plain yellow goes blind on bright frames.
 */
export function drawGlyphsOutlined(buf, width, height, text, x, y, scale, fg, outline = [0, 0, 0], dist = 1) {
  for (const [dx, dy] of [[-dist, 0], [dist, 0], [0, -dist], [0, dist],
    [-dist, -dist], [dist, -dist], [-dist, dist], [dist, dist]]) {
    drawGlyphs(buf, width, height, text, x + dx, y + dy, scale, outline);
  }
  drawGlyphs(buf, width, height, text, x, y, scale, fg);
}

/** Numbering without a plate: outlined digits only, no black box. */
export function drawBadgePlain(buf, width, height, x, y, label, scale) {
  const text = String(label);
  drawGlyphsOutlined(buf, width, height, text, x, y, scale, BADGE_FG, [0, 0, 0], Math.max(1, Math.round(scale / 2)));
  return { w: text.length * (DIGIT_W + 1) * scale, h: DIGIT_H * scale };
}

/** Empty slot: gray fill + centered dash, never numbered. */
export function drawPadding(buf, width, height, x, y, cellW, cellH) {
  fillRect(buf, width, height, x, y, cellW, cellH, PAD_FILL);
  const barW = Math.max(6, Math.round(cellW * 0.32));
  const barH = Math.max(2, Math.round(cellH * 0.03));
  fillRect(buf, width, height,
    x + Math.round((cellW - barW) / 2), y + Math.round((cellH - barH) / 2),
    barW, barH, PAD_GLYPH);
}

/**
 * Assemble already-captured frames into one canvas as **variable rectangles**.
 *
 * Difference from the old `composeSheet`: no assumed uniform cols×rows grid.
 * Rectangles come from `pack.toRects()` (normalized → pixels); cell sizes may
 * differ, with a 1px seam between cells.
 *
 * A frame buffer's size must **exactly match its cell** (pw×ph) — scaling was
 * already done at the frame-capture step (`coverFilter`); this function only
 * shuttles pixels and does no second rescale.
 *
 * @param {{frames:Array<{buffer:Buffer,w:number,h:number}|null>, rects:Array,
 *          width:number, height:number, burn?:'index'|'none', seam?:number}} opts
 * @returns {{buffer:Buffer,width:number,height:number}}
 */
export function composePacked({
  frames, rects, width, height, burn = 'index', seam = SEAM,
}) {
  if (!Array.isArray(rects)) throw new TypeError('rects must be an array');
  const buf = Buffer.alloc(width * height * 3);
  for (let i = 0; i < buf.length; i += 3) {
    buf[i] = BACKGROUND[0]; buf[i + 1] = BACKGROUND[1]; buf[i + 2] = BACKGROUND[2];
  }

  // Pass 1: paste the frames. Leave a 1px seam (right/bottom); the background
  // showing through acts as the separator.
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    const frame = frames[i];
    const cw = Math.max(1, r.pw - seam);
    const ch = Math.max(1, r.ph - seam);
    if (!frame) {
      drawPadding(buf, width, height, r.px, r.py, cw, ch);
      continue;
    }
    blit(buf, width, height, r.px, r.py, cw, ch, frame.buffer, frame.w ?? cw);
  }

  // **Lay out padding as gray slabs**: the area to the right of each row's last
  // cell, plus whatever part of the canvas bottom no cell occupies.
  // Pure-black blanks look like a rendering failure ("did this image not finish
  // drawing?"); gray fill + a dash reads as "this space is intentionally empty".
  const lines = new Map();
  for (const r of rects) {
    if (!lines.has(r.py)) lines.set(r.py, []);
    lines.get(r.py).push(r);
  }
  for (const [py, list] of lines) {
    const right = Math.max(...list.map((r) => r.px + r.pw));
    const h = Math.max(...list.map((r) => r.ph));
    if (width - right > 8) drawPadding(buf, width, height, right, py, width - right, h);
  }
  const bottom = rects.reduce((m, r) => Math.max(m, r.py + r.ph), 0);
  if (height - bottom > 8) {
    drawPadding(buf, width, height, 0, bottom, width, height - bottom);
  }

  // Pass 2: numbering. **A separate pass**, otherwise cells drawn later would
  // cover the outline protruding from earlier cells.
  //
  // Two rules:
  //   1. **Tier 6 and above (1/6…1/8) use scale 2**: cells are only ~100px wide;
  //      at scale 3 a two-digit number takes a third of the cell, so shrink to 2
  //      to keep it off the picture (explicit user requirement; big cells still
  //      use 3 so blind tests keep reading "86 as 86, not 88").
  //   2. **Cells cut at cumulative pseudo-cut-points are not numbered**: they are
  //      not "shot changes", just "this stretch keeps changing"; numbering them
  //      would make the model think each is a separate shot. On-image numbers
  //      therefore skip indices; the k= and timecodes in the text manifest are
  //      authoritative.
  if (burn !== 'none') {
    const base = badgeScale(width);
    for (let i = 0; i < rects.length; i += 1) {
      const r = rects[i];
      if (!frames[i]) continue;
      if (r.via === 'mark') continue;
      const scale = Number(r.t) >= 6 ? Math.min(2, base) : base;
      drawBadgePlain(buf, width, height, r.px + 2, r.py + 1, r.index, scale);
    }
  }
  return { buffer: buf, width, height };
}

/** Blit one rawvideo cell (its size must equal cellW×cellH) onto the canvas. */
/**
 * Paste an RGB image into the destination buffer at (x,y), occupying cellW×cellH.
 *
 * `srcW` is **the source image's own stride**. Black-frame cells may come with a
 * half-cell image (buffer width = cellW/2); the stride is what makes copying each
 * row land correctly — otherwise every row misaligns into a diagonal.
 */
export function blit(dst, dstW, dstH, x, y, cellW, cellH, src, srcW = cellW) {
  const need = srcW * cellH * 3;
  if (src.length < need) throw new RangeError(`frame buffer too small: ${src.length} < ${need}`);
  for (let row = 0; row < cellH; row++) {
    const dy = y + row;
    if (dy < 0 || dy >= dstH) continue;
    const sStart = row * srcW * 3;
    const dStart = (dy * dstW + x) * 3;
    src.copy(dst, dStart, sStart, sStart + cellW * 3);
  }
}

/* ---------------------------------------------------------------- audio strip */

export const STRIP_BG = [11, 11, 13];
export const STRIP_BAR = [63, 184, 175];
export const STRIP_SILENCE = [42, 42, 46];
export const STRIP_TICK = [255, 235, 59];
export const STRIP_SEP = [60, 60, 66];

/**
 * Append an audio strip to the bottom of the canvas: a loudness envelope
 * (taller = louder) + silence blocks + cut-point ticks.
 *
 * The key value is the **shared timeline**: the model can line up "cell 5" with
 * "it gets loud here" directly, without doing the time mapping in its head.
 * No extra tokens within the same image.
 *
 * @param {{buffer:Buffer,width:number,height:number}} sheet output of composeSheet
 * @param {{loudness?:{series:number[],step:number}, silences?:Array<{from:number,to:number}>,
 *          cuts?:number[], window:{from:number,to:number}, stripH?:number}} opts
 */
export function addAudioStrip(sheet, opts) {
  const { buffer, width, height } = sheet;
  const { loudness, silences = [], cuts = [], window: win } = opts;
  const stripH = opts.stripH ?? Math.max(24, Math.round(width * 0.055));
  const out = Buffer.alloc(width * (height + stripH) * 3);
  buffer.copy(out, 0, 0, buffer.length);

  const base = height * width * 3;
  for (let i = base; i < out.length; i += 3) {
    out[i] = STRIP_BG[0]; out[i + 1] = STRIP_BG[1]; out[i + 2] = STRIP_BG[2];
  }

  const series = loudness?.series ?? [];
  const step = loudness?.step ?? 0.1;
  const span = Math.max(0.001, win.to - win.from);
  const t2x = (t) => Math.round(((t - win.from) / span) * (width - 1));

  // Silence blocks: dim the whole span first (as a base layer), then draw the
  // loudness bars **on top of it**.
  // An earlier attempt skipped bars for silent columns — cleaner image, but hard
  // to read: the gray blocks turned into solid vertical strips that chopped up
  // the waveform. With bars over them, gray shows only above/behind the bars and
  // the strip reads as "waveform + background".
  for (const s of silences) {
    const x0 = Math.max(0, t2x(s.from));
    const x1 = Math.min(width - 1, t2x(s.to));
    for (let x = x0; x <= x1; x++) {
      for (let y = 0; y < stripH; y++) {
        const i = ((height + y) * width + x) * 3;
        out[i] = STRIP_SILENCE[0]; out[i + 1] = STRIP_SILENCE[1]; out[i + 2] = STRIP_SILENCE[2];
      }
    }
  }

  // Loudness envelope: aggregate per column so detail isn't lost across 600 columns
  if (series.length > 0) {
    const audible = series.filter((v) => v > -70);
    const sorted = [...audible].sort((a, b) => a - b);
    // Take the reference floor at least down to hi-12dB: otherwise material with
    // constant loudness throughout (test tones, heavily compressed masters)
    // normalizes into a hairline hugging the bottom and looks broken.
    const hi = sorted[Math.floor(sorted.length * 0.97)] ?? -10;
    const lo = Math.min(sorted[Math.floor(sorted.length * 0.1)] ?? -60, hi - 12);
    const range = Math.max(6, hi - lo);
    for (let x = 0; x < width; x++) {
      const t0 = win.from + (x / width) * span;
      const i0 = Math.max(0, Math.floor((t0 - win.from) / step));
      const i1 = Math.max(i0 + 1, Math.min(series.length, Math.ceil(((t0 - win.from) + span / width) / step)));
      let peak = -120;
      for (let i = i0; i < i1; i++) peak = Math.max(peak, series[i]);
      const norm = Math.max(0, Math.min(1, (peak - lo) / range));
      const barH = Math.round(norm * (stripH - 4));
      for (let y = 0; y < barH; y++) {
        const py = height + stripH - 1 - y;
        const i = (py * width + x) * 3;
        out[i] = STRIP_BAR[0]; out[i + 1] = STRIP_BAR[1]; out[i + 2] = STRIP_BAR[2];
      }
    }
  }

  // Cut-point ticks: short vertical lines at the top
  for (const t of cuts) {
    if (t < win.from || t > win.to) continue;
    const x = t2x(t);
    for (let y = 0; y < Math.max(3, Math.round(stripH * 0.35)); y++) {
      const i = ((height + y) * width + x) * 3;
      out[i] = STRIP_TICK[0]; out[i + 1] = STRIP_TICK[1]; out[i + 2] = STRIP_TICK[2];
    }
  }

  // Separator between the strip and the grid above
  for (let x = 0; x < width; x++) {
    const i = (height * width + x) * 3;
    out[i] = STRIP_SEP[0]; out[i + 1] = STRIP_SEP[1]; out[i + 2] = STRIP_SEP[2];
  }

  // Carry headerH through: callers write it into the sheet metadata (if lost,
  // the strip is just an unexplained band on the image)
  return { buffer: out, width, height: height + stripH, stripH, ...(sheet.headerH ? { headerH: sheet.headerH } : {}) };
}

/* ---------------------------------------------------------------- sharpness */

/**
 * Laplacian variance: higher = sharper. Used to avoid intermediate frames
 * (fade-in / focusing / gaussian-blur transitions).
 *
 * Why the histogram is not enough: blur does not change the color distribution,
 * and `thumbnail`'s "closest to mean" criterion is completely insensitive to
 * gradual blur→sharp changes. The concept-PV end credits hit this in testing:
 * the first second was a gaussian blur, and `thumbnail` still picked it as the
 * representative frame.
 */
export function sharpness(buf, width, height) {
  const n = width * height;
  const gray = new Float32Array(n);
  for (let i = 0, p = 0; i < buf.length; i += 3, p++) {
    gray[p] = 0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2];
  }
  let sum = 0;
  let sum2 = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const v = -4 * gray[i] + gray[i - 1] + gray[i + 1] + gray[i - width] + gray[i + width];
      sum += v;
      sum2 += v * v;
      count += 1;
    }
  }
  if (count === 0) return 0;
  const mean = sum / count;
  return sum2 / count - mean * mean;
}

/**
 * Pick the sharpest frame within a segment: sample `candidates` evenly spaced
 * points, extract one frame each, compare Laplacian variance.
 *
 * Cost: candidates × ("seek + decode 1 frame"), not a full-segment decode.
 * 3 frames ≈ 3× the single-frame time, but still milliseconds — the real cost is
 * process startup, not decoding.
 */
export async function extractSharpest(opts) {
  const {
    input, at, dur, cellW, cellH, ffmpegPath = DEFAULT_FFMPEG,
    candidates = 3, margin = 0.25, timeoutMs, http, crop = null, fit = 'cover',
  } = opts;
  const safeDur = Math.max(0, dur || 0);
  const pad = Math.min(margin, safeDur / 3);
  const span = Math.max(0, safeDur - pad * 2);
  const times = [];
  if (candidates <= 1 || span < 0.1) {
    times.push(safeDur > 0 ? at + safeDur / 2 : at);
  } else {
    for (let i = 0; i < candidates; i++) times.push(at + pad + (span * i) / (candidates - 1));
  }
  // In truncated recordings the tail candidates can go out of bounds (ffmpeg
  // exits 0 with 0-byte stdout). Don't drop the other two decodable candidates
  // because one failed — a single failure must not zero out the whole storyboard
  // (issue #30).
  const settled = await Promise.allSettled(times.map((t) =>
    extractFrameRaw({ input, at: t, cellW, cellH, ffmpegPath, timeoutMs, http, crop, fit })
      .then((f) => ({ ...f, sharp: sharpness(f.buffer, cellW, cellH) }))));
  const picked = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
  if (picked.length === 0) {
    const first = settled.find((s) => s.status === 'rejected');
    throw first?.reason instanceof Error
      ? first.reason
      : new Error(`no readable frame around ${at.toFixed(2)}s`);
  }
  return picked.reduce((best, cur) => (cur.sharp > best.sharp ? cur : best));
}

/* ---------------------------------------------------------------- ffmpeg IO */

function exec(args, { input, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(args[0], args.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const out = [];
    let err = '';
    const timer = timeoutMs ? setTimeout(() => child.kill('SIGKILL'), timeoutMs) : null;
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`ffmpeg exited ${code}: ${err.trim().split('\n').slice(-3).join(' | ')}`));
      else resolve({ stdout: Buffer.concat(out), stderr: err });
    });
    if (input) child.stdin.end(input); else child.stdin.end();
  });
}

/**
 * Cover scaling: scale proportionally until fully covering the cell, then center
 * crop (never distort).
 *
 * If `cropBox` is given, **crop the frame to the content region first** (removing
 * letterbox black bars) before scaling — black borders are not carried into the
 * cell, so no tokens are paid for pure-black pixels. Only the detected edges are
 * cropped, never picture content (see probe.detectContentBox).
 *
 * ⚠️ `cropBox` is in **source-pixel coordinates**: it must be in the same
 * coordinate system as that stream's own width/height. Applying a box measured on
 * the scan copy (480×640) to the 1080p direct link takes only the top-left corner
 * — see remoteCrop in frames.js.
 */
export const coverFilter = (cellW, cellH, cropBox = null) => {
  const head = cropBox
    ? `crop=${Math.max(2, Math.round(cropBox.w))}:${Math.max(2, Math.round(cropBox.h))}`
      + `:${Math.max(0, Math.round(cropBox.x))}:${Math.max(0, Math.round(cropBox.y))},`
    : '';
  return `${head}scale=${cellW}:${cellH}:force_original_aspect_ratio=increase,crop=${cellW}:${cellH}`;
};

/**
 * Contain scaling: scale proportionally to **fit entirely inside** the cell, with
 * black bars padding the leftover space (never lose picture).
 *
 * Only used by the hi-res preservation branch: on that stream the black bars
 * can't be verified (probe failure, invalid box, or content aspect mismatching
 * the layout), so we rather leave black on both sides of the cell than crop the
 * hi-res picture using a box measured on the scan copy.
 * No leading `crop` — this branch's semantics are "not a single pixel cropped".
 */
export const containFilter = (cellW, cellH) => {
  const w = Math.max(2, Math.round(cellW));
  const h = Math.max(2, Math.round(cellH));
  return `scale=${w}:${h}:force_original_aspect_ratio=decrease,format=rgb24,`
    + `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`;
};

const PTS_RE = /pts_time:([0-9.]+)/g;

/**
 * Extract one frame, returning rawvideo rgb24 (exactly cellW*cellH*3 bytes) and
 * the real timestamp.
 * @param {{input:string, at:number, dur?:number, cellW:number, cellH:number,
 *          ffmpegPath?:string, mode?:'mid'|'thumb', timeoutMs?:number,
 *          http?:{userAgent?:string, referer?:string},
 *          crop?:{x:number,y:number,w:number,h:number}|null,
 *          fit?:'cover'|'contain'}} opts
 */
export async function extractFrameRaw(opts) {
  const {
    input, at, dur, cellW, cellH, ffmpegPath = DEFAULT_FFMPEG, mode = 'mid', timeoutMs, http,
    crop = null, fit = 'cover',
  } = opts;
  // contain is the "not a single pixel cropped" branch: it **ignores crop** and
  // does no centered cover.
  const filter = fit === 'contain'
    ? containFilter(cellW, cellH)
    : coverFilter(cellW, cellH, crop);
  const netArgs = httpInputArgs(input, http);
  const need = cellW * cellH * 3;
  const baseSeek = mode === 'thumb' && dur > 0 ? at : (dur > 0 ? at + dur / 2 : at);
  // When the recording/container is truncated relative to the video stream, a
  // tail seek can overshoot the last frame: ffmpeg still exits 0 with empty
  // stdout. Step back toward the segment start and retry; one failed cell must
  // not drag down the whole sheet (issue #30).
  let last = { seek: baseSeek, length: 0 };
  for (let attempt = 0; attempt <= 3; attempt += 1) {
    const seek = Math.max(0, baseSeek - attempt * 0.5);
    if (attempt > 0 && seek === last.seek) break;
    let args;
    if (mode === 'thumb' && dur > 0) {
      // Pick the frame whose histogram is closest to the segment mean: steadier than
      // hardcoding the midpoint for dissolves/overexposure/empty shots
      const n = Math.max(2, Math.min(300, Math.round(dur * 25)));
      args = ['-hide_banner', '-v', 'info', '-nostdin', '-ss', String(seek), '-t', String(dur), ...netArgs, '-i', input,
        '-an', '-sn', '-vf', `thumbnail=n=${n},showinfo,${filter}`, '-frames:v', '1',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'];
    } else {
      args = ['-hide_banner', '-v', 'error', '-nostdin', '-ss', String(seek), ...netArgs, '-i', input,
        '-an', '-sn', '-vf', filter, '-frames:v', '1',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'];
    }
    const { stdout, stderr } = await exec([ffmpegPath, ...args], { timeoutMs });
    last = { seek, length: stdout.length };
    if (stdout.length < need) continue;
    let actual = seek;
    if (mode === 'thumb') {
      const hits = [...stderr.matchAll(PTS_RE)].map((m) => Number(m[1]));
      if (hits.length > 0) actual = seek + hits[hits.length - 1];
    }
    return { buffer: Buffer.from(stdout.subarray(0, need)), t: actual };
  }
  throw new Error(`frame @${last.seek.toFixed(2)}s too small: ${last.length} < ${need}`);
}

/**
 * Encode a rawvideo canvas into **PNG bytes** (in memory, never on disk).
 *
 * The host's `ctx.attachments.saveImage()` **decodes** and validates incoming
 * bytes, so it must receive a real PNG — not raw RGB (media type image/png with
 * bare-pixel content → "Unsupported or malformed image data").
 */
export async function encodePngBuffer(buffer, width, height, opts = {}) {
  // `-compression_level 3`: default is 6. On real footage (large gradients +
  // text) this zlib level measured 193ms → 151ms per image, with size up only
  // ~10% — saves 0.5s across 13 images, worth it.
  const { ffmpegPath = DEFAULT_FFMPEG, timeoutMs = 60_000, level = 3 } = opts;
  const { stdout } = await exec([ffmpegPath, '-hide_banner', '-v', 'error',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-i', '-',
    '-compression_level', String(level),
    '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
  ], { input: buffer, timeoutMs });
  if (stdout.length < 8 || stdout[0] !== 0x89 || stdout.subarray(1, 4).toString() !== 'PNG') {
    throw new Error(`PNG encode produced ${stdout.length} bytes of non-PNG output`);
  }
  return stdout;
}

/** Encode the canvas as an image (PNG lossless / JPEG smaller). */
export async function encodeRaw(buffer, width, height, out, opts = {}) {
  const { ffmpegPath = DEFAULT_FFMPEG, quality, timeoutMs = 60_000 } = opts;
  const args = [ffmpegPath, '-hide_banner', '-v', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-i', '-',
    '-frames:v', '1'];
  if (quality !== undefined) args.push('-q:v', String(quality));
  args.push(out);
  await exec(args, { input: buffer, timeoutMs });
  return out;
}

/* ---------------------------------------------------------------- per-image header */

export const HEADER_BG = [24, 24, 28];
export const HEADER_FG = [228, 228, 232];
export const HEADER_SEP = [58, 58, 64];

/**
 * Seconds → `m:ss` / `h:mm:ss` (the bitmap font only draws digits and `:`; no
 * zero-padded ambiguous format).
 * For the canvas only; timecodes in the text manifest keep 0.01s precision.
 */
export function clock(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/**
 * Add a header strip at the top of an image (`0:00-5:00 1/3`).
 *
 * Why it's needed: with multiple output images the model tends to read them as
 * one continuous timeline (feedback goes in circles). Cells only carry index
 * numbers, which increment globally and actually look like "cell 12 of one long
 * image". The header writes "which span this sheet covers, and how many sheets"
 * directly on the image — using the same bitmap font, so no font file is added.
 *
 * @param {{buffer:Buffer,width:number,height:number}} sheet
 * @param {{text:string, height?:number}} opts
 * @returns {{buffer:Buffer,width:number,height:number,headerH:number}}
 */
export function addSheetHeader(sheet, { text = '', height } = {}) {
  const { buffer, width, height: h0 } = sheet;
  if (!text) return { ...sheet, headerH: 0 };
  const bandH = height ?? headerHeight(width);
  const out = Buffer.alloc(width * (h0 + bandH) * 3, 0);
  for (let i = 0; i < width * bandH; i++) {
    out[i * 3] = HEADER_BG[0];
    out[i * 3 + 1] = HEADER_BG[1];
    out[i * 3 + 2] = HEADER_BG[2];
  }
  buffer.copy(out, width * bandH * 3);
  // Separator between the header band and the grid below
  for (let x = 0; x < width; x++) {
    const i = ((bandH - 1) * width + x) * 3;
    out[i] = HEADER_SEP[0]; out[i + 1] = HEADER_SEP[1]; out[i + 2] = HEADER_SEP[2];
  }
  const scale = Math.max(1, Math.floor((bandH - 4) / DIGIT_H));
  const y = Math.max(1, Math.floor((bandH - DIGIT_H * scale) / 2));
  drawGlyphs(out, width, h0 + bandH, text, Math.round(width * 0.012), y, scale, HEADER_FG);
  return { buffer: out, width, height: h0 + bandH, headerH: bandH };
}
