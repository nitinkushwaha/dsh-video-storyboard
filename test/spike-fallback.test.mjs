/**
 * spike-fallback.test.mjs — guard for whether "supplementary cuts on ultra-quiet material"
 * should override the coarse scan.
 *
 * The criterion used to be `spikes.length > cuts.length`; in practice it swapped 503 cut points
 * for 8792 on a documentary. Now that a density cap exists, this locks in three scenarios:
 * normal page turns get accepted, long-video noise gets rejected, and spikes that are already
 * fewer get rejected.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { shouldTakeSpikes } from '../src/storyboard/pipeline.js';

test('fewer spikes than the coarse scan → reject (there was no need in the first place)', () => {
  assert.equal(shouldTakeSpikes({ coarse: 50, spikes: 30, winDur: 600 }), false);
  assert.equal(shouldTakeSpikes({ coarse: 50, spikes: 50, winDur: 600 }), false);
});

test('PPT/code screencast: coarse scan missed page turns, spikes find them at sane density → accept', () => {
  // a 10-minute screencast: coarse scan found 2 cut points, the spike pass adds 30
  // (one page turn every 20 seconds)
  assert.equal(shouldTakeSpikes({ coarse: 2, spikes: 30, winDur: 600 }), true);
});

test('long documentary: thousands of spike cuts → density over the cap, reject', () => {
  // real numbers from a BBC episode: 503 cut points → 8792, over 2952 seconds
  assert.equal(shouldTakeSpikes({ coarse: 503, spikes: 8792, winDur: 2952 }), false);
  // boundary: exactly 0.3 cut points/second is accepted, anything above rejected
  assert.equal(shouldTakeSpikes({ coarse: 1, spikes: 300, winDur: 1000 }), true);
  assert.equal(shouldTakeSpikes({ coarse: 1, spikes: 301, winDur: 1000 }), false);
});

test('no crash when winDur is missing / 0 (treated as ultra-short; over-dense always rejected)', () => {
  assert.equal(shouldTakeSpikes({ coarse: 1, spikes: 10, winDur: 0 }), false);
  assert.equal(shouldTakeSpikes({}), false);
});

test('novelty: spike cuts duplicating existing ones → reject; genuinely missed ones → accept', () => {
  // measured on a static screen recording: coarse scan found 6 cut points and all 10 spike cuts
  // hug them (novelty 0)
  const coarse = [63.5, 66.1, 70.2, 78.3, 122.0, 149.8];
  const dup = [65.1, 65.2, 65.2, 65.2, 66.6, 78.3, 121.9, 122.0, 149.7, 149.8];
  assert.equal(
    shouldTakeSpikes({ coarse: 6, spikes: 10, winDur: 151.2, spikeTimes: dup, coarseTimes: coarse }),
    false,
    'duplicate detection must not override the coarse scan',
  );
  // the genuine "coarse scan missed page turns" case: coarse 2 cut points, 20 spike cuts spread
  // between them
  const few = [10, 90];
  const missed = [];
  for (let i = 0; i < 20; i += 1) missed.push(3 + i * 7.5);
  assert.equal(
    shouldTakeSpikes({ coarse: 2, spikes: 20, winDur: 200, spikeTimes: missed, coarseTimes: few }),
    true,
    'new cut points found means accept',
  );
  // rule ③ is skipped when no timestamps are given (backward compatible)
  assert.equal(shouldTakeSpikes({ coarse: 2, spikes: 20, winDur: 200 }), true);
});
