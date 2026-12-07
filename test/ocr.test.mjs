/**
 * ocr.test.mjs — the decision rules for burned-in subtitle correction.
 *
 * These assertions come from a real measurement: ASR produced 「他也忘记。」 while the on-screen subtitle read 「你连，也要忘记吗」.
 * The rules must **accept** exactly that case, while **rejecting** slide text, low confidence, and overly different lengths.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

import {
  OCR_BRIDGE, OCR_MAX_ITEMS, detectSubtitleBand, ocrPython, readBand, shouldReplace, similarity,
} from '../src/storyboard/ocr.js';
import { applyOcrSamples, planOcrSamples } from '../src/storyboard/ocr-subs.js';

test('similarity: ignores punctuation, counted per character', () => {
  assert.equal(similarity('你好，世界', '你好世界'), 1);
  assert.ok(similarity('他也忘记', '你连也要忘记吗') > 0.3);
  assert.equal(similarity('', 'abc'), 0);
});

test('planOcrSamples: takes the absolute midpoint of a segment, no winStart stacking (#45)', () => {
  const samples = planOcrSamples([{ from: 269.1, to: 270.1, text: '一句' }], {
    winStart: 261.5, winDur: 82.5,
  });
  assert.equal(samples.length, 1);
  assert.equal(samples[0].idx, 0);
  // The old implementation did winStart + (from + to) / 2 = 531.1, seeking straight past the film's end.
  assert.ok(Math.abs(samples[0].at - 269.6) < 1e-9, `at=${samples[0].at}`);
});

test('planOcrSamples: midpoints outside the window are clamped to its edge', () => {
  const samples = planOcrSamples([{ from: 340, to: 350, text: '越界' }], {
    winStart: 261.5, winDur: 82.5,
  });
  assert.equal(samples.length, 1);
  assert.equal(samples[0].at, 344);
});

test('applyOcrSamples: the replacement lands only on the sampled line, other segments untouched', () => {
  const segments = [
    { from: 269.1, to: 270.1, text: '他也忘记。' },
    { from: 300.0, to: 301.0, text: '他也忘记。' },
  ];
  const { segments: out, changes } = applyOcrSamples(
    segments,
    [{ idx: 1, at: 300.5 }],
    [{ text: '你连，也要忘记吗', conf: 0.72 }],
  );
  assert.equal(out[0].text, '他也忘记。', 'line 0 was never sampled and must stay unchanged');
  assert.match(out[1].text, /也要忘记/);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].from, 300.0);
});

test('shouldReplace: accepts the "ASR dropped characters, OCR is complete" class', () => {
  const v = shouldReplace({ asr: '他也忘记。', ocr: '你连，也要忘记吗', conf: 0.72 });
  assert.equal(v.replace, true, JSON.stringify(v));
  assert.ok(v.cover >= 0.6);
});

test('shouldReplace: when the band still shows the previous line, only the matching piece is taken', () => {
  const v = shouldReplace({ asr: '他也忘记。', ocr: '你连，也要忘记吗所以', conf: 0.72 });
  assert.equal(v.replace, true);
  assert.match(v.text, /也要忘记/);
  assert.doesNotMatch(v.text, /所以/, 'the tail of the next line must not be dragged in');
});

test('shouldReplace: slide/UI text is not accepted', () => {
  const v = shouldReplace({ asr: '这个插件会先把整段视频扫一遍', ocr: '第二步拼接图板', conf: 0.8 });
  assert.equal(v.replace, false);
  assert.equal(v.reason, 'unrelated');
});

test('shouldReplace: low confidence is not accepted (better a known wrong character from ASR)', () => {
  assert.equal(shouldReplace({ asr: '他也忘记', ocr: '也要忘记吗', conf: 0.4 }).reason, 'low-conf');
});

test('shouldReplace: when the two sides already agree, nothing changes', () => {
  assert.equal(shouldReplace({ asr: '他说我们要走了', ocr: '他说我们要走了', conf: 0.9 }).reason, 'agree');
});

test('shouldReplace: empty OCR changes nothing', () => {
  assert.equal(shouldReplace({ asr: '随便一句', ocr: '', conf: 0.9 }).reason, 'empty-ocr');
});

test('budget and interpreter discovery are explicit constants, not guesswork', async () => {
  assert.ok(OCR_MAX_ITEMS > 0 && OCR_MAX_ITEMS <= 32);
  // It's async now: it genuinely attempts `import rapidocr_onnxruntime`, no path guessing
  const py = await ocrPython({ env: {} });
  assert.ok(py === null || typeof py === 'string', `unexpected: ${JSON.stringify(py)}`);
});

/**
 * Guardrail for #39: with the bridge path missing one level of upward traversal, every single call since installation failed with ENOENT,
 * and the caller reported it as `detect-failed`, invisible to everyone. This assertion turns that regression red on the spot.
 */
test('the ocr_bridge.py path actually exists (#39 regression guardrail)', () => {
  assert.ok(existsSync(OCR_BRIDGE), `ocr_bridge.py not found: ${OCR_BRIDGE}`);
  assert.match(OCR_BRIDGE.replace(/\\/g, '/'), /\/src\/ocr_bridge\.py$/,
    'the bridge script must sit under src/, not under src/storyboard/');
});

test('failures must state their cause, never a blanket null (#39)', async () => {
  const noPy = await detectSubtitleBand({ python: null, frames: ['x.jpg'] });
  assert.deepEqual(noPy.ok, false);
  assert.equal(noPy.kind, 'no-python');

  const noFrames = await detectSubtitleBand({ python: 'python', frames: [] });
  assert.equal(noFrames.kind, 'no-frames');

  const noItems = await readBand({ python: null, images: ['x.jpg'] });
  assert.equal(noItems.kind, 'no-python');
});

test('missing interpreter → interpreter-missing, not "detection failed"', async () => {
  const r = await detectSubtitleBand({
    python: 'definitely-not-a-python-interpreter-xyz', frames: ['x.jpg'],
  });
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'interpreter-missing', JSON.stringify(r));
  assert.ok(r.message, 'a reason must ride along');
});

test('shouldReplace: long ASR segments match clause by clause, replacing only the hit (#46)', () => {
  const asr = '第一句话完全正确。第二句话里有一个错字。第三句话也正确。';
  const v = shouldReplace({ asr, ocr: '第二句话里有一个错别字', conf: 0.9 });
  assert.equal(v.replace, true, JSON.stringify(v));
  assert.match(v.text, /第一句话完全正确/);
  assert.match(v.text, /第二句话里有一个错别字/);
  assert.match(v.text, /第三句话也正确/);
});

test('shouldReplace: ASR a subsequence of OCR but missing characters still gets replaced', () => {
  const v = shouldReplace({ asr: '第二句话里有一个错字', ocr: '第二句话里有一个错别字', conf: 0.9 });
  assert.equal(v.replace, true, JSON.stringify(v));
  assert.match(v.text, /错别字/);
});

test('shouldReplace: unrelated text with very low cover reports unrelated first, never a false length-gap', () => {
  const v = shouldReplace({
    asr: '第一句话完全正确。第二句话里有一个错字。第三句话也正确。',
    ocr: '一固之以后扭头就走了',
    conf: 0.827,
  });
  assert.equal(v.replace, false);
  assert.equal(v.reason, 'unrelated', JSON.stringify(v));
});

test('shouldReplace: same length, one character apart → agree-near, untouched (OCR lookalikes would poison the line)', () => {
  // Real incident: OCR read "这是一句测试用的硬字幕文字" as "这是一旬…" (13 chars vs 13, cover 0.92),
  // and the old logic swapped it as "OCR correcting ASR", corrupting a perfectly correct line.
  const v = shouldReplace({
    asr: '这是一句测试用的硬字幕文字', ocr: '这是一旬测试用的硬字幕文字', conf: 0.98,
  });
  assert.equal(v.replace, false, JSON.stringify(v));
  assert.equal(v.reason, 'agree-near');
});

test('shouldReplace: differing lengths disqualify agree-near (ASR with dropped characters still gets replaced)', () => {
  const v = shouldReplace({ asr: '他也忘记', ocr: '他也忘记了吗', conf: 0.9 });
  assert.notEqual(v.reason, 'agree-near', JSON.stringify(v));
});
