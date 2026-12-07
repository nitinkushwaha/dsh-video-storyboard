#!/usr/bin/env node
/**
 * storyboard — thin CLI shell; all the real logic lives in src/storyboard/pipeline.js
 * (the same implementation as the DSH tool).
 *
 *   node bin/storyboard.mjs <video> [--frames N] [--max-sheets N]
 *                                   [--strategy auto|compact|standard|native|skim|full|brief]
 *                                   [--from 0] [--to 300] [--segment 300] [--budget 360000]
 *                                   [--pick sharp|mid|thumb] [--burn index|none]
 *                                   [--threshold auto|15] [--scan-gap 0]
 *                                   [--transcript auto|off] [--detail low|med|high]
 *                                   [--out sheet.png] [--manifest m.json] [--plan 300] [--text]
 */
import { writeFile } from 'node:fs/promises';

import { args as parse } from './_args.mjs';
import { probeVideo } from '../src/storyboard/probe.js';
import { planWindows } from '../src/storyboard/plan.js';
import { isHttpUrl } from '../src/storyboard/url.js';
import { resolveInput } from '../src/storyboard/fetch.js';
import {
  DETAIL_CHARS, formatManifest, formatPlanPreview, formatTimeline, runStoryboard, saveStoryboards,
} from '../src/storyboard/pipeline.js';
import { boardGeometry } from '../src/storyboard/board.js';
import { cliOcr, manifestFromCli, runOptionsFromCli } from '../src/storyboard/cli-options.js';

const opt = parse(process.argv.slice(2), {
  frames: 0, 'max-frames': 0, 'max-sheets': 0, 'tier-map': null, from: 0, to: 0, threshold: 'auto',
  'scan-gap': 0, integral: null, 'integral-seconds': 0,
  strategy: null, pick: 'mid', burn: 'index', transcript: 'auto',
  out: 'storyboard.png', manifest: null, plan: 0, 'text-only': false, text: false, 'cell-range': null,
  // Dry run only: reports the cut count and how many images each tier needs, renders
  // nothing (same path as the tool's dryRun)
  'dry-run': false,
  batch: 0, detail: 'med',
  // scan-height default 0 = derived from the largest cell size (a tier-1 full sheet is
  // 800×450; 720p is already 2.5x oversampled)
  cookies: null, 'allow-anonymous': false, 'scan-height': 0, 'zoom-height': 1080,
  'transcript-file': null, 'source-hash': false, quality: 'medium',
  // Shadow comparison: run both sides, log only (see src/storyboard/shadow.js). Without
  // --scene everything behaves exactly as before
  scene: null, model: null, 'shadow-stride': 0, 'shadow-log': null,
});
const input = opt._[0];
// Unknown flags must be called out: 0.6 removed --cells / --sheets / --need, while outside
// tutorials and scripts still use the old spellings. Silently ignoring them makes people
// think the flag took effect ("I passed --cells 9, why is the cell count still auto-picked?").
if (opt.$unknown?.length) {
  console.error(`[warn] unrecognized flags: ${opt.$unknown.map((k) => `--${k}`).join(' ')} (ignored).`
    + ' Since 0.6 there is no --cells/--sheets/--need; use --frames N / --strategy auto|compact|standard|skim|full instead. '
    + 'Add --dry-run first to report the cost without rendering.');
}
if (!input) {
  console.error('usage: node bin/storyboard.mjs <video-or-url> [--frames N] [--max-sheets N] [--from 0] [--to 300] ...');
  process.exit(2);
}

// URLs: resolve to a local file first (local paths pass through). One low-res download,
// everything after that is local.
const fetchOptions = {
  cookies: opt.cookies ?? undefined,
  allowAnonymous: opt['allow-anonymous'] === true,
  // The scan copy only needs to cover the largest cell (800×450); 1080p wastes bandwidth
  scanHeight: Number(opt['scan-height'])
    || (opt.quality === 'low' ? 360 : opt.quality === 'high' ? 1080 : 720),
  zoomHeight: Number(opt['zoom-height']) || 1080,
};
let localPath = input;
let sourceInfo = null;
if (isHttpUrl(input)) {
  try {
    const resolved = await resolveInput(input, fetchOptions);
    localPath = resolved.path;
    sourceInfo = resolved.source;
    console.error(`[fetch] ${sourceInfo.cached ? 'cached' : 'downloaded'} ${(sourceInfo.bytes / 1048576).toFixed(1)}MB ` +
      `→ ${sourceInfo.scanActual ?? '?'}p (source max ${sourceInfo.maxAvailable ?? '?'}p, auth=${sourceInfo.auth})`);
  } catch (error) {
    console.error(`stream fetch failed: ${error.message}`);
    process.exit(1);
  }
}

const info = await probeVideo(localPath).catch((error) => {
  console.error(`probe failed: ${error.message}`);
  process.exit(1);
});

// --plan: compute the segmentation only, no rendering
if (Number(opt.plan) > 0) {
  const p = planWindows(info.duration, Number(opt.plan));
  console.log(`[plan] ${info.duration.toFixed(0)}s → ${p.total} segments (≈${p.step.toFixed(0)}s each),` +
    ` ~${p.total} images ≈ ${p.approxTokens} tokens` +
    `${p.stepAdjusted ? `  ⚠️ segment count over the cap; each segment lengthened from ${p.requestedStep}s to keep full coverage` : ''}`);
  for (const w of p.windows) {
    console.log(`  ${String(w.index).padStart(2)}. ${w.from.toFixed(0).padStart(5)}–${w.to.toFixed(0).padStart(5)}s  ` +
      `(${w.duration.toFixed(0)}s)  actual frame count decided by cut points  ≈${w.approxTokens} tok`);
  }
  console.log('\nRun segment by segment: node bin/storyboard.mjs <video> --from A --to B');
  process.exit(0);
}

// --batch <seconds>: split the whole video into fixed-step windows, render each one,
// then write a timeline table. Hand-typing --from/--to 24 times for a two-and-a-half-hour
// movie is not realistic; this entry point exists for long videos.
const batchStep = Number(opt.batch) || 0;
if (batchStep > 0) {
  // Scan the full video first to get cut points, so window boundaries land on edit cuts
  // (not on round clock times).
  let boundaries = [];
  let precomputed = null;
  if (opt.snap !== false) {
    const { scanShots } = await import('../src/storyboard/scan.js');
    console.log('[batch] scanning cut points over the full video (for window alignment; pass --no-snap to skip)…');
    precomputed = await scanShots({ input: localPath, fps: info.fps, threshold: 'auto' });
    boundaries = precomputed.cuts.map((c) => c.t);
    console.log(`[batch] ${boundaries.length} cut points (reused across windows; no rescan)`);
  }
  const planW = planWindows(info.duration, batchStep, { boundaries });
  if (planW.snapped) console.log(`[batch] ${planW.snapped} window boundaries snapped to edit cuts`);
  const base = String(opt.out).replace(/\.png$/i, '');
  const rows = [];
  const t0 = Date.now();
  for (const w of planW.windows) {
    const r = await runStoryboard({
      input: localPath, from: w.from, to: w.to,
      threshold: opt.threshold === 'auto' ? 'auto' : Number(opt.threshold),
      maxFrames: Number(opt.frames) || 96,
      strategy: opt.strategy ?? undefined,
      pick: String(opt.pick), burn: String(opt.burn), transcript: String(opt.transcript),
      ocr: cliOcr(opt),
      precomputed,
    });
    const image = `${base}-w${String(w.index).padStart(2, '0')}.png`;
    await saveStoryboards(r, image, { quality: 4 });
    const cells = r.sheets.flatMap((sh) => sh.cells);
    rows.push({
      index: w.index, from: w.from, to: w.to,
      cells: cells.length, cuts: r.cuts.length,
      chars: r.transcript?.chars ?? 0, image,
    });
    console.log(`[batch] ${w.index}/${planW.total}  ${w.from.toFixed(0)}–${w.to.toFixed(0)}s  ` +
      `${cells.length} frames ${r.plan.sheets} sheets  → ${image}  (${Date.now() - t0}ms)`);
  }
  const md = formatTimeline(rows, { title: `${info.path ?? input} — ${planW.total} windows @ ${batchStep}s` });
  const mdPath = `${base}-timeline.md`;
  await writeFile(mdPath, `${md}\n`, 'utf8');
  console.log(`\n${md}`);
  console.log(`[batch] summary written to ${mdPath}  total time ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  process.exit(0);
}

const textOnly = Boolean(opt['text-only']);
const cellRange = (() => {
  const raw = opt['cell-range'];
  if (!raw) return null;
  const m = String(raw).match(/^(\d+)-(\d+)$/);
  return m ? [Number(m[1]), Number(m[2])] : null;
})();
const t0 = Date.now();
const geom = boardGeometry(opt);
const r = await runStoryboard(runOptionsFromCli({
  opt,
  geom,
  input,
  fetchOptions,
  textOnly,
}));

console.log(`[probe] ${info.width}x${info.height} ${info.fps.toFixed(2)}fps ${info.duration.toFixed(2)}s` +
  `${info.hasAudio ? ' audio' : ''}${info.hasSubtitle ? ' subtitle' : ''}` +
  (r.window.from > 0 || r.window.to < info.duration
    ? `  window=${r.window.from.toFixed(1)}..${r.window.to.toFixed(1)}s` : ''));
const tierText = Object.entries(r.plan.tiers ?? {})
  .sort((a, b) => Number(a[0]) - Number(b[0]))
  .map(([k, v]) => `1/${k}×${v}`).join(' ');
console.log(`[scan] ${r.summary.frames} frames → ${r.cuts.length} cut points (threshold ${r.threshold})`);
console.log(`[plan] ${r.plan.produced} frames → ${r.plan.sheets} sheets (strategy ${r.plan.strategy}, tiers ${tierText},` +
  ` sample marks ${r.plan.sampleMarks}, occupancy ${r.plan.fill}%)`);
if (r.audio) console.log(`[audio] ${r.audio.summary}`);
if (r.transcript) {
  console.log(`[transcript] ${r.transcript.source}${r.transcript.model ? ` (${r.transcript.model})` : ''}` +
    `${r.transcript.segments ? `, ${r.transcript.segments} segments` : ''}` +
    `${r.transcript.error ? `  ⚠️ ${r.transcript.error}` : ''}`);
}

// Preview: not a single image; print the text and exit (--out writes no file, avoiding a
// half-finished result)
if (r.planOnly) {
  console.log(`\n${formatPlanPreview(r)}`);
  process.exit(0);
}

const paths = await saveStoryboards(r, opt.out, { quality: 4 });
for (const [i, sheet] of r.sheets.entries()) {
    console.log(`[sheet] ${paths[i]}  ${sheet.width}x${sheet.height}  ${sheet.cells.length} frames` +
    `  cell>=${sheet.cellW}x${sheet.cellH}${sheet.stripH ? `  strip=${sheet.stripH}px` : ''}`);
}
console.log(`[done] ${Date.now() - t0}ms`);

/**
 * The scene-detector line. **Printed only when `--scene` is on** — the default path
 * prints nothing extra.
 *
 * Print even on `ok:false`: that is exactly the answer to "why is there no divergence rate
 * this run" (wrong model path, version mismatch…).
 */
if (r.sceneDetector?.requested === 'liquid' || r.sceneDetector?.applied === 'liquid') {
  const s = r.sceneDetector;
  console.log(s.applied === 'liquid'
    ? `[scene] liquid took over (model supplies boundaries): hsv ${r.shadow?.cutsHsv ?? '—'} cuts → model ${r.shadow?.cutsLiquid ?? '—'} cuts`
    : `[scene] liquid did not take over, running on hsv: ${s.note ?? 'unknown reason'}`);
}
if (r.shadow) {
  const s = r.shadow;
  if (s.skipped) console.log(`[shadow] skipped: ${s.skipped}`);
  else if (s.ok) {
    console.log(`[shadow] divergence ${(s.divergenceRate * 100).toFixed(1)}%`
      + `  hsv ${s.cutsHsv} / liquid ${s.cutsLiquid} / agree ${s.agreed}`
      + `  → ${s.log ?? 'shadow-cuts.jsonl'}`);
  } else {
    console.log(`[shadow] failed (export unaffected): ${s.error ?? 'unknown reason'}`);
  }
}

if (opt.manifest) {
  const payload = manifestFromCli({ input, r });
  await writeFile(opt.manifest, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`[manifest] ${opt.manifest}`);
}

if (opt.text) {
  console.log(`\n${formatManifest(r, {
    cellRange, maxCellChars: DETAIL_CHARS[String(opt.detail)] ?? DETAIL_CHARS.med,
  })}`);
}
