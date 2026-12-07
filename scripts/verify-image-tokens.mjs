/**
 * verify-image-tokens.mjs — scores our `imageTokens()` against **the host's own billing implementation**.
 *
 * Why this script exists: the official docs only say "smaller than 544² is upscaled, larger
 * downscaled to about 1300², capped at 1024" — no conversion formula given. The host
 * `@deepseek-ai/dsh-llm-deepseek` contains an exact implementation (14px patch alignment →
 * 42px per cell → `rows×(cols+1)+2`), which we copied. A copied implementation must be
 * checkable against the original, otherwise one host upgrade (v41 → v42…) and we start
 * reporting wrong numbers.
 *
 *   node scripts/verify-image-tokens.mjs          # compare; exit 1 on any mismatch
 *   DSH_TOOLS_PATH=... node ...                  # point at the host package root (default scans the npx cache)
 *
 * Not finding the host package is **not a failure** (CI has no DSH): prints one line and exits.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { imageTokens } from '../src/storyboard/tiers.js';

/** Default canvas, a few common tier sizes, near the floor, near the cap, and extremes */
const SIZES = [
  [800, 450], [800, 469], [1066, 600], [1280, 720], [1300, 731], [1300, 1300],
  [320, 180], [400, 225], [544, 544], [640, 360], [600, 338], [733, 412],
  [1132, 636], [1600, 900], [1920, 1080], [2000, 2000], [5000, 5000],
  [100, 56], [133, 75], [200, 113], [266, 150], [480, 270], [1, 1],
];

/** Find a usable dsh-llm-deepseek in the npx cache (the first one exporting deepSeekImageTokens). */
function findHostModules() {
  if (process.env.DSH_LLM_DEEPSEEK_PATH) return process.env.DSH_LLM_DEEPSEEK_PATH;
  const roots = [];
  if (process.env.DSH_TOOLS_PATH) roots.push(process.env.DSH_TOOLS_PATH);
  if (process.env.LOCALAPPDATA) {
    const npx = join(process.env.LOCALAPPDATA, 'npm-cache', '_npx');
    if (existsSync(npx)) {
      for (const dir of readdirSync(npx)) roots.push(join(npx, dir, 'node_modules', '@deepseek-ai'));
    }
  }
  for (const root of roots) {
    const candidate = join(root, 'dsh-llm-deepseek', 'lib', 'index.js');
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

const hostPath = findHostModules();
if (!hostPath) {
  console.log('[verify-image-tokens] host dsh-llm-deepseek not found; skipping (not a failure).');
  console.log('  To run it: DSH_LLM_DEEPSEEK_PATH=<...>/dsh-llm-deepseek/lib/index.js node scripts/verify-image-tokens.mjs');
  process.exit(0);
}

const host = await import(`file://${hostPath.replace(/\\/g, '/')}`);
if (typeof host.deepSeekImageTokens !== 'function') {
  console.log(`[verify-image-tokens] ${hostPath} does not export deepSeekImageTokens; the host implementation changed — read it again before mirroring.`);
  process.exit(2);
}

let bad = 0;
for (const [w, h] of SIZES) {
  const mine = imageTokens(w, h);
  const theirs = host.deepSeekImageTokens(w, h);
  if (mine !== theirs) {
    bad += 1;
    console.log(`DIFF ${w}x${h}  ours=${mine}  host=${theirs}`);
  }
}
console.log(bad === 0
  ? `[verify-image-tokens] all ${SIZES.length} sizes match the host exactly ✅`
  : `[verify-image-tokens] ${bad} size(s) mismatch ❌ — re-derive the tiers.js gridTokens/alignment rules`);
process.exit(bad === 0 ? 0 : 1);
