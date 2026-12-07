/**
 * memory.js - "I have seen this file; here is where I got to"
 *
 * The cache (cache.js) stores scan and ASR results keyed by (path, size, mtime, window,
 * thresholds) and answers **"has this span already been paid for?"**. It cannot answer "have
 * I seen this film, and which part?" - a new window, the next day, or a different
 * conversation starts everything over, and the agent re-describes the same film.
 *
 * This records the lightest layer of facts: which file, which span, how many cells, how
 * many cuts, when. **No model output is stored** (that is the caller's job) - only the
 * mechanical metrics that prove "seen"; and precisely because of that, last time's
 * conclusions can never leak into a new conversation as fact.
 */

import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { cacheDir } from './cache.js';

const FILE = 'seen.jsonl';
const MAX_LINES = 400;

const norm = (p) => String(p ?? '').replace(/\\/g, '/').toLowerCase();

export function memoryPath(env = process.env) {
  return join(cacheDir(env), FILE);
}

/**
 * Append one record. Failures are ignored - memory is a bonus and must never take down
 * the main flow.
 *
 * @param {{path?:string, duration?:number}} info the probe result
 * @param {{from:number, to:number, cells:number, cuts:number}} look what was viewed this time
 */
export async function remember(info, look, { env = process.env, at = Date.now() } = {}) {
  if (!info?.path) return;
  const rec = {
    path: norm(info.path),
    duration: +(info.duration ?? 0).toFixed(2),
    from: +Number(look.from ?? 0).toFixed(2),
    to: +Number(look.to ?? info.duration ?? 0).toFixed(2),
    cells: look.cells ?? 0,
    cuts: look.cuts ?? 0,
    at,
  };
  try {
    await appendFile(memoryPath(env), `${JSON.stringify(rec)}\n`, 'utf8');
    await prune(env);
  } catch { /* disk full / no permission: stay silent */ }
}

/** All history for this file (newest first). */
export async function recall(info, { env = process.env } = {}) {
  if (!info?.path) return { entries: [], lastAt: null, windows: 0 };
  try {
    const raw = await readFile(memoryPath(env), 'utf8');
    const key = norm(info.path);
    const entries = raw.split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((r) => r && r.path === key)
      .sort((a, b) => b.at - a.at);
    return {
      entries,
      lastAt: entries[0]?.at ?? null,
      windows: new Set(entries.map((e) => `${e.from}-${e.to}`)).size,
    };
  } catch {
    return { entries: [], lastAt: null, windows: 0 };
  }
}

/** Keep only the newest MAX_LINES entries; never grow unbounded. */
async function prune(env) {
  try {
    const raw = await readFile(memoryPath(env), 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    if (lines.length <= MAX_LINES) return;
    await writeFile(memoryPath(env), `${lines.slice(-MAX_LINES).join('\n')}\n`, 'utf8');
  } catch { /* ignore */ }
}

/**
 * One line for the manifest: "2 window(s) analysed before (...), last on 2026-10-27 23:10".
 * Returns only when the file was **actually seen**, else null - an unseen file should not
 * spend characters.
 */
export async function describeMemory(info, { env = process.env } = {}) {
  const m = await recall(info, { env });
  if (!m.windows) return null;
  const d = new Date(m.lastAt);
  const pad = (n) => String(n).padStart(2, '0');
  const when = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const ranges = [...new Set(m.entries.map((e) => `${e.from}-${e.to}s`))].slice(0, 4).join(', ');
  return `${m.windows} window(s) analysed before (${ranges}), last on ${when}. ` +
    'If you already described this file, cite that instead of describing it again.';
}
