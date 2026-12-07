/**
 * ocr.js — correct the speech transcript against burned-in subtitles in the frames.
 *
 * Why: ASR mishears proper nouns (measured: 「像差」→「相差」, 「也要忘记吗」→「他也忘记」),
 * while the subtitles burned into the frames are **definite text**. When the two disagree, trust the frame.
 *
 * Why not "let the model look at the image itself": a model cell is 331×184, and measured, that tier drops characters
 * from the same subtitle line ("也要忘记吗" → "也要记"); besides, it sees only 9–20 frames and cannot cover the whole film. OCR runs at full resolution.
 *
 * Why Python: the ready-made Chinese OCR implementation (rapidocr) lives on the Python side. One subprocess exchanging JSON
 * beats rebuilding that stack in Node. **If it isn't installed, skip** — no error raised, image output unaffected.
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { findPython } from './python.js';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * The bridge script sits at **`src/ocr_bridge.py`** while this file is under `src/storyboard/` — one level less of upward traversal,
 * or every call would ENOENT (issue #39: not a single success since installation).
 *
 * This path is the package's **only** reference to the bridge, which is why a test below asserts it exists.
 */
export const OCR_BRIDGE = join(HERE, '..', 'ocr_bridge.py');

/** How many lines may be corrected per run — each costs one ffmpeg decode plus one OCR pass; past a point it stops paying off */
export const OCR_MAX_ITEMS = 16;

/**
 * 从 `~/.dsh/video.json` 读 OCR 配置。
 *
 * 为什么读文件而不是只认环境变量：桌面版 DSH 的进程环境由启动器决定，
 * `setx` 设的变量宿主读不到（同 asr.json / tts.json 的理由）。
 *
 * ```json
 * // ~/.dsh/video.json
 * { "ocr": { "python": "D:/ocr-local/.venv/Scripts/python.exe" } }
 * ```
 *
 * 插件**不带** OCR 引擎：模型有 250MB+，还绑一个 Python 环境，塞进 npm 包只会让人多下一坨
 * 用不上的东西。这里只负责"找到你自己装的那份"，跟 ffmpeg / yt-dlp 一个待遇。
 */
function videoConfig(env = process.env) {
  const home = env.DSH_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
  try {
    const cfg = JSON.parse(readFileSync(join(home, 'video.json'), 'utf8'));
    return { ocr: cfg?.ocr, python: cfg?.ocr?.python ?? cfg?.python };
  } catch {
    return {}; // no config file is normal; continue down the candidate chain below
  }
}

/**
 * Find a python able to import the OCR engine.
 *
 * Both module names are tried: `rapidocr` (3.x, Python 3.8+, the current PyPI mainline) and
 * `rapidocr_onnxruntime` (1.x, **only up to Python 3.12**, it won't install on 3.13).
 * The order must not flip — the new package installs fine in an old environment, but the old one won't install in a new one.
 *
 * An early version hardcoded the dev machine's `.venv` path here — it shipped with the package and never resolved on anyone else's machine,
 * so "OCR correction" was silently skipped for everyone. Now everything goes through python.js's candidate chain + an actual import check.
 */
/** The module name already confirmed to import. Lock it in so each round doesn't re-probe the nonexistent one first. */
let resolvedModule = null;

export async function ocrPython({ config, env = process.env } = {}) {
  const cfg = config ?? videoConfig(env);
  if (resolvedModule) return findPython(resolvedModule, { config: cfg, env });
  const fresh = await findPython('rapidocr', { config: cfg, env });
  if (fresh) {
    resolvedModule = 'rapidocr';
    return fresh;
  }
  const legacy = await findPython('rapidocr_onnxruntime', { config: cfg, env });
  if (legacy) resolvedModule = 'rapidocr_onnxruntime';
  return legacy;
}

/**
 * Run the bridge script once. **A failure must state its cause**; a blanket null return is not allowed.
 *
 * Lesson from issue #39: the old `if (err) return resolve(null)` crushed three completely different failures — "script missing / timeout / Python crash" —
 * into one `null`, which the caller then reported as `detect-failed` —
 * so "Python never opened that file at all" looked like "subtitle-band detection failed", hidden for an entire release.
 *
 * @returns {Promise<{ok:true, data:object} | {ok:false, kind:string, message:string}>}
 */
function runBridge({ python, mode, images, timeoutMs = 120_000 }) {
  const bridge = OCR_BRIDGE;
  if (!existsSync(bridge)) {
    return Promise.resolve({
      ok: false,
      kind: 'bridge-missing',
      message: `ocr_bridge.py not found at ${bridge}`,
    });
  }
  return new Promise((resolve) => {
    execFile(python, [bridge, mode, ...images], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    },
      (err, stdout, stderr) => {
        if (err) {
          const kind = err.killed || err.signal || err.code === 'ETIMEDOUT'
            ? 'bridge-timeout'
            : err.code === 'ENOENT'
              ? 'interpreter-missing'
              : 'bridge-crashed';
          const message = `${err.message ?? err}${stderr ? ` | ${String(stderr).trim().slice(0, 300)}` : ''}`;
          if (process.env.DSH_OCR_DEBUG) console.error('[ocr-bridge]', mode, kind, message);
          return resolve({ ok: false, kind, message });
        }
        let parsed;
        try {
          parsed = JSON.parse(String(stdout ?? '').trim() || '{}');
        } catch {
          if (process.env.DSH_OCR_DEBUG) {
            console.error('[ocr-bridge]', mode, 'bridge-bad-json', String(stdout ?? '').slice(0, 300));
          }
          return resolve({
            ok: false,
            kind: 'bridge-bad-json',
            message: `not JSON: ${String(stdout ?? '').trim().slice(0, 200)}`,
          });
        }
        if (!parsed?.ok) {
          // Errors reported by the Python side itself (rapidocr missing, bad args): pass through verbatim, don't mint a new error code
          return resolve({
            ok: false,
            kind: 'bridge-error',
            message: String(parsed?.error ?? 'bridge returned ok:false').slice(0, 300),
          });
        }
        return resolve({ ok: true, data: parsed });
      });
  });
}

/**
 * Detect the subtitle band (a normalized y range) from 2–3 full frames. Detection is the costliest step, run only once.
 * @returns {Promise<{ok:true, band:number[], detected:boolean, boxes:object[]} |
 *                   {ok:false, kind:string, message:string}>}
 */
export async function detectSubtitleBand({ python, frames }) {
  if (!python) return { ok: false, kind: 'no-python', message: 'no python with rapidocr' };
  if (!frames?.length) return { ok: false, kind: 'no-frames', message: 'no probe frames' };
  const res = await runBridge({ python, mode: 'detect', images: frames.slice(0, 3) });
  if (!res.ok) return res;
  if (!res.data?.band) {
    return { ok: false, kind: 'no-band', message: 'detect returned no band' };
  }
  return {
    ok: true,
    band: res.data.band,
    detected: Boolean(res.data.detected),
    boxes: res.data.boxes ?? [],
  };
}

/**
 * With the band already known, recognition only (about 12x faster than full-frame detection)
 * @returns {Promise<{ok:true, items:object[]} | {ok:false, kind:string, message:string}>}
 */
export async function readBand({ python, images }) {
  if (!python) return { ok: false, kind: 'no-python', message: 'no python with rapidocr' };
  if (!images?.length) return { ok: false, kind: 'no-images', message: 'no band images' };
  const res = await runBridge({ python, mode: 'read', images });
  if (!res.ok) return res;
  const items = res.data?.items;
  if (!items) return { ok: false, kind: 'no-items', message: 'read returned no items' };
  return { ok: true, items };
}

/**
 * **One call does detect + read**: probe frames fix the band, then images are cropped to that band and recognized.
 *
 * Why this deserves its own route: starting Python once reloads all three onnx models (≈1.5 s),
 * and the old chain was two calls (one detect, one read). Merged, the whole OCR path drops from ~5.0 s to ~3.4 s,
 * and cropping moves into Python too (the Node side starts N fewer ffmpeg runs).
 *
 * @param {{python:string, probes:string[], targets:string[]}} o
 * @returns {Promise<{ok:true, detected:boolean, band:number[], items:object[]} | {ok:false, kind:string, message:string}>}
 */
export async function detectAndRead({ python, probes, targets = [] }) {
  if (!python) return { ok: false, kind: 'no-python', message: 'no python with rapidocr' };
  if (!probes?.length) return { ok: false, kind: 'no-frames', message: 'no probe frames' };
  const res = await runBridge({ python, mode: 'subs', images: [String(probes.length), ...probes, ...targets] });
  if (!res.ok) return res;
  if (!res.data?.band) return { ok: false, kind: 'no-band', message: 'detect returned no band' };
  return {
    ok: true,
    detected: Boolean(res.data.detected),
    band: res.data.band,
    boxes: res.data.boxes ?? [],
    items: res.data.items ?? [],
  };
}

/**
 * Text similarity: a coarse judgment via "common subsequence length / longer side's length".
 * Not the raw edit distance — two 20-character lines differing by 2 and two 8-character lines differing by 2 mean completely different things.
 */
export function similarity(a, b) {
  const s1 = String(a ?? '').replace(/[\s，。、！？；：""''（）()]/g, '');
  const s2 = String(b ?? '').replace(/[\s，。、！？；""''（）()]/g, '');
  if (!s1 && !s2) return 1;
  if (!s1 || !s2) return 0;
  const m = s1.length;
  const n = s2.length;
  let prev = new Array(n + 1).fill(0);
  for (let i = 1; i <= m; i += 1) {
    const cur = new Array(n + 1).fill(0);
    for (let j = 1; j <= n; j += 1) {
      cur[j] = s1[i - 1] === s2[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    prev = cur;
  }
  return prev[n] / Math.max(m, n);
}

/**
 * Decide "whether to replace the ASR text with the OCR text".
 *
 * The rules are deliberately conservative: replace only when **all three conditions hold**, otherwise keep ASR and record a "doubtful" note.
 *   1. OCR confidence ≥ 0.65 (low-confidence OCR is less trustworthy than ASR; the code uses 0.65, an older comment said 0.75)
 *   2. Length difference between the two sides ≤ 30% (a big gap means a different subtitle was caught)
 *   3. Similarity between 0.2 and 0.9
 *      — <0.2: entirely two different lines, the frame may be off; >0.9: they already agree, no need to touch
 */
export function shouldReplace({ asr, ocr, conf }) {
  const clean = (x) => String(x ?? '').replace(/[\s，。、！？；：""''（）()…—]/g, '');
  const A = clean(asr);
  const B = clean(ocr);
  if (B.length < 2) return { replace: false, reason: 'empty-ocr' };
  if (!(conf >= 0.65)) return { replace: false, reason: 'low-conf' };
  if (A.length === 0) return { replace: true, reason: 'asr-empty', text: String(ocr).trim() };

  // One band often still shows both the current and previous line (the old one hasn't faded yet), so first split OCR into clauses,
  // then pick "the piece that best matches this ASR clause" — comparing lengths against the whole band would always read as "length gap too big".
  const pieces = String(ocr).split(/[，。、！？；,;!?\n]/).map((x) => clean(x)).filter((x) => x.length >= 2);
  const candidates = pieces.length > 0 ? pieces : [B];

  // ASR chunks by pauses and often holds several clauses (60–100 chars); a hard subtitle shows one line at a time (10–20 chars).
  // Matching the whole ASR segment against one OCR line dilutes cover by ASR length and trips the length test too.
  // So find the best-matching pair at **clause level**, then replace only the clause that was hit.
  const clauses = splitClauses(asr);
  const units = clauses.length > 0
    ? clauses
    : [{ start: 0, end: String(asr ?? '').length, text: String(asr ?? '') }];
  let best = null;
  for (const clause of units) {
    const clauseClean = clean(clause.text);
    if (clauseClean.length === 0) continue;
    for (const piece of candidates) {
      const cover = lcsLength(clauseClean, piece) / clauseClean.length;
      const gap = Math.abs(clauseClean.length - piece.length) / Math.max(clauseClean.length, piece.length);
      if (!best || cover > best.cover + 1e-9
        || (Math.abs(cover - best.cover) <= 1e-9 && gap < best.gap - 1e-9)) {
        best = { cover, gap, clause, clauseClean, piece };
      }
    }
  }
  if (!best) return { replace: false, reason: 'unrelated', cover: 0 };
  const { cover } = best;

  // Order matters: first ask "is it the same line", then ask "do the lengths look alike".
  // Otherwise completely unrelated text with cover=0.08 gets reported as length-gap first, misreading "frame not matched" as "just a length gap".
  // True agreement means ASR is a subsequence of OCR and OCR isn't longer (usually only punctuation differs);
  // if OCR is longer, ASR may have dropped characters (e.g. “错字”→“错别字”) — cannot judge agree directly.
  if (cover > 0.98 && best.piece.length <= best.clauseClean.length) {
    return { replace: false, reason: 'agree' };
  }
  // **Identical length, off by exactly one character** → don't replace.
  // This tier can't tell an "ASR homophone error" from an "OCR lookalike-character error", and the two costs are asymmetric:
  // keeping it at most leaves ASR's known wrong character, while replacing might corrupt a correct one by hand.
  // Real incident: OCR read "这是一句…" as "这是一旬…" (13 chars vs 13, cover 0.92) and the old logic swapped anyway,
  // so a perfectly correct line was "corrected" into a wrong one.
  // Only exact-length counts: the case where ASR dropped a character (10 chars vs 11, cover 1.0) still gets replaced.
  if (cover >= 0.88 && best.piece.length === best.clauseClean.length) {
    return { replace: false, reason: 'agree-near', cover: +cover.toFixed(2) };
  }
  // With several clauses only one gets replaced, so the hit threshold is stricter than for a single clause — lowers the risk of "grabbed the wrong frame yet still changed one line".
  const minCover = units.length > 1 ? 0.7 : 0.6;
  if (cover < minCover) return { replace: false, reason: 'unrelated', cover: +cover.toFixed(2) };
  if (best.gap > 0.5) return { replace: false, reason: 'length-gap', cover: +cover.toFixed(2) };

  // If the extra characters clearly exceed this clause, the band also caught the neighboring line — trim both ends to the matched interval
  const match = lcsMatch(best.clauseClean, best.piece);
  // Trim to the match interval, widening one character on each side: ASR often drops sentence-final particles (吗/了/啊),
  // but any wider and the neighboring line's first character would sneak in.
  const replacement = best.piece.length - best.clauseClean.length > 2
    ? best.piece.slice(Math.max(0, match.lo - 1), Math.min(best.piece.length, match.hi + 2))
    : best.piece;

  // Single clause keeps the old behavior (text carries only the OCR text); multi-clause replaces just the hit, leaving the rest of ASR untouched.
  if (units.length <= 1) {
    return { replace: true, reason: 'ocr-covers-asr', cover: +cover.toFixed(2), text: replacement };
  }
  const original = String(asr ?? '');
  const text = original.slice(0, best.clause.start) + replacement + original.slice(best.clause.end);
  if (text === original) return { replace: false, reason: 'agree' };
  return { replace: true, reason: 'ocr-covers-asr', cover: +cover.toFixed(2), text };
}

/** Split ASR text into clauses by punctuation, keeping each one's position in the original (replacement must not disturb other sentences). */
function splitClauses(text) {
  const source = String(text ?? '');
  const out = [];
  const re = /[^，。、！？；：,;!?\n]+/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    const raw = m[0];
    if (raw.trim()) out.push({ text: raw, start: m.index, end: m.index + raw.length });
  }
  return out;
}

/** Longest common subsequence length (by character) */
function lcsLength(a, b) {
  return lcsMatch(a, b).length;
}

/**
 * Longest common subsequence + the interval of b it covers.
 * The interval trims away "the previous/next line caught along with it": a band often holds two subtitles at once.
 */
function lcsMatch(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  let i = m; let j = n; let lo = Infinity; let hi = -1;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      lo = Math.min(lo, j - 1);
      hi = Math.max(hi, j - 1);
      i -= 1; j -= 1;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) i -= 1;
    else j -= 1;
  }
  return { length: dp[m][n], lo: hi >= 0 ? lo : 0, hi: hi >= 0 ? hi : n - 1 };
}
