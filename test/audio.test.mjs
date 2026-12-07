import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { analyzeAudio, detectOnsets, detectSilence, measureLoudness } from '../src/storyboard/audio.js';
import { alignCells, parseSrt, speechCurve } from '../src/storyboard/asr.js';
import { DEFAULT_FFMPEG } from '../src/storyboard/probe.js';
import { addAudioStrip, composePacked, STRIP_BAR, STRIP_SEP } from '../src/storyboard/sheet.js';

const run = promisify(execFile);
let hasFfmpeg = false;
try { await run(DEFAULT_FFMPEG, ['-version']); hasFfmpeg = true; } catch { /* none */ }

/* ---------------------------------------------------------------- SRT */

const SRT = `1
00:00:01,000 --> 00:00:03,500
第一句台词

2
00:00:04,000 --> 00:00:06,000
第二句
跨行的话

`;

test('parseSrt: timecodes and multi-line body', () => {
  const segs = parseSrt(SRT);
  assert.equal(segs.length, 2);
  assert.deepEqual(segs[0], { from: 1, to: 3.5, text: '第一句台词' });
  assert.equal(segs[1].text, '第二句 跨行的话');
});

test('parseSrt: empty text yields no entry', () => {
  assert.deepEqual(parseSrt('1\n00:00:01,000 --> 00:00:02,000\n\n'), []);
});

/* ---------------------------------------------------------------- alignment */

test('alignCells: a line spanning two cells is kept in both, with a chars/sec rate', () => {
  const cells = [{ from: 0, to: 3 }, { from: 3, to: 6 }];
  const segs = [{ from: 2, to: 4, text: '跨格的一句' }];
  const out = alignCells(cells, segs);
  assert.equal(out[0].text, '跨格的一句');
  assert.equal(out[1].text, '跨格的一句');
  assert.equal(out[0].chars, 5);
  assert.ok(out[0].charsPerSec > 1);
});

test('alignCells: a cell without lines has empty text (not undefined)', () => {
  const out = alignCells([{ from: 0, to: 2 }], []);
  assert.equal(out[0].text, '');
  assert.equal(out[0].chars, 0);
});

test('speechCurve: the curve is higher where there are lines', () => {
  const { curve, mean } = speechCurve(
    [{ from: 0, to: 2, text: '一二三四五六七八九十' }, { from: 8, to: 10, text: '一二三四五六七八九十' }],
    { duration: 10 },
  );
  assert.ok(mean > 0);
  assert.equal(curve[50], 0, 'second 5 has no lines');       // bin = 0.1s, index = seconds × 10
  assert.ok(curve[10] > 0, 'second 1 has lines');
  assert.ok(curve[10] > curve[50], 'with-lines bins must exceed without-lines ones');
});

test('speechCurve: mean=0 when there are no lines (does not pollute density)', () => {
  const { mean } = speechCurve([], { duration: 10 });
  assert.equal(mean, 0);
});

/* ---------------------------------------------------------------- strip drawing */

test('addAudioStrip: the canvas grows taller, top content unchanged, the strip gets bars', () => {
  // variable grid: one cell fills the whole 200×112 canvas, the rest empty
  const width = 200;
  const height = 112;
  const rects = [{ px: 0, py: 0, pw: width, ph: height, index: 1 }];
  const sheet = composePacked({
    frames: [{ buffer: Buffer.alloc(width * height * 3, 200), w: width, h: height }],
    rects, width, height,
  });
  const solid = 40;
  const loudness = { series: Array.from({ length: solid }, (_, i) => -40 + (i % 10) * 2), step: 0.1 };
  const out = addAudioStrip(sheet, {
    loudness, silences: [{ from: 1, to: 2 }], cuts: [0.5, 1.5],
    window: { from: 0, to: 4 }, stripH: 20,
  });
  assert.equal(out.height, sheet.height + 20);
  assert.equal(out.buffer.length, out.width * out.height * 3);
  // top pixels preserved as-is
  assert.deepEqual([...out.buffer.subarray(0, 3)], [...sheet.buffer.subarray(0, 3)]);
  // the strip should hold teal bars
  let teal = 0;
  let sep = 0;
  for (let y = sheet.height; y < out.height; y++) {
    for (let x = 0; x < out.width; x++) {
      const i = (y * out.width + x) * 3;
      if (out.buffer[i] === STRIP_BAR[0] && out.buffer[i + 1] === STRIP_BAR[1]) teal++;
      if (y === sheet.height && out.buffer[i] === STRIP_SEP[0]) sep++;
    }
  }
  assert.ok(teal > 100, `the strip must contain teal loudness bars, got ${teal}`);
  assert.ok(sep > out.width * 0.9, 'the top must have a separator line');
});

/* ---------------------------------------------------------------- e2e (real ffmpeg) */

async function makeAudioFixture(dir) {
  const out = join(dir, 'a.m4a');
  await run(DEFAULT_FFMPEG, ['-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:duration=1.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-filter_complex', '[0][1][2]concat=n=3:v=0:a=1[a]', '-map', '[a]',
    '-c:a', 'aac', out]);
  return out;
}

test('e2e: measures loudness and silence spans from audio', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-audio-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeAudioFixture(dir);

  const loud = await measureLoudness({ input: file });
  assert.ok(loud.samples > 40, `should have enough samples, got ${loud.samples}`);
  assert.ok(loud.mean > -40 && loud.mean < 0, `mean loudness ${loud.mean}`);

  const sil = await detectSilence({ input: file, noise: -40, minDur: 0.6 });
  assert.equal(sil.length, 1, `should find exactly 1 silence span, got ${JSON.stringify(sil)}`);
  assert.ok(sil[0].from > 1.5 && sil[0].from < 2.5, `silence start ${sil[0].from}`);
  assert.ok(sil[0].to > 3.0 && sil[0].to < 4.0, `silence end ${sil[0].to}`);

  const audio = await analyzeAudio({ input: file });
  assert.equal(audio.source, 'ebur128');
  assert.equal(audio.silences.length, 1);
});

/* ---------------------------------------------------------------- sound events */

/** Build a 10s loudness series at 100ms steps: sudden rise at 2–4s, sudden quiet at 7s */
function fakeLoudness() {
  const series = [];
  for (let i = 0; i < 100; i++) {
    const t = i / 10;
    let v = -30;
    if (t >= 2 && t < 4) v = -15;      // sudden +15dB
    if (t >= 4 && t < 7) v = -28;
    if (t >= 7) v = -70;               // falls into silence
    series.push(v);
  }
  return { series, step: 0.1 };
}

test('detectOnsets: catches the sudden rise and the sudden quiet', () => {
  const ev = detectOnsets(fakeLoudness());
  assert.ok(ev.length >= 2, `at least two events expected, got ${JSON.stringify(ev)}`);
  const rise = ev.find((e) => e.kind === 'rise');
  assert.ok(rise && Math.abs(rise.t - 2) < 0.7, `the rise should land near 2s, got ${rise?.t}`);
  assert.ok(rise.delta >= 6);
  // this series has two drops (4s from -15 to -28, 7s into silence); counting either is correct
  const dropAt7 = ev.find((e) => e.kind === 'drop' && Math.abs(e.t - 7) < 0.7);
  assert.ok(dropAt7, `a drop should exist near 7s, got ${JSON.stringify(ev)}`);
  assert.ok(dropAt7.delta <= -12);
});

test('detectOnsets: steady audio yields no events', () => {
  const flat = { series: Array(100).fill(-25), step: 0.1 };
  assert.deepEqual(detectOnsets(flat), []);
});

test('detectOnsets: neighboring events merge (a crescendo is not shattered into a chain)', () => {
  const series = Array.from({ length: 60 }, (_, i) => (i < 10 ? -40 : -20 + (i % 3)));
  const ev = detectOnsets({ series, step: 0.1 }, { minGap: 1.5 });
  const gaps = ev.slice(1).map((e, i) => e.t - ev[i].t);
  for (const g of gaps) assert.ok(g >= 1.5, `event gaps must be ≥ minGap, got ${g}`);
});

test('detectOnsets: empty input does not explode', () => {
  assert.deepEqual(detectOnsets({ series: [], step: 0.1 }), []);
  assert.deepEqual(detectOnsets(undefined), []);
});

/* ---------------------------------------------------------------- whether to draw the strip */

test('hasAudibleSamples: returns false for all-silence / unmeasured loudness (no blank strip)', async () => {
  const { hasAudibleSamples } = await import('../src/storyboard/audio.js');
  assert.equal(hasAudibleSamples(null), false);
  assert.equal(hasAudibleSamples({ series: [] }), false);
  assert.equal(hasAudibleSamples({ series: Array.from({ length: 40 }, () => -120) }), false);
  assert.equal(hasAudibleSamples({ series: [-120, -80, -71, -69, -60] }), true);
});
