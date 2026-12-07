/**
 * storage.js — the disk cache has a single total budget: **300 MB, everything combined**.
 *
 * Before, there were two unrelated caps:
 *   - the scan/ASR JSON cache: 50 MB (cache.js)
 *   - downloaded media files: 300 MB (fetch.js)
 * So the "limit" started at 350 MB, and each side governed itself: media full did not touch
 * JSON, JSON full did not touch media.
 *
 * This treats them as one pool:
 *   1. Count what JSON occupies first; the media allowance = budget − JSON;
 *   2. Media is deleted whole-video by whole-video, oldest first (no half videos left);
 *   3. If that is still not enough, JSON goes least-recently-used first.
 *
 * Why media moves first: a 40-minute video's low-res copy alone is 200–300 MB, so deleting
 * it is the only lever that works; each JSON entry is a mere 20 KB — deleting a thousand of
 * them is pocket change. The reverse order (JSON first) would throw away scan results for
 * nothing.
 *
 * Transcripts and images sit outside the disk budget: transcripts live in watch.json
 * (tens of KB, protected, never trimmed), images keep only the last 8 segments in memory
 * and never touch disk — so they do not crowd this 300 MB.
 */

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { cacheDir, cacheBytes, pruneCache } from './cache.js';
import { mediaDir, pruneMedia } from './media-store.js';

/** Total budget: media + JSON + state files combined never exceed this number */
export const STORAGE_BUDGET_BYTES = 300 * 1024 * 1024;

/** Media directory occupancy (each <key>/ holds all files of one video) */
async function mediaBytes(dir) {
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let files = [];
    try {
      files = await readdir(join(dir, entry.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile()) continue;
      try {
        total += (await stat(join(dir, entry.name, f.name))).size;
      } catch { /* ignored */ }
    }
  }
  return total;
}

/** Current occupancy (reported separately, so it is easy to tell who ate the space) */
export async function storageUsage({ dir = cacheDir(), media = mediaDir() } = {}) {
  const json = await cacheBytes({ dir });
  const mediaUsed = await mediaBytes(media);
  return { json, media: mediaUsed, total: json + mediaUsed };
}

/**
 * Trim to the total budget.
 * @param {{budgetBytes?: number, dir?: string, media?: string}} [o]
 * @returns {Promise<{json:number, media:number, total:number, removedJson:number, removedMedia:number}>}
 */
export async function pruneStorage({
  budgetBytes = STORAGE_BUDGET_BYTES,
  dir = cacheDir(),
  media = mediaDir(),
} = {}) {
  const before = await storageUsage({ dir, media });

  // 1) Media gives way first (it is the big chunk)
  const mediaAllowed = Math.max(0, budgetBytes - before.json);
  const mediaCut = await pruneMedia({ dir: media, maxBytes: mediaAllowed });

  // 2) Still not enough — then touch JSON
  const afterMedia = await storageUsage({ dir, media });
  const jsonAllowed = Math.max(0, budgetBytes - afterMedia.media);
  const jsonCut = await pruneCache({ dir, maxBytes: jsonAllowed });

  const after = await storageUsage({ dir, media });
  return {
    json: after.json,
    media: after.media,
    total: after.total,
    removedJson: jsonCut.removed,
    removedMedia: mediaCut.removed,
  };
}
