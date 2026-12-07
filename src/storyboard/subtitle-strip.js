/**
 * subtitle-strip.js — "crop the burned-in subtitles one line at a time across the whole video, stack them vertically into one tall image".
 *
 * Why it exists (2026-10-31, a real incident on the user's side): another session was comparing two PVs; both had **no subtitle track**
 * and no ASR run (`--transcript off`), with subtitles burned into the frames. Holding not a single word of text, it had to hand-roll
 * `ffmpeg crop + vstack` — spinning up 8 inputs at once and crashing twice on `0xC000012D` (commit-charge limit exceeded).
 *
 * The plugin's existing four tools all grab frames **by time** (storyboard / zoom / locate / probe);
 * none of them "crops one region across times and stacks the results". That gap is exactly what this file fills.
 *
 * vs `ocr-subs.js`: that one is **correction** (ASR text first, then check it against the frames on a few samples);
 * this one is **reading** (with no text available, lay all the subtitles out for the eyes). Both share `ocr.js`'s subtitle-band detection.
 *
 * Memory discipline: crops run **serially**, only small images are kept, and one final `vstack` merges everything.
 * This machine has 16GB with ASR holding ~6.8GB of commit, so concurrent cropping is a guaranteed crash (that's exactly how the user hit it).
 */

import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

import { DEFAULT_FFMPEG, DEFAULT_FFPROBE } from './probe.js';
import { detectSubtitleBand, ocrPython } from './ocr.js';

/**
 * Fallback subtitle band when OCR is unavailable: the bottom 16% of the frame.
 *
 * It used to be 26% (from 0.72). Measured on that PV: Chinese subtitles sat at 87%, English at 92% — i.e. 85%–97%.
 * More than half of the 26% band was empty frame, so the tall image carried large useless parts (user's words:
 * "feels like too much dead space"). Tightened to 82%–98%, strip height dropped from 148px to 96px — same line count, a third shorter.
 *
 * Subtitles burned in at the top or middle (Japanese vertical text, top banner notices) will be missed — for those, have the caller pass `band` explicitly.
 */
export const DEFAULT_BAND = [0.82, 0.98];

/** Strip output width. 1280 is enough to recognize the characters; anything wider just inflates the byte count. */
export const STRIP_WIDTH = 1280;

const run = (bin, args, { timeoutMs = 120_000 } = {}) => new Promise((resolve, reject) => {
  const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let err = '';
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  child.stderr.on('data', (d) => { err += d.toString(); });
  child.on('error', (e) => { clearTimeout(timer); reject(e); });
  child.on('close', (code) => {
    clearTimeout(timer);
    if (code === 0) return resolve();
    const tail = err.trim().split('\n').slice(-2).join(' | ');
    reject(new Error(`ffmpeg exited ${code}${tail ? `: ${tail}` : ''}`));
  });
});

/**
 * Which moments get spread across the timeline.
 *
 * Uniform sampling rather than "detect subtitle change points": the latter must first diff pixels frame by frame, far costlier than cropping a few dozen strips,
 * while this tool's purpose is "let a person scan the whole film's subtitles at a glance", for which uniform is enough — the repeated lines
 * sit right next to each other on the tall image, which actually shows "how long that line stayed up".
 */
export function planStripTimes({ from = 0, to, maxStrips = 24, stepSec = 3 } = {}) {
  const dur = Math.max(0, to - from);
  if (!(dur > 0)) return [];
  const n = Math.max(1, Math.min(maxStrips, Math.ceil(dur / Math.max(0.5, stepSec))));
  const step = dur / n;
  const out = [];
  for (let i = 0; i < n; i += 1) out.push(+(from + step * (i + 0.5)).toFixed(2));
  return out;
}

/** Resolve the subtitle band: use it if given explicitly; try one detection pass when OCR can run; otherwise fall back to the bottom default. */
export async function resolveBand({ input, ffmpegPath, from, to, workDir, override = null }) {
  if (Array.isArray(override) && override.length === 2) {
    return { band: override.map(Number), source: 'explicit' };
  }
  try {
    const python = await ocrPython();
    if (python) {
      const probes = [];
      for (const [i, r] of [0.2, 0.5, 0.8].entries()) {
        const out = join(workDir, `probe${i}.jpg`);
        await run(ffmpegPath, ['-hide_banner', '-v', 'error', '-y', '-ss',
          String(Math.max(0, from + (to - from) * r)), '-i', input,
          '-frames:v', '1', '-q:v', '2', out], { timeoutMs: 60_000 });
        probes.push(out);
      }
      const hit = await detectSubtitleBand({ python, frames: probes });
      if (hit.ok) return { band: hit.band, source: 'detected' };
      // A failed detection is not fatal (many films put subtitles at the top, or have none), but the cause must stay visible:
      // this used to silently fall back to the default band, not even revealing "the script path is wrong" (#39).
      if (process.env.DSH_OCR_DEBUG) console.error('[subs] band detect:', hit.kind, hit.message);
    }
  } catch {
    /* Detection is optional: when python / rapidocr can't be installed, the whole path must not fail */
  }
  return { band: DEFAULT_BAND, source: 'default-bottom' };
}

/**
 * Crop one subtitle strip (call serially, do not fan out).
 * @returns {Promise<string>} path of the output PNG
 */
async function grabStrip({ input, ffmpegPath, at, band, out, width = STRIP_WIDTH }) {
  const [y0, y1] = band;
  const crop = `crop=iw:ih*${(y1 - y0).toFixed(4)}:0:ih*${y0.toFixed(4)},scale=${width}:-1`;
  await run(ffmpegPath, ['-hide_banner', '-v', 'error', '-y', '-ss', String(Math.max(0, at)),
    '-i', input, '-frames:v', '1', '-vf', crop, out]);
  return out;
}

/**
 * Stack several equal-width images vertically. **One ffmpeg process**, inputs passed as files rather than pipes.
 * @returns {Promise<{height:number, width:number, bytes:number}>}
 */
async function vstack({ ffmpegPath, images, out }) {
  if (images.length === 0) throw new Error('no strips to stack');
  const args = ['-hide_banner', '-v', 'error', '-y'];
  for (const p of images) args.push('-i', p);
  // Every image is the same height (same crop + scale), so vstack needs no extra padding
  const filter = images.length === 1 ? 'null' : `vstack=inputs=${images.length}`;
  // JPEG q=4: measured, a 16-strip 1280-wide image is 1804KB as PNG vs 287KB as JPEG, and the subtitles (white on black) stay legible.
  // This tool's only consumer "looks at the image to read the words"; a 1.8MB image uploads slowly and the host more easily folds it onto disk.
  args.push('-filter_complex', filter, '-q:v', '4', out);
  await run(ffmpegPath, args, { timeoutMs: 180_000 });
  const st = await stat(out);
  // Deriving height from the filter result is too much hassle; it's only accurate for a single strip here. Callers mainly care that the file exists and its size.
  return { bytes: st.size };
}

/** Get duration (used when `to` is absent). ffprobe reads the container header, no decoding. */
async function mediaDuration({ input, ffprobePath = DEFAULT_FFPROBE }) {
  const out = await new Promise((resolve, reject) => {
    const child = spawn(ffprobePath, ['-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=nw=1:nk=1', input], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(stderr.trim() || `ffprobe ${code}`))));
  });
  const n = Number(String(out).trim());
  if (!(n > 0)) throw new Error(`cannot read duration: ${JSON.stringify(String(out).trim())}`);
  return n;
}

/**
 * Scan the subtitle band for the moments where "the subtitle line changes" — **pure vision, ASR untouched**.
 *
 * Why ASR timecodes can't drive the alignment (2026-10-31, pointed out on the spot by the user — and they were right):
 * ASR misses most of singing / instrumental / stylized multilingual titles — on that 92-second PV it produced only **4 segments with 35 characters**,
 * while a dozen-plus lines were on screen. Cropping the band at those 4 moments would cover 4 lines and miss 10 — **the tighter the alignment, the worse it gets**.
 * Subtitles are painted into pixels, so read the pixels directly: changed means new line, unchanged means same line. No text needed anywhere in this process.
 *
 * How: squash the band to 96×12 grayscale at 4 fps, have one ffmpeg run emit raw bytes (250s ≈ 1.1 MB,
 * two orders of magnitude cheaper than invoking ffmpeg 500 times, one frame at a time), then compare the mean absolute difference of adjacent frames.
 *
 * @returns {Promise<Array<{t:number, diff:number}>>} change moments (already merged by minGap)
 */
/**
 * Main flow.
 *
 * @param {object} o
 * @param {string} o.input video path
 * @param {string} [o.ffmpegPath]
 * @param {number} [o.from=0] @param {number} [o.to] seconds (whole film when absent)
 * @param {number} [o.maxStrips=24] max strip count (also sets how tall the image gets)
 * @param {number} [o.stepSec=3] target spacing; actually widened according to maxStrips
 * @param {[number,number]|null} [o.band] explicit subtitle band (y0/y1 as fractions of frame height)
 * @param {string} o.out output PNG
 * @returns {Promise<{out:string, band:number[], bandSource:string, strips:Array<{t:number, bytes:number}>, bytes:number, to:number}>}
 */
export async function buildSubtitleStrip({
  input, ffmpegPath = DEFAULT_FFMPEG, ffprobePath = DEFAULT_FFPROBE, from = 0, to,
  maxStrips = 24, stepSec = 3, band = null, out, times = null,
}) {
  const workDir = await mkdtemp(join(tmpdir(), 'dsh-subs-'));
  try {
    const end = Number.isFinite(Number(to)) && Number(to) > from
      ? Number(to)
      : await mediaDuration({ input, ffprobePath });
    const resolved = await resolveBand({ input, ffmpegPath, from, to: end, workDir, override: band });
    // Align only on **trustworthy timecodes**; otherwise fall back to honest uniform sampling. Reasons (2026-10-31 measurements):
    //
    //   · ASR timecodes are unusable — on singing/instrumental films it misses most of them (the 92s PV yielded just 4 segments with 35 characters),
    //     and aligning to them covers fewer lines at possibly wrong moments. **The tighter the alignment, the worse it gets.**
    //   · Pixel deltas don't work either — motion mixes into the band; even with the threshold raised to 40 there were 32 "change points",
    //     unable to tell a subtitle change from someone walking past. Telling them apart needs an exact subtitle box, which requires OCR detection,
    //     and on machines without rapidocr that means the default band, all 26% of it.
    //
    // So: when the caller has a subtitle track or video_locate's real timecodes → pass `times`, one strip per line, halving the strip count;
    // otherwise → uniform sampling. Rather a few blank strips than "precisely" aligning to an unreliable timetable.
    const plan = Array.isArray(times) && times.length > 0
      ? times.map(Number).filter((t) => Number.isFinite(t) && t >= from && t <= end)
        .slice(0, Math.max(1, maxStrips))
      : planStripTimes({ from, to: end, maxStrips, stepSec });
    if (plan.length === 0) throw new RangeError('empty time window');

    const images = [];
    const strips = [];
    // **Serial**: one ffmpeg at a time, so peak memory = a single strip
    for (const [i, t] of plan.entries()) {
      const p = join(workDir, `s${String(i).padStart(3, '0')}.png`);
      await grabStrip({ input, ffmpegPath, at: t, band: resolved.band, out: p });
      const st = await stat(p);
      images.push(p);
      strips.push({ t, bytes: st.size });
    }

    await vstack({ ffmpegPath, images, out });
    const st = await stat(out);
    return {
      out,
      band: resolved.band,
      bandSource: resolved.source,
      strips,
      bytes: st.size,
      to: end,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
