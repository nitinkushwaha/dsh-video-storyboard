/**
 * locate.js - turns "which minute says that line" into one text query.
 *
 * Why it exists: when the model wants a line's position there are only two paths today -
 * read the whole manifest (expensive, and paginated) or zoom over the span again (one image
 * worth of tokens). Yet the line is **already in the transcript**; it should cost nothing.
 *
 * Matching only: no ffmpeg, no images. The returned windows feed straight into video_zoom.
 */

/** Normalization: strip punctuation/whitespace, lowercase. CJK compares per character,
 * English per word; both work. The punctuation class keeps its CJK members as escapes -
 * they match transcript text (logic, not copy). */
const norm = (s) => String(s ?? '')
  .toLowerCase()
  .replace(/[\s\u3000]+/g, '')
  .replace(/[\uff0c\u3002\uff01\uff1f\u3001\uff1b\uff1a\u201c\u201d\u2018\u2019\uff08\uff09\u300a\u300b\u2026\u2014,.!?;:"'()<>[\]{}~`]/g, '');

/** Longest common substring length (per character, after normalization) */
function lcsLength(a, b) {
  if (!a || !b) return 0;
  const m = a.length;
  const n = b.length;
  let prev = new Uint16Array(n + 1);
  let cur = new Uint16Array(n + 1);
  let best = 0;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : 0;
      if (cur[j] > best) best = cur[j];
    }
    const tmp = prev; prev = cur; cur = tmp;
    cur.fill(0);
  }
  return best;
}

/**
 * Find the segments most similar to `query` among timecoded segments.
 *
 * Score = LCS / query length; full containment adds a bonus so that "a short line containing
 * the query" does not lose to "a longer similar sentence".
 *
 * @param {Array<{from:number,to:number,text:string}>} segments
 * @param {string} query
 * @param {{max?:number, minScore?:number}} opts
 */
export function matchSegments(segments, query, { max = 5, minScore = 0.34 } = {}) {
  const q = norm(query);
  if (!q || !Array.isArray(segments) || segments.length === 0) return [];
  const scored = [];
  for (const seg of segments) {
    const t = norm(seg.text);
    if (!t) continue;
    const lcs = lcsLength(t, q);
    const score = lcs / q.length;
    const exact = t.includes(q) ? 0.25 : 0;
    const total = Math.min(1, score + exact);
    if (total >= minScore) {
      scored.push({
        from: +Number(seg.from).toFixed(2),
        to: +Number(seg.to).toFixed(2),
        text: String(seg.text).trim(),
        score: +total.toFixed(2),
      });
    }
  }
  // On ties **shorter lines win**: querying "Memory Bureau" prefers the segment that IS
  // "Memory Bureau" over one that merely contains it ("the Memory Bureau people arrived").
  return scored
    .sort((a, b) => b.score - a.score || a.text.length - b.text.length || a.from - b.from)
    .slice(0, max);
}

/* ---------------------------------------------------------------- transcript cache */

/** In-process per-path cache of the latest transcript - locate right after storyboard is
 * the most common order */
const recent = new Map();
const MAX_ENTRIES = 4;

export function rememberSegments(path, segments) {
  if (!path || !Array.isArray(segments) || segments.length === 0) return;
  recent.delete(path);
  recent.set(path, segments);
  while (recent.size > MAX_ENTRIES) recent.delete(recent.keys().next().value);
}

export function recallSegments(path) {
  return recent.get(path) ?? null;
}

export function forgetSegments() {
  recent.clear();
}

/**
 * Format matches as model-facing text.
 * Deliberately **no verdicts** like "this should be minute 3" - only timecodes and quoted
 * text; the judgment stays with the model.
 */
export function formatMatches(query, matches, { total = 0 } = {}) {
  if (matches.length === 0) {
    return `no line matched "${query}"` + (total ? ` among ${total} transcript segments` : '') +
      '. Try shorter keywords, or a phrase that appears verbatim.';
  }
  const lines = matches.map((m) => `  ${tc(m.from)}-${tc(m.to)}  (${m.score.toFixed(2)})  "${m.text}"`);
  return [
    `matches for "${query}" (${matches.length} of ${total} segments):`,
    ...lines,
    'Feed any of these windows to video_zoom({ from, to }) - no need to re-read the whole film.',
  ].join('\n');
}

const tc = (t) => {
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
};
