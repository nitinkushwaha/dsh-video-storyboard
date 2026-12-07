/**
 * danmaku.js — `video_danmaku`: turns thousands of danmaku into **one readable table** (issue #98).
 *
 * ## Why not "keep only lines seen >= 2 times"
 *
 * The proposer's default policy was "groups seen >=2 times go into the body; single occurrences only
 * a hand-picked few". Measured on three kinds of videos, that policy holds for **one class** only:
 *
 * | Video | Rows | Groups | Top-10 group coverage | Avg chars of >=6-hit groups |
 * |---|---|---|---|---|
 * | Knowledge/review | 733 | 579 | **16%** | 3.7 |
 * | Fan-support PV | 1200 | 171 | **80%** | 9.9 |
 * | Fandom documentary | 9600 | 3561 | 16% | 61.2 |
 *
 * - **Knowledge/review (scattered)**: the high-frequency end is pure zero-information noise —
 *   lone "?" marks, "I'm crying", "'scuse me" — while the real information sits in the long tail:
 *   genuine discussions tens of chars long, each appearing exactly once;
 * - **Fan support / chart-running (concentrated)**: the high-frequency end IS the body (one fan
 *   chant alone hit ×395); the long tail is just chant residue.
 *
 * So a single sort key cannot work. Compute **top-10 group coverage** first (one Counter pass),
 * judge concentrated when >50% and scattered otherwise, and give the two shapes different bodies.
 *
 * ## Why the "seen 2–5 times" layer is called out separately
 *
 * On all three videos it is only middle ground (8%–18% of rows, 4.5–47 chars): neither "everyone
 * is shouting it" nor "one person said something earnest". Keeping it would just usher a 4.5-char
 * "haha" into the body — so by default it is not listed, but its **row count is reported**; never
 * let it vanish silently.
 *
 * ## Like `video_index`, this is "side-channel data, no decoding needed"
 *
 * It reads `comment.bilibili.com/<cid>.xml` (an endpoint over a decade old, no login), so the video
 * itself never needs downloading.
 * ⚠️ It is **not the full set**: a video with 122,756 danmaku yields only 9,600 (7.8%). So the
 * result must report "N on site / M fetched", and when M/N is small say this is a sample —
 * otherwise it gets read as "nobody talked about this video".
 */

import { parseBvid } from './sprite-index.js';

const API = 'https://api.bilibili.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';
const TIMEOUT_MS = 30_000;

/** Concentrated/scattered threshold: how much of the video the top-10 groups cover. Measured 16% / 80% — cleanly separated. */
export const CONCENTRATED_AT = 0.5;

/** XML entities. Danmaku bodies are full of `&lt;` / `&amp;` (emoticons, kaomoji); undecoded they display literally as `&lt;`. */
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXml(text) {
  return String(text).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[body.toLowerCase()] ?? m;
  });
}

/**
 * Parse Bilibili danmaku XML.
 *
 * The `p` field is a comma-separated list whose positions must be read **by index** (the API gives
 * no field names):
 * `[0]=seconds [1]=mode [2]=font size [3]=color [4]=timestamp [5]=pool [6]=user hash [7]=dmid [8]=weight`.
 *
 * @returns {{t:number, mode:number, pool:number, text:string}[]}
 */
export function parseDanmakuXml(xml) {
  const out = [];
  const re = /<d\s+p="([^"]*)"\s*>([\s\S]*?)<\/d>/g;
  let m = re.exec(xml);
  while (m) {
    const f = m[1].split(',');
    const t = Number(f[0]);
    const text = decodeXml(m[2]).trim();
    if (Number.isFinite(t) && text) {
      out.push({ t, mode: Number(f[1]) || 0, pool: Number(f[5]) || 0, text });
    }
    m = re.exec(xml);
  }
  return out;
}

/**
 * Normalization: **NFKC → strip whitespace → lowercase**.
 *
 * Both the order and "NFKC is mandatory" come from measurement: without NFKC, a fullwidth question
 * mark (17 hits) and the ASCII "?" (7 hits) are two separate groups, each missing the high-frequency
 * list; with NFKC they merge into 24 hits and land first. Same for "man" typed with a fullwidth
 * exclamation mark vs ASCII: all normalize to `man!`.
 */
export function normalizeDanmaku(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/** Strong signals: drop the row on sight (contact info / promo business terms). */
// Gloss for the \u-escaped pattern literals: lv-pao (green-bubble) | weixin (WeChat) | vx | v-xin |
// qi-e (penguin/QQ) | qq — zhi-chong (top-up) | dai-chong (proxy top-up) | jie-dan (take orders) |
// dai-shua (paid boosting) | bao-guo (guaranteed pass) | dai-lian (rank boosting) | jie-dan-qun
// (order-taking group). The fullwidth colon matches ad lines like "WeChat: abc123".
const AD_STRONG = /1[3-9]\d{9}|(\u7eff\u6ce1|\u5fae\u4fe1|vx|v\u4fe1|\u4f01\u9e45|qq)\s*[:\uff1a]?\s*[0-9a-z_-]{5,}|\u76f4\u5145|\u4ee3\u5145|\u63a5\u5355|\u4ee3\u5237|\u5305\u8fc7|\u4ee3\u7ec3|\u63a5\u5355\u7fa4/i;
/**
 * Weak signals: **a hit alone never kills a row**. Measured lesson: naively matching the "home
 * page" keyword flagged the innocent line about "the background music of that game's home page"
 * as an ad.
 * A weak signal only counts when the same line also carries a long digit run / contact-info shape.
 */
// Gloss for the \u-escaped pattern literals: si-xin (DM me) | jia-wo (add me) | jia-wei (add WeChat)
// | kan-wo-zhu-ye (see my home page) | zhu-ye-you (home page has) | guan-zhu-wo (follow me).
const AD_WEAK = /\u79c1\u4fe1|\u52a0\u6211|\u52a0\u5fae|\u770b\u6211\u4e3b\u9875|\u4e3b\u9875\u6709|\u5173\u6ce8\u6211/;

/** Is this row promo spam? Two-level test; a weak signal must come with a "phone-number shape". */
export function isAd(text) {
  const s = String(text ?? '');
  if (AD_STRONG.test(s)) return true;
  return AD_WEAK.test(s) && /\d{5,}|[a-z]{4,}\d{4,}/i.test(s);
}

const fmtTime = (sec) => {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
};

/**
 * Merge + verdict + body selection. **Pure function** (takes already-parsed danmaku rows, never
 * touches the network), which keeps it easy to test.
 *
 * @param {{t:number,mode:number,pool:number,text:string}[]} rows
 * @param {{topShort?:number, minChars?:number, maxLong?:number, filterAds?:boolean}} [o]
 */
export function summarizeDanmaku(rows, { topShort = 20, minChars = 10, maxLong = 60, filterAds = true } = {}) {
  const all = rows ?? [];
  const ads = [];
  const kept = [];
  for (const r of all) {
    if (filterAds && isAd(r.text)) ads.push(r);
    else kept.push(r);
  }

  /** key = normalized text; the value carries first/last times and a representative text (the longest row, as the most complete) */
  const groups = new Map();
  for (const r of kept) {
    const key = normalizeDanmaku(r.text);
    if (!key) continue;
    const hit = groups.get(key);
    if (hit) {
      hit.count += 1;
      hit.first = Math.min(hit.first, r.t);
      hit.last = Math.max(hit.last, r.t);
      if (r.text.length > hit.text.length) hit.text = r.text;
    } else {
      groups.set(key, { key, text: r.text, count: 1, first: r.t, last: r.t, mode: r.mode });
    }
  }

  const list = [...groups.values()].sort((a, b) => b.count - a.count || a.first - b.first);
  const total = kept.length;
  const top10 = list.slice(0, 10).reduce((n, g) => n + g.count, 0);
  const coverage = total > 0 ? top10 / total : 0;

  // Concentrated: high frequency IS the body (fan support / chart-running); scattered: long-tail
  // long lines are the body (knowledge / review)
  const concentrated = coverage > CONCENTRATED_AT;
  const shortGroups = list.filter((g) => g.count >= 2).slice(0, Math.max(0, topShort));
  // Long lines: **kept even when seen only once** — that is exactly "the one earnest remark"
  const longAll = [...groups.values()]
    .filter((g) => g.count === 1 && [...g.key].length >= minChars)
    .sort((a, b) => a.first - b.first);

  /**
   * Long lines **must be capped**: a measured fandom documentary (9,600-row sample) had 1,173 long
   * lines — listing them all is ~52k chars; one tool call burns half the context window and nobody
   * reads the second half anyway.
   *
   * Past the cap, **sample at even time intervals** — never "first N": first-N only shows the
   * opening minutes and says nothing about what the rest of the video discusses. Disclose the
   * sampling so nobody mistakes it for the whole.
   */
  const capped = Math.max(0, Math.min(Number(maxLong) || 0, longAll.length));
  const longTail = capped === longAll.length
    ? longAll
    : Array.from({ length: capped }, (_, i) => longAll[Math.floor(i * longAll.length / capped)]);

  const midGroups = list.filter((g) => g.count >= 2 && g.count <= 5);
  const onceShort = list.filter((g) => g.count === 1 && [...g.key].length < minChars);

  return {
    total,
    rawTotal: all.length,
    groupCount: list.length,
    coverage,
    concentrated,
    top10Count: top10,
    shortGroups,
    longTail,
    longAllCount: longAll.length,
    mid: { groups: midGroups.length, rows: midGroups.reduce((n, g) => n + g.count, 0) },
    onceShort: { groups: onceShort.length, rows: onceShort.reduce((n, g) => n + g.count, 0) },
    ads: { rows: ads.length, samples: ads.slice(0, 3).map((a) => a.text) },
    params: { topShort, minChars, maxLong, filterAds },
  };
}

/**
 * Render as text for the model.
 *
 * Body order differs by shape: concentrated leads with high frequency (that is the content),
 * scattered leads with long lines (that is the information). Forcing one fixed order makes the
 * model read half noise every time.
 */
export function formatDanmaku(report, meta = {}) {
  const lines = [];
  const { stats = null } = meta;
  /**
   * Report the sampling ratio only when **it is really short**.
   *
   * Measured counterexample: `stat.danmaku` said 730 on site while XML yielded 733 (100.4%) — that
   * field is not "total rows", it is "currently visible/approved rows". So at >= 98% say nothing,
   * lest the output show a "102%" that looks like a computation bug.
   */
  const sampling = stats && stats.danmaku > 0 ? report.rawTotal / stats.danmaku : null;
  const sampled = sampling !== null && sampling < 0.98;

  lines.push(`Danmaku: fetched ${report.rawTotal} rows`
    + (sampled ? ` (site shows ${stats.danmaku}, this fetch ${(sampling * 100).toFixed(1)}%)` : '')
    + `; ${report.groupCount} groups after dedup.`);
  lines.push(`Top-10 groups cover ${(report.coverage * 100).toFixed(0)}% of rows → `
    + (report.concentrated
      ? '**Concentrated** (chart-runs / fan support / spam): the high-frequency lines ARE the content.'
      : '**Scattered** (knowledge / review / discussion): high frequency is mostly emotional noise; the long lines carry the information.'));

  /**
   * Sampling note: 122,756 on site yielding only 9,600 (7.8%) is a measured case.
   * Without it the model takes "what was fetched" as "everything the audience said".
   */
  if (sampling !== null && sampled) {
    lines.push(`⚠ This is an **API sample**, not the full set: only fetched ${report.rawTotal} of the ${stats.danmaku} on site`
      + ` (${(sampling * 100).toFixed(1)}%). Don't use it for "how many viewers said X" statistics.`);
  }

  const table = (groups, title) => {
    if (groups.length === 0) return;
    lines.push('');
    lines.push(`## ${title}`);
    lines.push('| Count | Text | Time |');
    lines.push('|---|---|---|');
    for (const g of groups) {
      const span = g.count > 1 ? `${fmtTime(g.first)}–${fmtTime(g.last)}` : fmtTime(g.first);
      // a pipe inside the text would skew the columns; swap in the fullwidth variant
      lines.push(`| ${g.count} | ${g.text.replace(/\|/g, '｜')} | ${span} |`);
    }
  };

  const longSection = () => {
    if (report.longTail.length === 0) return;
    const capped = report.longTail.length < report.longAllCount;
    lines.push('');
    lines.push(`## Long lines (>=${report.params.minChars} chars, kept even when seen once)`);
    if (capped) {
      // disclose the sampling, or "there are only 60 long lines" gets taken as fact
      lines.push(`${report.longAllCount} in total; evenly sampled by **time** down to ${report.longTail.length} here`
        + ` (listing all would eat the context window). Raise \`maxLong\` for more, or raise \`minChars\` to keep only the highlights.`);
    }
    for (const g of report.longTail) lines.push(`- ${fmtTime(g.first)}　${g.text}`);
  };

  if (report.concentrated) {
    table(report.shortGroups, `High frequency (top ${report.shortGroups.length} groups, ${(report.coverage * 100).toFixed(0)}% of rows)`);
    longSection();
  } else {
    longSection();
    table(report.shortGroups, `High frequency (top ${report.shortGroups.length} groups — mostly emotional noise; read it as "atmosphere")`);
  }

  lines.push('');
  lines.push('## Not listed');
  lines.push(`- Seen 2–5 times, ${report.mid.groups} group(s) (${report.mid.rows} rows): `
    + 'measured on all three video types, this layer has no standalone value — middle ground.');
  lines.push(`- One-off short lines: ${report.onceShort.groups} group(s) / ${report.onceShort.rows} rows ("haha", "+1" and the like).`);
  if (report.ads.rows > 0) {
    lines.push(`- Removed ${report.ads.rows} suspected promo row(s)`
      + ` (e.g.: ${report.ads.samples.map((s) => s.slice(0, 24)).join(' / ')}).`);
  }

  lines.push('');
  lines.push('**This is the danmaku itself**: it reflects what viewers were typing, not what the video says.'
    + ' For visuals use `video_storyboard` / `video_index`; for spoken lines use `video_locate`.');
  return lines.join('\n');
}

async function getJson(fetchImpl, url) {
  const res = await fetchImpl(url, {
    headers: { 'user-agent': UA, referer: REFERER, accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).pathname}`);
  return res.json();
}

async function getText(fetchImpl, url) {
  const res = await fetchImpl(url, {
    headers: { 'user-agent': UA, referer: REFERER },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} while downloading danmaku`);
  return res.text();
}

/**
 * Fetch danmaku for one part (the XML endpoint is over a decade old and steadier than videoshot;
 * but it is **not the full set**).
 *
 * The on-site total comes from `stat.danmaku` of `x/web-interface/view` — one cheap extra request
 * in exchange for the "is this a sample?" judgment that must be stated clearly.
 */
export async function fetchDanmaku({ input, page = 1, fetchImpl = globalThis.fetch }) {
  const { bvid, page: pageFromUrl } = parseBvid(input, 'video_danmaku');
  const want = Number(page) || pageFromUrl || 1;

  const list = await getJson(fetchImpl, `${API}/x/player/pagelist?bvid=${bvid}`);
  if (list?.code !== 0) {
    throw new Error(`pagelist failed (code=${list?.code ?? '?'} ${list?.message ?? ''}) for ${bvid}`);
  }
  const parts = (list.data ?? []).map((p) => ({
    cid: p.cid, page: p.page, part: p.part ?? '', duration: p.duration ?? null,
  }));
  const part = parts.find((p) => p.page === want);
  if (!part) {
    throw new Error(`${bvid} has ${parts.length} part(s); page ${want} does not exist.`);
  }

  const xml = await getText(fetchImpl, `https://comment.bilibili.com/${part.cid}.xml`);
  const rows = parseDanmakuXml(xml);

  // on-site total: failing to get it does not break the main flow (the report just loses its "this is a sample" note)
  let stats = null;
  try {
    const view = await getJson(fetchImpl, `${API}/x/web-interface/view?bvid=${bvid}`);
    const d = view?.data;
    if (view?.code === 0 && d) {
      // for multi-part videos `stat` is the whole-video sum; `pages[].danmaku` is per-part
      const byPage = Array.isArray(d.pages) ? d.pages.find((p) => p.page === want) : null;
      stats = { danmaku: byPage?.danmaku ?? d.stat?.danmaku ?? null, title: d.title ?? null };
    }
  } catch { /* unavailable — move on */ }

  return { bvid, part, totalParts: parts.length, rows, stats };
}
