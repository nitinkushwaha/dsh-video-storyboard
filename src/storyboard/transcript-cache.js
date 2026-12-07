/**
 * transcript-cache.js — **per-media-range cache** of transcription results, across differing windows.
 *
 * Why cache.js's `cacheKey` alone won't do: that key folds `start`/`end` into it,
 * so "look at 600–900, then zoom to 700–720" re-runs ASR — the same speech gets transcribed twice.
 * SEQUENCE is a **linear read** with non-overlapping windows, so this layer can't help it; what it serves are rewinds, zooms,
 * and the most common follow-up of all: "scan the whole thing, then look closer at one small part".
 *
 * The key is file identity (path+size+mtime) + ASR backend; stored sentences carry **absolute** times.
 * The hit test is "some stored stretch fully covers this window", not "how many lines fall inside" —
 * otherwise a half transcription would pass as complete and the model would think this stretch has no dialogue.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { cacheDir } from './cache.js';

/**
 * How many transcription stretches to keep per file.
 *
 * 24 was sized after SEQUENCE (24 segments), but watch-together **prefetches segment by segment**: a 2-hour film just fits in 24,
 * while a 3-hour one would evict the opening — the user rewinds to ask one thing and gets a cache miss plus an ASR re-run.
 * 48 stretches (about 4 hours of 5-minute segments) is plenty, and a single file stays a few hundred KB.
 */
const MAX_RANGES = 48;
/** Slack (seconds) for the coverage test: window boundaries often snap to cut points, so tens of milliseconds must not count as a miss. */
const COVER_SLACK = 0.25;

async function fileKey(input) {
  try {
    const st = await stat(input);
    return createHash('sha1')
      .update(`${input}|${st.size}|${Math.round(st.mtimeMs)}`)
      .digest('hex')
      .slice(0, 16);
  } catch {
    return null;
  }
}

const dirFor = () => join(cacheDir(), 'transcripts');

/**
 * Find a transcription **fully covering** [from, to].
 *
 * @returns {Promise<{segments:Array, range:{from:number,to:number}}|null>}
 */
export async function cachedTranscript(input, { from, to, backend }) {
  const key = await fileKey(input);
  if (!key) return null;
  let data;
  try {
    data = JSON.parse(await readFile(join(dirFor(), `${key}.json`), 'utf8'));
  } catch {
    return null;                                  // missing or corrupt: fall back to normal transcription
  }
  if (data?.backend !== backend || !Array.isArray(data.ranges)) return null;
  const hit = data.ranges.find((r) => Number.isFinite(r?.from) && Number.isFinite(r?.to)
    && r.from <= from + COVER_SLACK && r.to >= to - COVER_SLACK);
  if (!hit) return null;
  const segments = (Array.isArray(hit.segments) ? hit.segments : [])
    .filter((s) => Number(s.to) > from && Number(s.from) < to)
    .map((s) => ({
      ...s,
      from: Math.max(from, Number(s.from)),
      to: Math.min(to, Number(s.to)),
    }));
  return { segments, range: { from: hit.from, to: hit.to } };
}

/**
 * Remember one stretch of transcription (absolute times). An older stretch from the same backend that the new one fully contains is dropped,
 * so "scan 0–300, then scan 0–1800" doesn't leave two copies of the same sentences.
 */
export async function rememberTranscript(input, { from, to, segments, backend }) {
  const key = await fileKey(input);
  if (!key || !Array.isArray(segments)) return null;
  const dir = dirFor();
  let data = null;
  try {
    data = JSON.parse(await readFile(join(dir, `${key}.json`), 'utf8'));
  } catch { /* nothing there yet, create fresh */ }
  const ranges = (data?.backend === backend && Array.isArray(data.ranges) ? data.ranges : [])
    .filter((r) => !(r.from >= from - COVER_SLACK && r.to <= to + COVER_SLACK));
  ranges.push({ from, to, segments });
  // Over the cap, **keep the widest coverage** rather than dropping the oldest: watch-together prefetches one segment after another,
  // so evicting in insertion order would shred the film (each entry down to 5 minutes), while one wide stretch stands in for several narrow ones.
  // Ordering is therefore by span, descending — the hit test is `find`, and finding the wide stretch first also makes more sense.
  const trimmed = ranges.length > MAX_RANGES
    ? [...ranges].sort((a, b) => (b.to - b.from) - (a.to - a.from)).slice(0, MAX_RANGES)
    : ranges;
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${key}.json`),
      JSON.stringify({ v: 1, backend, at: Date.now(), ranges: trimmed }), 'utf8');
    return true;
  } catch {
    return null;                                  // can't write, never mind — image output is unaffected
  }
}
