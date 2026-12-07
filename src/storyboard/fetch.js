/**
 * fetch.js — the "URL → local file" layer, plus the high-res direct links used by zoom.
 *
 * Design premises (all measured on real hardware, not guesswork):
 *
 *  1. **A low-res full-length copy must land on disk.** `pick:'sharp'` wants 3 candidate
 *     frames per segment; 9 segments means 27 random seeks. Measured on the same video:
 *     27 local seeks take 9.6s, HTTP direct links take 51.8s. Those 7MB are the admission
 *     fee for "seek anywhere afterwards".
 *  2. **High-res frames are grabbed only during zoom**, 2–6 frames at a time, never on disk.
 *  3. **Login is required.** The same video gives an anonymous viewer only 480P while a
 *     logged-in one gets 1080P — and **that tier is simply not in the list**: the model
 *     receives no signal at all and just assumes it is looking at high-res. So calls without
 *     cookies are rejected by default.
 *  4. The plugin **does not bundle yt-dlp**; it only calls the copy the user installed
 *     themselves (`docs/design §9.5`, settled).
 *
 * This layer only handles "getting the file local" and "recording what this link can
 * provide"; it does not touch scanning / frame extraction.
 */

import {
  access, mkdir, readFile, readdir, rename, rm, stat, writeFile,
} from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { DEFAULT_FFMPEG, probeVideo } from './probe.js';
// When there is no absolute path, `--ffmpeg-location` is not passed at all, so it must be
// resolvable again (an ffmpeg installed mid-session counts too).
import { resolveMediaBinary } from './binaries.js';
import {
  DEFAULT_UA, discoverYtdlp, explainYtdlpError, formatSelector, resolveAuth, runProcess,
  summariseInfo, unwrapSingle,
} from './ytdlp.js';
import {
  fileExists, freeBytes, mediaDir, mediaKey, mediaMaxBytes, pruneMedia,
} from './media-store.js';
import { assertFetchableUrlResolved, isHttpUrl, normalizeUrl } from './url.js';
import { directFromSummary, recallDirect, rememberDirect } from './direct-url.js';

/**
 * A `video.*` entry in the download directory is not necessarily a video track: Bilibili's
 * DASH source yields audio-only tracks like `video.f30280.m4a`. A filename is no container
 * evidence (the lesson of PR #8), but **the extension is enough to tell "is this audio"** —
 * renaming an m4a into video.mp4 is the real silent bad data; better to fail loudly here.
 */
const AUDIO_EXTS = new Set(['.m4a', '.m4b', '.mp3', '.aac', '.opus', '.ogg', '.oga', '.wav', '.flac', '.weba']);

/**
 * Sidecar artifacts yt-dlp leaves per the **user's global config** (danmaku XML, subtitles,
 * cover images) — see #91.
 *
 * One `--embed-subs` line in config.txt routes Bilibili's danmaku XML through the subtitle
 * muxer, which also drops `video.danmaku.xml` / `video.jpg` into the cache directory. These
 * are useless to the rest of the pipeline; keeping them only makes "which file in this
 * directory is actually the video" harder to judge.
 *
 * Only these extensions are cleaned: `meta.json` is not on the list, and neither are the
 * video/audio extensions under `video.*`.
 */
const SIDECAR_RE = /\.(xml|vtt|srt|ass|ssa|jpg|jpeg|png|webp)$/i;

async function cleanSidecars(dir) {
  const removed = [];
  for (const name of await readdir(dir).catch(() => [])) {
    if (!SIDECAR_RE.test(name)) continue;
    try {
      await rm(join(dir, name), { force: true });
      removed.push(name);
    } catch { /* file in use, cleaned next time */ }
  }
  return removed;
}

/**
 * Run one external command (for merging only). `execFile` skips the shell, so paths with
 * spaces or non-ASCII characters are never split apart. On failure the stderr is carried
 * into Error.message — that is where ffmpeg's reasons live.
 */
const runFile = promisify(execFile);

/**
 * Merge DASH's audio track into the video ourselves.
 *
 * Why not let yt-dlp merge: it has to locate ffmpeg on its own, and when that fails it
 * **silently degrades to a video-only download** (one warning line, exit code still 0).
 * ffmpeg is our own dependency anyway — the path is already in hand, so instead of betting
 * success on yt-dlp's search paths, we merge ourselves after it downloads (root cause of
 * #43/#44).
 *
 * `-c copy`: no re-encode, takes seconds, and loses no quality.
 *
 * @param {{video:string, audio:string, out?:string, ffmpegPath?:string, timeoutMs?:number}} o
 * @returns {Promise<string>} Path of the merged file
 */
export async function mergeAudioTracks({
  video, audio, out, ffmpegPath = DEFAULT_FFMPEG, timeoutMs = 120_000,
} = {}) {
  if (!video || !audio) throw new TypeError('mergeAudioTracks needs { video, audio }');
  const dest = out ?? `${video}.merged.mp4`;
  await runFile(ffmpegPath, [
    '-hide_banner', '-v', 'error', '-y',
    '-i', video, '-i', audio,
    // Take only the first video stream + first audio stream; explicit mapping keeps the
    // cover image (mjpeg) out.
    '-map', '0:v:0', '-map', '1:a:0',
    '-c', 'copy', '-movflags', '+faststart',
    dest,
  ], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  return dest;
}

/**
 * In this downloaded copy, is the audio missing because "the source never had one" or
 * because "it was not merged in this time"?
 *
 * The criterion is **disk evidence**: when yt-dlp fails to merge it leaves the DASH audio
 * track sitting next to the video (`video.f30280.m4a`), and those two files side by side
 * are ironclad proof — regardless of whether `-J`'s formats carry an acodec and regardless
 * of whether this copy is fresh or a cache hit. Issue #43's symptom (the manifest said
 * "no audio track: grid is visual only" while `video.f30280.m4a` lay in the directory) is
 * exactly this criterion being missed.
 *
 * @param {string} dir Cache directory
 * @param {{localHasAudio?:boolean, sourceHasAudio?:boolean}} o
 *   localHasAudio: whether the finished file has an audio track (probeVideo result);
 *   sourceHasAudio: what the source site declares
 * @returns {Promise<{audioMissing:boolean, companionAudio:string[], reason:'unmerged-dash'|'silent-copy'|null}>}
 */
export async function audioEvidence(dir, { localHasAudio, sourceHasAudio } = {}) {
  const names = await readdir(dir).catch(() => []);
  const companionAudio = names.filter((name) => {
    if (!name.startsWith('video.') || /\.(part|ytdl|temp)$/i.test(name)) return false;
    const ext = name.slice(name.lastIndexOf('.')).toLowerCase();
    return AUDIO_EXTS.has(ext);
  });
  // Finished file confirmed to have audio = no problem (leftover companion files do not
  // mean the merge was skipped this time)
  if (localHasAudio === true) {
    return { audioMissing: false, companionAudio, reason: null };
  }
  // Finished file has no audio, or could not be read (ffprobe failed):
  //  - a `video.<id>.m4a` sits next to it → the merge never ran, ironclad proof
  //    (a successful yt-dlp merge deletes both input streams)
  //  - no companion file, but the source declared audio → this download is a silent copy
  const audioMissing = companionAudio.length > 0
    || (localHasAudio === false && sourceHasAudio === true);
  return {
    audioMissing,
    companionAudio,
    reason: audioMissing ? (companionAudio.length > 0 ? 'unmerged-dash' : 'silent-copy') : null,
  };
}


/**
 * Another **already-on-disk copy of the same link** (the directory with a different
 * resolution).
 *
 * The cache key is `mediaKey(url, height)`, and entry points disagree on what resolution
 * lands on disk by design: the storyboard sheet defaults to 720 (budget ≥300k) or 480,
 * while zoom / watch-along use 360. So "storyboard first, then zoom" necessarily misses
 * once — the full video lies in the neighboring directory but still gets re-probed (2.4s)
 * and re-downloaded; for anonymous high-res sources that re-download is an
 * `HTTP Error 503`, and **the failure point is still "all this for a local file used only
 * as a fallback"** (reported 2026-11-02).
 *
 * For entry points with `reuseCached` only (zoom / watch-along: the local copy serves
 * probing and fallback only). **The storyboard sheet must not use it** — its local copy is
 * the production source, so resolution must strictly follow the parameter.
 *
 * @returns {Promise<null|{path:string,dir:string,stat:object,meta:object,height:number}>}
 */
async function findCachedCopy(normalized, { wantHeight = 0, env = process.env } = {}) {
  const root = mediaDir(env);
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  const hits = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = join(root, e.name);
    let meta;
    try {
      meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
    } catch {
      continue;                        // no meta: cannot tie the directory to a link, do not guess
    }
    if (!meta?.url || normalizeUrl(meta.url) !== normalized) continue;
    const path = join(dir, 'video.mp4');
    let st;
    try {
      st = await stat(path);
    } catch {
      continue;
    }
    if (!(st.size > 0)) continue;
    hits.push({ path, dir, stat: st, meta, height: Number(meta.scanHeight) || 0 });
  }
  if (hits.length === 0) return null;
  // Prefer the shortest copy that is "not lower than wanted": good enough, and cheaper to
  // decode. When none suffices, fall back to the tallest.
  const enough = hits.filter((h) => h.height >= wantHeight).sort((a, b) => a.height - b.height);
  return enough[0] ?? hits.sort((a, b) => b.height - a.height)[0];
}

/**
 * Turn a URL into a local file the existing pipeline can consume, and record "what this
 * link can provide".
 *
 * @param {string} input  http(s) URL
 * @param {object} opts
 * @param {number} [opts.scanHeight=360]   Resolution cap for the on-disk copy
 * @param {number} [opts.zoomHeight=1080]  Recorded only, for zoom's use
 * @param {boolean} [opts.reuseCached=false] On key miss, reuse another resolution's copy of the same link (zoom / watch-along)
 * @param {string} [opts.cookies]
 * @param {boolean} [opts.allowAnonymous=false]
 * @param {string} [opts.ffmpegPath]  ffmpeg path handed to yt-dlp (for merging)
 * @param {{bin:string,prefix:string[]}} [opts.ytdlp]  Test injection; normal runs use discovery
 * @param {(p:object)=>void} [opts.onProgress]
 * @returns {Promise<{path:string, source:object}>}
 */
export async function fetchMedia(input, opts = {}) {
  const {
    scanHeight = 360,
    zoomHeight = 1080,
    reuseCached = false,
    cookies,
    allowAnonymous = false,
    // yt-dlp does not search DSH's bin directory for ffmpeg on its own; without being told
    // the path, DASH `+ba` merging fails silently and leaves just video.<id>.mp4 plus
    // audio.<id>.m4a. See issue #18.
    ffmpegPath = DEFAULT_FFMPEG,
    env = process.env,
    ytdlp,
    onProgress,
    run = runProcess,
  } = opts;

  const url = await assertFetchableUrlResolved(input);
  const normalized = normalizeUrl(url);
  const auth = await resolveAuth({ cookies, allowAnonymous, env });
  const tool = ytdlp || await discoverYtdlp({ env, run });

  // `DEFAULT_FFMPEG` is a snapshot from module load time: if the user installed ffmpeg
  // mid-session or just set DSH_FFMPEG_PATH, it must be picked up here. With no absolute
  // path available, skip `--ffmpeg-location` entirely (a bare name equals passing nothing)
  // and instead, once the download lands, use **disk evidence** to spell out "the audio
  // track was not merged".
  const ffmpegAbs = isAbsolute(ffmpegPath) ? ffmpegPath : (resolveMediaBinary('ffmpeg', { env }) ?? null);

  const key = mediaKey(normalized, scanHeight);
  let dir = join(mediaDir(env), key);
  let target = join(dir, 'video.mp4');

  // The key carries the resolution, so zoom (360) looking at the storyboard's stored 720
  // copy is always a miss. Reusing the neighboring copy is allowed: once the full video is
  // local, **no extra network round-trip should be spent on a fallback file**.
  if (reuseCached && !(await fileExists(target))) {
    const copy = await findCachedCopy(normalized, { wantHeight: scanHeight, env });
    if (copy) {
      dir = copy.dir;
      target = copy.path;
      onProgress?.({ phase: 'cache-reuse', path: target, height: copy.height });
    }
  }

   /**
    * Use the companion audio file to make video.mp4 audible (`-c copy`, no re-encode).
    * Returns the new stat on success, null on failure / unmergeable — the caller then
    * decides between "keep reporting missing audio" and "re-download".
    */
  const repairAudio = async (companion) => {
    if (!companion?.length) return null;
    const tmp = join(dir, 'video.merged.mp4');
    try {
      await mergeAudioTracks({
        video: target, audio: join(dir, companion[0]), out: tmp,
        ffmpegPath: ffmpegAbs || DEFAULT_FFMPEG,
      });
      const info = await probeVideo(tmp).catch(() => null);
      if (!info?.hasAudio) {
        await rm(tmp, { force: true }).catch(() => {});
        return null;
      }
      await rename(tmp, target);
      await rm(join(dir, companion[0]), { force: true }).catch(() => {});
      return await stat(target);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      if (process.env.DSH_VIDEO_DEBUG) console.error('[fetch] merge failed:', e?.message ?? e);
      return null;
    }
  };

  // ---- Cache hit: read meta.json back too, otherwise source loses maxAvailable/zoomTarget
  if (await fileExists(target)) {
    const st = await stat(target);
    if (st.size > 0) {
      let meta = null;
      try {
        meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
      } catch { /* old cache has no meta; fall back to minimal info */ }
      // Older versions (or environments without ffmpeg) may have cached a video-only mp4.
      // The order now: **repair in place first** (the audio track may still sit next door;
      // fixable in seconds, no 26MB re-download), then fall back to "invalidate and
      // re-download with the current ffmpeg"; if the same ffmpeg still cannot merge it,
      // record audioMergeRetry in meta so this does not repeat on every run.
      const cachedDirect0 = recallDirect(normalized, zoomHeight);
      const cachedInfo0 = await probeVideo(target).catch(() => null);
      const ev0 = await audioEvidence(dir, {
        localHasAudio: cachedInfo0?.hasAudio,
        sourceHasAudio: meta?.audioMissing === true ? true : undefined,
      });
      let repaired = false;
      let stNow = st;
      if (ev0.audioMissing && ev0.companionAudio.length > 0) {
        const fixed = await repairAudio(ev0.companionAudio);
        if (fixed) {
          repaired = true;
          stNow = fixed;
          // Once repaired, strip the "missing audio" marker from meta (leaving it would
          // trigger invalidate-and-redownload next time)
          meta = { ...(meta ?? {}), audioMerged: true };
          delete meta.audioMissing;
          delete meta.audioMergeRetry;
          await writeFile(join(dir, 'meta.json'), JSON.stringify({ ...meta, cached: false }, null, 0), 'utf8')
            .catch(() => {});
          onProgress?.({ phase: 'cache-repaired', path: target, reason: 'audio' });
        }
      }
      const staleMerge = !repaired && Boolean(
        meta?.audioMissing && ffmpegAbs && meta.audioMergeRetry !== ffmpegAbs,
      );
      if (staleMerge) {
        onProgress?.({ phase: 'cache-invalid', path: target, reason: 'audio-missing' });
        await rm(target, { force: true }).catch(() => {});
        await rm(join(dir, 'meta.json'), { force: true }).catch(() => {});
      } else {
        const cachedDirect = cachedDirect0;
        onProgress?.({ phase: 'cache-hit', path: target });
        // Old caches may have no meta at all (directories left behind by early versions on
        // failure paths, see #91) → write a minimal one. Without it the footer keeps showing
        // auth=undefined and there is still no record of how this directory came to be.
        // maxAvailable / zoomTarget cannot be backfilled: that needs another -J (2.4s), and
        // the whole point of a cache hit is not running it again.
        if (!meta) {
          meta = { kind: 'url', url, bytes: stNow.size, scanHeight, auth: 'unknown' };
          await writeFile(join(dir, 'meta.json'), JSON.stringify(meta, null, 0), 'utf8').catch(() => {});
        }
        // A cache hit must still re-judge the audio track: meta written by old versions has
        // no audioMissing field at all, and trusting it blindly reports "the track was not
        // merged" as "this video has no sound" (#43 stumbled exactly here). The cost is one
        // local ffprobe (~50ms), traded for "a silent audio chain with no explainable cause".
        const cachedEvidence = repaired
          ? { audioMissing: false, reason: null }
          : ev0;
        return {
          path: target,
          frameSource: cachedDirect
            ? { uri: cachedDirect.url, userAgent: cachedDirect.userAgent, referer: cachedDirect.referer, height: cachedDirect.height, expiresAt: cachedDirect.expiresAt }
            : null,
          source: {
            kind: 'url',
            url,
            bytes: stNow.size,
            scanHeight,
            ...(meta ?? {}),
            ...(cachedEvidence.audioMissing ? { audioMissing: true } : {}),
            ...(cachedEvidence.reason ? { audioMissingReason: cachedEvidence.reason } : {}),
            ...(repaired ? { audioMerged: true } : {}),
            // `cached` must come after the spreads: meta.json stores the false from write
            // time, which would override this value.
            cached: true,
          },
        };
      }
    }
  }

  // ---- Probe
  onProgress?.({ phase: 'resolve', url });
  const { summary, authKind, warning: authNote, raw: info } = await probeSummary({ url, auth, tool, env, run });

  // While here, pick out and remember the high-res direct link zoom will need — formats
  // are already in hand, so this step is free. Otherwise zoom would run `-J` again (2.4s),
  // and it always immediately follows this call.
  const zoomDirect = directFromSummary(summary, zoomHeight);
  if (zoomDirect) rememberDirect(normalized, zoomHeight, zoomDirect);

  // ---- Space check (before downloading; reject on estimated size, no silent downgrade)
  const wantHeight = summary.heights.length > 0
    ? summary.heights.filter((h) => h <= scanHeight).at(-1) ?? summary.heights[0]
    : null;
  const wanted = Number.isFinite(Number(info?.filesize_approx))
    ? Number(info.filesize_approx)
    : null;
  if (wanted) {
    const free = await freeBytes(dir);
    if (free !== null && wanted * 1.5 > free) {
      throw new Error(
        `not enough disk space: need about ${(wanted / 1048576).toFixed(0)} MB ` +
        `(+50% headroom), only ${(free / 1048576).toFixed(0)} MB free`,
      );
    }
  }

  // ---- Download
  await mkdir(dir, { recursive: true });
  onProgress?.({ phase: 'download', height: wantHeight });
  const dlArgs = [
    '-f', formatSelector(scanHeight),
    // Match by "short side": for portrait videos res is the width (360/480/720), not height.
    ...(Number.isFinite(scanHeight) && scanHeight > 0 ? ['-S', `res:${Math.round(scanHeight)}`] : []),
    // The DSH desktop build often keeps ffmpeg in $DSH_HOME/bin without adding it to PATH;
    // yt-dlp only honors PATH or this flag.
    ...(ffmpegAbs ? ['--ffmpeg-location', ffmpegAbs] : []),
    // **No --no-warnings**: when yt-dlp cannot find ffmpeg it prints one warning and
    // **silently degrades to a video-only download**; suppressing warnings throws away the
    // only on-scene evidence (#43/#44 both failed as "no error reported at all").
    // Warnings must not flood the log: they are extracted into the manifest only when the
    // audio track is missing.
    // **Do not read the user's global config.txt** (#91): one `--embed-subs` line there
    // routes Bilibili's danmaku XML through the subtitle muxer, which ffmpeg cannot mux
    // into mp4 → post-processing fails with exit code 1 while the video itself merged fine.
    // The plugin trusts only its own arguments and inherits no user-machine preferences.
    '--ignore-config',
    '--no-playlist', '--no-progress',
    // Resume support: a flaky network continues next run instead of starting over
    '--continue',
    // CDN flakiness is common (site rate limiting especially); yt-dlp's default retries the
    // whole file 10 times and never retries fragments.
    '--retries', '3', '--fragment-retries', '5',
    '--merge-output-format', 'mp4',
    '-o', join(dir, 'video.%(ext)s'),
  ];
  if (auth.cookiesPath) dlArgs.push('--cookies', auth.cookiesPath);
  dlArgs.push(url);

  let downloaded = await run(tool, dlArgs, { timeoutMs: 600_000 });

  // Risk control / rate limiting (412 / 429 / 567): retry once with a **normal browser
  // request** — browser UA, Referer pointing at **this URL's own origin site** (hotlink
  // protection checks exactly "did the request come from a page on this site"). Do not
  // guess any site's risk-control algorithm, switch proxies, or rotate accounts: one plain
  // retry, and failures are reported as they are.
  if (downloaded.code !== 0 && /HTTP Error (?:412|429|567)/i.test(downloaded.stderr ?? '')) {
    let referer = null;
    try { const u = new URL(url); referer = `${u.protocol}//${u.host}/`; } catch { /* not http(s), skip */ }
    const retryArgs = dlArgs.slice(0, -1).concat([
      ...(referer ? ['--add-header', `Referer:${referer}`] : []),
      '--user-agent',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
        'Chrome/124.0.0.0 Safari/537.36',
      '--sleep-requests', '1',
      dlArgs[dlArgs.length - 1],
    ]);
    downloaded = await run(tool, retryArgs, { timeoutMs: 600_000 });
  }

  // A non-zero exit code **does not necessarily mean no usable artifact** (#91): when
  // yt-dlp's post-processing (the global config's `--embed-subs` / `--embed-thumbnail`)
  // fails, the video itself has usually finished merging — the user sees "download broken",
  // yet re-running it as-is succeeds (via cache). So do not call it dead here: gather the
  // artifacts first, and if a video stream can be probed, degrade to "success + one warning".
  //
  // **Do not delete the directory**: yt-dlp's .part files are the resume capital.
  // This used to `rm -rf` the whole cache directory, so one network hiccup meant
  // "half-download wiped, start over" — users experienced it as "downloads get slower the
  // longer they run" (reported by Fanxing-Xiaye). Leftover .part files are time-cleaned
  // by pruneMedia.
  const downloadFailed = downloaded.code !== 0;
  const downloadError = downloadFailed ? explainYtdlpError(downloaded.stderr, downloaded.code) : null;
  // yt-dlp sometimes writes the DASH stream as video.f100022.mp4 (format id inside the
  // filename) instead of the video.mp4 --merge-output-format expects. The filename is no
  // container evidence: take the largest video file actually produced in the directory and
  // converge it to a stable video.mp4 before handing it to the pipeline.
  let st = await stat(target).catch(() => null);
  if (!st || st.size === 0) {
    const candidates = [];
    const audioOnly = [];
    for (const name of await readdir(dir).catch(() => [])) {
      if (!name.startsWith('video.') || /\.(part|ytdl|temp)$/i.test(name)) continue;
      const ext = name.slice(name.lastIndexOf('.')).toLowerCase();
      try {
        const info = await stat(join(dir, name));
        if (!info.isFile() || info.size === 0) continue;
        if (AUDIO_EXTS.has(ext)) { audioOnly.push(name); continue; }
        candidates.push({ path: join(dir, name), size: info.size, ext });
      } catch { /* half-finished file removed concurrently */ }
    }
    if (candidates.length === 0) {
      if (audioOnly.length > 0) {
        throw new Error(
          `yt-dlp produced audio only (${audioOnly.join(', ')}): ` +
          'this link gave no video stream to scan. Try again without --allow-anonymous, ' +
          'or pass a local file path.',
        );
      }
      throw new Error(downloadError ?? 'yt-dlp reported success but produced no file');
    }
    candidates.sort((a, b) => {
      const amp = a.ext === '.mp4' ? 1 : 0;
      const bmp = b.ext === '.mp4' ? 1 : 0;
      return bmp - amp || b.size - a.size;
    });
    await rm(target, { force: true });
    await rename(candidates[0].path, target);
    st = await stat(target);
  }
  // Sidecar artifacts (#91): clean up the video.danmaku.xml / video.jpg left by the global
  // config so next time's "which one is the video" judgment is not misled.
  const sidecarsRemoved = await cleanSidecars(dir);
  // Target resolution: the smaller of requested and actually available — exactly what
  // "judging the source" needs recorded in the manifest.
  const zoomTarget = summary.heights.length > 0
    ? Math.min(zoomHeight, summary.maxHeight ?? zoomHeight)
    : zoomHeight;

  // A copy fetched anonymously / at a low tier may have **no audio track** (Bilibili's
  // lowest tier is video-only), leaving the whole audio chain silent (transcript=no-audio,
  // meanLufs=null) while the user thinks the plugin is broken.
  // Distinguish explicitly between "the source never had sound" and "this downloaded copy
  // has no sound" (observation reported by xingyueDanYang).
  const sourceHasAudio = (summary.formats ?? []).some((f) => f.acodec && f.acodec !== 'none');
  const localInfo = await probeVideo(target).catch(() => null);
  // First half of the degradation: the file was gathered, but no video stream can be probed
  // — it is truly broken. Re-throw yt-dlp's original error; do not let a half-baked mp4
  // slip into the pipeline.
  if (downloadError && !localInfo) throw new Error(downloadError);
  // The criterion is **disk evidence** (did a companion audio file get left behind);
  // `summary.formats` is only auxiliary: cache hits / direct-link paths / meta written by
  // old versions may all lack an acodec, and judging on it alone misreports "this video
  // never had sound" (#43's symptom was exactly that).
  const evidence0 = await audioEvidence(dir, { localHasAudio: localInfo?.hasAudio, sourceHasAudio });
  let { audioMissing, companionAudio, reason: audioMissingReason } = evidence0;

  // ---- Merge recovery: yt-dlp failed to merge (usually it cannot find ffmpeg), but we
  // have ffmpeg ourselves. It already downloaded both streams; `-c copy` stitches them in
  // seconds — the user should not be told to "download one with sound and feed a local file".
  let mergedAudio = false;
  if (audioMissing && companionAudio.length > 0) {
    const fixed = await repairAudio(companionAudio);
    if (fixed) {
      st = fixed;
      mergedAudio = true;
      audioMissing = false;
      audioMissingReason = null;
      companionAudio = [];
      onProgress?.({ phase: 'audio-merged', path: target });
    }
  }
  // yt-dlp warnings enter the manifest only when the audio track is genuinely missing —
  // they are too noisy otherwise (extractor fallbacks and the like)
  const audioWarnings = audioMissing
    ? String(downloaded.stderr ?? '').split('\n').filter((l) => /warn|ffmpeg|merg/i.test(l))
      .map((l) => l.trim()).filter(Boolean).slice(0, 3)
    : [];

  const source = {
    kind: 'url',
    ...(audioMissing ? { audioMissing: true } : {}),
    ...(audioMissingReason ? { audioMissingReason } : {}),
    // Repaired by our own merge: the manifest should say so, otherwise users assume
    // "this video never had sound"
    ...(mergedAudio ? { audioMerged: true } : {}),
    ...(audioWarnings.length > 0 ? { audioWarnings } : {}),
    // Let the next hit know "which ffmpeg already retried this bad cache"; only a changed
    // ffmpeg is worth another try.
    ...(audioMissing && isAbsolute(ffmpegAbs) ? { audioMergeRetry: ffmpegAbs } : {}),
    url,
    // yt-dlp exited non-zero but the artifact is usable — record it honestly; "usable"
    // must not paper over "an error happened" (#91)
    ...(downloadError ? { downloadWarning: downloadError } : {}),
    ...(sidecarsRemoved.length > 0 ? { sidecarsRemoved } : {}),
    cached: false,
    bytes: st.size,
    scanHeight,
    scanActual: wantHeight,
    maxAvailable: summary.maxHeight,
    availableHeights: summary.heights,
    zoomTarget,
    title: summary.title,
    duration: summary.duration,
    auth: authKind,
    // Login gates the site itself declares (subtitle / paywalled) — the manifest uses them
    // to ask the user for cookies
    ...(Array.isArray(summary.loginGates) && summary.loginGates.length > 0
      ? { needLogin: summary.loginGates } : {}),
    // Speak up only for "anonymous + genuinely cannot reach the target tier". Anonymous but
    // already high-res enough: stay silent —
    // early versions raised this unconditionally and, in practice, also blocked videos
    // where the anonymous tier already had 1080P; purely counterproductive.
    ...((authKind === 'anonymous' && zoomTarget < zoomHeight) || authNote
      ? { authWarning: authNote ?? auth.warning } : {}),
    ...(zoomTarget < zoomHeight ? { degraded: [`source-max-${summary.maxHeight ?? '?'}p`] } : {}),
  };

  // Write the metadata so "watching the same link a second time" needs no re-probe
  // (-J costs 2.4s).
  // It contains **no direct link**: that is a signed credential, alive only in process memory.
  await writeFile(join(dir, 'meta.json'), JSON.stringify(source, null, 0), 'utf8').catch(() => {});

  // This freshly downloaded directory must not be deleted by its own call (issue #81: when
  // a long video's 720p copy exceeds the cap it is both "oldest" and "newest", so mtime
  // eviction means self-deletion right after download).
  await pruneMedia({ dir: mediaDir(env), maxBytes: mediaMaxBytes(env), exclude: dir });
  onProgress?.({ phase: 'done', bytes: st.size });

  return {
    path: target,
    // frameSource goes only into the pipeline, **never the manifest** — a direct link is a
    // signed temporary credential
    frameSource: zoomDirect
      ? { uri: zoomDirect.url, userAgent: zoomDirect.userAgent, referer: zoomDirect.referer, height: zoomDirect.height, expiresAt: zoomDirect.expiresAt }
      : null,
    source,
  };
}

/* ------------------------------------------------------------------ probe only, no download */

/**
 * The URL flavor of probe: runs only `-J`, **no download**.
 * Lets the model learn "how long is this and how high can it go" before spending 7MB and
 * 10 seconds.
 * @returns {Promise<{url:string, title:string|null, duration:number|null,
 *                    heights:number[], maxHeight:number|null, auth:string}>}
 */

/**
 * Probe with cookies, and handle the real incident of "cookies make it worse":
 * an expired / low-privilege SESSDATA makes Bilibili downgrade — measured on the same
 * video: with cookies only 480p, anonymous reaches 1080p. Probes anonymously once more,
 * but only when maxHeight ≤ 720 (pay the extra 3–5 seconds only when suspicious).
 *
 * @returns {{summary:object, authKind:string, warning?:string}}
 */
async function probeSummary({ url, auth, tool, env, run }) {
  const args = ['-J', '--ignore-config', '--no-warnings', '--no-playlist'];
  const out = {};
  if (auth.cookiesPath) args.push('--cookies', auth.cookiesPath);
  args.push(url);
  const probed = await run(tool, args, { timeoutMs: 90_000 });
  if (probed.code !== 0) throw new Error(explainYtdlpError(probed.stderr, probed.code));
  let info;
  try {
    info = JSON.parse(probed.stdout);
  } catch {
    throw new Error('yt-dlp returned unparsable JSON while probing this link');
  }
  const summary = summariseInfo(unwrapSingle(info, url));
  const raw = unwrapSingle(info, url);
  if (!auth.cookiesPath || !(summary.maxHeight > 0 && summary.maxHeight <= 720)) {
    return { summary, authKind: auth.kind, raw };
  }
  try {
    const anon = await run(tool, ['-J', '--ignore-config', '--no-warnings', '--no-playlist', url], { timeoutMs: 90_000 });
    if (anon.code !== 0) return { summary, authKind: auth.kind, raw };
    const anonInfo = unwrapSingle(JSON.parse(anon.stdout), url);
    const a = summariseInfo(anonInfo);
    if (a.maxHeight <= summary.maxHeight) return { summary, authKind: auth.kind, raw };
    return {
      summary: { ...a, title: a.title || summary.title },
      raw: anonInfo,
      authKind: 'anonymous',
      warning: 'cookies only reach ' + summary.maxHeight + 'p while anonymous gets ' + a.maxHeight + 'p' +
        ' — SESSDATA may be expired or lack privileges; re-export cookies.txt',
    };
  } catch {
    return { summary, authKind: auth.kind, raw };   // anonymous probe failing does not affect the main result
  }
}

export async function probeUrl(input, opts = {}) {
  const {
    cookies, allowAnonymous = false, env = process.env, ytdlp, run = runProcess,
  } = opts;

  const url = await assertFetchableUrlResolved(input);
  const auth = await resolveAuth({ cookies, allowAnonymous, env });
  const tool = ytdlp || await discoverYtdlp({ env, run });

  const { summary, authKind, warning } = await probeSummary({ url, auth, tool, env, run });
  return {
    url,
    title: summary.title,
    duration: summary.duration,
    heights: summary.heights,
    maxHeight: summary.maxHeight,
    auth: authKind,
    ...(Array.isArray(summary.loginGates) && summary.loginGates.length > 0
      ? { needLogin: summary.loginGates } : {}),
    ...(warning ? { authWarning: warning } : {}),
  };
}

/* ------------------------------------------------------------------ unified entry point */

/**
 * The one function the pipeline needs to call: local paths come back as-is; URLs are
 * swapped for a local file.
 * @returns {Promise<{path:string, source:object|null, frameSource:object|null}>}
 */
export async function resolveInput(input, opts = {}) {
  if (!isHttpUrl(input)) return { path: input, source: null, frameSource: null };
  const { path, source, frameSource } = await fetchMedia(input, opts);
  return { path, source, frameSource };
}
