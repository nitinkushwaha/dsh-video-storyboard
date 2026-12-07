/**
 * ytdlp.js — "how to drive yt-dlp": find it, run it, read its config, translate its errors.
 *
 * Split out of fetch.js. This layer only deals with the **dialect** of yt-dlp as an external
 * program: what `-J` JSON looks like, how to write a `-f` selector, how failure stderr should
 * be turned into an understandable message, where cookies come from. It knows nothing about
 * "resolution scanning", "direct links" or "storyboard sheets".
 *
 * The payoff is replaceability: swapping in another downloader later only requires writing the
 * same five functions for it, and fetch.js stays untouched.
 */

import { spawn } from 'node:child_process';
// `readdir` must be imported here: findPipScript() uses it to scan `%APPDATA%\Python\Python3xx\Scripts`,
// and without it `readdir` is undefined → throws a ReferenceError → swallowed by `catch { continue }` →
// the whole function **silently returns null**. The symptom: pip-installed yt-dlp on Windows is
// always "not found", while the PATH and DSH_YTDLP_PATH routes both work, so nobody thinks to look
// for a missing import (hit on 2026-10-30).
import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { fileExists } from './media-store.js';
import { delimiter, join } from 'node:path';

export const COOKIES_ENV = 'DSH_VIDEO_COOKIES';

/** Browser UA matching the DSH default — Bilibili's CDN 403s empty UAs outright */
export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const INSTALL_HINT = [
  'yt-dlp not found. Install one of:',
  '  pip install --user -U yt-dlp        (Windows/macOS/Linux)',
  '  winget install yt-dlp               (Windows)',
  '  brew install yt-dlp                 (macOS)',
  'Then either put it on PATH or set DSH_YTDLP_PATH to the executable.',
].join('\n');

/* ------------------------------------------------------------------ yt-dlp discovery */

/** Find the executable on PATH (hand-rolled, to avoid depending on a which package) */
async function findOnPath(name, env = process.env) {
  const dirs = (env.PATH || env.Path || '').split(delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (await fileExists(candidate)) return candidate;
    }
  }
  return null;
}

/** On Windows pip puts scripts in %APPDATA%\Python\Python3xx\Scripts, usually off PATH */
export async function findPipScript(env = process.env) {
  const roots = [];
  if (process.platform === 'win32' && env.APPDATA) {
    roots.push(join(env.APPDATA, 'Python'));
  }
  roots.push(join(homedir(), '.local', 'bin'));
  if (process.platform === 'darwin') {
    roots.push('/opt/homebrew/bin', '/usr/local/bin');
  }
  for (const root of roots) {
    const direct = join(root, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
    if (await fileExists(direct)) return direct;
    // %APPDATA%\Python\Python313\Scripts\yt-dlp.exe
    let children = [];
    try {
      children = await readdir(root);
    } catch {
      continue;
    }
    for (const child of children) {
      const candidate = join(root, child, 'Scripts', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
      if (await fileExists(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Find a yt-dlp that actually runs, and **really execute `--version` once** — one that exists but
 * cannot run (broken install, wrong architecture) is a worse trap than one that does not exist,
 * so checking for the file alone is not enough.
 * @returns {Promise<{bin:string, prefix:string[], version:string}>}
 */
export async function discoverYtdlp({ env = process.env, run = runProcess } = {}) {
  const explicit = env.DSH_YTDLP_PATH;
  const candidates = [];
  if (explicit) candidates.push(explicit);
  candidates.push(await findOnPath('yt-dlp', env));
  candidates.push(await findPipScript(env));

  const tried = [];
  for (const candidate of candidates.filter(Boolean)) {
    tried.push(candidate);
    try {
      const { stdout } = await run({ bin: candidate, prefix: [] }, ['--version'], { timeoutMs: 20_000 });
      const version = stdout.trim().split('\n')[0].trim();
      if (version) return { bin: candidate, prefix: [], version };
    } catch {
      /* try the next candidate */
    }
  }
  const error = new Error(INSTALL_HINT);
  error.code = 'YTDLP_MISSING';
  error.tried = tried;
  throw error;
}

/* ------------------------------------------------------------------ subprocess */

/**
 * Run a subprocess. **argv array, never through a shell** — an `&&` inside a link is not executed.
 * @returns {Promise<{stdout:string, stderr:string, code:number}>}
 */
export function runProcess({ bin, prefix = [] }, args, { timeoutMs = 120_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, [...prefix, ...args], { stdio: ['ignore', 'pipe', 'pipe'], signal, windowsHide: true });
    } catch (error) {
      reject(new Error(`failed to spawn ${bin}: ${error.message}`));
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`yt-dlp timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`failed to run ${bin}: ${error.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? 0 });
    });
  });
}

/* ------------------------------------------------------------------ config */

export const CONFIG_FILE = 'video.json';

/**
 * Read `~/.dsh/video.json`.
 *
 * Why this must exist: **the DSH desktop app cannot read environment variables the user set via
 * `setx`** (the ASR plugin was bitten once too, which is why asr.json exists). Env alone means
 * the user configures everything in a terminal and the plugin still reports "no cookies".
 * The config file is the only reliable channel.
 */
export async function loadVideoConfig({ env = process.env } = {}) {
  const home = env.DSH_HOME || join(homedir(), '.dsh');
  try {
    const raw = JSON.parse(await readFile(join(home, CONFIG_FILE), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------ auth */

/**
 * Auth sources: explicit argument > environment variable > `~/.dsh/video.json`.
 *
 * **Missing cookies no longer blocks.** Earlier versions threw immediately, and real-world use
 * proved that wrong: anonymously the same video may already have 1080P (`BV1BK411Q7ys` measured
 * exactly that), and a hard block only makes the model spend several rounds chasing a problem
 * that does not exist. The flow is now "probe first, decide after" —
 * if anonymous access reaches the target tier, proceed as usual; only when it does not,
 * mark the result `degraded` and attach a warning.
 *
 * @returns {{kind:'cookies'|'anonymous', cookiesPath:string|null, warning:string|null}}
 */
export async function resolveAuth({ cookies, allowAnonymous = false, env = process.env, config = null } = {}) {
  const cfg = config ?? await loadVideoConfig({ env });
  const path = cookies || env[COOKIES_ENV] || cfg.cookies;
  if (path) {
    if (!(await fileExists(path))) {
      throw new Error(
        `cookies file not found: ${path}\n` +
        `fix ${COOKIES_ENV} or the "cookies" field in ~/.dsh/${CONFIG_FILE}`,
      );
    }
    return { kind: 'cookies', cookiesPath: path, warning: null };
  }
  return {
    kind: 'anonymous',
    cookiesPath: null,
    // allowAnonymous now means "I know this is anonymous, don't remind me", not "allow anonymous"
    warning: allowAnonymous
      ? null
      : 'anonymous: resolution is not guaranteed (no cookies in DSH_VIDEO_COOKIES or ~/.dsh/video.json)',
  };
}

/** Turn yt-dlp's stderr into a conclusion a human can read, without dumping raw logs at the user */
export function explainYtdlpError(stderr, code = 1) {
  const text = String(stderr || '');
  if (/Failed to decrypt|DPAPI|App-Bound/i.test(text)) {
    return 'cookie decryption failed: Chromium 127+ uses App-Bound Encryption (v20), ' +
      'which yt-dlp cannot read. Export cookies.txt with a browser extension instead of using --cookies-from-browser.';
  }
  if (/Sign in to confirm|login required|需要登录|Please log in/i.test(text)) {
    return 'this video needs a signed-in session. Export cookies.txt and set DSH_VIDEO_COOKIES ' +
      '(or "cookies" in ~/.dsh/video.json) — SESSDATA may also have expired. See docs/SETUP.md.';
  }
  if (/HTTP Error 567/i.test(text)) {
    return 'Bilibili refused this request (HTTP 567) — that is their risk control, not a plugin bug. ' +
      'It usually means the video needs a signed-in session (1080P+, membership/paid content, or a fresh rate-limit). ' +
      'Fix: export cookies.txt (README "needs a signed-in video" / docs/SETUP.md §3) and point ' +
      'DSH_VIDEO_COOKIES at it, or download the file yourself and pass a local path. ' +
      'Anonymous 360P usually still works on ordinary videos.';
  }
  if (/HTTP Error 412/i.test(text)) {
    return 'HTTP 412: the site rate-limited this request. Wait a moment and retry.';
  }
  if (/HTTP Error 503/i.test(text)) {
    return 'HTTP 503 from the media host: the signed media URL expired, or the site is throttling ' +
      'this request — anonymous high-bitrate links (1080P+) get refused first. Retry; if it persists, ' +
      'lower `zoomHeight` / `scanHeight`, or export cookies.txt. If you already ran video_storyboard ' +
      'on this link, a video_zoom re-run reuses the cached copy instead of downloading again.';
  }
  if (/Requested format is not available|No video formats found/i.test(text)) {
    return 'no usable format matched the selector: Bilibili serves DASH tracks, ' +
      'use "bv*[height<=N]+ba" rather than "b[height<=N]".';
  }
  if (/Unsupported URL/i.test(text)) {
    return 'this site is not supported by the installed yt-dlp build.';
  }
  const tail = text.trim().split('\n').slice(-3).join(' | ');
  return `yt-dlp exited ${code}${tail ? `: ${tail}` : ''}`;
}

/* ------------------------------------------------------------------ parsing */

const HEIGHT_KEYS = ['height'];

/**
 * One `-J` call retrieves every piece of metadata we need.
 * Why not `-F`: `-F` is a human-readable table that needs regex scraping; `-J` is structured JSON,
 * just as fast (measured 2.4s vs 2.6s), and brings title/duration back for free.
 */
export function summariseInfo(info) {
  const formats = Array.isArray(info?.formats) ? info.formats : [];
  const video = formats.filter((f) => f && f.vcodec && f.vcodec !== 'none');
  const heights = [...new Set(video.map((f) => Number(f[HEIGHT_KEYS[0]])).filter((h) => Number.isFinite(h) && h > 0))]
    .sort((a, b) => a - b);
  // Fields where the site itself said "login required" (measured: Bilibili returns need_login_subtitle / is_upower_*).
  // These are not "absent" but "present only when signed in" — the distinction matters, otherwise
  // the report says "this video doesn't have it" when it really means "sign in to get it".
  const loginGates = [];
  if (info?.need_login_subtitle === true) loginGates.push('subtitle');
  if (info?.is_upower_exclusive === true || info?.is_upower_play === true) loginGates.push('paywalled');
  return {
    title: typeof info?.title === 'string' ? info.title : null,
    duration: Number.isFinite(Number(info?.duration)) ? Number(info.duration) : null,
    heights,
    maxHeight: heights.length > 0 ? heights.at(-1) : null,
    formats,
    loginGates,
  };
}

/**
 * For a playlist, `-J` returns `{_type:'playlist', entries:[...]}`; take the first entry.
 * Multi-part videos with an explicit `p` argument already yield a single entry from yt-dlp,
 * so this is only a fallback.
 */
export function unwrapSingle(info, url) {
  if (!info || info._type !== 'playlist') return info;
  const entries = Array.isArray(info.entries) ? info.entries.filter(Boolean) : [];
  if (entries.length === 0) throw new Error(`no playable entry found at ${url}`);
  return entries[0];
}

/** Pick the cheapest format selector that still covers height h. Bilibili is DASH, so bv*+ba is mandatory. */
export function formatSelector(height, { withAudio = true } = {}) {
  const cap = Number.isFinite(height) && height > 0 ? `[height<=${Math.round(height)}]` : '';
  // **Prefer a single progressive file** (Bilibili's `b`): one file, no merging — much faster
  // than `bv*+ba`, and saves a write to disk. Progressive tops out around 720p, but scanning only
  // uses 360p, which is enough; fall back to DASH when unavailable.
  // Some Bilibili builds stuff a video-only mp4 into `b` as well, so require it to carry an audio
  // track; otherwise fall through to `bv*+ba` (needs ffmpeg to merge — fetchMedia passes DSH's
  // ffmpeg location to yt-dlp).
  // The trailing /b exists for material with genuinely no audio: when bv*+ba cannot select an
  // audio track it fails, and "requires audio" must not prevent downloading a silent video.
  if (!cap) return withAudio ? 'bv*+ba/b[acodec!=none]/b' : 'bv*/b';
  return withAudio
    ? `b${cap}[acodec!=none]/bv*${cap}+ba/b${cap}[acodec!=none]/bv*+ba/b`
    : `b${cap}/bv*${cap}/bv*/b`;
}

