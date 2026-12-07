/**
 * sprite-index.js — `video_index`'s implementation: a whole-video index **without decoding**
 * (issue #95).
 *
 * ## Why it is separate from `video_storyboard`
 *
 * `video_storyboard` means "cut frames out of the video": download, decode, slice along the
 * timeline, assemble grids, guarantee each cell is legible. This path needs **no decoding at
 * all** — the input is sprite sheets Bilibili has already assembled for us. Merging them into
 * one tool would put two entirely different resource paths (local decoding vs pure HTTP) in
 * one function; `quality` / `region` / `maxFrames` would be meaningless for the index path,
 * and the schema would start sprouting "only when mode=…".
 *
 * So the split is: **indexing to indexing, frame grabbing to frame grabbing**. This module
 * only produces the "cell k = second s" mapping plus the sprite sheets; to actually see a
 * page, hand the timestamp to `video_zoom` (or `ffmpeg -ss` on a direct link).
 *
 * ## Three hard constraints from field testing (2026-11-24, BV1ris26hEa2)
 *
 * 1. **`index`'s length ≠ `sheets × cells`**. Measured: 185 while 2×10×10=200 —
 *    the tail of the last sprite sheet is **empty** (fewer than 100 cells). Validation must
 *    not use equality: anything with `(sheets-1)×cells < len ≤ sheets×cells` is normal; the
 *    equality version false-alarms daily.
 * 2. **`index` must be taken by cell number, not deduplicated**. The first two cells are both
 *    at second 0 but show different frames (measured in #95); deduplication shifts everything
 *    after by one cell.
 * 3. **Only `index=1` provides the seconds array**, and it intermittently returns an empty
 *    array (1 in 8). So retry on empty, and if it is still empty after retries **fail loudly
 *    and suggest falling back to `video_storyboard`** — never return half an index for the
 *    model to guess.
 *
 * ⚠️ This output is **for locating only, not for reading**: 480×270 per cell (160x90 in the
 * old draft), downsampled once more on the way into the model.
 * The returned text must state this verbatim, so the model never copies numbers off index
 * images as evidence.
 */

const API = 'https://api.bilibili.com';
/** Bilibili's public API filters by UA; generic SDK names get blocked. With a Referer it serves direct links. */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';

/** How many retries for an empty array (excluding the first attempt). Measured in #95: 1 in 8; two retries suffice. */
const RETRIES = 2;

/**
 * Extract the bvid from `BV1ris26hEa2` / `https://www.bilibili.com/video/BV1ris26hEa2` /
 * links carrying `?p=3`.
 *
 * **Bilibili only**: this family of tools is built on "reuse Bilibili's existing side-channel
 * data"; other sites have no such API. Better to say so at the entrance than fail midway.
 *
 * @param {string} raw
 * @param {string} [toolName] tool to name in errors (`video_danmaku` reuses this too, so users don't think they called the wrong tool)
 * @returns {{bvid:string, page:number|null}} `page` is non-null only when the link carries `?p=`
 */
export function parseBvid(raw, toolName = 'video_index') {
  const text = String(raw ?? '').trim();
  const fromUrl = text.match(/bilibili\.com\/video\/(BV[0-9A-Za-z]{10})/i);
  const bare = text.match(/^(BV[0-9A-Za-z]{10})$/i);
  const bvid = fromUrl?.[1] ?? bare?.[1] ?? null;
  if (!bvid) {
    throw new Error(`${toolName} only accepts a bilibili video: a BV id (BV1xxxxxxxxx) or a `
      + 'bilibili.com/video/BV… link. For anything else use video_storyboard (it decodes locally).');
  }
  let page = null;
  if (fromUrl) {
    try {
      const p = new URL(text).searchParams.get('p');
      if (p && /^\d+$/.test(p)) page = Number(p);
    } catch { /* unparseable → treat as no p */ }
  }
  return { bvid, page };
}

/**
 * How many extra tail timestamps to tolerate. Any more and it isn't "one bonus entry" anymore,
 * it's a changed API semantic — never guess.
 */
export const MAX_TAIL_TRIM = 3;

/**
 * When `index` outnumbers the cells, **trim only the tail** (issue #101).
 *
 * Bilibili's `x/player/videoshot` returns an `index` of `cells + 1` for some videos:
 * `BV1kS8H6VERt` has `10×10×1 = 100` cells while `index` carries 101 entries; the extra one
 * sits at the **tail** (944s) with no matching frame. The reporter compared cell by cell
 * against known timestamps: `cell k ↔ index[k]` (cell 90 is off by 1.56; cells 89/91 by 60+),
 * while the two leading `0`s are **two different frames** (mean pixel diff 71.29 between
 * cells 0 and 1).
 *
 * Therefore: **trim the tail only, never touch the head**. Trimming the head would shift the
 * whole map by one cell — worse than an error.
 *
 * Why cap it at all: one or two extras are sporadic quirks of the old API; a dozen+ more
 * likely means `img_x_len`-style semantics changed (e.g. smaller cells, more per sheet).
 * In that case keep erroring rather than trimming on a guess.
 *
 * @param {number[]} index
 * @param {number} capacity total cell count (`cols × rows × sheets`)
 * @returns {{index:number[], trimmed:number}}  `trimmed` = how many were cut (0 means untouched)
 */
export function trimIndexToGrid(index, capacity) {
  const list = Array.isArray(index) ? index : [];
  const cap = Number(capacity);
  if (!(cap > 0) || list.length <= cap) return { index: list, trimmed: 0 };
  const extra = list.length - cap;
  if (extra > MAX_TAIL_TRIM) return { index: list, trimmed: 0 };
  return { index: list.slice(0, cap), trimmed: extra };
}

/**
 * Validate the shape of `index` (pure function, easy to test).
 *
 * Rule: see header constraint 1 — **not equality**. `sheets × cols × rows` is "how many cells
 * fit at most", `index.length` is "how many timestamps actually exist"; the latter being
 * smaller than the former is normal (the last sheet isn't filled).
 *
 * @returns {{ok:boolean, reason?:string, expected:number, actual:number, covered:number}}
 *   `covered` = cells actually covered (used to tell the model "cells after N are empty")
 */
export function checkShape({ index, imgXLen, imgYLen, sheets }) {
  const cols = Number(imgXLen);
  const rows = Number(imgYLen);
  const perSheet = cols * rows;
  const expected = perSheet * sheets;
  const actual = Array.isArray(index) ? index.length : 0;
  if (!(cols > 0 && rows > 0 && sheets > 0)) {
    return { ok: false, reason: `geometry missing (img_x_len=${imgXLen}, img_y_len=${imgYLen}, sheets=${sheets})`, expected, actual, covered: 0 };
  }
  if (actual === 0) {
    return { ok: false, reason: 'index is empty', expected, actual, covered: 0 };
  }
  if (actual > expected) {
    // Extra entries = the API semantics changed (e.g. a sheet holds more than 100 cells); don't guess — make it visible to the caller
    return { ok: false, reason: `index longer than the sheet grid (${actual} > ${expected})`, expected, actual, covered: 0 };
  }
  if (actual <= (sheets - 1) * perSheet) {
    // A whole sheet short: usually `image` reported the sheet count while `index` lagged behind; reading further would misalign everything
    return { ok: false, reason: `index covers fewer sheets than image (${actual} ≤ ${(sheets - 1) * perSheet})`, expected, actual, covered: 0 };
  }
  return { ok: true, expected, actual, covered: actual };
}

/**
 * The index's sampling interval (seconds). Puts a number on "is this index dense enough"
 * instead of leaving it to gut feeling.
 *
 * **Never average from `index[0]` as the start**: the first two cells are both second 0
 * (two different frames at the same moment), and (last-first)/cells would fold that in and
 * drag the average down slightly. This uses the median of adjacent diffs as the "typical
 * interval" and the max diff as the "worst interval" — a video with a dense index inserted
 * mid-way makes the average lie; the worst never does.
 */
export function gapStats(index) {
  const list = (index ?? []).map(Number).filter((n) => Number.isFinite(n));
  if (list.length < 2) return { avg: null, worst: null, worstAt: null, median: null };
  let worst = 0;
  let worstAt = null;
  const diffs = [];
  for (let i = 1; i < list.length; i += 1) {
    const d = list[i] - list[i - 1];
    if (d < 0) continue;            // skip negative diffs from glitchy reversed responses; never let the worst interval go negative
    diffs.push(d);
    if (d > worst) { worst = d; worstAt = list[i - 1]; }
  }
  const sorted = [...diffs].sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
  const avg = diffs.length ? diffs.reduce((a, b) => a + b, 0) / diffs.length : null;
  return { avg, worst, worstAt, median };
}

/** Timeout for one request. The API is public and can be slow (tens of seconds); give it room but never wait forever. */
const TIMEOUT_MS = 30_000;

async function getJson(fetchImpl, url) {
  const res = await fetchImpl(url, {
    headers: { 'user-agent': UA, referer: REFERER, accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).pathname}`);
  return res.json();
}

async function getBinary(fetchImpl, url) {
  const res = await fetchImpl(url, {
    headers: { 'user-agent': UA, referer: REFERER },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} while downloading a sprite sheet`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Fetch one part's index (with the original sprite sheets).
 *
 * @param {object} o
 * @param {string} o.bvid
 * @param {{cid:number, page:number, part:string, duration:number}} o.part  one entry from pagelist
 * @param {number} [o.maxGapSec]  warn when the average/median interval exceeds it (default 10)
 * @param {typeof fetch} [o.fetchImpl]  injection point for tests
 * @returns {Promise<object>}
 */
async function fetchPart({ bvid, part, maxGapSec = 10, fetchImpl, log = () => {} }) {
  const { cid } = part;
  let shot = null;
  let shape = null;
  let trimmedTail = 0;
  let lastReason = 'not fetched';
  for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
    if (attempt > 0) {
      log(`videoshot index unavailable (${lastReason}), retry ${attempt}…`);
      await new Promise((r) => setTimeout(r, 300 * attempt));
    }
    // Only `index=1` is the "with seconds array" kind; 0 / 2 / empty return images only
    const raw = await getJson(fetchImpl,
      `${API}/x/player/videoshot?bvid=${bvid}&cid=${cid}&index=1`);
    const data = raw?.data ?? {};
    const sheets = Array.isArray(data.image) ? data.image.length : 0;
    // #101: some videos give one more `index` entry than cells (the tail one has no matching frame) — trim the tail only, never touch the head
    const capacity = Number(data.img_x_len) * Number(data.img_y_len) * sheets;
    const trimmed = trimIndexToGrid(Array.isArray(data.index) ? data.index : [], capacity);
    if (trimmed.trimmed) {
      data.index = trimmed.index;
      trimmedTail = trimmed.trimmed;
    }
    const index = Array.isArray(data.index) ? data.index : [];
    shape = checkShape({
      index, imgXLen: data.img_x_len, imgYLen: data.img_y_len, sheets,
    });
    if (raw?.code === 0 && shape.ok) {
      shot = data;
      break;
    }
    // Errors must carry the **shape**: reporting just "index is empty" dumps the judgment on the caller (explicitly requested in #95)
    lastReason = `code=${raw?.code ?? '?'} ${shape.ok ? '' : shape.reason} `
      + `expected ${shape.expected} cells (${data.img_x_len}×${data.img_y_len}×${sheets} sheets), got ${shape.actual}`;
  }
  if (!shot) {
    throw new Error(`videoshot index unavailable: ${lastReason} (bvid=${bvid} cid=${cid}). `
      + 'This API is public but not a contract; it may change at any time. For actual frames use video_storyboard (download + storyboard, always works).');
  }

  const cols = Number(shot.img_x_len);
  const rows = Number(shot.img_y_len);
  const cellW = Number(shot.img_x_size);
  const cellH = Number(shot.img_y_size);
  // `image` gives protocol-relative `//bimp.hdslb.com/...`; prepend the scheme
  const urls = shot.image.map((u) => (String(u).startsWith('//') ? `https:${u}` : String(u)));
  const sheets = [];
  for (const url of urls) {
    sheets.push({ url, data: await getBinary(fetchImpl, url), cols, rows, cellWidth: cellW, cellHeight: cellH });
  }

  const index = shot.index.map(Number);
  const gap = gapStats(index);
  const warnings = [];
  if (gap.worst !== null && gap.worst > maxGapSec) {
    warnings.push(
      `This index is too sparse: worst gap ${gap.worst}s (after second ${gap.worstAt}), typical frame every ${gap.median}s, `
      + `threshold is ${maxGapSec}s. Key pages may be missing in whole stretches — going straight to video_storyboard is safer here.`,
    );
  }
  if (cellW < 320) {
    warnings.push(`Cells are only ${cellW}x${cellH} — an undersized old draft: barely enough to locate, don't read text off them.`);
  }
  if (trimmedTail > 0) {
    warnings.push(`The API returned ${trimmedTail} more index entries than cells; trimmed per #101: the extras are at the **end**, `
      + 'with no matching frame; the two leading 0-second entries are real cells (two different frames) and were left untouched.');
  }
  return { part, index, gap, sheets, shape, warnings };
}

/**
 * Fetch a complete index.
 *
 * @param {object} o
 * @param {string} o.input  BV id or link
 * @param {number|'all'} [o.page]  which part (default 1); `'all'` = every part
 * @param {number} [o.maxGapSec]
 * @param {typeof fetch} [o.fetchImpl]
 */
export async function fetchSpriteIndex({ input, page = 1, maxGapSec = 10, fetchImpl = globalThis.fetch, log = () => {} }) {
  const { bvid, page: pageFromUrl } = parseBvid(input);
  const want = page === 'all' ? 'all' : (Number(page) || pageFromUrl || 1);

  const list = await getJson(fetchImpl, `${API}/x/player/pagelist?bvid=${bvid}`);
  if (list?.code !== 0) {
    throw new Error(`pagelist failed (code=${list?.code ?? '?'} ${list?.message ?? ''}) for ${bvid}`);
  }
  const parts = (list.data ?? []).map((p) => ({
    cid: p.cid, page: p.page, part: p.part ?? '', duration: p.duration ?? null,
  }));
  if (parts.length === 0) throw new Error(`pagelist returned no parts for ${bvid}`);

  /**
   * Multi-part videos default to part 1 only. **Never silently hand back just the first
   * part** (#95 item 4): the default must be stated in the return; to get everything pass
   * `page:"all"` explicitly.
   */
  const picked = want === 'all' ? parts : parts.filter((p) => p.page === Number(want));
  if (picked.length === 0) {
    throw new Error(`${bvid} has ${parts.length} part(s); page ${want} does not exist `
      + `(use 1-${parts.length}, or "all").`);
  }

  const out = [];
  for (const part of picked) {
    out.push(await fetchPart({ bvid, part, maxGapSec, fetchImpl, log }));
  }
  return {
    bvid,
    totalParts: parts.length,
    requested: want,
    parts: out,
    maxGapSec,
  };
}

/**
 * Render an index as text for the model.
 *
 * The seconds table is printed **as one whole string**: counting cells off a table is far
 * cheaper for the model than calling yet another pagination API, and this table exists
 * precisely to be "counted". 200 numbers ≈ 800 characters — an order of magnitude cheaper
 * than requesting another image.
 *
 * @param {object} idx  the return value of `fetchSpriteIndex`
 */
export function formatIndex(idx) {
  const lines = [];
  lines.push(`Index: ${idx.bvid} · ${idx.totalParts} part(s) total, fetching ${idx.parts.length} this time`
    + ` (${idx.requested === 'all' ? 'all parts' : `part ${idx.requested}`}).`);
  for (const p of idx.parts) {
    const { part, index, gap, sheets, shape } = p;
    const first = sheets[0];
    lines.push('');
    lines.push(`## Part ${part.page}${part.part ? `: ${part.part}` : ''}`
      + ` (cid ${part.cid}, ${part.duration ?? '?'}s)`);
    lines.push(`${sheets.length} sprite sheet(s) × ${first.cols}x${first.rows} cells = up to ${shape.expected} cells; `
      + `each cell ${first.cellWidth}x${first.cellHeight}, ${shape.actual} timestamps present`
      + (shape.actual < shape.expected ? ` (cells from #${shape.actual + 1} on are empty).` : ' (grid exactly filled).'));
    lines.push(`Sampling: typical frame every ${gap.median ?? '?'}s, average ${gap.avg !== null ? gap.avg.toFixed(1) : '?'}s, `
      + `worst ${gap.worst ?? '?'}s (threshold ${idx.maxGapSec}s).`);
    lines.push('Seconds table (**the k-th number = cell k, zero-based, row-major**; the first two cells are both second 0 but different frames, '
      + '**do not deduplicate the repeated 0s**):');
    lines.push(index.join(','));
    lines.push('How to use: pick cells from the table → their seconds → `video_zoom({ input, from: <sec>, to: <sec> })` for full-size frames.');
    for (const w of p.warnings) lines.push(`⚠ ${w}`);
  }
  lines.push('');
  /**
   * This closing note must be stated verbatim in the return (committed in #95): index images
   * are **for locating only, not for reading**. Image budgets differ per client and so do
   * downscale factors, so no fixed number is given — just "measure in your own environment".
   */
  lines.push('**These images are for locating only, not for reading**: downscaled once more on the way into the model; text will blur. '
    + 'To read a page\'s text, use `video_zoom` for full-size frames — never copy numbers off index images.');
  return lines.join('\n');
}
