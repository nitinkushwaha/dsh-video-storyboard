/**
 * offload.test.mjs — correctness of the "omit old images" judgment (storyboard flavor).
 *
 * `src/storyboard/offload.js` and `dsh-see-now/src/offload.js` are two copies of the same
 * logic (the packages release independently and cannot import each other). **This test file
 * is mirrored too** — when the judgment rules change on one side, both sides' cases must
 * change with them, or one day the two behaviors will drift apart.
 *
 * Watch "act only once the trigger line is reached" closely: if `planOffloadWithTrigger`
 * fired as soon as the floor was exceeded, every new image would rewrite history and the
 * prefix cache would go stale wholesale every round — **without reporting any error**.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { planOffload, planOffloadWithTrigger, applyOffload } from '../src/storyboard/offload.js';

const img = (id, bytes = 1024) => ({
  type: 'image',
  attachment: { attachmentId: `sha256:${String(id).padStart(64, '0')}`, bytes },
});

/** Build a user/message; pass `surfaceOp` as 'append' or a replace object */
const msg = (seq, images, surfaceOp = 'append') => ({
  type: 'user/message',
  seq,
  data: { message: { role: 'user', content: images.map((v) => img(v)) } },
  surfaceOp,
});

/** Build a continuous history of N images, one per message */
const chain = (n) => Array.from({ length: n }, (_, i) => msg(i + 1, [i + 1]));

// ---------------------------------------------------------------- planOffload (how many to keep)

test('keeps the most recent N: earlier ones are omitted, later ones untouched', () => {
  const plan = planOffload([msg(1, [1]), msg(2, [2]), msg(3, [3]), msg(4, [4])], { keep: 2 });
  assert.equal(plan.total, 4);
  assert.equal(plan.offloading, 2);
  assert.equal(plan.kept, 2);
  assert.deepEqual(plan.targets, [
    { seq: 1, imageIndexes: [0] },
    { seq: 2, imageIndexes: [0] },
  ]);
});

test('multiple images in one message: grouped by seq, indexes increasing', () => {
  const plan = planOffload([msg(1, [1, 2, 3]), msg(2, [4, 5])], { keep: 1 });
  assert.deepEqual(plan.targets, [
    { seq: 1, imageIndexes: [0, 1, 2] },
    { seq: 2, imageIndexes: [0] },
  ]);
  assert.equal(plan.kept, 1);
});

test('keep larger than the total: nothing is offloaded', () => {
  const plan = planOffload([msg(1, [1]), msg(2, [2])], { keep: 100 });
  assert.equal(plan.offloading, 0);
  assert.deepEqual(plan.targets, []);
});

test('keep=0: everything offloadable goes', () => {
  const plan = planOffload([msg(1, [1, 2]), msg(2, [3])], { keep: 0 });
  assert.equal(plan.offloading, 3);
  assert.equal(plan.kept, 0);
});

test('already-offloaded images are skipped and never marked twice', () => {
  const events = [
    msg(1, [1]),
    msg(2, [2]),
    { type: 'image/offload', seq: 3, data: { targets: [{ seq: 1, imageIndexes: [0] }] } },
  ];
  const plan = planOffload(events, { keep: 1 });
  assert.equal(plan.total, 1); // seq1 already offloaded; only seq2 remains
  assert.equal(plan.offloading, 0);
});

test('images shadowed by a replace do not count as history', () => {
  const events = [
    msg(1, [1]),
    msg(2, [2]),
    msg(3, [], { op: 'replace', startSeq: 1, endSeq: 1 }),
    msg(4, [3]),
  ];
  const plan = planOffload(events, { keep: 1 });
  assert.equal(plan.total, 2);
  assert.deepEqual(plan.targets, [{ seq: 2, imageIndexes: [0] }]);
});

test('images inside tool/result count too (the host allows both carriers)', () => {
  const events = [
    { type: 'tool/result', seq: 1, data: { message: { role: 'tool', content: [img(1)] } }, surfaceOp: 'append' },
    msg(2, [2]),
  ];
  assert.deepEqual(planOffload(events, { keep: 1 }).targets, [{ seq: 1, imageIndexes: [0] }]);
});

test('non-surface events (compaction/*, turn/*) are ignored outright', () => {
  const events = [
    { type: 'compaction/start', seq: 1, data: {} },
    msg(2, [1]),
    { type: 'turn/start', seq: 3, data: {} },
  ];
  const plan = planOffload(events, { keep: 0 });
  assert.equal(plan.total, 1);
  assert.deepEqual(plan.targets, [{ seq: 2, imageIndexes: [0] }]);
});

test('byte accounting: offloaded and kept are counted separately', () => {
  const MB = 1024 * 1024;
  const events = [
    { ...msg(1, []), data: { message: { role: 'user', content: [img(1, 50 * MB)] } } },
    { ...msg(2, []), data: { message: { role: 'user', content: [img(2, 30 * MB)] } } },
  ];
  const plan = planOffload(events, { keep: 1 });
  assert.equal(plan.totalBytes, 80 * MB);
  assert.equal(plan.offloadingBytes, 50 * MB);
  assert.equal(plan.keptBytes, 30 * MB);
});

// ---------------------------------------------------------------- trigger line / floor

test('below the trigger line nothing happens: 299 images / trigger 300 keep 100 → not triggered', () => {
  const r = planOffloadWithTrigger(chain(299), { trigger: 300, keep: 100 });
  assert.equal(r.triggered, false);
});

test('just over the floor (101 images) still does not act — the heart of "do not recompute every time"', () => {
  for (const n of [100, 101, 150, 299]) {
    assert.equal(planOffloadWithTrigger(chain(n), { trigger: 300, keep: 100 }).triggered, false, `n=${n}`);
  }
});

test('acts at the trigger line and offloads down to the floor in one stroke: 300 → offload 200 keep 100', () => {
  const r = planOffloadWithTrigger(chain(300), { trigger: 300, keep: 100 });
  assert.equal(r.triggered, true);
  assert.equal(r.plan.offloading, 200);
  assert.equal(r.plan.kept, 100);
});

test('after offloading, another 200 images must accumulate before the next trigger (not one per image)', () => {
  // First fabricate a history "already offloaded down to 100": the last 100 intact + one
  // record that omitted the first 200
  const events = [
    ...chain(300),
    { type: 'image/offload', seq: 301, data: { targets: chain(300).slice(0, 200).map((m) => ({ seq: m.seq, imageIndexes: [0] })) } },
  ];
  // Now total = 100; adding up to 199 more still does not trigger
  for (let extra = 0; extra <= 199; extra += 1) {
    const more = [...events, ...Array.from({ length: extra }, (_, i) => msg(400 + i, [400 + i]))];
    assert.equal(planOffloadWithTrigger(more, { trigger: 300, keep: 100 }).triggered, false, `extra=${extra}`);
  }
  // Only at 200 added (total = 300) does it trigger
  const full = [...events, ...Array.from({ length: 200 }, (_, i) => msg(400 + i, [400 + i]))];
  const r = planOffloadWithTrigger(full, { trigger: 300, keep: 100 });
  assert.equal(r.triggered, true);
  assert.equal(r.plan.offloading, 200);
});

test('trigger=0: disabled, never fires', () => {
  assert.equal(planOffloadWithTrigger(chain(5000), { trigger: 0, keep: 100 }).triggered, false);
});

test('keep >= trigger: no fire (configs are clamped at write time; this is the safety net)', () => {
  assert.equal(planOffloadWithTrigger(chain(500), { trigger: 100, keep: 100 }).triggered, false);
  assert.equal(planOffloadWithTrigger(chain(500), { trigger: 100, keep: 300 }).triggered, false);
});

// ---------------------------------------------------------------- applyOffload

test('applyOffload with no targets does nothing (no empty event written)', async () => {
  const appended = [];
  const r = await applyOffload({ append: (t, d) => appended.push([t, d]) }, [], null);
  assert.equal(r.ok, true);
  assert.equal(appended.length, 0);
});

test('applyOffload writes the event and flushes', async () => {
  const appended = [];
  let flushed = 0;
  const r = await applyOffload(
    { append: (t, d) => appended.push([t, d]) },
    [{ seq: 1, imageIndexes: [0] }],
    { flush: async () => { flushed += 1; } },
  );
  assert.equal(r.ok, true);
  assert.deepEqual(appended, [['image/offload', { targets: [{ seq: 1, imageIndexes: [0] }] }]]);
  assert.equal(flushed, 1);
});

test('an append error in applyOffload becomes ok:false instead of blowing through the caller', async () => {
  const r = await applyOffload(
    { append: () => { throw new Error('target seq is not a current surface node'); } },
    [{ seq: 1, imageIndexes: [0] }],
    null,
  );
  assert.equal(r.ok, false);
  assert.match(r.reason, /surface node/);
});

test('a failed flush is not a failure: the event is already in memory', async () => {
  const r = await applyOffload(
    { append: () => {} },
    [{ seq: 1, imageIndexes: [0] }],
    { flush: async () => { throw new Error('disk full'); } },
  );
  assert.equal(r.ok, true);
});
