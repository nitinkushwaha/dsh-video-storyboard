/**
 * static-longshot.test.mjs — time-based fallback when cuts cannot carry the density (issue #87).
 *
 * Symptom: density is derived from cuts only. A PPT / slides / single-camera lecture can
 * hold just 1 cut for the whole film, so everything becomes "one shot" pinned to 1 frame/cell
 * at 40s per cell — pages flipped past in between are invisible, and the manifest says nothing.
 * Measured by a user: a 164.5s slide talk produced only 4 cells of 41s each.
 *
 * Fix: only when "the window has ≤1 real cut and a segment exceeds 30s", split by time
 * (capped at 8 frames), and say plainly in the manifest that "this segment's density is a fallback".
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import {
  STATIC_SHOT_MAX_FRAMES, STATIC_SHOT_MAX_SEC, needsTimeFloor, splitStaticShots,
} from '../src/storyboard/tiers.js';
import { formatManifest, runStoryboard } from '../src/storyboard/pipeline.js';
import { DEFAULT_FFMPEG } from '../src/storyboard/probe.js';

const run = promisify(execFile);
let hasFfmpeg = false;
try { await run(DEFAULT_FFMPEG, ['-version']); hasFfmpeg = true; } catch { /* skip e2e without ffmpeg */ }

// ---- pure functions ----

test('needsTimeFloor: applies only with "almost no cuts + an overlong segment + long enough"', () => {
  const long = [{ from: 0, to: 164, cut: false, via: 'start' }];
  assert.equal(needsTimeFloor({ segs: long, duration: 164 }), true, 'a long film with no cuts at all needs the floor');

  assert.equal(needsTimeFloor({ segs: long, duration: 40 }), false, 'a short 40s window is left alone');
  assert.equal(needsTimeFloor({
    segs: [{ from: 0, to: 20, cut: false }, { from: 20, to: 40, cut: false }], duration: 90,
  }), false, 'no overlong segment means no need to split');

  // 3 real cuts = density is computable, stay out of the way
  const multi = [
    { from: 0, to: 60, cut: false }, { from: 60, to: 120, cut: true },
    { from: 120, to: 180, cut: true }, { from: 180, to: 240, cut: true },
  ];
  assert.equal(needsTimeFloor({ segs: multi, duration: 240 }), false);
});

test('splitStaticShots: splits into ≤30s pieces, never exceeds the cap, preserves total duration', () => {
  const segs = [{ from: 0, to: 164.54, t: 82.27, cut: false, via: 'start' }];
  const out = splitStaticShots(segs);

  assert.ok(out.length > 1, 'a single long shot must be split');
  assert.ok(out.length <= STATIC_SHOT_MAX_FRAMES, `frame count ${out.length} exceeded the cap`);
  for (const s of out) {
    assert.ok(s.to - s.from <= STATIC_SHOT_MAX_SEC + 1e-6,
      `segment ${s.from}-${s.to} still exceeds ${STATIC_SHOT_MAX_SEC}s`);
  }
  const total = out.reduce((n, s) => n + (s.to - s.from), 0);
  assert.ok(Math.abs(total - 164.54) < 1e-6, 'splitting must not change total duration');
  // only the first piece inherits the "this was a cut" marker; synthetic boundaries must not become cuts
  assert.equal(out.filter((s) => s.cut).length, 0);
  assert.ok(out.every((s) => s.via === 'time'));
  // the input must not be mutated
  assert.equal(segs.length, 1);
});

test('splitStaticShots: obeys a smaller cap (a caller-provided maxFrames wins)', () => {
  const segs = [{ from: 0, to: 600, cut: false }];
  const out = splitStaticShots(segs, { cap: 3 });
  assert.equal(out.length, 3);
  assert.ok(Math.abs(out.reduce((n, s) => n + (s.to - s.from), 0) - 600) < 1e-6);
});

test('splitStaticShots: a 90s segment splits into 3 pieces, not binary-search 4 (save quota, issue #89)', () => {
  // halving would cut 90 into 45/45 then cut each again = 4 pieces; splitting on demand
  // needs only 3, equally ≤30s, but spends one fewer quota — that is exactly where the cap bites.
  const out = splitStaticShots([
    { from: 0, to: 90, cut: true, via: 'start' },
    { from: 90, to: 180, cut: false },
  ]);
  assert.equal(out.length, 6, `two 90s segments at 3 pieces each = 6, got ${out.length}`);
  for (const s of out) {
    assert.ok(s.to - s.from <= STATIC_SHOT_MAX_SEC + 1e-6, `found a ${(s.to - s.from).toFixed(1)}s cell`);
  }
});

test('splitStaticShots: hitting the cap for real does not claim compliance — it tries its best (manifest reports actuals)', () => {
  const out = splitStaticShots([{ from: 0, to: 180, cut: false }], { cap: 2 });
  assert.equal(out.length, 2);
  const longest = Math.max(...out.map((s) => s.to - s.from));
  assert.ok(longest > STATIC_SHOT_MAX_SEC, 'two cells cannot fit 180s within ≤30s; exceeding it is inevitable');
  assert.ok(longest <= 90 + 1e-6, 'but it must not do worse than "not splitting at all"');
});

test('splitStaticShots: returns short segments untouched', () => {
  const segs = [{ from: 0, to: 10 }, { from: 10, to: 20 }];
  const out = splitStaticShots(segs);
  assert.equal(out.length, 2);
  assert.deepEqual(out, segs);
});

// ---- end to end: a 100s single-shot clip ----

async function makeStaticFixture(dir, seconds = 100) {
  const out = join(dir, 'static.mp4');
  await run(DEFAULT_FFMPEG, [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=0x2a3b4c:s=320x180:r=5:d=${seconds}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', out,
  ]);
  return out;
}

test('e2e: a long film with no cuts falls back to time-based splitting, stated in the manifest', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-static-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeStaticFixture(dir);

  const r = await runStoryboard({ input: file, encode: false });

  assert.ok(r.plan?.staticLongshot, '100s with zero cuts should be flagged staticLongshot');
  assert.ok(r.plan.staticLongshot.frames > 1, 'it must actually cut out extra frames');

  const cells = r.sheets.flatMap((s) => s.cells);
  assert.ok(cells.length > 1, `only ${cells.length} cells — treated as "one shot" again`);

  const text = formatManifest(r, { maxChars: 200_000 });
  assert.match(text, /static-longshot fallback/, 'the manifest must state this segment was fallback-sampled');
  assert.match(text, /video_zoom/, 'it must offer the "read a specific page" remedy');
});

test('e2e: a multi-cut film is not touched by the fallback', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-static-multi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, 'cuts.mp4');
  const args = ['-hide_banner', '-v', 'error', '-y'];
  const colors = ['0xffffff', '0x000000', '0xff0000', '0x00ff00', '0x0000ff', '0xffff00'];
  for (const c of colors) args.push('-f', 'lavfi', '-i', `color=c=${c}:s=320x180:r=5:d=12`);
  args.push(
    '-filter_complex', `${colors.map((_, i) => `[${i}:v]`).join('')}concat=n=${colors.length}:v=1:a=0[v]`,
    '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', out,
  );
  await run(DEFAULT_FFMPEG, args);

  const r = await runStoryboard({ input: out, encode: false });
  assert.equal(r.plan?.staticLongshot, undefined, 'a film with 5 cuts has computable density; no fallback allowed');
});
