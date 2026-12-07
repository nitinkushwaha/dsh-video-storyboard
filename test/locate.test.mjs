import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { forgetSegments, formatMatches, matchSegments, recallSegments, rememberSegments } from '../src/storyboard/locate.js';

// Fixture lines are real Chinese transcript text (that is what the matcher scores against,
// CJK included), kept as unicode escapes so this file stays ASCII.
const segs = [
  { from: 0, to: 2, text: '\u6240\u4ee5\u4f60\u8fde\u4ed6\u4e5f\u8981\u5fd8\u8bb0\u5417' },
  { from: 2, to: 4, text: '\u8bb0\u5fc6\u7ba1\u7406\u5c40\u7684\u4eba\u6765\u4e86' },
  { from: 84.75, to: 86.2, text: '\u8bb0\u5fc6\u7ba1\u7406\u5c40' },
];

test('matchSegments: fully contained matches rank first and carry timecodes', () => {
  // "Memory Bureau"
  const m = matchSegments(segs, '\u8bb0\u5fc6\u7ba1\u7406\u5c40');
  assert.equal(m.length, 2, 'the first line lacks those characters and must not hit');
  assert.equal(m[0].from, 84.75, 'the exact short match should rank first');
  assert.ok(m[0].text.length <= m[1].text.length, 'on ties the shorter line wins');
});

test('matchSegments: punctuation and whitespace do not affect matching', () => {
  // "Memory Bureau." with a full-width stop
  const m = matchSegments(segs, '\u8bb0\u5fc6\u7ba1\u7406\u5c40\u3002');
  assert.ok(m.length >= 1);
  assert.equal(m[0].from, 84.75);
});

test('matchSegments: a completely unrelated query returns empty', () => {
  // "how to learn drawing in three days"
  assert.deepEqual(matchSegments(segs, '\u5982\u4f55\u5728\u4e09\u5929\u5185\u5b66\u4f1a\u753b\u753b'), []);
});

test('matchSegments: max takes effect', () => {
  // single CJK char "memory"
  assert.equal(matchSegments(segs, '\u8bb0', { max: 1 }).length, 1);
});

test('formatMatches: on no hits says what to do next instead of pretending to know', () => {
  // "the line that does not exist"
  const text = formatMatches('\u4e0d\u5b58\u5728\u7684\u53f0\u8bcd', [], { total: 3 });
  assert.match(text, /no line matched/);
  assert.match(text, /shorter keywords/);
});

test('rememberSegments: same-path overwrite and reuse across calls', () => {
  forgetSegments();
  rememberSegments('/v/a.mp4', segs);
  assert.equal(recallSegments('/v/a.mp4').length, 3);
  rememberSegments('/v/a.mp4', [segs[0]]);
  assert.equal(recallSegments('/v/a.mp4').length, 1);
  assert.equal(recallSegments('/v/b.mp4'), null);
});

/**
 * The entire point of #94: `rememberSegments` was perfectly defined yet **the pipeline never
 * called it once**. So the round-trip test above kept passing while `video_locate` reported
 * "no transcript available" every time. What is guarded here is that **the call site
 * exists**, not the cache itself - the write must happen inside `runStoryboard()` (when the
 * textOnly catch-up path in `tools/locate.js` runs, it needs this to store results back
 * into the cache), with args shaped `rememberSegments(input, ...)`.
 */
test('pipeline actually writes transcripts into locate cache (#94)', () => {
  const src = readFileSync(new URL('../src/storyboard/pipeline.js', import.meta.url), 'utf8');
  assert.match(src, /rememberSegments\(\s*input\s*,/,
    'pipeline.js must write the cache once the transcript is final, otherwise video_locate never sees any lines');
});
