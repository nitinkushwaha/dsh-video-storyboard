/**
 * transcript-pass.js — "where the words for a segment come from", split out of pipeline as one standalone call.
 *
 * Why its own file: it has two completely different callers.
 *
 *   1. `runStoryboard` (pipeline.js): as before, transcript and scan run in parallel and are consumed together;
 *   2. the watch-together **subtitle track** (dsh-watch-together): wants words only, no images.
 *      Subtitles are produced 10x+ faster than frames (measured ASR RTF 0.019), so this track can run ahead
 *      and stop at "five minutes into the future" — by the user's next question, the model already holds a full stretch of dialogue.
 *
 * Only "which source to use" was extracted; not one segment-slicing judgment changed (four-level priority:
 * explicit transcriptFile > site CC subtitles > embedded subtitle track > local ASR).
 *
 * ## Why `prefetchTranscript` resolves the input itself
 *
 * Watch-together may hold nothing but a page URL. Transcription reads audio, so the media must land locally first — via
 * the same `resolveInput` (download cache reused by mediaKey). The frame track downloads first, the subtitle track hits that cache,
 * so nothing is downloaded twice: watch-together's first segment is always ready before its clock starts.
 */

import {
  applyTermMap, asrBackendId, canTranscribe, describeAsrTarget, explainFetchError,
  extractSubtitleTrack, filterSuspectSegments, resolveAsrConfig, transcribeLong,
} from './asr.js';
import { ensureAsr } from './asr-lifecycle.js';
import { cacheKey, withCache } from './cache.js';
import { resolveInput } from './fetch.js';
import { countTextInSilence } from './format.js';
import { probeVideo, DEFAULT_FFPROBE } from './probe.js';
import { fetchRemoteSubtitles } from './subtitles.js';
import { loadTranscriptFile } from './transcript-file.js';
import { cachedTranscript, rememberTranscript } from './transcript-cache.js';

/** Prefetch asks for 10 extra seconds: segment boundaries often land mid-sentence; the wider span lets the "full coverage" test absorb them */
const PREFETCH_TAIL_SEC = 10;

const cutRange = (segments, from, to) => (Array.isArray(segments) ? segments : [])
  .filter((s) => Number(s.to) > from && Number(s.from) < to);

/**
 * What `source` should say when site subtitles weren't fetched and ASR won't run either (pure function, easy to test).
 *
 * `no-key` means "**not attempted**" (ASR not configured). By contrast, `no-ytdlp` / `failed` mean "**attempted, but the
 * subtitle-fetch step broke**" — they demand opposite user actions: configure a speech service vs repair yt-dlp.
 * They used to look identical and could only be guessed at (issue #86).
 *
 * `no-subs` is not a failure: the video genuinely has no site subtitles, so writing `no-key` there is right.
 *
 * @param {{remote?:{ok?:boolean,reason?:string,detail?:string}|null, willTranscribe?:boolean}} o
 * @returns {{source:string, reason?:string, detail?:string}|null} `null` = leave it to ASR, don't conclude yet
 */
export function subtitleMissSource({ remote = null, willTranscribe = false } = {}) {
  if (willTranscribe) return null;
  if (remote && !remote.ok
    && (remote.reason === 'no-ytdlp' || remote.reason === 'failed' || remote.reason === 'refused')) {
    return {
      source: 'subtitle-failed',
      reason: String(remote.reason),
      ...(remote.detail ? { detail: String(remote.detail).slice(0, 300) } : {}),
    };
  }
  return { source: 'no-key' };
}

/**
 * **Are the site subtitles actually from this video** (issue #99).
 *
 * ## Why this gate exists
 *
 * Reporter's real case: a 137-second video where `x/player/wbi/v2` advertised an `ai-zh` track, but what came back
 * was 229 lines of **phone-review** subtitles ending at 421s (another time: 20 lines / 51s of entirely unrelated content).
 * The manifest said `transcript-model="site-cc:ai-zh"` and everything looked fine — so the model narrated
 * this video off **someone else's lines**.
 *
 * Silently wrong data is far more dangerous than "no subtitles": the latter sends people off to configure ASR, the former just has them copy the wrong thing.
 *
 * ## Criteria use only duration and line count, never content matching
 *
 * Duration and line density are the hardest signals: a 137s video cannot carry 421s of subtitles; a 683s video
 * yielding only 5 lines (one every two minutes on average) cannot be a normal subtitle track either. Title/keyword matching is **guessing**
 * — a title and its dialogue may share no literal relation at all, so false positives hurt more than misses.
 *
 * ## Three tiers, not one blunt rule (#99 follow-up)
 *
 * | Tier | Criteria | Action |
 * |---|---|---|
 * | `wrong` (hard reject) | ends past >1.3x runtime, or runtime≥180s and on average >60s per line | don't use it; retry with a new URL, then fall back to embedded track/ASR |
 * | `suspect` (soft flag) | ends before <0.5x runtime, or on average >30s per line | **use it but say so** — "may well be incomplete"; don't reject on the user's behalf |
 * | clean | everything else | use normally |
 *
 * Why `suspect` isn't rejected: low coverage has legitimate causes (only the intro has speech, the film itself has no dialogue);
 * rejecting it swaps real subtitles for ASR and may even produce a false claim that "these aren't this video's lines". Density
 * below 1/60 is required for a hard reject — the normal sample is one line every 2–4s, over 15x margin; the reporter's case of 5 lines / 683s
 * is 1/136.
 *
 * @param {Array<{to?:number}>} segments
 * @param {number} duration this video's runtime (seconds). `0` / unknown → **no judgment** (prefer letting it through over an unfounded rejection)
 * @param {{tolerance?:number, minCoverage?:number, sparseDensity?:number,
 *   brokenDensity?:number, densityFloorSec?:number}} [o]
 * @returns {{ok:boolean, judged:boolean, wrong:boolean, suspect:boolean,
 *   reasons:string[], soft:string[], lastTo:number|null, ratio:number|null,
 *   density:number|null, tolerance:number, minCoverage:number}}
 */
export function siteSubtitlesBelong(segments, duration, {
  tolerance = 1.3,
  minCoverage = 0.5,
  sparseDensity = 1 / 30,
  brokenDensity = 1 / 60,
  densityFloorSec = 180,
} = {}) {
  const list = Array.isArray(segments) ? segments : [];
  const dur = Number(duration);
  if (list.length === 0 || !(dur > 0)) {
    return {
      ok: true, judged: false, wrong: false, suspect: false, reasons: [], soft: [],
      lastTo: null, ratio: null, density: null, duration: dur, tolerance, minCoverage,
    };
  }
  let lastTo = 0;
  for (const s of list) {
    const to = Number(s?.to);
    if (Number.isFinite(to) && to > lastTo) lastTo = to;
  }
  if (!(lastTo > 0)) {
    return {
      ok: true, judged: false, wrong: false, suspect: false, reasons: [], soft: [],
      lastTo: null, ratio: null, density: null, duration: dur, tolerance, minCoverage,
    };
  }
  const ratio = lastTo / dur;
  const density = list.length / dur;
  const reasons = [];
  if (ratio > tolerance) reasons.push('overrun');
  // The density floor applies only to long videos: in a clip lasting tens of seconds, "no line at all" is normal, not bad data
  if (dur >= densityFloorSec && density < brokenDensity) reasons.push('too-sparse');
  const soft = [];
  if (ratio < minCoverage) soft.push('short-coverage');
  if (!reasons.includes('too-sparse') && density < sparseDensity) soft.push('too-sparse');
  return {
    ok: reasons.length === 0,
    judged: true,
    wrong: reasons.length > 0,
    suspect: soft.length > 0,
    reasons,
    soft,
    lastTo,
    ratio,
    density,
    duration: dur,
    tolerance,
    minCoverage,
  };
}

/** One-line plain-language rendering of the verdict (goes into manifest/log). */
export function describeSiteVerdict(v) {
  if (!v?.judged) return '';
  const gap = v.density > 0 ? (1 / v.density).toFixed(1) : '∞';
  return `ends at ${v.lastTo.toFixed(1)}s / video ${v.duration.toFixed(1)}s (${v.ratio.toFixed(2)}x), `
    + `avg ${gap}s per line`;
}

/**
 * Where the words for this window come from (**decides only; no image scan, no frame grab**).
 *
 * @returns {Promise<{transcriptInfo:object|null, textInSilence:number,
 *   asrSeconds:number|null, asrCached:boolean|null, asrLife:object|null}>}
 */
export async function resolveTranscript({
  input, info, sourceInfo = null, fetchOptions = null,
  transcript = 'auto', transcriptFile = null,
  winStart = 0, winDur = 0, silences = [],
  ffmpegPath, hotwords, asrKey, asrMaxChunk = 45, cache = true, hostAsr = null,
}) {
  // Whether this call will actually transcribe: host speechToText / local HTTP service / cloud key all count.
  // The test must come from the same gate as what actually runs (see canTranscribe in asr.js), or manifest and behavior will contradict each other.
  const willTranscribe = () => Boolean(hostAsr) || canTranscribe(resolveAsrConfig(), asrKey);
  let transcriptInfo = null;
  // Site has a subtitle track but it needs login — the manifest must say "ASR is in use", not "this video has no subtitles"
  let subtitleNeedsLogin = false;
  /** Plain-language note for when site subtitles are judged "not from this video" (issue #99); goes into transcriptInfo for the manifest */
  let siteRejectNote = null;
  /** Plain-language note for when site subtitles are judged "suspect but plausibly real" (#99 follow-up) — used, but the model must know */
  let siteSuspectNote = null;
  let asrSeconds = null;
  let asrCached = null;
  let asrLife = null;

  if (transcriptFile) {
    // Explicit transcript given: use only it — no subtitle-track lookup, no ASR.
    // Cheapest path when wiring up Bilibili — the subtitles already exist there, no point re-recognizing them (a 10-min talking head saves 60–120s).
    // Also **no hallucination filtering**: that exists as a safety net for ASR; a user-supplied file is treated as trusted.
    try {
      const loaded = await loadTranscriptFile(transcriptFile);
      const { segments: fixed, replaced } = applyTermMap(loaded.segments, resolveAsrConfig().terms);
      transcriptInfo = {
        ...(replaced > 0 ? { termsFixed: replaced } : {}),
        source: fixed.length > 0 ? 'file' : 'file-empty',
        model: `file:${loaded.format}`,
        segments: fixed,
        suspect: 0,
        suspectDetail: [],
      };
    } catch (error) {
      transcriptInfo = {
        segments: [],
        source: 'file-failed',
        error: String(error?.message ?? error).slice(0, 300),
      };
    }
  } else if (transcript !== 'off' && info.hasAudio) {
    // **Try the site subtitle track first** (Bilibili CC): author-written text beats ASR and burns no CPU.
    // Previously we only checked "does the downloaded mp4 contain an embedded subtitle stream", but Bilibili keeps subtitles in a separate track,
    // so we always concluded "no subtitles" and fell back to ASR for nothing.
    // Site subtitles default on (accurate, and saves one ASR run); turn them off explicitly to save cost / go ASR-only:
    //   fetchOptions: { siteSubtitles: false }
    /**
     * **Site subtitles may not belong to this video at all** (issue #99). Validate by duration/line density as soon as they are fetched.
     *
     * Two verdict tiers (see `siteSubtitlesBelong`): `wrong` is rejected, falling back to embedded track/ASR;
     * `suspect` is used but the manifest states outright "may well be incomplete".
     *
     * **On reject/suspect, refetch with a fresh URL** (#99 follow-up): the bad content is tied to that specific `auth_key`
     * URL, and `player/v2` issues a new one each time — the reporter got the correct copy on the 6th fetch.
     * So retrying has real value but needs a cap: each yt-dlp run is ~5s, at most 2 extra attempts here
     * (paid only while this track is suspect; a clean fetch stops immediately).
     */
    const wantSite = Boolean(sourceInfo?.url && fetchOptions?.siteSubtitles !== false);
    const maxAttempts = 1 + Math.max(0, Math.trunc(fetchOptions?.siteSubtitleRetries ?? 2));
    let remote = null;
    let siteVerdict = null;
    let siteAttempts = 0;
    for (let attempt = 0; attempt < maxAttempts && wantSite; attempt += 1) {
      remote = await fetchRemoteSubtitles({
        url: sourceInfo.url,
        cookies: fetchOptions?.cookies ?? null,
        // From the 2nd attempt on, bypass the memo cache: otherwise we'd get back the same wrong cached copy (see `fetchRemoteSubtitles` note)
        refresh: attempt > 0,
      });
      siteAttempts = attempt + 1;
      siteVerdict = remote?.ok ? siteSubtitlesBelong(remote.segments, info?.duration) : null;
      // Clean verdict, or no site subtitles at all / environment failure → retrying is pointless, stop
      if (!siteVerdict || (!siteVerdict.wrong && !siteVerdict.suspect)) break;
      // Suspect but uncertain: one extra fetch suffices; hard-judged as someone else's: grant one more chance
      if (!siteVerdict.wrong && attempt >= 1) break;
    }
    const siteRejected = siteVerdict && siteVerdict.wrong ? siteVerdict : null;
    const siteSuspect = siteVerdict && !siteVerdict.wrong && siteVerdict.suspect ? siteVerdict : null;
    const subtitle = (remote?.ok && !siteRejected)
      ? remote.segments
      : (info.hasSubtitle ? await extractSubtitleTrack({ input, ffmpegPath }) : null);
    if (remote && !remote.ok && remote.reason === 'needs-login') {
      // Subtitles exist but need login: the user must see this fact, or they'll assume "this video has no subtitles"
      subtitleNeedsLogin = true;
    }
    if (siteRejected) {
      // Leave one line in the process log only; format.js speaks in the manifest (that's what the model reads)
      siteRejectNote = `Site subtitles judged not to belong to this video: ${describeSiteVerdict(siteVerdict)}`
        + ` (criteria: ${siteRejected.reasons.join('+')}; refetched with a fresh URL ${siteAttempts} time(s), tolerance ${siteVerdict.tolerance}x)`;
    }
    if (siteSuspect && !siteRejected) {
      /**
       * **Suspect ≠ reject**. Low coverage has legitimate causes (only the intro has speech, the film itself has no dialogue);
       * rejecting it swaps real subtitles for ASR and may produce a false claim that "these aren't this video's lines".
       * But handing them over silently as complete dialogue is wrong too — hence: use + say so.
       */
      siteSuspectNote = `Site subtitles may be incomplete: ${describeSiteVerdict(siteSuspect)}`
        + ` (criteria: ${siteSuspect.soft.join('+')}; still the same after ${siteAttempts} fetch(es))`;
    }
    /**
     * **The subtitle-fetch step itself broke** (a different thing from "this video has no subtitles").
     *
     * Of `fetchOnce`'s four reasons, only `needs-login` used to be surfaced separately;
     * `no-ytdlp` / `failed` all fell through to `no-key`, which means
     * "ASR not configured, transcription never even attempted" — the user goes off to configure ASR, entirely the wrong direction (issue #86).
     * The decision now lives in `subtitleMissSource()` (pure function, unit-tested directly).
     */
    if (subtitle) {
      transcriptInfo = {
        segments: subtitle,
        source: 'subtitle',
        // When the site copy was judged someone else's, only the embedded track remains here — **must not be labeled site-cc**
        // (otherwise the manifest claims "this is the site's AI subtitle" when it is actually embedded — yet another silent lie)
        model: (remote?.ok && !siteRejected) ? `site-cc${remote.lang ? `:${remote.lang}` : ''}` : 'embedded',
      };
    } else if (!willTranscribe()) {
      // Transcription cannot happen at all (no cloud key configured) — a different thing from "ran but heard nothing".
      // The old code went withCache → null shell → asr.empty → 'asr-empty', so the manifest said
      // "ASR ran and found no speech here" — never having heard a single word, it claimed the video has no speech.
      /**
       * Site subtitles judged "not from this video", and no embedded track either — **this tier must speak for itself** (issue #99).
       * Writing `no-key` sends people off to configure ASR, which cannot fix "the site served someone else's subtitles".
       */
      transcriptInfo = siteRejected
        ? { segments: [], source: 'subtitle-mismatch', reason: 'site-subtitles-wrong-video' }
        : { segments: [], ...subtitleMissSource({ remote, willTranscribe: false }) };
    } else {
      try {
        // Chunked calls: one overlong request drags the whole set of timecodes earlier (measured: 299s arrived ~13s early).
        // Results are cached by (file, window, backend, chunk length) — otherwise textOnly pagination re-ran ASR on every page turn.
        //
        // **Backend identity must match the actual arguments** (issue #38): when hotwords aren't passed, asr.json's value is what actually runs,
        // yet the old key wrote '' — changing hotwords still hit stale cache. Now hotwords/language are resolved into the values this run will use,
        // and both the key and `transcribeLong()`'s arguments take them.
        // The `asr2|` prefix invalidates old caches (and the old backend identity in transcript-cache) naturally, no manual cleanup needed.
        const asrCfg = resolveAsrConfig();
        const asrHotwords = hotwords !== undefined ? hotwords : asrCfg.hotwords;
        // Host-local provider and cloud HTTP must use different cache identities, or they would borrow each other's sentences.
        const asrBackend = hostAsr
          ? `asr2|host:speechToText|${asrCfg.language}|${asrMaxChunk}`
          : asrBackendId({
            baseUrl: asrCfg.baseUrl, model: asrCfg.model, language: asrCfg.language,
            maxChunk: asrMaxChunk, transcript, hotwords: asrHotwords,
          });
        const asrCacheKey = await cacheKey({
          input, start: winStart, end: winStart + winDur, threshold: asrBackend,
        });
        // **Check the per-media cache first**: if a stored stretch fully covers this window, slice it out and use it directly.
        // This layer does not duplicate the cacheKey above: that key includes the window, so zooming into 20s inside an already-transcribed stretch would miss;
        // this one stores absolute times — covered means served, never transcribing the same audio twice.
        const covered = cache
          ? await cachedTranscript(input, { from: winStart, to: winStart + winDur, backend: asrBackend })
            .catch(() => null)
          : null;
        // Local ASR may need to be spun up temporarily (stopped after use) — managed only when asr.json sets manage.start.
        // **Not spun up** on a per-media cache hit: saves one model load and keeps GBs of memory free.
        if (!covered && !hostAsr) {
          // Do not pass `spawnImpl` here: this file never imports spawn,
          // so `spawnImpl: spawn` means a ReferenceError on every run, swallowed by the catch below into
          // "asr-failed · spawn is not defined" — transcripts would stay empty forever. The default lives in asr-lifecycle.
          asrLife = await ensureAsr({ baseUrl: asrCfg.baseUrl, config: asrCfg })
            .catch((e) => { if (process.env.DSH_ASR_DEBUG) console.error('[asr-lifecycle]', e.message); return null; });
        }
        // Record how many seconds ASR took: the manifest reports "this transcription took 3m12s / cache hit, 0s".
        // CPU seconds alone are meaningless (user's words: cost should read "image count × tokens + ASR seconds").
        const asrStart = Date.now();
        const asr = covered
          ? { segments: covered.segments, empty: covered.segments.length === 0, cached: true }
          : await withCache(asrCacheKey, () => (hostAsr
            ? hostAsr({
              input, ffmpegPath, start: winStart, end: winStart + winDur,
              silences, maxChunk: asrMaxChunk, language: asrCfg.language,
            })
            : transcribeLong({
              input, ffmpegPath, start: winStart, end: winStart + winDur,
              // apiKey must be passed: otherwise turning ASR off hinges on "no key", yet a local service needs no key
              silences, maxChunk: asrMaxChunk, apiKey: asrKey,
              // Pass the resolved values explicitly: otherwise transcribe re-resolves, and key and arguments may diverge
              hotwords: asrHotwords, language: asrCfg.language,
            })), { enabled: cache });
        asrSeconds = covered ? 0 : +((Date.now() - asrStart) / 1000).toFixed(1);
        asrCached = asr?.cached === true;
        if (asr && !covered && cache && asr.segments?.length) {
          // Persist as one "absolute-time stretch" so any future sub-window can be sliced out (no ASR re-run)
          await rememberTranscript(input, {
            from: winStart, to: winStart + winDur, segments: asr.segments, backend: asrBackend,
          }).catch(() => {});
        }
        if (asr) {
          // Hallucinated lines from music segments hit several cells and get copied multiple times; filter first (reported in the result, not silently dropped)
          const { kept, dropped } = filterSuspectSegments(asr.segments);
          // User dictionary correction (deterministic replacements; the replacement count is reported)
          const { segments: fixed, replaced } = applyTermMap(kept, resolveAsrConfig().terms);
          transcriptInfo = {
            ...(replaced > 0 ? { termsFixed: replaced } : {}),
            ...asr,
            // Empty results (all-music video / service up but nothing heard) must not claim to be asr — see PR #3.
            // "Didn't run because no key" is already diverted to no-key by willTranscribe() above and never reaches here.
            source: asr.empty || fixed.length === 0 ? 'asr-empty' : 'asr',
            segments: fixed,
            suspect: dropped.length,
            suspectDetail: dropped.slice(0, 3).map((d) => ({
              from: +d.from.toFixed(2), to: +d.to.toFixed(2),
              charsPerSec: d.charsPerSec, reason: d.reason,
            })),
          };
        }
      } catch (error) {
        transcriptInfo = {
          segments: [],
          source: 'asr-failed',
          // Surface the real cause — writing just "ASR call failed" would make every failure a fresh guessing game
          error: `${explainFetchError(error).slice(0, 300)}  [${hostAsr ? 'host speechToText' : describeAsrTarget()}]`,
        };
      }
    }
  } else if (transcript !== 'off' && !info.hasAudio) {
    transcriptInfo = { segments: [], source: 'no-audio' };
  } else if (transcript === 'off') {
    // **Deliberately turned off** deserves its own label too. The old version left nothing here, so the manifest looked identical to
    // "no subtitle track and ASR didn't run", leaving the model to guess whether anyone speaks in this video.
    transcriptInfo = { segments: [], source: 'off' };
  }
  // Consistency check: dialogue falling inside "judged silent" spans = two possibilities — soft speech got swallowed, or ASR made it up.
  const textInSilence = transcriptInfo?.source === 'asr'
    ? countTextInSilence(transcriptInfo.segments, silences)
    : 0;

  return {
    transcriptInfo: transcriptInfo
      ? {
        ...transcriptInfo,
        ...(subtitleNeedsLogin ? { subtitleNeedsLogin: true } : {}),
        /**
         * The site-subtitle rejection **must travel with the result** (issue #99). Attached once at the end,
         * because it applies to all three outcomes: embedded track used, ASR run, or nothing obtained.
         * Attached in only one place, the fact would evaporate on the other two paths — back to silence again.
         */
        ...(siteRejectNote ? { siteSubtitleRejected: siteRejectNote } : {}),
        /**
         * The suspect-but-used tier (#99 follow-up): attach only when **the site copy is actually the one in use** —
         * once embedded track/ASR took over, the claim no longer holds and attaching it would misstate things.
         */
        ...(siteSuspectNote && String(transcriptInfo.model ?? '').startsWith('site-cc')
          ? { siteSubtitleSuspect: siteSuspectNote } : {}),
      }
      : transcriptInfo,
    textInSilence,
    asrSeconds,
    asrCached,
    asrLife,
  };
}

/**
 * **Transcribe only, no image scanning**: for the watch-together subtitle track.
 *
 * Differs from `resolveTranscript` in exactly two ways:
 *   · does its own `resolveInput` (a page URL must land as local media first), plus one probe for hasAudio;
 *   · asks 10 extra seconds past the window (`PREFETCH_TAIL_SEC`), so mid-sentence segment boundaries get absorbed by the "full coverage" test.
 *
 * **Writes nothing beyond media/transcript**: no graph, no cells touched, no in-memory frames held.
 *
 * @returns {Promise<{ok:boolean, source:string, segments:Array, seconds:number,
 *   reason?:string, cached?:boolean}>}
 */
export async function prefetchTranscript({
  input, from, to,
  ffmpegPath, ffprobePath = DEFAULT_FFPROBE,
  hotwords, asrKey, asrMaxChunk = 45, timeoutMs = 30_000,
  fetchOptions = null, cookies = null, siteSubtitles = true, cache = true,
}) {
  const start = Math.max(0, Number(from) || 0);
  const end = Math.max(start + 0.5, Number(to) || 0);
  const t0 = Date.now();
  const done = (r) => ({ ...r, seconds: +((Date.now() - t0) / 1000).toFixed(1) });

  // 1) Site subtitles: instant when present, and more accurate than ASR
  if (siteSubtitles && /^https?:/i.test(String(input ?? ''))) {
    const remote = await fetchRemoteSubtitles({ url: input, cookies }).catch(() => null);
    if (remote?.ok && remote.segments?.length) {
      const segs = cutRange(remote.segments, start, end);
      if (segs.length > 0) {
        return done({ ok: true, source: 'subtitle', segments: segs, cached: false });
      }
    }
  }

  // 2) Local media (a page URL is downloaded/reused here, same mediaKey as the frame track)
  // cookies is prefetch's own parameter (site CC already used it); the download needs it too, or login-required videos
  // fall back to anonymous requests at this step, which can fail outright or land a low-res source.
  const fetchOpts = { ...(fetchOptions ?? {}) };
  if (cookies) fetchOpts.cookies = cookies;
  const { path: media } = await resolveInput(input, fetchOpts);
  const info = await probeVideo(media, { ffprobePath });
  if (!info.hasAudio) return done({ ok: false, source: 'no-audio', segments: [], reason: 'no-audio' });

  // 3) Embedded subtitles: same tier as in resolveTranscript (site CC → embedded subs → cache → ASR).
  // Previously it jumped straight to canTranscribe(), so videos with embedded subtitles were misreported as no-key when no ASR key was configured.
  if (info.hasSubtitle) {
    const subtitle = await extractSubtitleTrack({ input: media, ffmpegPath }).catch(() => null);
    if (subtitle) {
      const segs = cutRange(subtitle, start, end);
      return done({
        ok: segs.length > 0,
        source: 'subtitle',
        segments: segs,
        cached: false,
        ...(segs.length > 0 ? {} : { reason: 'subtitle-empty' }),
      });
    }
  }

  const asrCfg = resolveAsrConfig();
  if (!canTranscribe(asrCfg, asrKey)) {
    return done({ ok: false, source: 'no-key', segments: [], reason: 'no-key' });
  }
  const backend = asrBackendId({
    baseUrl: asrCfg.baseUrl, model: asrCfg.model, language: asrCfg.language,
    maxChunk: asrMaxChunk, transcript: 'auto',
    hotwords: hotwords !== undefined ? hotwords : asrCfg.hotwords,
  });
  // Ask for 10 extra seconds past the window and store **the wider stretch**; any later sub-window is then covered by it
  const asrTo = end + PREFETCH_TAIL_SEC;

  const covered = cache
    ? await cachedTranscript(media, { from: start, to: asrTo, backend }).catch(() => null)
    : null;
  let raw = covered?.segments ?? null;
  let cached = Boolean(covered);
  if (!raw) {
    await ensureAsr({ baseUrl: asrCfg.baseUrl, config: asrCfg }).catch(() => null);
    const key = cache ? await cacheKey({ input: media, start, end: asrTo, threshold: backend }) : null;
    // **Exceptions must be contained here**: the caller (watch-together subtitle track) uses `ok:false + reason` to decide whether to retry
    // or blacklist this segment. Let it propagate and the loop can only `.catch(()=>null)`, losing the failure reason,
    // so a dead ASR service gets rammed again on every tick (the "blacklist after 3 consecutive failures" counter never reaches 3).
    let asr = null;
    let failure = null;
    try {
      // **Overall deadline**: the AbortSignal inside `transcribe` only bounds a single request, while "port connects but never answers"
      // can leave fetch stuck on the socket for a long time (measured: bad port, 60s). The subtitle track's whole value is "arrives before the frames",
      // so a 60s stall means that track is dead — and those 60s would be paid **on every tick**.
      // Treat a timeout as "this transcription didn't happen": no blacklisting, not an error; the next tick can retry.
      asr = await withCache(key, () => Promise.race([
        transcribeLong({
          input: media, ffmpegPath, start, end: asrTo,
          silences: [], maxChunk: asrMaxChunk, apiKey: asrKey,
          hotwords: hotwords !== undefined ? hotwords : asrCfg.hotwords,
          language: asrCfg.language,
          timeoutMs,
        }),
        new Promise((_, reject) => {
          const t = setTimeout(() => reject(new Error(`timeout after ${timeoutMs} ms`)), timeoutMs);
          t.unref?.();
        }),
      ]), { enabled: cache });
    } catch (error) {
      failure = explainFetchError(error).slice(0, 200);
    }
    if (failure) {
      return done({ ok: false, source: 'asr-failed', segments: [], reason: failure });
    }
    raw = asr?.segments ?? [];
    cached = asr?.cached === true;
    if (cache && raw.length > 0) {
      await rememberTranscript(media, { from: start, to: asrTo, segments: raw, backend }).catch(() => {});
    }
  }
  // Same post-processing as pipeline: hallucination filtering + user dictionary. The cache stores **raw** sentences,
  // so both paths filter after reading them, and the results agree.
  const { kept } = filterSuspectSegments(raw);
  const { segments: fixed } = applyTermMap(kept, asrCfg.terms);
  const segments = cutRange(fixed, start, end);
  return done({
    ok: segments.length > 0,
    source: segments.length > 0 ? (cached ? 'cache' : 'asr') : 'asr-empty',
    segments,
    cached,
    ...(segments.length > 0 ? {} : { reason: 'asr-empty' }),
  });
}
