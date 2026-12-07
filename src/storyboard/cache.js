/**
 * cache.js — scan result cache.
 *
 * What is cached: cut points, thresholds, score summaries. These three depend only on
 * "(file, window, threshold policy)", not on cell count or frame-extraction method, so the
 * storyboard sheet and zoom can share one entry.
 *
 * The loudness series is **not cached**: a 2-hour video has 70k points and the JSON would
 * swell to hundreds of KB; audio decoding is far cheaper than video decoding, so recomputing
 * wins.
 *
 * The directory can be set via DSH_VIDEO_CACHE_DIR (point it at another drive when the
 * system drive runs tight).
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { configuredText, readVideoFile } from './user-config.js';

// Cache version: **bump by 1 whenever cut-point logic changes** — the version is part of
// the key, so old entries invalidate automatically and users never clean by hand.
// 1 → 2: 0.4.3 changed the relative-baseline judgment for very quiet material (spikeCuts)
// and how tiled cells / suppressClose are used; cuts in old caches are not the same thing
// as the current algorithm — keeping them yields "changed something but see no difference".
// 2 → 3: scan results gained per-frame fingerprints (Uint8Array), while this writes through
// JSON.stringify — once inside an entry that is tens of MB of {"0":12,…} with all typing
// lost. Fingerprints now stay out of the cache; the version bump voids entries possibly
// corrupted this way.
// 3 → 4: scan results gained darkRuns (black segments). Old entries lack it, so on a hit
// black runs merge back into content cells — the same video produces different sheets on
// first and second run. Version bumped to force one re-scan.
export const CACHE_VERSION = 26;
// 25 → 26: the cut-point orchestration moved into cuts.js (behavior unchanged), and a
// `cutFloor` dimension was added to cacheKey — the same file scanned at different floors
// yields different cuts, and old keys lack that dimension.
// 4 → 5: scan results gained a **decimated fingerprint** (printPack, 8fps base64).
// The `frameDiv` criterion relies on it; entries without it fall back to meanMotion — the
// same video spreads differently on first vs second run, and nothing in the manifest shows
// it. Version bumped to force one re-scan.
// 11 → 12: two fine-scan constants folded back to the raw scale by brightness gain
// (normalization inflated dark videos' scores wholesale, so the same 30/25 tripped more
// easily on the inflated scale — the concept PV gained 30 extra cuts).
// 10 → 11: stats gained `spread` (changed-area ratio); cut-point judgment uses it to hold
// back on-twos animation / local effects.
// Old entries lack the field and would judge differently from the current algorithm — void.
// 9 → 10: `auto-low`'s floor reverted to 4 as well (raising it let more windows pass the
// acceptance gate).
// 8 → 9: fine-scan acceptance threshold reverted to an absolute value (relative baselines
// fabricate cuts on "on-twos" animation),
// matching version 6's behavior but adding a frame-by-frame-animation guard — old entries
// were produced by the relative criterion and are void.
// 7 → 8: `auto-low`'s floor changed from constant 4 to "1/5 of this window's auto
// threshold" — in fine-scan windows, jitter scoring 4–7 was mistaken for cuts (measured on
// the concept PV's 66–74s segment). Same stats would give different cuts; must re-scan.
// 6 → 7: fine-scan acceptance gained an "on-twos animation" guard — same stats would give
// different cuts; keeping old entries mistakes a 2-frame-per-draw image for an edit point
// (20 cuts counted in 8 seconds of the Jiguan concept PV).
// 5 → 6: cut-point criteria changed wholesale — scores are normalized for brightness /
// letterboxing (dark scenes and 2.39:1 masks no longer slip through), the suppression
// radius adapts to content (a 0.3s quick cut no longer gets halved), gradient transitions
// over long time gaps (dissolves / fades) added.
// Cuts in old entries are not the same thing under the new criteria; keeping them is
// "changed something but see no difference".
/** Default cap when used standalone (no unified budget); the normal path goes through storage.js's 300MB total budget. */
export const MAX_CACHE_BYTES = 50 * 1024 * 1024;

/**
 * These files are not "cache": deleting them loses state (transcript queue, what has been
 * watched, cell mapping, latency calibration).
 * pruneCache used to delete all *.json by mtime — in theory including watch.json, and
 * transcripts would vanish without a trace.
 */
export const PROTECTED_FILES = Object.freeze([
  'watch.json', 'seen.jsonl', 'latency.json', 'cells.json',
]);

export function cacheDir(env = process.env) {
  if (env.DSH_VIDEO_CACHE_DIR) return env.DSH_VIDEO_CACHE_DIR;
  const configured = configuredText(readVideoFile(env), 'cacheDir');
  if (configured) return configured;
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    return join(env.LOCALAPPDATA, 'dsh-video-storyboard', 'cache');
  }
  return join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'dsh-video-storyboard');
}

/**
 * Cache key: path + size + mtime + window + threshold mode + cut floor.
 * No content hash — reading a 2GB file once is slower than re-scanning.
 */
export async function cacheKey({ input, start, end, threshold, minGap, cutFloor }) {
  let size = 0;
  let mtime = 0;
  try {
    const st = await stat(input);
    size = st.size;
    mtime = Math.round(st.mtimeMs);
  } catch {
    return null;                                  // unreadable file → nothing to cache
  }
  // **`minGap` must be in the key**: it changes cut-point judgment (near-neighbor merging);
  // omitting it yields "changed a parameter but got the previous run's cache".
  // Measured stumble: raising the threshold floor from 12 to 20 actually increased the cut
  // count — what came back were the old config's cuts.
  // **Same for `cutFloor`**: it is the cut-point judgment floor; changing it changes cuts entirely.
  const raw = [CACHE_VERSION, input, size, mtime, start ?? 0, end ?? 'eof',
    String(threshold), String(minGap ?? 'def'), String(cutFloor ?? 'def')].join('|');
  return createHash('sha1').update(raw).digest('hex').slice(0, 20);
}

export async function readCache(key, { dir = cacheDir() } = {}) {
  if (!key) return null;
  try {
    const payload = JSON.parse(await readFile(join(dir, `${key}.json`), 'utf8'));
    return payload?.v === CACHE_VERSION ? payload : null;
  } catch {
    return null;
  }
}

export async function writeCache(key, value, { dir = cacheDir() } = {}) {
  if (!key) return null;
  try {
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${key}.json`);
    await writeFile(path, JSON.stringify({ v: CACHE_VERSION, at: Date.now(), ...value }), 'utf8');
    return path;
  } catch {
    return null;                                  // a cache failure must never disturb the main flow
  }
}

/** Current JSON cache occupancy (protected state files excluded) */
export async function cacheBytes({ dir = cacheDir() } = {}) {
  let entries = [];
  try { entries = await readdir(dir); } catch { return 0; }
  let total = 0;
  for (const name of entries) {
    if (!name.endsWith('.json') || PROTECTED_FILES.includes(name)) continue;
    try { total += (await stat(join(dir, name))).size; } catch { /* ignored */ }
  }
  return total;
}

/** When over the cap, delete least-recently-used first (simple LRU) */
export async function pruneCache({ dir = cacheDir(), maxBytes = MAX_CACHE_BYTES } = {}) {
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return { removed: 0, bytes: 0 };
  }
  const files = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    if (PROTECTED_FILES.includes(name)) continue;
    try {
      const st = await stat(join(dir, name));
      files.push({ path: join(dir, name), size: st.size, at: st.mtimeMs });
    } catch { /* ignored */ }
  }
  files.sort((a, b) => a.at - b.at);
  let total = files.reduce((n, f) => n + f.size, 0);
  let removed = 0;
  for (const f of files) {
    if (total <= maxBytes) break;
    try {
      await unlink(f.path);
      total -= f.size;
      removed += 1;
    } catch { /* ignored */ }
  }
  return { removed, bytes: total };
}

/**
 * A wrapper: read on hit, otherwise run the producer and write back. Fails-open — a broken
 * cache at worst means "slower"; it must never make the storyboard sheet fail.
 *
 * When producer returns null/undefined, **return it as-is** instead of wrapping into
 * `{cached:false}`: spreading null yields a **truthy empty shell object**, and a caller
 * writing `if (result)` fools itself — not one ASR pass ran, yet the manifest claims
 * "ASR ran and found no speech" (a real instance of a false message). Such "did nothing"
 * results are not written to the cache either.
 */
export async function withCache(key, producer, opts = {}) {
  const hit = await readCache(key, opts);
  if (hit?.value) return { ...hit.value, cached: true };
  const value = await producer();
  if (value === null || value === undefined) return value;
  await writeCache(key, { value }, opts);
  return { ...value, cached: false };
}
