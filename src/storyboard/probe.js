/**
 * probe.js — ffprobe wrapper + rotation normalization. Pure IO layer, makes no decisions.
 *
 * Two quietly-failing traps (both covered by tests):
 *  1. Portrait phone footage is often "coded 1920×1080 + rotation 90"; ffmpeg decoding stands it
 *     upright while ffprobe reports the coded size — computing scale from the coded size squashes
 *     the picture.
 *  2. The trailing edge has no frame: the last frame of a duration sits near duration - 1/fps,
 *     so seeking with -ss duration pulls nothing.
 */

import { execFile } from 'node:child_process';

import { DEFAULT_FFMPEG, DEFAULT_FFPROBE, describeMediaSearch } from './binaries.js';
import { httpInputArgs } from './http-input.js';

/**
 * Callback-style execFile, **without promisify**.
 *
 * Some hosts' `promisify` implementations drop execFile's custom symbol and hand back only the
 * stdout string (user-observed: reading `stderr.length` inside probe's catch throws a TypeError,
 * which looks like ffprobe being broken when promisify is what broke). The callback's three
 * arguments are never dropped, and we need both stdout and stderr anyway.
 */
function run(bin, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, opts, (error, stdout, stderr) => {
      if (error) {
        // attach stdout/stderr to the error: callers need ffprobe's own words to explain failures
        reject(Object.assign(error, { stdout, stderr }));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

export { DEFAULT_FFMPEG, DEFAULT_FFPROBE };

/**
 * Take the last `crop=w:h:x:y` from cropdetect's stderr.
 *
 * cropdetect prints one line per frame, and early frames are often `crop=0:0:0:0` or the full
 * frame (not enough accumulated evidence yet) — so **take the last one**, not the first.
 */
export function parseCropdetect(stderr) {
  const hits = [...String(stderr ?? '').matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
  if (!hits.length) return null;
  const [, w, h, x, y] = hits[hits.length - 1];
  const box = { x: Number(x), y: Number(y), w: Number(w), h: Number(h) };
  if (!(box.w > 0 && box.h > 0)) return null;
  return box;
}

/**
 * **The rectangle of the picture that actually has content** (letterbox/pillarbox bars removed).
 *
 * Why detect at all: portrait footage stuffed into a landscape container leaves roughly forty
 * percent of the paid pixels black. The storyboard sheet itself never looks at those pixels, but
 * they still bill on the 42px grid and drag the canvas ratio toward 16:9 — half of each cell ends
 * up black bars.
 *
 * Method: sample two positions (1/3, 2/3) for 0.6s each and take the **union** of both results
 * (more conservative: under-crop rather than over-crop), then clamp with a sanity check
 * (area <20%, or width/height <20% both count as detection failure).
 *
 * Any failure returns null — with no reliable reading we must not crop blindly; keeping the bars
 * is preferable.
 *
 * @param {{input:string, width:number, height:number, duration:number,
 *          ffmpegPath?:string, timeoutMs?:number, http?:object|null,
 *          strict?:boolean}} opts
 *   - `http`: remote direct links need UA/Referer headers, identical to the frame-extraction step
 *   - `timeoutMs`: budget for the **entire detection**, shared across sampling points as it depletes
 *   - `strict`: any failed sampling point returns null for the whole call (used by the HD
 *     frame-extraction branch; local files still run lenient)
 * @returns {Promise<{x:number,y:number,w:number,h:number}|null>}
 */
export async function detectContentBox({
  input, width, height, duration, ffmpegPath = DEFAULT_FFMPEG, timeoutMs = 15_000,
  http = null, strict = false,
}) {
  const W = Number(width) || 0;
  const H = Number(height) || 0;
  const dur = Number(duration) || 0;
  if (!(W > 0 && H > 0)) return null;
  const spots = dur > 3 ? [dur / 3, (dur * 2) / 3] : [0];
  const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 0);
  const boxes = [];
  for (const at of spots) {
    // shared budget: when one sampling point is slow the rest get only what's left; empty = fail
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      if (strict) return null;
      break;
    }
    try {
      const { stderr } = await run(ffmpegPath, [
        '-hide_banner', '-nostdin', '-v', 'info',
        '-ss', String(Math.max(0, at)), '-t', '0.6',
        ...httpInputArgs(input, http), '-i', input,
        '-an', '-sn', '-vf', 'cropdetect=limit=24:round=2:reset=1',
        '-frames:v', '18', '-f', 'null', '-',
      ], { maxBuffer: 8 * 1024 * 1024, timeout: remaining });
      const box = parseCropdetect(stderr);
      if (box) boxes.push(box);
      else if (strict) return null;
    } catch {
      /* lenient mode: this sample failed, the other one may still work */
      if (strict) return null;
    }
  }
  if (!boxes.length) return null;
  if (strict && boxes.length < spots.length) return null;
  // union: smallest x, largest right edge — nowhere any sample found content may be cropped away
  const x0 = Math.min(...boxes.map((b) => b.x));
  const y0 = Math.min(...boxes.map((b) => b.y));
  const x1 = Math.max(...boxes.map((b) => b.x + b.w));
  const y1 = Math.max(...boxes.map((b) => b.y + b.h));
  const box = {
    x: Math.max(0, x0), y: Math.max(0, y0),
    w: Math.min(W, x1) - Math.max(0, x0), h: Math.min(H, y1) - Math.max(0, y0),
  };
  // sanity check: a glitching detector can emit narrow slivers, and cropping to one slices the picture
  if (!(box.w >= W * 0.2 && box.h >= H * 0.2)) return null;
  if (box.w * box.h < W * H * 0.2) return null;
  return box;
}


/** "25/1" | "30000/1001" → number | null */
export function parseRational(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const [num, den = '1'] = value.split('/');
  const a = Number(num);
  const b = Number(den);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return null;
  const v = a / b;
  return Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * Sample aspect ratio (SAR): `4:3` / `1:1` / `0:1`.
 * 0:1 or missing means "undeclared"; treat as square pixels (1:1).
 */
export function parseSar(value) {
  // ffprobe's sample_aspect_ratio uses the colon form `4:3` (not the frame-rate slash form `24/1`)
  if (typeof value !== 'string' || !value.includes(':')) return 1;
  const [num, den = '1'] = value.split(':');
  const a = Number(num);
  const b = Number(den);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0 || a <= 0) return 1;
  return a / b;
}

/**
 * Display aspect ratio (DAR) = coded width × SAR / coded height; inverted after a 90° rotation.
 *
 * Why it cannot be computed straight from width/height: for non-square-pixel material (DVD-era
 * 1440×1080 stored with a 4:3 SAR, anamorphic recording on some phones) the coded size and the
 * **display** size are not the same thing. Deriving the ratio from coded sizes squashes/stretches
 * the cells, and models are sensitive to "wrong face proportions".
 */
export function displayAspect(codedW, codedH, sar, rotation = 0) {
  if (!(codedW > 0) || !(codedH > 0)) return 16 / 9;
  const dar = (codedW * (sar > 0 ? sar : 1)) / codedH;
  return Math.abs(rotation) % 180 === 90 ? 1 / dar : dar;
}

/** Normalize a rotation angle to (-180, 180] */
export function normalizeRotation(raw) {
  const v = Number(raw);
  if (!Number.isFinite(v)) return 0;
  let a = v % 360;
  if (a > 180) a -= 360;
  if (a <= -180) a += 360;
  return Math.round(a);
}

/** At 90/270 rotation the viewer-facing size swaps with the coded size */
export function uprightSize(codedWidth, codedHeight, rotation) {
  return Math.abs(rotation) % 180 === 90
    ? { width: codedHeight, height: codedWidth }
    : { width: codedWidth, height: codedHeight };
}

/** Trailing edge allowance: the last equal-split sample at exactly duration would land on a non-existent frame */
export const endEdge = (fps) => (fps > 0 ? 0.5 / fps : 0.02);

export async function probeVideo(input, {
  ffprobePath = DEFAULT_FFPROBE, http = null, timeoutMs,
} = {}) {
  let stdout;
  try {
    ({ stdout } = await run(
      ffprobePath,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams',
        ...httpInputArgs(input, http), input],
      { maxBuffer: 8 * 1024 * 1024, ...(timeoutMs ? { timeout: timeoutMs } : {}) },
    ));
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(describeMediaSearch('ffprobe'));
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`ffprobe did not return JSON for "${input}"`);
  }
  const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
  const video = streams.find((s) => s?.codec_type === 'video');
  if (!video) throw new Error(`"${input}" has no video stream`);
  const audio = streams.find((s) => s?.codec_type === 'audio');
  const subtitle = streams.find((s) => s?.codec_type === 'subtitle');

  const duration =
    Number(parsed?.format?.duration) || Number(video?.duration) || 0;
  const rotation = normalizeRotation(
    video?.side_data_list?.find((d) => d?.rotation !== undefined)?.rotation ?? video?.tags?.rotate,
  );
  const coded = { width: Number(video.width) || 0, height: Number(video.height) || 0 };
  const { width, height } = uprightSize(coded.width, coded.height, rotation);
  // On VFR material r_frame_rate can be timebase noise like 1000/1; avg_frame_rate is the real
  // average frame rate. Window scanning converts fps into durations — wrong fps → wrong duration
  // → wrong cell boundaries.
  const rFps = parseRational(video.r_frame_rate);
  const avgFps = parseRational(video.avg_frame_rate);
  const fps = (rFps && rFps <= 240 ? rFps : null) ?? avgFps ?? 25;
  const sar = parseSar(video.sample_aspect_ratio);

  return {
    duration,
    width,
    height,
    coded,
    rotation,
    fps,
    sar,
    aspect: displayAspect(coded.width, coded.height, sar, rotation),
    videoCodec: video.codec_name ?? 'unknown',
    container: parsed?.format?.format_name ?? 'unknown',
    hasAudio: Boolean(audio),
    hasSubtitle: Boolean(subtitle),
    audioCodec: audio?.codec_name ?? null,
  };
}
