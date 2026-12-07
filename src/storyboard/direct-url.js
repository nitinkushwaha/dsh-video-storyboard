/**
 * direct-url.js — high-res direct links: used only to grab a few frames for zoom, never
 * written to disk, never persisted.
 *
 * Split out of fetch.js. It and fetchMedia are **two entirely different paths**:
 * fetchMedia wants a complete local low-res copy (tens of MB, cacheable, re-readable);
 * this only wants a signed temporary URI (2–6 frames; a few HTTP seeks and it is void).
 *
 * Direct links **live only in process memory**: a credential written to disk is far more
 * dangerous than spending another 2.4 seconds.
 */

import {
  DEFAULT_UA, discoverYtdlp, explainYtdlpError, formatSelector, resolveAuth, runProcess,
  summariseInfo, unwrapSingle,
} from './ytdlp.js';
import { assertFetchableUrlResolved, normalizeUrl } from './url.js';

/**
 * Direct links are signed temporary credentials, kept in process memory for a short while.
 * Why worth remembering: the storyboard sheet has already run `-J` once (2.4s); zoom
 * immediately running it again is pure waste; and a second zoom often follows the first.
 * Expired entries are dropped — **never written to disk**; a credential on disk is far more
 * dangerous than another 2.4 seconds.
 */
const directCache = new Map();

export function rememberDirect(normalizedUrl, height, info) {
  directCache.set(`${normalizedUrl}|${height}`, { ...info, storedAt: Date.now() });
  // Also drop expired entries so long sessions do not grow unbounded
  if (directCache.size > 64) {
    const now = Date.now();
    for (const [key, value] of directCache) {
      if (value.expiresAt && value.expiresAt - now < 10 * 60 * 1000) directCache.delete(key);
    }
  }
}

export function recallDirect(normalizedUrl, height, { marginMs = 10 * 60 * 1000 } = {}) {
  const hit = directCache.get(`${normalizedUrl}|${height}`);
  if (!hit) return null;
  if (hit.expiresAt && hit.expiresAt - Date.now() < marginMs) {
    directCache.delete(`${normalizedUrl}|${height}`);
    return null;
  }
  return hit;
}

export function __clearDirectCache() {
  directCache.clear();
}

/** Pick the best video track not exceeding height from yt-dlp's formats */
export function pickVideoFormat(formats, height) {
  const video = formats.filter((f) => f.vcodec && f.vcodec !== 'none');
  if (video.length === 0) return null;
  // **Compare by short side, not height**: a portrait video's height is the long edge
  // (1080x1920), so height<=1080 would exclude 1080x1920 and fall back to 480x852 — the
  // manifest claims 1080p while what actually plays is 852 (issue #9).
  const short = (f) => Math.min(f.height ?? 0, f.width ?? 0) || (f.height ?? 0);
  const below = video
    .filter((f) => !f.height || short(f) <= height)
    .sort((a, b) => short(b) - short(a) || (b.tbr ?? 0) - (a.tbr ?? 0));
  return below[0] ?? [...video].sort((a, b) => short(a) - short(b))[0];
}

/** Pick the direct-link tier zoom needs straight from the `-J` result (downloads nothing). */
export function directFromSummary(summary, height) {
  return directFromFormat(pickVideoFormat(summary?.formats, height));
}

function directFromFormat(chosen) {
  if (!chosen?.url) return null;
  const deadline = Number(chosen.url.match(/[?&]deadline=(\d+)/)?.[1]);
  return {
    url: chosen.url,
    height: chosen.height ?? null,
    userAgent: chosen.http_headers?.['User-Agent'] || DEFAULT_UA,
    referer: chosen.http_headers?.Referer || null,
    // Bilibili direct links carry a deadline (about 2 hours); without one assume 90
    // minutes — better to re-resolve early than late
    expiresAt: Number.isFinite(deadline) && deadline > 0 ? deadline * 1000 : Date.now() + 90 * 60 * 1000,
  };
}

/**
 * Get a **video-only** high-res direct link (for zoom), never written to disk.
 * Checks the in-process cache first (the storyboard run's `-J` already recorded it along
 * the way); only on miss does it actually resolve.
 *
 * @returns {Promise<{url:string, height:number, userAgent:string, referer:string|null, expiresAt:number}>}
 */
export async function resolveDirectUrl(input, opts = {}) {
  const {
    height = 1080,
    cookies,
    allowAnonymous = false,
    env = process.env,
    ytdlp,
    run = runProcess,
    useCache = true,
  } = opts;

  const url = await assertFetchableUrlResolved(input);
  const normalized = normalizeUrl(url);
  if (useCache) {
    const hit = recallDirect(normalized, height);
    if (hit) return hit;
  }

  const auth = await resolveAuth({ cookies, allowAnonymous, env });
  const tool = ytdlp || await discoverYtdlp({ env, run });

  const args = ['-J', '--ignore-config', '--no-warnings', '--no-playlist'];
  if (auth.cookiesPath) args.push('--cookies', auth.cookiesPath);
  args.push(url);

  const probed = await run(tool, args, { timeoutMs: 90_000 });
  if (probed.code !== 0) throw new Error(explainYtdlpError(probed.stderr, probed.code));

  let info;
  try {
    info = JSON.parse(probed.stdout);
  } catch {
    throw new Error('yt-dlp returned unparsable JSON while resolving a direct URL');
  }
  const summary = summariseInfo(unwrapSingle(info, url));
  if (!summary.formats.length) throw new Error('no video formats available for this link');

  const chosen = pickVideoFormat(summary.formats, height);
  const direct = directFromFormat(chosen);
  if (!direct) throw new Error('the selected format has no direct URL');

  rememberDirect(normalized, height, direct);
  return direct;
}

/**
 * Normalize a direct-link record into the `frameSource` shape the pipeline understands.
 *
 * The two sources disagree on field names: `fetch.js`'s frameSource uses `uri`,
 * `resolveDirectUrl` uses `url`, and `pipeline.js` reads only `frameSource.uri`. Without
 * normalization, the direct link from a successful re-resolution gets silently dropped and
 * high-res zoom falls back to the local low-res copy — the symptom is output byte-identical
 * with a scan-tier zoom while the manifest still claims reads 1080p.
 *
 * @param {{uri?:string,url?:string,userAgent?:string,referer?:string,height?:number,expiresAt?:number}|null} direct
 * @returns {{uri:string,userAgent?:string,referer?:string,height?:number,expiresAt?:number}|null}
 */
export function frameSourceFromDirect(direct) {
  if (!direct) return null;
  const uri = direct.uri ?? direct.url;
  if (!uri) return null;
  return {
    uri,
    userAgent: direct.userAgent,
    referer: direct.referer,
    height: direct.height,
    expiresAt: direct.expiresAt,
  };
}
