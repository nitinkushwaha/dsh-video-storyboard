#!/usr/bin/env node
/**
 * scan-stats — score distribution and threshold sweep. Look at this before tuning the
 * threshold; don't guess.
 *
 *   node bin/scan-stats.mjs <video> [--step 2]
 *
 * Output: quantiles, cut-point counts per threshold, and cut-gap statistics (to judge
 * whether false detections cluster).
 */
import { args as parse } from './_args.mjs';
import { probeVideo } from '../src/storyboard/probe.js';
import { scanShots } from '../src/storyboard/scan.js';

const opt = parse(process.argv.slice(2), { step: 2 });
const input = opt._[0];
if (!input) {
  console.error('usage: node bin/scan-stats.mjs <video> [--step 2]');
  process.exit(2);
}

const info = await probeVideo(input);
const t0 = Date.now();
const { stats, frames } = await scanShots({ input, fps: info.fps, threshold: 999 });
const ms = Date.now() - t0;
const scores = stats.map((s) => s.score).sort((a, b) => a - b);
const q = (p) => scores[Math.min(scores.length - 1, Math.floor(scores.length * p))];

console.log(`[probe] ${info.width}x${info.height} ${info.fps.toFixed(2)}fps ${info.duration.toFixed(1)}s ` +
  `${info.hasAudio ? 'audio' : 'no-audio'}${info.hasSubtitle ? ' subtitle' : ''}`);
console.log(`[scan] ${frames} frames / ${ms}ms (${(info.duration / (ms / 1000)).toFixed(1)}x realtime)`);
console.log(`[scores] p50=${q(0.5).toFixed(1)} p90=${q(0.9).toFixed(1)} p95=${q(0.95).toFixed(1)} ` +
  `p99=${q(0.99).toFixed(1)} max=${scores.at(-1).toFixed(1)}`);
console.log('[threshold → cut count → avg gap]');
const step = Math.max(1, Number(opt.step));
for (let th = 10; th <= 60; th += step) {
  const hits = stats.filter((s) => s.score >= th).map((s) => s.t);
  const gaps = hits.slice(1).map((t, i) => t - hits[i]);
  const minGap = gaps.length ? Math.min(...gaps) : NaN;
  const near = gaps.filter((g) => g < 1.0).length;
  console.log(`  ${String(th).padStart(3)}  → ${String(hits.length).padStart(4)} cuts` +
    `  → avg ${hits.length > 1 ? (info.duration / hits.length).toFixed(1) : '—'}s/cut` +
    `  → min gap ${Number.isFinite(minGap) ? minGap.toFixed(2) + 's' : '—'}` +
    `  → ${near} cluster(s) closer than 1s`);
}
