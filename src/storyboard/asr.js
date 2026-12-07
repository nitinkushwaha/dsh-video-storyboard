/**
 * asr.js — transcript layer. Three-level fallback (following dsh-video-lens's "additive" principle):
 *
 *   1. The video ships its own subtitle track → extract it directly (zero cost, most accurate)
 *   2. The user configured an OpenAI-compatible /audio/transcriptions endpoint → call it (default SenseVoiceSmall)
 *   3. Neither is available → return null; **never let the whole storyboard sheet fail**
 *
 * Note: ASR only interprets "what was said". It cannot handle pure music and may hallucinate
 * lyrics over musical passages, so transcribe skips obvious non-speech segments (as flagged by
 * silence detection).
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { DEFAULT_FFMPEG } from './probe.js';

const run = promisify(execFile);

/**
 * The desktop DSH process env is decided by the launcher: even after the user runs setx, the
 * host process still has no DSH_ASR_KEY (verified: `ops_bash` child processes inherit the host's
 * DSH_* variables but not these two). So offer one more path that does not depend on env —
 * reading $DSH_HOME/asr.json:
 *
 *   { "baseUrl": "http://127.0.0.1:8000/v1", "key": "local-key", "model": "...", "language": "zh" }
 *
 * Priority: environment variables > $DSH_HOME/asr.json > built-in defaults (SiliconFlow).
 */
function readConfigFile(env) {
  // Once DSH_HOME is set explicitly, **only trust it**: otherwise "pointing at an empty dir"
  // would be fully equivalent to "not set", and tests could never isolate the machine config
  // (verified: with an empty DSH_HOME set, ~/.dsh/asr.json was still read).
  const candidates = env.DSH_HOME
    ? [join(env.DSH_HOME, 'asr.json')]
    : [join(homedir(), '.dsh', 'asr.json')];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    // File exists but is broken: treat it as "no config" and do NOT fall through to the next
    // candidate, otherwise a broken config in $DSH_HOME would be silently replaced by the one
    // in ~/.dsh and nothing would look off while debugging.
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed && typeof parsed === 'object') return { ...parsed, path };
    } catch {
      return {};
    }
    return {};
  }
  return {};
}

/**
 * Resolve the ASR config. Priority: **environment variables > $DSH_HOME/asr.json > built-in defaults**.
 *
 * Why read a file: the desktop DSH process env is decided by the launcher; even after the user
 * runs setx, the host process still cannot read `DSH_ASR_KEY` (verified: `ops_bash` child
 * processes inherit DSH_* variables but not these two). A file path does not depend on env
 * propagation and is the more reliable layer.
 *
 * @returns {{baseUrl:string, model:string, keyEnv:string, language:string, fileKey?:string, source:'env'|'file'|'default', configPath?:string}}
 */
/**
 * Values in env may carry quotes. Real incident: on Windows, `setx DSH_ASR_BASE_URL "http://127.0.0.1:8000/v1"`
 * forwarded through some shells ends up stored in the registry as `"http://127.0.0.1:8000/v1"`
 * (**the quotes are part of the value**), so `fetch('"http://..."' + '/audio/transcriptions')`
 * dies with `ERR_INVALID_URL: Invalid URL`. The failure looks like "the config had no effect",
 * but the config did take effect — its value is just slightly broken. So strip matching
 * leading/trailing quotes and whitespace whenever env values are read.
 */
/** No ASR key needed when baseUrl points at the local machine */
export function isLoopback(baseUrl) {
  try {
    const h = new URL(String(baseUrl)).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '0.0.0.0';
  } catch {
    return false;
  }
}

export function cleanEnvValue(v) {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (t.length >= 2 && /^(["']).*\1$/.test(t)) return t.slice(1, -1).trim();
  return t;
}

/** Cloud (non-local) with no key — the only case that must always be skipped. This one line is `transcribe()`'s gate. */
export function needsCloudKey(baseUrl, key) {
  return !key && !isLoopback(baseUrl);
}

/** The key this call will actually use: undefined = fall back to env / asr.json; an explicit value (including null / '') is the caller's call. */
export function effectiveAsrKey(cfg = ASR_DEFAULTS, apiKey) {
  return apiKey === undefined
    ? cleanEnvValue(process.env[cfg.keyEnv]) || cfg.fileKey
    : apiKey;
}

/**
 * Whether this call would actually transcribe.
 *
 * The check cannot be just "is there a key": since 0.4.1, local services (127.0.0.1 / localhost /
 * [::1] / 0.0.0.0) by design **need no key**; testing only the key would misreport "local ASR is
 * running" as "not configured → will not transcribe". So reuse the exact predicate of
 * `transcribe()`'s gate, otherwise the report and the actual behavior would drift apart.
 */
export function canTranscribe(cfg = ASR_DEFAULTS, apiKey) {
  if (cfg.enabled === false) return false;
  return !needsCloudKey(cfg.baseUrl, effectiveAsrKey(cfg, apiKey));
}

export function resolveAsrConfig(env = process.env) {
  // **Memoize by file mtime**: asr.json is the kind of file you tweak mid-chat and expect to
  // take effect immediately. ASR_DEFAULTS used to be a snapshot taken at module load, so any
  // edit required restarting the whole host — verified: a user was bitten by this ("asr.json
  // changes only apply after a full restart", reported 2026-10-30).
  // Now: reuse the previous result while the file is untouched (skips a disk read per call)
  // and re-read as soon as it changes.
  const stamp = asrConfigStamp(env);
  if (asrMemo && stamp === asrMemoStamp) return asrMemo;
  const file = readConfigFile(env);
  const envBaseUrl = cleanEnvValue(env.DSH_ASR_BASE_URL);
  const envModel = cleanEnvValue(env.DSH_ASR_MODEL);
  const envLanguage = cleanEnvValue(env.DSH_ASR_LANG);
  const keyEnv = cleanEnvValue(env.DSH_ASR_KEY_ENV) || 'DSH_ASR_KEY';
  const fromEnv = Boolean(envBaseUrl || env[keyEnv]);
  const enabled = env.DSH_ASR_ENABLED === '0' ? false : (file.enabled !== false);
  const resolved = {
    enabled,
    baseUrl: envBaseUrl || file.baseUrl || 'https://api.siliconflow.cn/v1',
    model: envModel || file.model || 'FunAudioLLM/SenseVoiceSmall',
    keyEnv,
    language: envLanguage || file.language || 'zh',
    fileKey: typeof file.key === 'string' && file.key ? file.key : undefined,
    source: fromEnv ? 'env' : (file.baseUrl || file.key ? 'file' : 'default'),
    // Term correction map: wrong spelling → correct spelling
    terms: file.terms && typeof file.terms === 'object' ? file.terms : undefined,
    // Hotwords: a space-separated list of words used to bias seaco_paraformer decoding
    hotwords: typeof file.hotwords === 'string' && file.hotwords.trim() ? file.hotwords.trim() : '',
    // Lifecycle management: { start, stop?, idleMs?, waitMs? } — see asr-lifecycle.js
    manage: file.manage && typeof file.manage === 'object' ? file.manage : undefined,
    ...(file.path ? { configPath: file.path } : {}),
  };
  asrMemo = resolved;
  asrMemoStamp = stamp;
  return resolved;
}

let asrMemo = null;
let asrMemoStamp = '';

/** Config "fingerprint": file mtime/size + the key env vars. Re-read whenever it changes. */
function asrConfigStamp(env) {
  const paths = env.DSH_HOME
    ? [join(env.DSH_HOME, 'asr.json')]
    : [join(homedir(), '.dsh', 'asr.json')];
  const files = paths.map((p) => {
    try {
      const s = statSync(p);
      return `${p}:${s.mtimeMs}:${s.size}`;
    } catch {
      return `${p}:-`;
    }
  });
  const envBits = ['DSH_ASR_BASE_URL', 'DSH_ASR_MODEL', 'DSH_ASR_LANG', 'DSH_ASR_KEY_ENV', 'DSH_ASR_KEY', 'DSH_ASR_ENABLED']
    .map((k) => `${k}=${env[k] ?? ''}`);
  return [...files, ...envBits].join('|');
}

/**
 * Default config. **Deliberately a Proxy**: every property read re-resolves (memoized by mtime,
 * so it is cheap), which keeps `ASR_DEFAULTS.baseUrl` current right after asr.json changes —
 * no host restart needed.
 */
export const ASR_DEFAULTS = new Proxy({}, {
  get: (_t, k) => resolveAsrConfig()[k],
  has: (_t, k) => k in resolveAsrConfig(),
  ownKeys: () => Reflect.ownKeys(resolveAsrConfig()),
  getOwnPropertyDescriptor: (_t, k) => ({ configurable: true, enumerable: true, value: resolveAsrConfig()[k] }),
});

/**
 * Backend identity (cache key + the reuse criterion for per-video transcription).
 *
 * **Must include every input that can change the transcript text**: baseUrl / model / language /
 * chunk length / hotwords. issue #38: the old key used the raw `hotwords ?? ''` argument, while
 * what was actually applied when unset came from asr.json — so changing hotwords still hit the
 * old cache. Callers must now pass in **resolved values**.
 * `terms` is not part of the key: it is substituted after transcription and does not change ASR
 * output.
 */
export function asrBackendId({
  baseUrl, model, language, maxChunk, transcript = 'auto', hotwords = '',
} = {}) {
  return `asr2|${baseUrl}|${model}|${language ?? ''}|${maxChunk}|${transcript}|${hotwords ?? ''}`;
}

/** One line saying "where we send requests", to make error messages locatable (never contains the key) */
export function describeAsrTarget(cfg = ASR_DEFAULTS) {
  const where = cfg.source === 'file' && cfg.configPath ? `${cfg.source} (${cfg.configPath})` : cfg.source;
  return `${cfg.baseUrl} · model ${cfg.model} · config ${where}`;
}

/** Expand a Node fetch error into a readable cause ("fetch failed" alone says nothing) */
export function explainFetchError(error) {
  const parts = [String(error?.message ?? error)];
  const cause = error?.cause;
  if (cause) {
    const code = cause.code || cause.errno || '';
    const msg = cause.message || String(cause);
    if (msg && msg !== parts[0]) parts.push(`${code ? `${code}: ` : ''}${msg}`.trim());
  }
  return parts.join(' — ');
}

const SRT_RE = /(\d+)\s*\n(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*\n([\s\S]*?)(?=\n\s*\n|\s*$)/g;

/** Parse SRT text → [{from,to,text}] */
export function parseSrt(text) {
  const out = [];
  const src = String(text).replace(/\r\n/g, '\n').trim();
  for (const m of src.matchAll(SRT_RE)) {
    const toSec = (h, mi, s, ms) => (+h) * 3600 + (+mi) * 60 + (+s) + (+ms) / 1000;
    const from = toSec(m[2], m[3], m[4], m[5]);
    const to = toSec(m[6], m[7], m[8], m[9]);
    const body = m[10].split('\n').map((l) => l.trim()).filter(Boolean).join(' ');
    if (body) out.push({ from, to, text: body });
  }
  return out;
}

/** Extract the subtitle track from the container (used directly when present: more accurate than ASR and free) */
export async function extractSubtitleTrack({ input, ffmpegPath = DEFAULT_FFMPEG, timeoutMs = 60_000 } = {}) {
  try {
    const { stdout } = await run(ffmpegPath, [
      '-hide_banner', '-v', 'error', '-nostdin', '-i', input,
      '-map', '0:s:0', '-f', 'srt', '-',
    ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: timeoutMs });
    const segments = parseSrt(stdout);
    return segments.length > 0 ? segments : null;
  } catch {
    return null;                                  // no subtitle track is the normal case, not an error
  }
}

/**
 * Call an OpenAI-compatible transcription endpoint.
 * @returns {Promise<{segments:Array<{from:number,to:number,text:string}>, model:string, language?:string}|null>}
 */
export async function transcribe({
  input, ffmpegPath = DEFAULT_FFMPEG, start = 0, end,
  baseUrl = ASR_DEFAULTS.baseUrl, model = ASR_DEFAULTS.model,
  hotwords = resolveAsrConfig().hotwords,
  apiKey,
  language = ASR_DEFAULTS.language,
  timeoutMs = 180_000,
} = {}) {
  // undefined = fall back to env/file; explicit null or '' = deliberately no key
  // (tests and "disable ASR" both go through this)
  const key = effectiveAsrKey(ASR_DEFAULTS, apiKey);
  // **Local services must not be forced to have a key**: self-run FunASR / whisper.cpp /
  // faster-whisper servers usually skip Authorization checks; making users invent a fake key
  // would tie "does it work" to whether the docs spell it out. Only cloud endpoints need a key
  // (without one you always get 401).
  if (needsCloudKey(baseUrl, key)) return null;    // cloud without a configured key: skip silently

  // Extract 16k mono WAV (16 kHz is the universal ASR sample rate, and size stays manageable)
  const args = [ffmpegPath, '-hide_banner', '-v', 'error', '-nostdin'];
  if (start > 0) args.push('-ss', String(start));
  if (end !== undefined) args.push('-t', String(Math.max(0.1, end - start)));
  args.push('-i', input, '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav', '-');
  const { stdout } = await run(args[0], args.slice(1), {
    encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs,
  });
  if (stdout.length < 1024) return null;

  const form = new FormData();
  form.append('file', new Blob([stdout], { type: 'audio/wav' }), 'audio.wav');
  form.append('model', model);
  form.append('response_format', 'verbose_json');
  // Hotwords: counter homophone slips (verified: misheard near-homophones in Chinese speech).
  // Servers that do not know this field ignore it without erroring.
  if (hotwords) form.append('hotword', hotwords);
  if (language) form.append('language', language);

  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/audio/transcriptions`, {
    method: 'POST',
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`ASR ${res.status}: ${body.slice(0, 200)}`);
  }
  const json = await res.json();
  const actualModel = typeof json.model === 'string' && json.model ? json.model : model;
  const raw = Array.isArray(json.segments) ? json.segments : [];
  const segments = raw.map((s) => ({
    from: +(Number(s.start) + start).toFixed(3),
    to: +(Number(s.end) + start).toFixed(3),
    text: String(s.text ?? '').trim(),
  })).filter((s) => s.text);

  if (segments.length === 0 && json.text) {
    // No segment info: degrade to a single whole-span line, at least landing in the right cell
    return {
      segments: [{ from: start, to: end ?? start + 1, text: String(json.text).trim() }],
      model: actualModel, language: json.language ?? language,
    };
  }
  return { segments, model: actualModel, language: json.language ?? language };
}

/**
 * Attach transcript lines to each cell by time overlap.
 * When one line spans two cells, both keep it (prefer duplication over leaving a cell "speechless").
 */
/** `10:09.4` — inline timestamp form, half the characters of `00:10:09.40` */
export function shortStamp(seconds) {
  const t = Math.max(0, Number(seconds) || 0);
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}

/** A silence at least this long between two lines means the cell holds a "break point" worth marking */
export const CELL_BREAK_GAP = 1.0;

/**
 * Attach transcript lines to cells.
 *
 * **No longer a plain join.** A cell often spans two or three lines, and `join(' ')` erases each
 * line's own start point — the model then anchors the whole block at `cell.from`, shifting it
 * tens of seconds early (verified: a 30s misalignment).
 *
 * Compromise: insert inline timestamps only where there is a **real break point** (gap between
 * neighboring lines ≥ CELL_BREAK_GAP), not on every line — stamping every line would eat a
 * quarter of the 120-char transcript budget for `[10:09.4]`. Also keep `lines` (each with its
 * own from/to) for the rendering layer, so a future "multi-line cell" needs no change here.
 */
export function alignCells(cells, segments) {
  return cells.map((cell) => {
    const hits = segments.filter((s) => s.to > cell.from && s.from < cell.to);
    const parts = [];
    for (let i = 0; i < hits.length; i++) {
      if (i > 0 && hits[i].from - hits[i - 1].to >= CELL_BREAK_GAP) {
        parts.push(`[${shortStamp(hits[i].from)}]`);
      }
      parts.push(hits[i].text);
    }
    const text = parts.join(' ').trim();
    const dur = Math.max(0.1, cell.to - cell.from);
    return {
      text,
      chars: text.length,
      charsPerSec: +(text.length / dur).toFixed(2),
      segments: hits.length,
      // Per-line timeline: the info was always there; join used to throw it away
      lines: hits.map((s) => ({
        from: +Number(s.from).toFixed(2),
        to: +Number(s.to).toFixed(2),
        text: s.text,
      })),
      // true when the cell contains a break point — rendering can flag "this cell spans two topics"
      broken: hits.length > 1 && hits.some((s, i) => i > 0 && s.from - hits[i - 1].to >= CELL_BREAK_GAP),
    };
  });
}

/**
 * Split [start, end] into request windows of at most maxChunk seconds, **preferring cut points
 * in the middle of silences**.
 *
 * Why chunk client-side too: verified on SEACO-Paraformer that a single 299s request compresses
 * timecodes ~13s early (≈4.5%, as if pauses were swallowed). The behavior is independent of the
 * server implementation — any unknown backend may do it, so the cap must live on the **caller side**.
 *
 * Why cut in silence instead of a fixed 45s: a hard cut can split words in half (verified:
 * 2 extra fragments), while cutting in silence neither drops characters nor splits a line
 * across requests.
 */
export function chunkWindows({ start, end, silences = [], maxChunk = 45, minChunk = 8 }) {
  const from0 = Number(start) || 0;
  const to0 = Number(end);
  if (!(to0 > from0)) throw new RangeError('end must be greater than start');
  const total = to0 - from0;
  if (total <= maxChunk) return [{ from: from0, to: to0 }];

  // Candidate cut points: silence midpoints; fall back to the fixed step when there is no silence
  const mids = silences
    .map((s) => (Math.max(from0, s.from) + Math.min(to0, s.to)) / 2)
    .filter((m) => m > from0 && m < to0)
    .sort((a, b) => a - b);

  const windows = [];
  let cursor = from0;
  while (to0 - cursor > maxChunk) {
    const ideal = cursor + maxChunk;
    const lower = cursor + Math.max(minChunk, maxChunk * 0.5);
    const candidate = mids
      .filter((m) => m > lower && m <= ideal)
      .at(-1);
    const cut = candidate ?? ideal;
    windows.push({ from: cursor, to: cut });
    cursor = cut;
  }
  windows.push({ from: cursor, to: to0 });
  return windows;
}

/** Merge adjacent segments: a word recognized once per overlapping request is kept only once */
export function mergeSegments(segments, { gap = 0.5 } = {}) {
  const sorted = [...segments].sort((a, b) => a.from - b.from || a.to - b.to);
  const out = [];
  for (const seg of sorted) {
    const last = out.at(-1);
    // Cross-chunk duplicate: the same line appears at the end of one chunk and the start of
    // the next → merge into a single segment
    if (last && last.text === seg.text && seg.from <= last.to + gap) {
      last.to = Math.max(last.to, seg.to);
      continue;
    }
    out.push({ ...seg });
  }
  return out;
}

/**
 * Long-audio transcription: slice into ≤maxChunk-second windows, call each one, add the chunk
 * offsets back. Chunks are aligned on silences, so no overlap is needed (overlapping would
 * require deduplication and is more error-prone).
 */
export async function transcribeLong(options = {}) {
  const { start = 0, end, silences = [], maxChunk = 45, ...rest } = options;
  if (!(end > start)) throw new RangeError('end must be greater than start');
  const windows = chunkWindows({ start, end, silences, maxChunk });
  // Single window: pass through transcribe's null/empty as-is — the `empty` flag is unified below
  if (windows.length === 1) {
    const only = await transcribe({ ...rest, start, end });
    return only ? { ...only, empty: only.segments.length === 0 } : null;
  }

  const all = [];
  let model = null;
  let language = null;
  let ran = 0;                                    // chunks that actually ran (0 when the cloud key is unset)
  for (const win of windows) {
    const part = await transcribe({ ...rest, start: win.from, end: win.to });
    if (!part) continue;
    ran += 1;
    model = part.model ?? model;
    language = part.language ?? language;
    all.push(...part.segments);
  }
  // No chunk ran at all → two distinct cases, never conflated:
  //  - cloud without a configured key: ASR never happened → null, the caller takes its "did not
  //    run" branch;
  //  - key configured (or a local service) but nothing was heard: that is **genuinely** "ran but
  //    empty" → report via `empty`; the caller writes asr-empty. The two must never be swapped
  //    (that is exactly what pre-0.4.2 did).
  // The check uses the **address actually about to be used**: callers may pass an explicit
  // baseUrl (the path local services take).
  const target = { ...ASR_DEFAULTS, baseUrl: rest.baseUrl ?? ASR_DEFAULTS.baseUrl };
  if (ran === 0 && !canTranscribe(target, rest.apiKey)) return null;
  const merged = mergeSegments(all);
  return { segments: merged, model, language, chunks: windows.length, empty: merged.length === 0 };
}

/**
 * Filter out "suspected music-hallucination" segments.
 *
 * Background (real case): a concept PV had one real line, but ASR hallucinated a fake
 * `45.35–74.33` segment (29s, 9 characters) over pure music. `alignCells` attaches by time
 * overlap, so that one segment hit 5 cells and copied the same junk five times — worse than
 * dropping it outright.
 *
 * Two criteria:
 *  - **long span + very low chars/sec**: normal speech runs 2–6 chars/sec (verified across three
 *    samples: 5.60 / 2.07 / 0.32); anything over 8s yet under 0.8 chars/sec is almost certainly
 *    music/noise "translated" into characters;
 *  - **no meaningful characters**: segments with only punctuation or whitespace are dropped.
 *
 * Dropped segments are not attached to cells but are reported in the manifest — filtering must
 * never become silent data loss.
 */
export function filterSuspectSegments(segments, { minDur = 8, minCharsPerSec = 0.8 } = {}) {
  const kept = [];
  const dropped = [];
  for (const seg of segments ?? []) {
    const dur = Math.max(0.1, seg.to - seg.from);
    const text = String(seg.text ?? '').trim();
    const meaningful = text.replace(/[\s\p{P}\p{S}]/gu, '').length;
    if (meaningful === 0) {
      dropped.push({ ...seg, reason: 'punctuation-only', charsPerSec: 0 });
      continue;
    }
    const cps = meaningful / dur;
    if (dur > minDur && cps < minCharsPerSec) {
      dropped.push({ ...seg, reason: 'music-like', charsPerSec: +cps.toFixed(2) });
      continue;
    }
    kept.push(seg);
  }
  return { kept, dropped };
}

/**
 * Term correction map.
 *
 * Verified in practice: ASR always mangles domain terms (a lens aberration, a lens brand name,
 * a place name, "stop down the aperture" — all heard as near-homophones). Rather than let the
 * model guess, take a user dictionary and do **deterministic substitution**, reporting how many
 * replacements were made (never silently rewriting the original text).
 *
 * Longer terms match first, so a term is not pre-empted by its own shorter prefix.
 *
 * @param {Array<{text:string}>} segments
 * @param {Record<string,string>} terms wrong spelling → correct spelling
 * @returns {{segments:Array, replaced:number, touched:number}}
 */
export function applyTermMap(segments, terms) {
  const entries = Object.entries(terms ?? {})
    .filter(([from, to]) => typeof from === 'string' && from && typeof to === 'string');
  if (entries.length === 0) return { segments: segments ?? [], replaced: 0, touched: 0 };

  // One scan, single-pass substitution: an alternation regex ordered longest-first, so newly
  // substituted text is not hit a second time by a shorter term (bitten once: after a long
  // term was rewritten, its own shorter prefix replaced part of the new text again)
  const map = new Map(entries);
  const pattern = entries
    .map(([from]) => from)
    .sort((a, b) => b.length - a.length)
    .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const re = new RegExp(pattern, 'g');

  let replaced = 0;
  let touched = 0;
  const out = (segments ?? []).map((seg) => {
    const text = String(seg.text ?? '');
    let hit = false;
    const next = text.replace(re, (m) => {
      replaced += 1;
      hit = true;
      return map.get(m) ?? m;
    });
    if (!hit) return seg;
    touched += 1;
    return { ...seg, text: next };
  });
  return { segments: out, replaced, touched };
}

/** Speech density curve: characters per second sampled into bins (the third density signal for planCellRanges) */
export function speechCurve(segments, { duration, bin = 0.1 }) {
  const bins = Math.max(1, Math.ceil(duration / bin));
  const out = new Float64Array(bins);
  if (!segments?.length) return { bins, curve: out, mean: 0 };
  for (const s of segments) {
    const a = Math.max(0, Math.floor(s.from / bin));
    const b = Math.min(bins, Math.ceil(s.to / bin));
    const len = Math.max(1, b - a);
    const per = s.text.length / len;
    for (let i = a; i < b; i++) out[i] += per;
  }
  const mean = out.reduce((x, y) => x + y, 0) / bins;
  return { bins, curve: out, mean };
}
