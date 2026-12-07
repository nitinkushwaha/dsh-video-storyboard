/**
 * plan.test.mjs - window planning (used by the CLI's --plan / --batch).
 *
 * 2026-11-01: this file used to test "cell-count advice / layout / readability /
 * music-driven verdicts"; all of that was superseded by tiers.js (tiers) and pack.js
 * (layout). Only window splitting remains.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { PLAN_IMAGE_TOKENS, planWindows, snapCells } from '../src/storyboard/plan.js';

test('planWindows: splits the whole video by step; the last window absorbs the tail', () => {
  const p = planWindows(650, 300);
  // 300 + 300 + 50 (tail of 50 s > 30 s, so it stays unmerged)
  assert.equal(p.total, 3);
  assert.equal(p.windows[0].from, 0);
  assert.equal(p.windows[0].to, 300);
  assert.equal(p.windows.at(-1).to, 650, 'the last window must reach the end of the video');
  assert.equal(p.covered, 650);
  assert.equal(p.stepAdjusted, false);
});

test('planWindows: a too-short tail merges into the previous window', () => {
  // 92 s / 30 s = 4 spans, tail of 2 s - a dedicated image for 2 seconds is pure waste
  const p = planWindows(92, 30);
  assert.ok(p.total <= 4);
  assert.equal(p.windows.at(-1).to, 92);
});

test('planWindows: when the span count exceeds the cap, segments stretch instead of chopping the tail', () => {
  const p = planWindows(7200, 60, { maxWindows: 12 });
  assert.equal(p.total, 12);
  assert.equal(p.stepAdjusted, true);
  assert.equal(p.windows.at(-1).to, 7200, 'the whole video must still be covered');
});

test('planWindows: boundaries snap to cut points but never squeeze windows too short', () => {
  const p = planWindows(600, 300, { boundaries: [296, 297.5, 598] });
  assert.ok(p.snapped >= 1);
  assert.ok(p.windows[0].to <= 300);
  for (const w of p.windows) assert.ok(w.duration > 30);
});

test('planWindows: invalid input throws (never silently returns empty windows)', () => {
  assert.throws(() => planWindows(0, 300), RangeError);
  assert.throws(() => planWindows(100, 0), RangeError);
});

test('snapCells: the rough tier guess is preview-only and still yields an integer for garbage input', () => {
  assert.equal(snapCells(0), 4);
  assert.equal(snapCells(8), 9);
  assert.ok(Number.isInteger(snapCells(13)));
  // On the default canvas, width aligned to the 42px billing grid is 798x449 = 222
  // (800x450 would overcount one whole column = 233; the old 384 figure expired even
  // earlier). This number must be computed live from fitCanvas, never hard-coded.
  assert.equal(PLAN_IMAGE_TOKENS, 222);
});