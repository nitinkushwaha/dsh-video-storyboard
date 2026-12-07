/**
 * cells.js — remembers the absolute time each cell of the last storyboard run maps to, so
 * `video_zoom({ cellId })` can address a frame directly.
 *
 * Why it exists: the manifest lists `t_start/t_end` for every cell, but when the model wants a
 * closer look at one it has to copy numbers by hand — and after changing the window or parameters
 * those copies go wrong. cellId closes that loop with a single reference.
 *
 * Storage: <cacheDir>/cells.json, keeping only the most recent files; a corrupt file is treated as
 * absent (addressing failures can fall back to from/to).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { cacheDir } from './cache.js';

const FILE = 'cells.json';
const MAX_FILES = 12;
/**
 * Record version. **2 = absolute times after the issue #37 fix**.
 * In legacy records (no `v`), `from` had the window start added twice, so zooming with it jumps to
 * 2×from; lookup therefore rejects such records outright and lets the next storyboard run rebuild.
 */
export const CELLS_VERSION = 2;

const norm = (p) => String(p ?? '').replace(/\\/g, '/').toLowerCase();

export function cellsPath(env = process.env) {
  return join(cacheDir(env), FILE);
}

/**
 * Persist the cell table for this storyboard run.
 * @param {string|string[]} path source file path; both the URL and the downloaded local path may be
 *   given so either side can address the cells
 * @param {Array<{i:number, from:number, to:number}>} cells absolute times (seconds)
 *
 * **Why an array is supported**: for remote videos `input` starts as a URL but becomes a local
 * temp-file path after download. `video_zoom({cellId})` may look the cells up by either, so storing
 * a single key guarantees one of the two lookups misses. This bit us once: the cell table was
 * written, yet three URL lookups in a row all returned NOT FOUND.
 */
export async function saveCells(path, cells, { env = process.env, at = Date.now() } = {}) {
  const aliases = [...new Set((Array.isArray(path) ? path : [path]).map(norm).filter(Boolean))];
  if (aliases.length === 0 || !Array.isArray(cells) || cells.length === 0) return;
  const file = cellsPath(env);
  let all = {};
  try {
    all = JSON.parse(await readFile(file, 'utf8')) ?? {};
  } catch { /* missing or corrupt: rebuild */ }

  const record = {
    v: CELLS_VERSION,
    at,
    cells: cells.map((c) => ({ i: c.i, from: +c.from.toFixed(3), to: +c.to.toFixed(3) })),
  };
  for (const key of aliases) all[key] = record;
  // keep only the MAX_FILES most recent files by timestamp
  const keys = Object.keys(all).sort((a, b) => (all[b]?.at ?? 0) - (all[a]?.at ?? 0));
  for (const k of keys.slice(MAX_FILES)) delete all[k];

  try {
    await mkdir(cacheDir(env), { recursive: true });
    await writeFile(file, JSON.stringify(all), 'utf8');
  } catch { /* if the write fails, addressing falls back to from/to */ }
}

/**
 * Look up the absolute time range of one cell for a given file.
 * @returns {{from:number, to:number, i:number}|null}
 */
export async function lookupCell(path, cellId, { env = process.env } = {}) {
  if (!path || !Number.isFinite(Number(cellId))) return null;
  try {
    const all = JSON.parse(await readFile(cellsPath(env), 'utf8')) ?? {};
    const rec = all[norm(path)];
    // Legacy records are rejected: those without `v` carry #37-polluted times (window start added
    // twice) — better to skip addressing than jump to the wrong place.
    if (!rec || rec.v !== CELLS_VERSION) return null;
    const hit = rec?.cells?.find((c) => c.i === Number(cellId));
    return hit ? { ...hit } : null;
  } catch {
    return null;
  }
}