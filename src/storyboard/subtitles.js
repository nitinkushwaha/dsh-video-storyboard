/**
 * subtitles.js — fetch the site's subtitle track directly (Bilibili CC); no guessing, no local transcription.
 *
 * Why it exists: Bilibili keeps subtitles as a **separate track** that the downloaded mp4 usually does not contain,
 * so `extractSubtitleTrack` (which reads container-embedded streams) always returns null for it, needlessly falling back to ASR.
 * The subtitle track is accurate author-written text, far better than ASR: no CPU burn, no mishearing, plus accurate timecodes.
 *
 * Gotcha: Bilibili subtitles **require login**. When not logged in, yt-dlp returns only danmaku and warns explicitly:
 * "Subtitles are only available when logged in". So this module separates "no subtitles" from
 * "subtitles exist but need login" — the former just switches to ASR, the latter must ask the user for cookies.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { discoverYtdlp } from './ytdlp.js';
import { assertFetchableUrlResolved } from './url.js';
import { configuredPort, writeBrowserCookiesFile } from './browser-time.js';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { parseSrt } from './asr.js';

/** Prefer Chinese subtitles, then English; these are the ids Bilibili commonly uses */
const LANGS = ['zh-Hans', 'zh-CN', 'zh', 'ai-zh', 'en', 'en-US'];

const run = (bin, args, opts) => new Promise((resolve) => {
  execFile(bin, args, opts, (err, stdout, stderr) => resolve({
    ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), err,
  }));
});

/** When cookies aren't passed explicitly, read them from ~/.dsh/video.json (same file as the port config) */
function configuredCookies(env = process.env) {
  const home = env.DSH_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
  try {
    const cfg = JSON.parse(readFileSync(join(home, 'video.json'), 'utf8'));
    if (typeof cfg?.cookies === 'string' && existsSync(cfg.cookies)) return cfg.cookies;
  } catch { /* not configured, move on */ }
  return null;
}

/** One attempt per video: **only success and "genuinely no subtitles" are remembered**; environment failures retry (see `memoizable`) */
const memo = new Map();

/**
 * @param {object} o
 * @param {string} o.url
 * @param {string|null} [o.cookies]
 * @param {number} [o.timeoutMs]
 * @param {string[]} [o.langs]
 * @param {boolean} [o.refresh] **Bypass the memo and fetch again** (issue #99 follow-up: bad subtitles are tied to that specific
 *   `auth_key` URL, and `player/v2` issues a new one each time — the retry must actually re-run yt-dlp,
 *   otherwise we'd get back the same wrong cached copy)
 * @returns {Promise<{ok:true, segments:Array, lang:string, file:string}
 *   | {ok:false, reason:'no-ytdlp'|'needs-login'|'no-subs'|'failed', detail?:string}>}
 */
export async function fetchRemoteSubtitles({
  url, cookies = null, timeoutMs = 90_000, langs = LANGS, refresh = false,
} = {}) {
  if (!url) return { ok: false, reason: 'failed', detail: 'no url' };

  /**
   * **Guard before any request is made** (AploSec 2026-12-03 report).
   *
   * `fetchRemoteSubtitles` is an exported function and its caller isn't necessarily `resolveInput` —
   * it used to hand the URL straight to yt-dlp, so links like `http://127.0.0.1:PORT/` turned into a
   * **blind SSRF** here even though `assertFetchableUrl` clearly rejects them. The guard must sit at **every**
   * place that actually spawns, not only in the orchestration layer.
   */
  try {
    await assertFetchableUrlResolved(url);
  } catch (err) {
    return { ok: false, reason: 'refused', detail: String(err?.message ?? err).slice(0, 300) };
  }

  const jar = cookies ?? configuredCookies();
  const key = `${url}|${jar ? 'ck' : 'anon'}`;
  if (!refresh && memo.has(key)) return memo.get(key);

  let result = await fetchOnce({ url, cookies: jar, timeoutMs, langs });

  // **Self-healing**: when the cookie file is stale / missing entirely, read one straight from the port-connected browser.
  // The user only needs to log in once in the browser — no extension hunt, no file export.
  if (!result.ok && result.reason === 'needs-login') {
    const port = configuredPort();
    if (port) {
      const fromBrowser = await writeBrowserCookiesFile({ port });
      if (fromBrowser) {
        const retry = await fetchOnce({ url, cookies: fromBrowser, timeoutMs, langs });
        if (retry.ok) result = { ...retry, cookiesFrom: 'browser' };
        else result = { ...retry, cookiesFrom: 'browser' };
      }
    }
  }

  /**
   * What's cached is "**the verdict for this URL**", not "this machine's current state".
   *
   * - success enters the cache: saves the next 5-second yt-dlp run;
   * - `no-subs` enters: this really is "this video has no site subtitles" and won't change through user action;
   * - `needs-login` does **not** enter: the user may log in a second later (original behavior);
   * - `no-ytdlp` / `failed` also do **not** enter (issue #86): the former is a missing tool, the latter
   *   transient environment trouble like "ran but failed to write a temp file" — once the user fixes it, the same URL
   *   in the same process would never retry again, and it would look like "fixing it changed nothing".
   */
  if (memoizable(result)) memo.set(key, result);
  return result;
}

/**
 * Whether this verdict is worth memorizing (pure function, unit-tested directly).
 *
 * The criterion: "**can the verdict change once the user fixes their environment**" — anything that can change is never cached.
 */
export function memoizable(result) {
  return Boolean(result?.ok) || result?.reason === 'no-subs';
}

async function fetchOnce({ url, cookies, timeoutMs, langs }) {
  let tool;
  try {
    tool = await discoverYtdlp({});
  } catch {
    return { ok: false, reason: 'no-ytdlp' };
  }

  const dir = await mkdtemp(join(tmpdir(), 'dsh-subs-'));
  try {
    const args = [
      '--skip-download', '--write-subs', '--write-auto-subs',
      '--sub-format', 'srt', '--sub-langs', langs.join(','),
      '--convert-subs', 'srt', '--ignore-errors',
      '-o', join(dir, '%(id)s.%(ext)s'),
      ...(cookies && existsSync(cookies) ? ['--cookies', cookies] : []),
      url,
    ];
    const { stdout, stderr } = await run(tool.bin, [...(tool.prefix ?? []), ...args],
      { timeout: timeoutMs, maxBuffer: 8 << 20 });

    const combined = `${stdout}\n${stderr}`;
    // Subtitles exist but need login: the case most easily misread as "no subtitles"
    if (/subtitles are only available when logged in/i.test(combined)) {
      return { ok: false, reason: 'needs-login' };
    }

    const files = (await readdir(dir)).filter((f) => f.endsWith('.srt'));
    if (files.length === 0) return { ok: false, reason: 'no-subs' };

    // With several languages, prefer them in LANGS order
    const rank = (f) => {
      const i = langs.findIndex((l) => f.includes(`.${l}.`));
      return i === -1 ? langs.length : i;
    };
    files.sort((a, b) => rank(a) - rank(b));
    const file = join(dir, files[0]);
    const segments = parseSrt(await readFile(file, 'utf8'));
    if (segments.length === 0) return { ok: false, reason: 'no-subs' };
    return { ok: true, segments, lang: files[0].split('.').slice(-2)[0], file };
  } catch (e) {
    return { ok: false, reason: 'failed', detail: String(e?.message ?? e).slice(0, 120) };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Verify whether a Bilibili cookie jar is actually logged in.
 *
 * Why it exists: `needs-login` has two possible causes — "no cookies configured" and "cookies configured but expired".
 * yt-dlp's warning alone can't tell them apart, yet they demand completely different user actions (configure vs re-export).
 * Asking Bilibili's own nav endpoint is the most direct check: `code: -101` means not logged in.
 */
export async function checkBiliLogin({ cookies = null, timeoutMs = 15_000 } = {}) {
  const jarPath = cookies ?? configuredCookies();
  if (!jarPath) return { ok: false, reason: 'no-cookies-file' };

  let jar;
  try {
    jar = await readFile(jarPath, 'utf8');
  } catch {
    return { ok: false, reason: 'cookies-unreadable', path: jarPath };
  }
  const keep = new Set(['SESSDATA', 'bili_jct', 'DedeUserID', 'buvid3']);
  const pairs = [];
  for (const line of jar.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const f = line.split('\t');
    if (f.length >= 7 && keep.has(f[5])) pairs.push(`${f[5]}=${f[6]}`);
  }
  if (!pairs.some((p) => p.startsWith('SESSDATA='))) {
    return { ok: false, reason: 'no-sessdata', path: jarPath };
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch('https://api.bilibili.com/x/web-interface/nav', {
      headers: {
        Cookie: pairs.join('; '),
        'User-Agent': 'Mozilla/5.0',
        Referer: 'https://www.bilibili.com/',
      },
      signal: ac.signal,
    });
    const body = await res.json();
    const d = body?.data ?? {};
    return {
      ok: Boolean(d.isLogin),
      reason: d.isLogin ? 'logged-in' : 'not-logged-in',
      code: body?.code,
      uname: d.uname ?? null,
      vip: d.vipStatus === 1,
      path: jarPath,
    };
  } catch (e) {
    return { ok: false, reason: 'request-failed', detail: String(e?.message ?? e).slice(0, 100) };
  } finally {
    clearTimeout(timer);
  }
}
