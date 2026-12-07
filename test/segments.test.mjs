import test from 'node:test';
import assert from 'node:assert/strict';

import { fitSegments, segDur, segmentsFromCuts, totalDur } from '../src/storyboard/segments.js';

/* ---------------------------------------------------------------- cuts -> intervals */

test('segmentsFromCuts: pads the ends with 0 and duration automatically', () => {
  const segs = segmentsFromCuts(10, [2.5, 4.5]);
  assert.deepEqual(segs, [[0, 2.5], [2.5, 4.5], [4.5, 10]]);
});

test('segmentsFromCuts: cuts near the boundaries are dropped (flash false positives)', () => {
  const segs = segmentsFromCuts(10, [0.1, 5, 9.95], 0.4);
  assert.deepEqual(segs, [[0, 5], [5, 10]]);
});

test('segmentsFromCuts: output is always contiguous with total duration unchanged', () => {
  const segs = segmentsFromCuts(27.76, [2.52, 4.52, 7.04, 11.56, 12.76, 14.76, 22.76, 25.76]);
  assert.equal(segs[0][0], 0);
  assert.equal(segs.at(-1)[1], 27.76);
  for (let i = 1; i < segs.length; i++) {
    assert.equal(segs[i][0], segs[i - 1][1], `segment ${i} does not connect`);
  }
  assert.ok(Math.abs(totalDur(segs) - 27.76) < 1e-6);
});

test('segmentsFromCuts: no cuts means a single segment', () => {
  assert.deepEqual(segmentsFromCuts(8, []), [[0, 8]]);
});

test('segmentsFromCuts: non-positive duration throws', () => {
  assert.throws(() => segmentsFromCuts(0, [1]), RangeError);
});

/* ---------------------------------------------------------------- tune to target cell count */

test('fitSegments: with too many segments, repeatedly merge the shortest pair (micro-segments absorbed first)', () => {
  const segs = [[0, 1], [1, 1.2], [1.2, 5], [5, 9], [9, 15]];
  const out = fitSegments(segs, 3);
  assert.equal(out.length, 3);
  assert.ok(Math.abs(totalDur(out) - 15) < 1e-6, 'total duration must be conserved');
  // the 0.2 s micro-segment is absorbed first: both early rounds merge the shortest pair,
  // ending inside [0,5]
  assert.deepEqual(out, [[0, 5], [5, 9], [9, 15]]);
  assert.ok(out.every((s) => segDur(s) >= 1.2), 'the 6 s tail segment must not be shredded');
});

test('fitSegments: with too few segments, split the longest one', () => {
  const out = fitSegments([[0, 8]], 4);
  assert.equal(out.length, 4);
  assert.ok(Math.abs(totalDur(out) - 8) < 1e-6);
  for (const s of out) assert.ok(Math.abs(segDur(s) - 2) < 1e-6, 'a single segment should split evenly');
});

test('fitSegments: tuning 9 segments to 9 is an identity transform', () => {
  const segs = Array.from({ length: 9 }, (_, i) => [i, i + 1]);
  assert.deepEqual(fitSegments(segs, 9), segs);
});

test('fitSegments: output is always contiguous (never splits out gaps)', () => {
  for (const k of [1, 2, 3, 5, 7, 9, 12, 16]) {
    const out = fitSegments([[0, 2.5], [2.5, 4.5], [4.5, 7], [7, 27.76]], k);
    for (let i = 1; i < out.length; i++) assert.equal(out[i][0], out[i - 1][1]);
    assert.ok(Math.abs(totalDur(out) - 27.76) < 1e-6);
  }
});

test('fitSegments: does not mutate its input', () => {
  const segs = [[0, 1], [1, 2]];
  fitSegments(segs, 1);
  assert.deepEqual(segs, [[0, 1], [1, 2]]);
});

test('fitSegments: shattered shots at fast cuts get merged (equivalent to a minimum extraction interval)', () => {
  // 0.3 s / 0.4 s shards between normal segments
  const segs = [[0, 0.3], [0.3, 3], [3, 3.4], [3.4, 9], [9, 9.4], [9.4, 15]];
  const out = fitSegments(segs, 6, { minGap: 1.2 });
  assert.equal(out.length, 6, 'after shards merge, split back to 6');
  for (const s of out) assert.ok(segDur(s) >= 1.2, `a ${segDur(s).toFixed(2)} s shard remains`);
  assert.ok(Math.abs(totalDur(out) - 15) < 1e-6, 'total duration must be conserved');
  for (let i = 1; i < out.length; i++) assert.equal(out[i][0], out[i - 1][1], 'segments must stay contiguous');
});

test('fitSegments: sampling points never sit closer than minGap', () => {
  const segs = [[0, 2], [2, 2.2], [2.2, 2.5], [2.5, 6], [6, 6.3], [6.3, 12]];
  const out = fitSegments(segs, 3, { minGap: 1.5 });
  const mids = out.map(([a, b]) => (a + b) / 2);
  for (let i = 1; i < mids.length; i++) {
    assert.ok(mids[i] - mids[i - 1] >= 1.5, `sampling gap ${(mids[i] - mids[i - 1]).toFixed(2)}s < 1.5s`);
  }
});

test('fitSegments: splitting never produces segments shorter than minGap either', () => {
  const out = fitSegments([[0, 4]], 8, { minGap: 1.0 });
  assert.ok(out.length <= 4, `a 4 s segment at minGap=1 splits into at most 4, got ${out.length}`);
  for (const s of out) assert.ok(segDur(s) >= 1.0);
});

test('fitSegments: without minGap the behavior matches the legacy version', () => {
  assert.deepEqual(fitSegments([[0, 0.3], [0.3, 1]], 2), [[0, 0.3], [0.3, 1]]);
});

test('fitSegments: invalid k throws', () => {
  assert.throws(() => fitSegments([[0, 1]], 0), RangeError);
  assert.throws(() => fitSegments([[0, 1]], 2.5), RangeError);
});

test('fitSegments: stops splitting when segments are too short, never loops forever', () => {
  const out = fitSegments([[0, 0.3]], 10);
  assert.ok(out.length <= 2, `must not split 0.3 s into 10 pieces, got ${out.length}`);
});

test('segmentsFromCuts: a window shorter than minLen yields one whole segment (no empty array)', () => {
  const segs = segmentsFromCuts(0.25, [], 0.4);
  assert.equal(segs.length, 1, 'a short window should be one segment, not an empty array');
  assert.deepEqual(segs[0], [0, 0.25]);
});

test('segmentsFromCuts: short window plus a from offset also works (zooming into 0.2 s must not crash)', () => {
  const segs = segmentsFromCuts(0.2, [5.98], 0.4, 5.95);
  assert.equal(segs.length, 1);
  assert.ok(Math.abs(segs[0][0] - 5.95) < 1e-9);
  assert.ok(Math.abs(segs[0][1] - 6.15) < 1e-9);
});