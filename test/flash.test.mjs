import assert from 'node:assert/strict';
import test from 'node:test';

import { flashEvidence, tagCuts, NV_MAX, PULSE_MIN, CORR_MIN } from '../src/storyboard/flash.js';
import { FP_W, FP_H } from '../src/storyboard/scan.js';

const N = FP_W * FP_H;

/** Fixed-seed base texture (16×9, values 60–180) */
function baseTexture() {
  const a = new Uint8Array(N);
  let s = 12345;
  for (let i = 0; i < N; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    a[i] = 60 + Math.floor((s / 4294967296) * 120);
  }
  return a;
}

/**
 * Builds a run of per-frame data.
 * @param {{flashAt?:number, flashLen?:number, flashDelta?:number, cutAt?:number, frames?:number}} o
 */
function build({ flashAt = -1, flashLen = 2, flashDelta = 60, cutAt = -1, frames = 40 } = {}) {
  const A = baseTexture();
  const B = baseTexture().map((v) => 255 - v);   // completely different structure
  const prints = [];
  const means = [];
  for (let i = 0; i < frames; i++) {
    let src = cutAt >= 0 && i >= cutAt ? B : A;
    let v = src;
    if (flashAt >= 0 && i >= flashAt && i < flashAt + flashLen) {
      v = src.map((x) => Math.min(255, x + flashDelta));
    }
    prints.push(Uint8Array.from(v));
    means.push(v.reduce((a, b) => a + b, 0) / N);
  }
  return { prints, means };
}

test('flash: luminance pulse (lightning) is labeled flash, all three criteria hold', () => {
  const { prints, means } = build({ flashAt: 20, flashLen: 3, flashDelta: 60 });
  const ev = flashEvidence({ prints, means, t: 20 / 25, fps: 25 });
  assert.equal(ev.isFlash, true, `pulse=${ev.pulse} nv=${ev.nv} corr=${ev.corr}`);
  assert.ok(ev.pulse > PULSE_MIN, 'pulse should exceed the lower bound');
  assert.ok(ev.nv < NV_MAX, 'nv should stay below the upper bound (returned to normal)');
  assert.ok(ev.corr > CORR_MIN, 'corr should exceed the lower bound (structure unchanged)');
});

test('flash: a real fast cut is not labeled flash (picture changed, nv large)', () => {
  const { prints, means } = build({ cutAt: 20 });
  const ev = flashEvidence({ prints, means, t: 20 / 25, fps: 25 });
  assert.equal(ev.isFlash, false);
  assert.ok(ev.nv >= NV_MAX, `a real fast cut's nv should be large, got ${ev.nv}`);
});

test('flash: uniform brightening with unchanged structure → corr near 1 (luminance-immune)', () => {
  const { prints, means } = build({ flashAt: 20, flashLen: 3, flashDelta: 90 });
  const ev = flashEvidence({ prints, means, t: 20 / 25, fps: 25 });
  assert.ok(ev.corr > 0.99, `structure should be nearly identical after whole-frame brightening, got ${ev.corr}`);
});

test('flash: a white-flash **transition** must not be labeled flash (picture changes after the flash)', () => {
  // Frame 20 is all white, then it cuts to B
  const A = baseTexture();
  const B = baseTexture().map((v) => 255 - v);
  const prints = [];
  const means = [];
  for (let i = 0; i < 40; i++) {
    let v = i < 20 ? A : B;
    if (i === 20) v = new Uint8Array(N).fill(255);
    prints.push(Uint8Array.from(v));
    means.push(v.reduce((a, b) => a + b, 0) / N);
  }
  const ev = flashEvidence({ prints, means, t: 20 / 25, fps: 25 });
  assert.equal(ev.isFlash, false, 'the white-flash transition changed the picture; nv should be large');
  assert.ok(ev.nv > 10, `got nv=${ev.nv}`);
});

test('tagCuts: deletes not a single cut, only fills in types', () => {
  const { prints, means } = build({ flashAt: 20, flashLen: 3, cutAt: 30 });
  const cuts = [{ t: 20 / 25 }, { t: 30 / 25 }];
  const tagged = tagCuts(cuts, { prints, means, fps: 25 });
  assert.equal(tagged.length, cuts.length, 'length must be unchanged');
  assert.equal(tagged[0].type, 'flash', 'first cut is a flash');
  assert.notEqual(tagged[1].type, 'flash', 'second cut is a real cut');
  assert.ok(tagged.every((c) => 'evidence' in c), 'every cut must carry evidence');
});

test('tagCuts: degrades safely to null labels without per-frame data', () => {
  const cuts = [{ t: 1 }, { t: 2 }];
  const tagged = tagCuts(cuts, {});
  assert.equal(tagged.length, 2);
  assert.deepEqual(tagged.map((c) => c.type), [null, null]);
});

test('flashEvidence: returns null with no frame data at all, no throw', () => {
  assert.equal(flashEvidence({ prints: [], means: [], t: 0, fps: 25 }), null);
});

test('flash: flash adjacent to a real edit — each cut gets the right label', () => {
  // Frame 10 flash, frame 20 real cut, frame 25 flash — since we only label and never
  // delete, no "give up if a real cut is nearby" guardrail is needed
  const A = baseTexture();
  const B = baseTexture().map((v) => 255 - v);
  const prints = [];
  const means = [];
  for (let i = 0; i < 40; i++) {
    let v = i < 20 ? A : B;
    if (i >= 10 && i < 12) v = A.map((x) => Math.min(255, x + 70));
    if (i >= 30 && i < 32) v = B.map((x) => Math.min(255, x + 70));
    prints.push(Uint8Array.from(v));
    means.push(v.reduce((a, b) => a + b, 0) / N);
  }
  // The flash sits ≥0.4s from the real cut (> 2δ) so the window doesn't straddle the real
  // cut — the window's own bounds are covered in design doc §10
  const tagged = tagCuts([{ t: 10 / 25 }, { t: 20 / 25 }, { t: 30 / 25 }], { prints, means, fps: 25 });
  assert.equal(tagged[1].type === 'flash', false, 'the real cut must not be flash');
  assert.equal(tagged[0].type, 'flash', 'the flashing cut should be flash');
  assert.equal(tagged[2].type, 'flash', 'the later one is also flash');
  assert.equal(tagged.length, 3, 'not a single cut may be removed');
});
