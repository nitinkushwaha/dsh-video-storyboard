#!/usr/bin/env node
/**
 * shadow-report — renders `shadow-cuts.jsonl` into a table plus a one-line verdict.
 *
 *   node bin/shadow-report.mjs [--log <path>] [--json] [--montage <dir>] [--max 6]
 *
 * By default reads `cacheDir()/shadow-cuts.jsonl` (the shadow-mode log).
 *
 * `--montage <dir>`: for each **diverging** record, samples a few `onlyHsv` points and
 * exports before/after-the-cut side-by-side frames (`<dir>/<asset>-onlyHsv.png`). This is
 * the fastest way to judge whether ">15%" cuts are false — flash frames, subtitle cards
 * and element entrances are recognizable at a glance. Requires `path` in the log (new logs
 * have it); older logs are skipped.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { args as parse } from './_args.mjs';
import { DEFAULT_FFMPEG } from '../src/storyboard/probe.js';
import { shadowLogPath } from '../src/storyboard/shadow.js';
import { parseShadowLog, summarizeShadow } from '../src/storyboard/shadow-report.js';

const run = promisify(execFile);

/* ------------------------------------------------------------------ helpers */

/** CJK chars occupy two terminal columns; pad by display width for alignment. */
const width = (s) => [...String(s)].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2E80 ? 2 : 1), 0);
const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - width(s)));
/** Truncate by **display width**: `slice` counts characters, so CJK names overflow and skew the whole column. */
function clip(s, n) {
  let out = '';
  let w = 0;
  for (const ch of String(s)) {
    const cw = ch.charCodeAt(0) > 0x2E80 ? 2 : 1;
    if (w + cw + 2 > n) return `${out}…`;
    out += ch;
    w += cw;
  }
  return out;
}
const pct = (v) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`);

const opt = parse(process.argv.slice(2), {
  log: null, json: false, montage: null, max: 6,
});
const logPath = opt.log || shadowLogPath();
if (!existsSync(logPath)) {
  console.error(`no log at: ${logPath}\n(set sceneDetector to shadow in ~/.dsh/video.json first, or pass --log)`);
  process.exit(2);
}

const records = parseShadowLog(await readFile(logPath, 'utf8'));
const summary = summarizeShadow(records);

if (opt.json) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log(renderTable(summary, { logPath }));
}

if (opt.montage) await writeMontages(summary, records, { dir: String(opt.montage), max: Math.max(1, Number(opt.max) || 6) });

/* ------------------------------------------------------------------ table */

function renderTable(s, { logPath }) {
  const lines = [];
  lines.push(`log: ${logPath}`);
  lines.push('');
  const head = [pad('time', 17), pad('asset', 24), pad('window', 15), pad('hsv', 5), pad('liquid', 7), pad('agree', 5), pad('diverg.', 7), 'flags'];
  lines.push(head.join(' '));
  lines.push('-'.repeat(96));
  for (const r of s.rows) {
    const w = r.window?.from !== undefined && r.window?.to !== null
      ? `${Number(r.window.from).toFixed(0)}–${Number(r.window.to).toFixed(0)}s`
      : '—';
    const ts = r.ts ? String(r.ts).slice(5, 19).replace('T', ' ') : '—';
    lines.push([
      pad(ts, 17),
      pad(clip(r.video ?? '—', 24), 24),
      pad(w, 15),
      pad(r.ok ? r.cutsHsv : '—', 5),
      pad(r.ok ? r.cutsLiquid : '—', 7),
      pad(r.ok ? r.agreed : '—', 5),
      pad(r.ok ? pct(r.divergenceRate) : '—', 7),
      r.flags.length ? `! ${r.flags.join(' / ')}` : '',
    ].join(' '));
  }
  lines.push('-'.repeat(96));
  const t = s.totals;
  lines.push(`records ${t.records} · usable ${t.usable}${t.failed ? ` · failed ${t.failed}` : ''}`);
  lines.push(`weighted divergence ${pct(t.rate)} (Σhsv ${t.sumHsv} / Σliquid ${t.sumLiquid} / Σagree ${t.sumAgreed})`);
  lines.push(`distribution: ${Object.entries(s.buckets).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
  lines.push('');
  lines.push(`verdict [${s.verdict.level}] ${s.verdict.text}`);
  return lines.join('\n');
}

/* ------------------------------------------------------- sample montages */

/**
 * Sample `onlyHsv` points from diverging records and export before/after frame pairs.
 *
 * Why onlyHsv: when `>15%`, the question to answer is "**are these extra hsv cuts false
 * cut points**", not "what did the model miss" (model misses are usually asset types it
 * has never seen — one look tells you that).
 */
async function writeMontages(s, records, { dir, max }) {
  await mkdir(dir, { recursive: true });
  let made = 0;
  for (const row of s.rows) {
    const rec = records.find((x) => x.ts === row.ts && x.video === row.video);
    const only = Array.isArray(rec?.onlyHsv) ? rec.onlyHsv : [];
    const input = rec?.path;
    if (!only.length) continue;
    if (!input || !existsSync(input)) {
      console.log(`[montage] skipping ${row.video}: no usable path in the log (old log); pass --log with a newer one or extract frames manually`);
      continue;
    }
    const from = Number(rec.window?.from) || 0;
    const times = only.slice(0, max);
    const tiles = [];
    let k = 0;
    for (const rel of times) {
      k += 1;
      const t = from + Number(rel);
      for (const [suffix, at] of [['a', Math.max(0, t - 0.12)], ['b', t + 0.12]]) {
        const png = join(dir, `.t${k}${suffix}.png`);
        await run(DEFAULT_FFMPEG, [
          '-hide_banner', '-v', 'error', '-y', '-ss', String(at), '-i', input,
          '-frames:v', '1', '-vf', 'scale=480:270', png,
        ]);
        tiles.push(png);
      }
    }
    const out = join(dir, `${String(row.video).replace(/\.[^.]+$/, '')}-onlyHsv.png`);
    const n = times.length;
    const inputs = tiles.flatMap((p) => ['-i', p]);
    /**
     * Montage: top row = before the cut, bottom row = after.
     * `hstack` needs at least 2 inputs — with a single point, stack vertically instead,
     * or ffmpeg errors with `Value 1 for parameter 'inputs' out of range`.
     */
    const filter = n === 1
      ? '[0][1]vstack=inputs=2[v]'
      : `${tiles.slice(0, n).map((_, i) => `[${i}]`).join('')}hstack=inputs=${n}[t];`
        + `${tiles.slice(n).map((_, i) => `[${n + i}]`).join('')}hstack=inputs=${n}[b];`
        + '[t][b]vstack=inputs=2[v]';
    await run(DEFAULT_FFMPEG, [
      '-hide_banner', '-v', 'error', '-y', ...inputs,
      '-filter_complex', filter, '-map', '[v]', out,
    ]);
    for (const p of tiles) await rm(p, { force: true });
    made += 1;
    console.log(`[montage] ${out}  (${n} onlyHsv points, top=before cut / bottom=after)`);
  }
  if (!made) console.log('[montage] no samples to extract (no onlyHsv, or no path in the log)');
}
