/**
 * media-store.js — "where downloads land, how much room they take, when to delete".
 *
 * Split out of fetch.js. The on-disk low-res full-length copy is the admission fee for
 * "seek anywhere afterwards" (see the measurements at the top of fetch.js), so it becomes a
 * cache that must **manage itself**: a capacity cap, LRU eviction, free-disk checks.
 * Those are separate concerns from "how a URL becomes a local file", and when something
 * breaks they are investigated in different places.
 */

import { createHash } from 'node:crypto';
import { access, readdir, rm, stat, statfs } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { configuredText, readVideoFile } from './user-config.js';

/** Does the file exist and is it readable? **One pitfall per line**: a bare access() throws; wrapping in try makes it a check, not an error. */
export async function fileExists(path) {
  try {
    await access(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export const MEDIA_ENV = 'DSH_VIDEO_MEDIA_DIR';
export const MEDIA_MAX_MB_ENV = 'DSH_VIDEO_MEDIA_MAX_MB';
export const DEFAULT_MEDIA_MAX_MB = 300;

/* ------------------------------------------------------------------ media cache */

export function mediaDir(env = process.env) {
  const configured = configuredText(readVideoFile(env), 'mediaDir');
  return env[MEDIA_ENV] || configured || join(tmpdir(), 'dsh-video-storyboard', 'media');
}

export function mediaMaxBytes(env = process.env) {
  const fromEnv = Number(env[MEDIA_MAX_MB_ENV]);
  const fromConfig = Number(readVideoFile(env).mediaMaxMb);
  const mb = Number.isFinite(fromEnv) && fromEnv > 0
    ? fromEnv
    : Number.isFinite(fromConfig) && fromConfig > 0 ? fromConfig : DEFAULT_MEDIA_MAX_MB;
  return mb * 1024 * 1024;
}

/** Cache key: normalized URL + on-disk resolution. **Paths must stay stable**, otherwise downstream sha1(path+window) invalidates wholesale. */
export function mediaKey(normalizedUrl, height) {
  return createHash('sha1').update(`${normalizedUrl}|${height}`).digest('hex').slice(0, 20);
}

async function dirSize(dir) {
  let total = 0;
  let newest = 0;
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return { total: 0, newest: 0 };
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    try {
      const st = await stat(path);
      total += st.size;
      newest = Math.max(newest, st.mtimeMs);
    } catch { /* ignored */ }
  }
  return { total, newest };
}

/**
 * When over the cap, delete whole `<key>/` directories **oldest-first by mtime**.
 * A directory goes as a whole — never half a video, or the next hit lands on an empty shell
 * without video.mp4.
 *
 * ## Two guards that cannot be dropped (issue #81)
 *
 * 1. **The newest directory is never deleted.** It is the video that just finished
 *    downloading this round. A long video's 720p copy exceeds the cap on its own
 *    (measured: 72 minutes, 544 MB > 300 MB), so a plain "total over cap → delete oldest"
 *    would remove the in-use file on the very line after download completes, followed by
 *    `ffprobe: No such file`. Keeping it means the cache may still be over cap afterwards —
 *    still better than "downloaded, then instantly deleted".
 * 2. `exclude`: when the caller knows for sure "this directory is in use", skip it entirely,
 *    not even counted. Both safeguards stack because `pipeline.js`'s `pruneStorage()` calls
 *    without `exclude` and must stay safe too.
 *
 * @param {{dir?: string, maxBytes?: number, exclude?: string|null}} [o]
 */
export async function pruneMedia({ dir = mediaDir(), maxBytes = mediaMaxBytes(), exclude = null } = {}) {
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return { removed: 0, bytes: 0 };
  }
  const skip = exclude ? resolve(exclude) : null;
  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(dir, entry.name);
    if (skip && resolve(path) === skip) continue;
    const { total, newest } = await dirSize(path);
    if (total > 0) dirs.push({ path, size: total, at: newest });
  }
  dirs.sort((a, b) => a.at - b.at);
  // If the caller names a directory, keep it; only otherwise fall back to "keep the newest"
  // (the path `pruneStorage()` takes).
  const keep = skip ?? (dirs.length > 0 ? dirs[dirs.length - 1].path : null);
  let total = dirs.reduce((n, d) => n + d.size, 0);
  let removed = 0;
  for (const d of dirs) {
    if (total <= maxBytes) break;
    if (keep && d.path === keep) continue;
    try {
      await rm(d.path, { recursive: true, force: true });
      total -= d.size;
      removed += 1;
    } catch { /* ignored */ }
  }
  return { removed, bytes: total };
}

/** Find the first existing ancestor directory: while the media dir does not exist yet, statfs must still land on that disk. */
function existingAncestor(path) {
  let probe = path;
  while (probe) {
    if (existsSync(probe)) return probe;
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return null;
}

/** Free disk space in bytes. Computed on **the disk the target directory lives on**, not the system temp dir. */
export async function freeBytes(dir = mediaDir(), { statfs: statfsFn = statfs } = {}) {
  try {
    const s = await statfsFn(existingAncestor(dir) ?? tmpdir());
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}
