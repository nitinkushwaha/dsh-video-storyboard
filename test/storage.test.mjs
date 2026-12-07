/**
 * storage.test.mjs — the disk cache has a single total budget (default 300 MB).
 *
 * Guards two things:
 *   1. Media and JSON combined never exceed the budget (previously two independent caps,
 *      50 MB + 300 MB);
 *   2. State files (transcripts / seen marks / cell mapping / latency calibration) are never
 *      trimmed away.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PROTECTED_FILES, pruneCache } from '../src/storyboard/cache.js';
import { pruneStorage, storageUsage, STORAGE_BUDGET_BYTES } from '../src/storyboard/storage.js';

const fill = async (path, bytes) => writeFile(path, Buffer.alloc(bytes, 1));

const mk = async () => {
  const root = await mkdtemp(join(tmpdir(), 'storage-'));
  const dir = join(root, 'cache');
  const media = join(root, 'media');
  await mkdir(dir, { recursive: true });
  await mkdir(media, { recursive: true });
  return { root, dir, media };
};

/** Spread mtimes apart so the "oldest to newest" order is deterministic */
const age = async (path, minutesAgo) => {
  const t = new Date(Date.now() - minutesAgo * 60_000);
  await utimes(path, t, t);
};

test('the default budget is 300 MB', () => {
  assert.equal(STORAGE_BUDGET_BYTES, 300 * 1024 * 1024);
});

test('media and JSON count together; once over, deletion starts with the oldest', async () => {
  const { root, dir, media } = await mk();
  try {
    // JSON: three files of 100 KB
    for (const [i, name] of ['a', 'b', 'c'].entries()) {
      const p = join(dir, `${name}.json`);
      await fill(p, 100 * 1024);
      await age(p, 30 - i * 10);           // a is oldest
    }
    // Media: two videos of 400 KB each
    for (const [i, name] of ['old', 'new'].entries()) {
      await mkdir(join(media, name), { recursive: true });
      const p = join(media, name, 'video.mp4');
      await fill(p, 400 * 1024);
      await age(p, 20 - i * 10);           // old is older
    }

    const before = await storageUsage({ dir, media });
    assert.ok(before.total > 500 * 1024, `fixtures should total ~1.1MB, got ${before.total}`);

    const r = await pruneStorage({ dir, media, budgetBytes: 700 * 1024 });
    assert.ok(r.total <= 700 * 1024, `after pruning should be ≤ 700KB, got ${r.total}`);
    assert.ok(r.removedMedia >= 1, 'media should be deleted first');

    const left = await readdir(media);
    assert.deepEqual(left, ['new'], 'the oldest video goes first');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('state files are never deleted as cache', async () => {
  const { root, dir } = await mk();
  try {
    for (const name of PROTECTED_FILES) {
      await fill(join(dir, name), 10 * 1024);
      await age(join(dir, name), 500);     // deliberately ancient: by mtime these should be deleted
    }
    await fill(join(dir, 'scan1.json'), 200 * 1024);
    await age(join(dir, 'scan1.json'), 10);

    const r = await pruneStorage({ dir, media: join(root, 'nope'), budgetBytes: 1 });
    assert.ok(r.json <= 1, 'with a 1-byte budget the trimmable JSON should be emptied');
    const left = await readdir(dir);
    for (const name of PROTECTED_FILES) {
      assert.ok(left.includes(name), `${name} should not have been deleted`);
    }
    assert.ok(!left.includes('scan1.json'), 'ordinary cache should be deleted');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pruneCache on its own never touches watch.json either', async () => {
  const { root, dir } = await mk();
  try {
    await fill(join(dir, 'watch.json'), 4 * 1024);
    await age(join(dir, 'watch.json'), 999);
    await fill(join(dir, 'x.json'), 50 * 1024);
    await age(join(dir, 'x.json'), 999);
    const r = await pruneCache({ dir, maxBytes: 0 });
    assert.equal(r.removed, 1, 'only x.json should be deleted');
    const left = await readdir(dir);
    assert.deepEqual(left, ['watch.json']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
