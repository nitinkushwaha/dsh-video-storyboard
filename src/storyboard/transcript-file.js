/**
 * transcript-file.js — load an **already existing** transcript and skip ASR.
 *
 * Why it exists: most Bilibili videos carry CC / AI subtitles, and `yt-dlp --write-subs` or the subtitle API
 * hands over timed text directly. Running ASR on something that already exists is pure waste — a 10-minute
 * talking head costs 60–120s plus one extra model call.
 *
 * It also sidesteps another problem: many hosts expose ASR through the chat/completions dialect and can't
 * reach `/audio/transcriptions`. When a subtitle file exists, that route never needs to work.
 *
 * Supports three shapes, auto-detected:
 *   1. SRT               `00:00:01,000 --> 00:00:03,500`
 *   2. generic JSON array `[{start,end,text}]` or `[{from,to,text}]`
 *   3. Bilibili subtitle JSON `{"body":[{"from":0.0,"to":2.5,"content":"..."}]}`
 *
 * Unified output `[{from, to, text}]` — isomorphic to asr.js's segments, so the downstream alignCells needs no change.
 */

import { readFile } from 'node:fs/promises';

/** `00:01:02,500` / `00:01:02.500` / `1:02,5` → seconds */
export function parseTimecode(raw) {
  const s = String(raw).trim().replace(',', '.');
  const parts = s.split(':');
  if (parts.length === 3) {
    const [h, m, sec] = parts;
    return Number(h) * 3600 + Number(m) * 60 + Number(sec);
  }
  if (parts.length === 2) {
    const [m, sec] = parts;
    return Number(m) * 60 + Number(sec);
  }
  const n = Number(parts[0]);
  return Number.isFinite(n) ? n : NaN;
}

/** Strip markup common in subtitles: `<i>` `<font color=...>` `{\an8}` and `&nbsp;` */
export function stripMarkup(text) {
  return String(text)
    .replace(/<[^>]{1,80}>/g, '')
    .replace(/\{\\[^}]{1,40}\}/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * Parse SRT. Tolerates: BOM, CRLF, missing sequence numbers, timecodes using `.` instead of `,`, multi-line body text.
 * @returns {{from:number,to:number,text:string}[]}
 */
export function parseSrt(source) {
  const text = String(source).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const segments = [];
  // Chunk by blank lines — more forgiving than a line-by-line state machine for malformed files whose "last block has no trailing blank line"
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split('\n').filter((line) => line.trim() !== '');
    if (lines.length === 0) continue;
    const arrowAt = lines.findIndex((line) => line.includes('-->'));
    if (arrowAt === -1) continue;
    const [left, right] = lines[arrowAt].split('-->');
    const from = parseTimecode(left);
    // The right side may carry a coordinate suffix: `00:00:03,500 X1:100 X2:200 Y1:...`
    const to = parseTimecode(String(right).trim().split(/\s+/)[0]);
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    const body = stripMarkup(lines.slice(arrowAt + 1).join(' '));
    if (!body) continue;
    segments.push({ from, to: Math.max(to, from), text: body });
  }
  return segments;
}

const pick = (obj, keys) => {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
};

/**
 * Parse the JSON shapes. No fixed schema assumed — all three common layouts are recognized:
 *   array + {start,end,text} / {from,to,text} / {from,to,content}
 *   {body:[...]} (Bilibili)   {segments:[...]} (OpenAI verbose_json / whisper)
 */
export function parseJsonTranscript(payload) {
  let list = null;
  if (Array.isArray(payload)) {
    list = payload;
  } else if (payload && typeof payload === 'object') {
    for (const key of ['body', 'segments', 'subtitles', 'items', 'data']) {
      if (Array.isArray(payload[key])) { list = payload[key]; break; }
    }
  }
  if (!list) throw new Error('unrecognised transcript JSON: expected an array, or an object with body/segments/subtitles/items/data');

  const segments = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const start = Number(pick(item, ['start', 'from', 'startTime', 'start_time', 'st']));
    const end = Number(pick(item, ['end', 'to', 'endTime', 'end_time', 'et']));
    const raw = pick(item, ['text', 'content', 'line', 'transcript', 'caption']);
    if (!Number.isFinite(start) || !Number.isFinite(end) || raw === undefined) continue;
    const body = stripMarkup(raw);
    if (!body) continue;
    segments.push({ from: start, to: Math.max(end, start), text: body });
  }
  return segments;
}

/** Guess the format: inspect content first, then the extension. A failed JSON parse falls back to SRT so error messages stay specific. */
export function parseTranscript(source, filename = '') {
  const text = String(source).replace(/^\uFEFF/, '');
  const head = text.trimStart().slice(0, 1);
  const looksJson = head === '[' || head === '{';
  const ext = String(filename).toLowerCase().split('.').pop();

  if (looksJson || ext === 'json') {
    let payload;
    try {
      payload = JSON.parse(text);
    } catch (error) {
      throw new Error(`transcript JSON is not valid JSON: ${error.message}`);
    }
    return { segments: parseJsonTranscript(payload), format: 'json' };
  }
  const segments = parseSrt(text);
  if (segments.length === 0) {
    throw new Error('could not find any timed text: no "--> " blocks (SRT) and no JSON array');
  }
  return { segments, format: 'srt' };
}

/**
 * Read and parse a file. Timelines are unified into seconds **relative to the whole video**; window offsets are subtracted by pipeline.
 * @param {string} path
 * @returns {Promise<{segments:{from:number,to:number,text:string}[], format:string}>}
 */
export async function loadTranscriptFile(path) {
  const text = await readFile(path, 'utf8');
  const { segments, format } = parseTranscript(text, path);
  // Sort by start: hand-edited SRTs often come out of order, and alignCells assumes increasing times
  segments.sort((a, b) => a.from - b.from || a.to - b.to);
  return { segments, format };
}
