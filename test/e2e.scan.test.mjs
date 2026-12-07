import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { DEFAULT_FFMPEG, probeVideo } from '../src/storyboard/probe.js';
import { scanShots } from '../src/storyboard/scan.js';
import { segmentsFromCuts } from '../src/storyboard/segments.js';

const run = promisify(execFile);

let hasFfmpeg = false;
try {
  await run(DEFAULT_FFMPEG, ['-version']);
  hasFfmpeg = true;
} catch {
  hasFfmpeg = false;
}

const COLORS = ['0xff0000', '0x00ff00', '0x0000ff', '0xffff00', '0xff00ff'];

/** Builds the test clip on the fly: 5 solid-color shots of 1s each. No binaries in the repo. */
async function makeColorFixture(dir, colors = COLORS, dur = 1) {
  const out = join(dir, 'fixture.mp4');
  const args = ['-hide_banner', '-v', 'error', '-y'];
  for (const c of colors) args.push('-f', 'lavfi', '-i', `color=c=${c}:s=320x180:r=25:d=${dur}`);
  args.push(
    '-filter_complex', `${colors.map((_, i) => `[${i}]`).join('')}concat=n=${colors.length}:v=1:a=0[v]`,
    '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', out,
  );
  await run(DEFAULT_FFMPEG, args);
  return out;
}

async function withFixture(t, fn, opts) {
  if (!hasFfmpeg) {
    t.skip('ffmpeg not on PATH');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'dsh-scan-'));
  try {
    const file = await makeColorFixture(dir, opts?.colors, opts?.dur);
    await fn(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('e2e: 5 solid-color shots → 4 cuts, zero false positives, ample separation', async (t) => {
  await withFixture(t, async (file) => {
    const info = await probeVideo(file);
    assert.ok(Math.abs(info.duration - 5) < 0.2, `duration=${info.duration}`);
    assert.equal(info.width, 320);
    assert.equal(info.height, 180);
    assert.equal(info.hasAudio, false);

    const { cuts, stats, frames } = await scanShots({ input: file, fps: info.fps });
    assert.ok(frames >= 120 && frames <= 130, `frames=${frames}`);
    assert.equal(cuts.length, 4, `cut count ${cuts.length}: ${JSON.stringify(cuts)}`);

    const expected = [1, 2, 3, 4];
    cuts.forEach((c, i) => {
      assert.ok(Math.abs(c.t - expected[i]) < 0.12, `cut #${i + 1} at ${c.t} deviates from ${expected[i]}`);
    });

    // cut scores must sit clearly above background frames; otherwise the threshold is
    // merely "just good enough" and different footage breaks it
    const isCut = (s) => cuts.some((c) => Math.abs(c.t - s.t) < 1e-9);
    const bgMax = Math.max(...stats.filter((s) => !isCut(s)).map((s) => s.score));
    const cutMin = Math.min(...cuts.map((c) => c.score));
    assert.ok(cutMin > bgMax * 2, `insufficient separation: cutMin=${cutMin.toFixed(1)} bgMax=${bgMax.toFixed(1)}`);
  });
});

test('e2e: single-color video yields zero cuts (no false positives)', async (t) => {
  await withFixture(t, async (file) => {
    const info = await probeVideo(file);
    const { cuts } = await scanShots({ input: file, fps: info.fps });
    assert.deepEqual(cuts, []);
  }, { colors: ['0x336699'], dur: 3 });
});

test('e2e: chained cuts produce contiguous segments and preserve total duration', async (t) => {
  await withFixture(t, async (file) => {
    const info = await probeVideo(file);
    const { cuts } = await scanShots({ input: file, fps: info.fps });
    const segs = segmentsFromCuts(info.duration, cuts.map((c) => c.t));
    assert.equal(segs.length, 5, '5 shots should yield 5 segments');
    assert.equal(segs[0][0], 0);
    assert.ok(Math.abs(segs.at(-1)[1] - info.duration) < 1e-6);
    for (let i = 1; i < segs.length; i++) assert.equal(segs[i][0], segs[i - 1][1]);
    // each segment should be close to 1s (equal-length shots)
    for (const s of segs) assert.ok(Math.abs(s[1] - s[0] - 1) < 0.15, `segment length ${(s[1] - s[0]).toFixed(2)}`);
  });
});

test('e2e: threshold="auto" finds the same set of cuts and reports the threshold it used', async (t) => {
  await withFixture(t, async (file) => {
    const info = await probeVideo(file);
    const auto = await scanShots({ input: file, fps: info.fps, threshold: 'auto' });
    assert.equal(auto.cuts.length, 4, `auto-mode cut count ${auto.cuts.length}`);
    assert.ok(auto.threshold >= 12 && auto.threshold <= 60, `threshold ${auto.threshold}`);
    const fixed = await scanShots({ input: file, fps: info.fps, threshold: 15 });
    assert.deepEqual(auto.cuts.map((c) => c.t), fixed.cuts.map((c) => c.t), 'auto should match manual (this clip has extremely low noise)');
  });
});

test('scanShots: throws immediately on an invalid fps (no wasted decode pass)', () => {
  assert.throws(() => scanShots({ input: 'x.mp4', fps: 0 }), RangeError);
});

test('scanShots: gives a readable error when the file does not exist', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  await assert.rejects(
    () => scanShots({ input: join(tmpdir(), 'definitely-not-here-9f2a.mp4'), fps: 25 }),
    /ffmpeg exited/,
  );
});
