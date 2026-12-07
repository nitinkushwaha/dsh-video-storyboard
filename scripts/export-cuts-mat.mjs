#!/usr/bin/env node
/**
 * export-cuts-mat.mjs — exports **cut points only**: a timeline plus cut(t) ∈ {0,1},
 * loadable by MATLAB directly.
 *
 *   node scripts/export-cuts-mat.mjs <video> [options]
 *
 * Runs the plugin's own cut-point pipeline, in the same order as pipeline.js:
 *   scanShots (per-frame HSV scoring → luma/letterbox normalization → hard-cut decision
 *   → long-time-diff to catch dissolves)
 *   → spike fallback for near-static footage (PPT/screen recordings)
 *   → refineCutsByWindow (2-second window rescan for fast cutting)
 * Does not: extract frames, lay out, split sheets, subtitles, OCR, caching — it rescans on
 * every run; the same parameters always produce the same result.
 *
 * Options:
 *   --out <dir>       output directory (default ./cuts-out)
 *   --rate <hz>       sample rate of cut(t); 0 = follow the video frame rate (default:
 *                     one sample per frame)
 *   --from <sec>      second to start scanning from (default 0)
 *   --dur <sec>       scan only this long (for debugging; empty = whole video)
 *   --threshold <v>   auto (default, same scale as the plugin) or an explicit score (e.g. 12)
 *   --min-gap <sec>   minimum gap between two cuts (default 0.35, the plugin's scanGap)
 *   --no-refine       disable window rescanning; keep coarse results only
 *   --no-spike        disable the spike fallback for near-static footage
 *   --ffmpeg <path>   explicit ffmpeg (default resolved via binaries.js)
 *
 * Output (<name> = the video file name without extension):
 *   <name>.cut.mat    t / cut / cuts_t / cuts_frame / cuts_score / cuts_kind / fps / rate / …
 *   <name>.cut.csv    the cut list, human-readable (also loadable via readmatrix)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';

import { probeVideo } from '../src/storyboard/probe.js';
import { resolveInput } from '../src/storyboard/fetch.js';
import {
  refineCutsByWindow, scanShots, spikeCuts, suppressClose,
} from '../src/storyboard/scan.js';

const USAGE = `usage: node scripts/export-cuts-mat.mjs <video|url> [--out dir] [--rate hz] [--from s] [--dur s]
                                            [--threshold auto|12] [--min-gap 0.35] [--height 720] [--name stem]
                                            [--no-refine] [--no-spike] [--no-gradual] [--ffmpeg path]`;

function parseArgs(argv) {
  const input = argv[0];
  const opt = {
    out: 'cuts-out', rate: 0, from: 0, dur: 0,
    threshold: 'auto', minGap: 0.35, height: 0,
    refine: true, spike: true, gradual: true, ffmpeg: undefined, name: '',
  };
  const num = (raw, name) => {
    const v = Number(raw);
    if (!Number.isFinite(v)) throw new Error(`${name} expects a number, got "${raw}"`);
    return v;
  };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : null;
    const takeValue = () => {
      if (inline !== null) return inline;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${key} needs a value`);
      i += 1;
      return next;
    };
    switch (key) {
      case '--out': opt.out = takeValue(); break;
      case '--rate': opt.rate = num(takeValue(), key); break;
      case '--from': opt.from = num(takeValue(), key); break;
      case '--dur': opt.dur = num(takeValue(), key); break;
      case '--min-gap': opt.minGap = num(takeValue(), key); break;
      case '--height': opt.height = num(takeValue(), key); break;
      case '--name': opt.name = takeValue(); break;
      case '--ffmpeg': opt.ffmpeg = takeValue(); break;
      case '--threshold': {
        const raw = takeValue();
        opt.threshold = raw === 'auto' ? 'auto' : num(raw, key);
        break;
      }
      case '--no-refine': opt.refine = false; break;
      case '--no-spike': opt.spike = false; break;
      case '--no-gradual': opt.gradual = false; break;
      case '-h':
      case '--help':
        console.log(USAGE);
        process.exit(0);
        break;
      default:
        throw new Error(`unknown flag ${key}\n${USAGE}`);
    }
  }
  return { input, opt };
}

/**
 * Writes a MATLAB level-4 MAT file (double-precision 2-D matrices only).
 *
 * Why not v5: v5 wraps everything in miMATRIX elements with on-demand zlib compression —
 * more failure modes than payoff; v4 is just a 20-byte header + name + column-major
 * doubles, read directly by MATLAB / Octave / scipy.io.loadmat.
 * Limits: variable names ≤ 19 chars (every prefix below is far under it) and real-valued
 * matrices only — both are fine here.
 *
 * @param {Array<[string, ArrayLike<number>, number, number]>} entries [name, data(column-major), rows, cols]
 */
function matV4(entries) {
  const chunks = [];
  for (const [name, values, rows, cols] of entries) {
    if (name.length > 19) throw new RangeError(`v4 variable name too long: ${name}`);
    if (values.length !== rows * cols) {
      throw new RangeError(`${name}: data length ${values.length} does not match ${rows}×${cols}`);
    }
    const head = Buffer.alloc(20 + name.length + 1);
    head.writeInt32LE(0, 0);                      // MOPT=0 → double precision
    head.writeInt32LE(rows, 4);
    head.writeInt32LE(cols, 8);
    head.writeInt32LE(0, 12);                     // no imaginary part
    head.writeInt32LE(name.length + 1, 16);       // name length includes the trailing NUL
    head.write(name, 20, 'ascii');
    head.writeUInt8(0, 20 + name.length);
    const body = Buffer.alloc(values.length * 8);
    for (let i = 0; i < values.length; i++) body.writeDoubleLE(values[i], i * 8);
    chunks.push(head, body);
  }
  return Buffer.concat(chunks);
}

/** 1×N row vector (v4's column-major order is the natural order for a row vector) */
const row = (arr) => [arr, 1, arr.length];
const scalar = (v) => [[v], 1, 1];

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    console.log(USAGE);
    process.exit(argv.length === 0 ? 2 : 0);
  }
  const { input, opt } = parseArgs(argv);
  if (opt.rate > 0 && opt.rate < 1) throw new Error(`--rate must be at least 1 Hz (got ${opt.rate}); otherwise cut points collapse into one sample`);

  // URLs go through the plugin's own download path (cookies / quality / audio muxing are
  // its job); local files are used as-is.
  const isUrl = /^https?:\/\//i.test(input);
  let file;
  let source = null;
  if (isUrl) {
    const got = await resolveInput(input, {
      ffmpegPath: opt.ffmpeg,
      // 0 = unset, use the scanHeight from ~/.dsh/video.json (default 360)
      ...(opt.height > 0 ? { scanHeight: opt.height } : {}),
      onProgress: process.stderr.isTTY ? ({ phase, bytes }) => {
        if (phase === 'done' || !bytes) return;
        process.stderr.write(`\r[fetch] ${(bytes / 1048576).toFixed(1)} MB   `);
      } : undefined,
    });
    file = got.path;
    source = got.source ?? null;
    process.stderr.write('\r\x1b[K');
    console.log(`[fetch] ${source?.cached ? 'cache hit' : 'downloaded'} ${source?.scanActual ?? '?'}p ` +
      `${((source?.bytes ?? 0) / 1048576).toFixed(1)}MB  auth=${source?.auth ?? '?'}`);
    if (source?.title) console.log(`[title] ${source.title}`);
  } else {
    file = resolve(input);
  }

  const info = await probeVideo(file);
  if (!(info.fps > 0)) throw new Error('could not detect fps; cannot scan');
  console.log(`[probe] ${info.width}×${info.height} ${info.fps.toFixed(3)}fps ` +
    `${info.duration.toFixed(2)}s${info.rotation ? ` rotation=${info.rotation}` : ''}`);

  const winFrom = Math.max(0, opt.from);
  const winDur = opt.dur > 0 ? opt.dur : Math.max(0, info.duration - winFrom);
  if (!(winDur > 0)) throw new Error(`empty scan window (from=${winFrom}s, duration=${info.duration}s)`);

  // ---- scan: progress on stderr, results on stdout
  let lastTick = 0;
  const t0 = Date.now();
  const scan = await scanShots({
    input: file,
    fps: info.fps,
    threshold: opt.threshold,
    minGap: opt.minGap,
    start: winFrom,
    end: opt.dur > 0 ? winFrom + winDur : undefined,
    ffmpegPath: opt.ffmpeg,
    // progress refreshes only in a terminal; when redirected to a file keep just the final
    // line (otherwise \r floods it)
    onProgress: process.stderr.isTTY ? ({ frames }) => {
      const now = Date.now();
      if (now - lastTick < 400) return;
      lastTick = now;
      const done = frames / info.fps;
      process.stderr.write(`\r[scan] ${done.toFixed(1)}s / ${winDur.toFixed(1)}s ` +
        `(${Math.min(100, (done / winDur) * 100).toFixed(1)}%)   `);
    } : undefined,
  });
  if (lastTick > 0) process.stderr.write('\r\x1b[K');
  const scanMs = Date.now() - t0;
  console.log(`[scan] ${scan.frames} frames  threshold=${scan.threshold.toFixed(2)}` +
    `(${opt.threshold === 'auto' ? 'auto' : 'specified'})  ${scan.cuts.length} cuts  ${scanMs}ms`);

  // ---- same order as pipeline: near-static fallback → window rescan
  let cuts = scan.cuts;
  // The long-time-diff path (dissolves/fades) false-positives easily on unedited live
  // footage (handheld drift + wind-blown leaves/clouds); disabling it keeps only
  // frame-diff hard cuts.
  if (!opt.gradual) {
    const before = cuts.length;
    cuts = cuts.filter((c) => !c.kind);
    console.log(`[gradual] long-time-diff detection disabled: -${before - cuts.length} cuts`);
  }
  if (opt.spike && scan.stats.length > 20) {
    const perSec = cuts.length / Math.max(1, winDur);
    if (perSec < 0.25) {
      const spikes = suppressClose(spikeCuts(scan.stats, { k: 4, minAbs: 4, halfWindow: 12 }), opt.minGap);
      if (spikes.length > cuts.length) {
        console.log(`[spike] cut density ${perSec.toFixed(2)}/s < 0.25 (near-static footage) → ${cuts.length} → ${spikes.length} cuts`);
        cuts = spikes;
      }
    }
  }
  const coarseCount = cuts.length;

  let refined = [];
  if (opt.refine) {
    const r = refineCutsByWindow({
      stats: scan.stats,
      coarseCuts: cuts,
      fps: info.fps,
      winStart: winFrom,
      winDur,
      coarseThreshold: scan.threshold ?? 0,
    });
    cuts = r.cuts;
    refined = r.refined;
    console.log(`[refine] ${coarseCount} → ${cuts.length} cuts` +
      `(adopted ${refined.length} windows: ${refined.map((w) => `${w.from.toFixed(0)}-${w.to.toFixed(0)}s ${w.coarse}→${w.fine}`).join(', ') || 'none'})`);
  } else {
    console.log('[refine] disabled (--no-refine)');
  }

  // ---- sample into cut(t) ∈ {0,1}
  // +1 sample: make the grid reach the end of the window (a cut on the very last frame
  // must not be rounded away)
  const rate = opt.rate > 0 ? opt.rate : info.fps;
  const n = Math.max(1, Math.round(winDur * rate) + 1);
  const t = new Float64Array(n);
  const cut = new Float64Array(n);
  for (let i = 0; i < n; i++) t[i] = winFrom + i / rate;
  let offGrid = 0;
  for (const c of cuts) {
    const i = Math.round((c.t - winFrom) * rate);
    if (i >= 0 && i < n) cut[i] = 1;
    else offGrid += 1;
  }
  const marks = cut.reduce((a, v) => a + v, 0);
  if (marks !== cuts.length) {
    throw new Error(`sample mismatch: ${cuts.length} cuts produced only ${marks} 1s — sample rate ${rate}Hz is too coarse,` +
      ` two cuts merged into one cell; raise --rate (or let it follow the frame rate)`);
  }
  if (offGrid > 0) console.log(`[warn] ${offGrid} cuts fall outside the scan window, dropped`);

  // ---- write to disk
  const outDir = resolve(opt.out);
  mkdirSync(outDir, { recursive: true });
  // URL-downloaded copies are always named video.mp4 in the cache — use the BV id as the
  // file name, otherwise several videos overwrite each other
  const stem = opt.name || (isUrl
    ? (/\/(BV[0-9A-Za-z]{10})/.exec(input)?.[1] ?? `url-${Date.now().toString(36)}`)
    : basename(file, extname(file)));
  const matPath = join(outDir, `${stem}.cut.mat`);
  const csvPath = join(outDir, `${stem}.cut.csv`);

  const cutsT = new Float64Array(cuts.length);
  const cutsFrame = new Float64Array(cuts.length);
  const cutsScore = new Float64Array(cuts.length);
  const cutsKind = new Float64Array(cuts.length);
  cuts.forEach((c, i) => {
    cutsT[i] = c.t;
    cutsFrame[i] = Math.round((c.t - winFrom) * info.fps);   // zero-based frame number within the window
    cutsScore[i] = Number.isFinite(c.score) ? c.score : NaN;
    // 0 = hard cut detected by frame diff; 1 = transition added by long-time-diff
    // (dissolve/fade, or a hard cut with a low score that frame diff missed).
    // The latter's center is computed and may not land on the frame grid (sampled to the
    // nearest cell, off by ≤ half a frame).
    cutsKind[i] = c.kind ? 1 : 0;
  });

  writeFileSync(matPath, matV4([
    ['t', ...row(t)],
    ['cut', ...row(cut)],
    ['cuts_t', ...row(cutsT)],
    ['cuts_frame', ...row(cutsFrame)],
    ['cuts_score', ...row(cutsScore)],
    ['cuts_kind', ...row(cutsKind)],
    ['fps', ...scalar(info.fps)],
    ['rate', ...scalar(rate)],
    ['duration', ...scalar(winDur)],
    ['win_from', ...scalar(winFrom)],
    ['n_cuts', ...scalar(cuts.length)],
    ['threshold', ...scalar(scan.threshold)],
    ['min_gap', ...scalar(opt.minGap)],
  ]));

  const csv = ['t_sec,frame,score,kind'];
  cuts.forEach((c, i) => csv.push([
    cutsT[i].toFixed(3), cutsFrame[i], cutsScore[i].toFixed(1), cutsKind[i] ? 'long' : 'hard',
  ].join(',')));
  writeFileSync(csvPath, `${csv.join('\n')}\n`);

  console.log(`[out] ${matPath}`);
  console.log(`      ${csvPath}`);
  console.log(`[cut(t)] ${n} samples @ ${rate}Hz (1 sample = ${(1 / rate).toFixed(4)}s)  ` +
    `${cuts.length} cuts → ${marks} 1s  window ${winFrom.toFixed(2)}–${(winFrom + winDur).toFixed(2)}s`);
  console.log('');
  console.log('MATLAB:');
  console.log(`  S = load('${basename(matPath)}');   plot(S.t, S.cut);   % cut(t) is 0/1 only`);
  console.log('  dt = round(0.5 * S.rate);          % 0.5s integration window → dt samples (at sample rate S.rate)');
  console.log('  Ro = conv(S.cut, ones(1, dt)); Ro = Ro(1:numel(S.cut));   % causal integration, length aligned');
  console.log('  % exact cut list in S.cuts_t (seconds); S.cuts_frame is zero-based frame numbers within the window');
}

main().catch((err) => {
  console.error(`\n[error] ${err?.message ?? err}`);
  process.exit(1);
});
