import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CACHE_VERSION, cacheKey, pruneCache, readCache, withCache, writeCache } from '../src/storyboard/cache.js';

const withTemp = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cache-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
};

test('cacheKey: stable for identical input; different window/threshold → different key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-key-'));
  const file = join(dir, 'a.mp4');
  await writeFile(file, 'x'.repeat(1024));
  try {
    const a = await cacheKey({ input: file, start: 0, end: 100, threshold: 'auto' });
    const b = await cacheKey({ input: file, start: 0, end: 100, threshold: 'auto' });
    const c = await cacheKey({ input: file, start: 0, end: 200, threshold: 'auto' });
    const d = await cacheKey({ input: file, start: 0, end: 100, threshold: 15 });
    assert.equal(a, b);
    assert.notEqual(a, c, 'different windows must produce different keys');
    assert.notEqual(a, d, 'different thresholds must produce different keys');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cacheKey: a missing file returns null (no caching, no error)', async () => {
  assert.equal(await cacheKey({ input: join(tmpdir(), 'nope-9f2a.mp4') }), null);
});

test('read/write round-trip', async () => {
  await withTemp(async (dir) => {
    await writeCache('abc', { value: { cuts: 3 } }, { dir });
    const hit = await readCache('abc', { dir });
    assert.deepEqual(hit.value, { cuts: 3 });
    // do not hardcode the version: it exists to invalidate old caches; asserting the constant
    // would force a test edit on every bump
    assert.equal(hit.v, CACHE_VERSION);
  });
});

test('reading corrupt JSON returns null (fail-open)', async () => {
  await withTemp(async (dir) => {
    await writeFile(join(dir, 'bad.json'), '{ not json', 'utf8');
    assert.equal(await readCache('bad', { dir }), null);
  });
});

test('withCache: does not call the producer a second time', async () => {
  await withTemp(async (dir) => {
    let calls = 0;
    const producer = async () => { calls += 1; return { cuts: [1, 2] }; };
    const first = await withCache('k1', producer, { dir });
    const second = await withCache('k1', producer, { dir });
    assert.equal(calls, 1, 'the producer should run exactly once');
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.deepEqual(second.cuts, [1, 2]);
  });
});

/**
 * This is the **root cause** of the ASR false message: `{...null}` yields a truthy empty
 * shell object, so the caller's `if (result)` always holds. Fixed in the cache layer instead
 * of guarding at every call site — anywhere a producer returns null benefits.
 */
test('withCache: a producer returning null comes back as null — no empty shell, nothing written', async () => {
  await withTemp(async (dir) => {
    let calls = 0;
    const producer = async () => { calls += 1; return null; };

    const first = await withCache('k-null', producer, { dir });
    assert.equal(first, null, 'the return value must be null (callers rely on it to detect "nothing was done")');
    assert.ok(!first, 'the old implementation returned truthy {cached:false}; `if (result)` would fool the caller');

    const second = await withCache('k-null', producer, { dir });
    assert.equal(second, null);
    assert.equal(calls, 2, '"did nothing" must not enter the cache, or the second call hits an empty shell');
    assert.equal(await readCache('k-null', { dir }), null);
  });
});

test('pruneCache: deletes oldest first when over budget', async () => {
  await withTemp(async (dir) => {
    for (let i = 0; i < 5; i++) {
      await writeCache(`f${i}`, { value: { pad: 'x'.repeat(1000) } }, { dir });
    }
    const before = (await readdir(dir)).length;
    const result = await pruneCache({ dir, maxBytes: 2500 });
    const after = (await readdir(dir)).length;
    assert.ok(after < before, `should delete some, ${before} → ${after}`);
    assert.ok(result.removed > 0);
    assert.ok(result.bytes <= 2500, `remaining ${result.bytes} should be <= 2500`);
  });
});

test('pruneCache: does not blow up on a missing directory', async () => {
  const r = await pruneCache({ dir: join(tmpdir(), 'no-such-dir-8f1a') });
  assert.equal(r.removed, 0);
});
