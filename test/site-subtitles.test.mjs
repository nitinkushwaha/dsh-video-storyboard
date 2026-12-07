/**
 * site-subtitles.test.mjs — do these site subtitles "belong to this film"? (issue #99)
 *
 * Background: Bilibili's ai-zh track races and can return subtitles for **a different video**,
 * while the manifest says `transcript-model="site-cc:ai-zh"` and looks perfectly fine — the
 * model then narrates this film from someone else's lines.
 * Silent wrong data is far more dangerous than "no subtitles": the latter sends people to
 * configure ASR, the former just makes them copy the wrong thing.
 *
 * The only criterion is duration (a 137s film cannot have 421s of subtitles). **No content
 * matching**: a title and its lines can legitimately share no literal overlap, and false
 * rejections hurt more than misses. Known limit: the "short but unrelated" class is not
 * caught — see the end of this file.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { siteSubtitlesBelong } from '../src/storyboard/transcript-pass.js';

/** Builds a subtitle track: n cues, the last one ending at lastTo */
const segs = (n, lastTo) => Array.from({ length: n }, (_, i) => ({
  from: (lastTo / n) * i,
  to: (lastTo / n) * (i + 1),
  text: `s${i}`,
}));

test('real sample from issue #99: a 137s film received subtitles ending at 421s → reject', () => {
  const v = siteSubtitlesBelong(segs(229, 421), 137);
  assert.equal(v.ok, false);
  assert.equal(v.judged, true);
  assert.equal(v.lastTo, 421);
  assert.ok(v.ratio > 3 && v.ratio < 3.1);
});

test('control sample: a 265s film received subtitles ending at 247.9s → accepted normally', () => {
  const v = siteSubtitlesBelong(segs(123, 247.9), 265);
  assert.equal(v.ok, true);
  assert.equal(v.judged, true);
});

test('tolerance edges: 1.2x passes (end-of-film slack), 1.31x rejects, exactly 1.3x passes', () => {
  assert.equal(siteSubtitlesBelong(segs(10, 72), 60).ok, true);        // 1.20x
  assert.equal(siteSubtitlesBelong(segs(10, 131), 100).ok, false);     // 1.31x
  assert.equal(siteSubtitlesBelong(segs(10, 130), 100).ok, true);      // 1.30x (<= passes)
});

test('unknown duration / empty subtitles → not judged, always passed (rather pass than reject without evidence)', () => {
  assert.deepEqual(
    { ok: siteSubtitlesBelong(segs(5, 99), 0).ok, judged: siteSubtitlesBelong(segs(5, 99), 0).judged },
    { ok: true, judged: false },
  );
  assert.equal(siteSubtitlesBelong(segs(5, 99), undefined).judged, false);
  assert.equal(siteSubtitlesBelong([], 137).judged, false);
  assert.equal(siteSubtitlesBelong(null, 137).judged, false);
});

test('broken fields must not turn the criterion into NaN: missing to / string to both count as "no time"', () => {
  // not a single valid `to` → do not judge (not "ratio=NaN → reject")
  assert.equal(siteSubtitlesBelong([{ from: 0 }, { to: 'x' }], 100).judged, false);
  // some are valid → use the maximum of the valid ones
  assert.equal(siteSubtitlesBelong([{ to: '500' }, { to: 3 }], 100).ok, false);
});

test('known limit: the "short but unrelated" class is not caught (written down so nobody assumes this gate is complete)', () => {
  // the reporter's second fetch was 20 cues / 51s of entirely unrelated content, shorter than
  // this film's 137s — the duration criterion lets it through.
  // This is **deliberately** asserted ok: not a bug, but the criterion's known ceiling.
  const v = siteSubtitlesBelong(segs(20, 51), 137);
  assert.equal(v.ok, true, 'being shorter than the film is not grounds for rejection — a dialogue-free ending does that too');
  assert.equal(v.judged, true);
  // after the #99 follow-up: at least **no longer silent** — coverage of 0.37 is flagged
  // suspect, and the manifest says it "may be incomplete"
  assert.equal(v.suspect, true);
  assert.deepEqual(v.soft, ['short-coverage']);
});

/**
 * #99 follow-up (2026-11-27): the 0.8.1 gate only blocks "clearly longer" and cannot reach
 * the other two classes.
 * The reporter supplied a stably reproducible sample A plus density measurements; the cases
 * below are written from those numbers.
 */
test('#99 follow-up sample A: only 5 cues across 683s (avg 136.6s per cue) → judged bad data', () => {
  // BV1Dp9LBcE2a, reproduced 4/4 identically: 97.9-100.1 / 201.4-202.9 / 526.7-529.3 / 529.3-532.1 / 565.6-566.9
  const segs5 = [
    { from: 97.9, to: 100.1 }, { from: 201.4, to: 202.9 },
    { from: 526.7, to: 529.3 }, { from: 529.3, to: 532.1 },
    { from: 565.6, to: 566.9 },
  ];
  const v = siteSubtitlesBelong(segs5, 683);
  assert.equal(v.ok, false);
  assert.equal(v.wrong, true);
  assert.ok(v.reasons.includes('too-sparse'));
  // duration alone would pass it (0.83x) — exactly the class the old gate could not reach
  assert.ok(v.ratio < 1 && v.ratio > 0.8);
});

test('density criterion headroom: normal samples at one cue per 2–4s all pass', () => {
  // the reporter's four measured videos: 200/667, 171/435, 123/265 all normal; denser ones
  // like 1243/667 are of course normal too
  for (const [n, dur] of [[200, 667], [171, 435], [123, 265], [400, 300]]) {
    const v = siteSubtitlesBelong(segs(n, dur - 3), dur);
    assert.equal(v.wrong, false, `${n} cues / ${dur}s must not be judged bad`);
    assert.equal(v.suspect, false, `${n} cues / ${dur}s must not be flagged suspect`);
  }
});

test('short clips skip the density floor: 5 lines in 60s is normal', () => {
  const v = siteSubtitlesBelong(segs(5, 55), 60);
  assert.equal(v.wrong, false);
  assert.deepEqual(v.reasons, []);
});

test('low coverage only flags suspect, never hard-rejects (talking intros and dialogue-free films really happen)', () => {
  const v = siteSubtitlesBelong(segs(30, 60), 400);
  assert.equal(v.ok, true, 'low coverage does not mean it is a different film');
  assert.equal(v.suspect, true);
  assert.ok(v.soft.includes('short-coverage'));
});

test('the documented blind spot: wrong subtitles at 1.13x with normal density escape the criteria', () => {
  // #99 follow-up sample B, 4th fetch: 365 cues / ending at 756.6s / film is 667s — right in the gap between both criteria
  const v = siteSubtitlesBelong(segs(365, 756.6), 667);
  assert.equal(v.wrong, false);
  assert.equal(v.suspect, false);
  assert.equal(v.ok, true, 'this is the criteria\'s known ceiling, not a regression; catching it needs "two fetches disagreeing" or a site-side fix');
});
