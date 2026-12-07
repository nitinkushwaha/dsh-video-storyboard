/**
 * pipeline.js — end-to-end **orchestration**: probe → scan cut points → frame picking → tiering → packing → frame extraction → compositing → manifest.
 *
 * Both the CLI (bin/storyboard.mjs) and the DSH tool (src/index.js) route through here, so two implementations can't drift apart.
 * This module only returns in-memory PNG buffers and a structured manifest; persisting them is the caller's decision.
 *
 * ## The 2026-11-01 purge
 *
 * The old version kept an entire separate system after "scan for cut points": suggest() guessed cell counts, rodt moved cells by density,
 * spreading k×k sub-frames inside each cell, measure counting frames, splitting into sheets by frame count, filling out layouts,
 * cropping dark scenes, joining tails, audio-driven detection… Every layer patched the previous layer's historical problems,
 * and in the end nobody could explain why "5 cells must become 6".
 *
 * Now there are three phases on a single straight line:
 *
 *   1. **Frame = shot**. Real cut points split segments, integral pseudo-cut points fill in between real ones; one segment per frame.
 *   2. **Tier = cut-point density**. Dense areas get small cells (1/8); long shots get large ones (1/1).
 *      `tiers.levelCurve()` computes this via docx's threshold/hysteresis state machine.
 *   3. **Layout = packing**. The tier sequence feeds `pack.solve()`, row-exact optimal; one sheet fills, then the next opens.
 *
 * There is no "cells per sheet" parameter — sheet count is an output of packing, not an input.
 */

import { cpus } from 'node:os';

import { detectContentBox, probeVideo, DEFAULT_FFMPEG, DEFAULT_FFPROBE } from './probe.js';
import { resolveInput } from './fetch.js';
import {
  packPrints, packedFps, scanShots, unpackPrints,
} from './scan.js';
// The cut-point chain (5-phase order + admission gates) is consolidated in cuts.js
import { capToOneSheet, resolveCuts } from './cuts.js';
import { tagCuts } from './flash.js';
import { rememberSegments } from './locate.js';
import { isOwned, keepAlive, scheduleStop } from './asr-lifecycle.js';
import {
  AUTO_CANDIDATES, AUTO_STRATEGY, BIN_COST, DEFAULT_BIN_COST, DEFAULT_STRATEGY, MARK_BOOST,
  READABILITY_ORDER, STRATEGIES,
  applyMarkBoost, applyStrategy, applyTierMap, autoSheetCap, shouldForceSheetCap,
  fitCanvas, pickAutoStrategy, resolveStrategy,
  framesFromBounds, integralMarks, levelAt, levelCurve, readabilityOf, tierHistogram, thresholdsFor,
  needsTimeFloor, splitStaticShots, STATIC_SHOT_MAX_FRAMES, STATIC_SHOT_MAX_SEC,
} from './tiers.js';
import { solve, toRects } from './pack.js';
import { remember } from './memory.js';
import { analyzeAudio, describeAudio, hasAudibleSamples } from './audio.js';
import { alignCells, resolveAsrConfig } from './asr.js';
import { resolveTranscript } from './transcript-pass.js';
import { cacheKey, withCache } from './cache.js';
import { pruneStorage } from './storage.js';
import { saveCells } from './cells.js';
import { ffmpegVersion, sha256File } from './provenance.js';
import { findInjection } from './injection.js';
import { addAudioStrip, addSheetHeader, clock, composePacked, encodePngBuffer } from './sheet.js';
import { extractFrameWithFallback, extractFramesBatched, mapPool } from './frames.js';
import { correctByOnScreenSubs } from './ocr-subs.js';
import { resolveHwaccel } from './hwaccel.js';
import {
  DEFAULT_SCENE_DETECTOR, liquidDecision, normalizeSceneDetector, openFrameTap,
  SCENE_DETECTORS, sceneAlgorithmLabel, shadowLogPath, shadowPass,
} from './shadow.js';

export const PICK_MODES = ['sharp', 'mid', 'thumb'];// Only two modes: timecodes are not burned into the image — they occupy pixels and blur first under compression, while the manifest already carries timecodes at 0.01 s precision.
// (Historically `index+time` was listed in the parameter table but never implemented — an option that would fail silently.)
export const BURN_MODES = ['index', 'none'];

/**
 * @param {object} opts
 * @param {string} opts.input Video path
 * @param {number} [opts.from] Window start (seconds)
 * @param {number} [opts.to] Window end (seconds)
 * @param {number|'auto'} [opts.threshold] Cut-point threshold
 * @param {number} [opts.scanGap] Seconds for merging nearby cut points (0 = disabled)
 * @param {'auto'|'compact'|'standard'|'native'|'skim'|'full'|'brief'} [opts.strategy] Tier up/down strategy
 *   (legacy names quality/balanced/saver/frugal/thrifty/ultra are still accepted; see STRATEGY_ALIASES in tiers.js)
 * @param {number} [opts.maxFrames] Maximum frames to take (beyond that, merge the shortest segments)
 * @param {number} [opts.budget] Per-image pixel budget (never exceeds 1300×1300 = 1.69M)
 * @param {'sharp'|'mid'|'thumb'} [opts.pick]
 * @param {'index'|'none'} [opts.burn]
 * @param {(p:object)=>void} [opts.onProgress]
 */
// The acceptance criteria for extra marks on ultra-static footage moved with the cut-point chain to cuts.js (see its phase table).
// This re-export keeps external import paths unchanged (test/spike-fallback.test.mjs depends on it).
export { shouldTakeSpikes } from './cuts.js';

/** Letterbox significance threshold: reported the same way as `padX/padY` in the manifest; a one-or-two pixel difference doesn't count as "letterboxed". */
const SIGNIFICANT_PAD = 0.005;
/** Remote-probe budget: ffprobe 3 s, content-box detection 4 s (shared across sampling points). */
const REMOTE_PROBE_MS = 3_000;
const REMOTE_BOX_MS = 4_000;
/** Allowed aspect difference between the remote content box and the layout ratio: 1%. */
const REMOTE_ASPECT_TOLERANCE = 0.01;

const REMOTE_COVER = Object.freeze({ remoteCrop: null, remoteFit: 'cover' });
const REMOTE_CONTAIN = Object.freeze({ remoteCrop: null, remoteFit: 'contain' });

const isFullFrameBox = (box, width, height) => Boolean(box)
  && box.x === 0 && box.y === 0 && box.w === width && box.h === height;

/**
 * The remote box must be directly feedable to `crop=w:h:x:y`: non-negative, at least 2 px, within bounds.
 * Detectors occasionally emit NaN / negative coordinates / out-of-bounds boxes; prefer discarding those.
 */
function isUsableRemoteBox(box, width, height) {
  if (!box) return false;
  const values = [box.x, box.y, box.w, box.h];
  if (!values.every((v) => Number.isFinite(v))) return false;
  if (box.x < 0 || box.y < 0) return false;
  if (box.w < 2 || box.h < 2) return false;
  if (box.x + box.w > width || box.y + box.h > height) return false;
  return true;
}

/**
 * Picks a crop strategy for the **remote HD stream** (computed once per call, shared by all cells).
 *
 * Branches (one-to-one with the table in fix plan §2):
 *  - No remote HD URL / no contentBox / scan copy has no significant letterboxing → plain cover, **no extra probing at all**;
 *  - Scan copy has real letterboxing → re-probe dimensions on the HD stream, re-detect the content box:
 *      · Box valid and aspect matches the layout → crop with the **HD-coordinate** box, then cover;
 *      · Probe failed / box invalid / aspect mismatch → no crop, `contain` to preserve the full frame;
 *      · HD stream itself has no letterboxing → fall back to plain cover.
 *
 * Why not just scale by a ratio: platforms may pad different resolutions differently; matching outer-frame aspect does not imply matching inner frame.
 *
 * @returns {Promise<{remoteCrop: {x:number,y:number,w:number,h:number}|null, remoteFit: 'cover'|'contain'}>}
 */
export async function prepareRemoteCrop({
  remoteFrame,
  contentBox,
  padX = 0,
  padY = 0,
  viewAspect = 0,
  duration = 0,
  ffprobePath = DEFAULT_FFPROBE,
  ffmpegPath = DEFAULT_FFMPEG,
  enabled = true,
}) {
  if (!enabled || !remoteFrame?.uri || !contentBox) return REMOTE_COVER;
  if (!(padX > SIGNIFICANT_PAD || padY > SIGNIFICANT_PAD)) return REMOTE_COVER;

  try {
    const probe = await probeVideo(remoteFrame.uri, {
      ffprobePath, http: remoteFrame.http, timeoutMs: REMOTE_PROBE_MS,
    });
    const width = Number(probe?.width);
    const height = Number(probe?.height);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      return REMOTE_CONTAIN;
    }
    // Streams with non-right-angle rotation: ffmpeg's default rotation behavior doesn't match the detected box — don't risk it
    if (Math.abs(Number(probe?.rotation) || 0) % 90 !== 0) return REMOTE_CONTAIN;
    // Same for non-square pixels: cropdetect reports sampled pixels, one layer away from display geometry
    if (Number(probe?.sar) > 0 && Math.abs(Number(probe.sar) - 1) > 1e-3) return REMOTE_CONTAIN;

    const box = await detectContentBox({
      input: remoteFrame.uri,
      width,
      height,
      duration: Number(probe?.duration) > 0 ? Number(probe.duration) : duration,
      ffmpegPath,
      http: remoteFrame.http,
      timeoutMs: REMOTE_BOX_MS,
      strict: true,
    });
    if (!isUsableRemoteBox(box, width, height)) return REMOTE_CONTAIN;
    if (isFullFrameBox(box, width, height)) return REMOTE_COVER;

    const aspect = box.w / box.h;
    if (!(viewAspect > 0) || Math.abs(aspect - viewAspect) / viewAspect > REMOTE_ASPECT_TOLERANCE) {
      return REMOTE_CONTAIN;
    }
    return { remoteCrop: box, remoteFit: 'cover' };
  } catch {
    // Any probe-stage failure never blocks output: the HD frame is taken as-is, just not cropped
    return REMOTE_CONTAIN;
  }
}

export async function runStoryboard(opts) {
  const {
    input: inputRaw,
    from = 0,
    to,
    threshold = 'auto',
    // **Cut-point neighbor merging is off by default**: the legacy 0.35 s would squash "18 flash shots in 3 seconds" down to 4 cuts.
    // The tier algorithm already uses density to compact fast-cut regions into small cells; no need to throw away half the cut points at scan time.
    // Exception: `thrifty` (the luck tier) ships its own `defaultScanGap: 0.35`, see capGap below.
    scanGap = 0,
    refineBursts = true,
    // Scoring basis: 'mc' (default, motion-compensated ratio) | 'abs' (legacy whole-frame average difference). See scan.js header comment.
    scanMode = 'mc',
    // Cut-point decision floor (0–255 scale). null = per-basis default (mc: 80 / abs: 12).
    // **This is the entry point for "how should this footage be cut"**: 80 suits documentaries/film (long shots, sparse editing),
    // 60 suits short-form/rapid-cut content (average shot <3 s). Measured on SHOT 27: 60 vs 80 gives recall +10 points,
    // cut count +13%; the BBC episode goes the other way, 60 vs 80 loses 3.2 points. No single constant satisfies both,
    // so the choice is delegated to the caller (model/user) based on footage type; see tool-spec notes.
    cutFloor = null,
    /**
     * Frame-taking algorithm (that dropdown on the settings page): `lnn` (default, CfC cut-point model) / `hsv` (pixel differencing) /
     * `shadow` (runs the model side by side but **only logs**; boundaries still come from hsv).
     *
     * The default is `lnn` (`shadow.js:DEFAULT_SCENE_DETECTOR`) — changed by user decision on 2026-11-22.
     * The cost is a degraded fade-in/black-opening segment, so `hsv` must remain a one-click fallback.
     * Model points carry a safety gate: if the run fails, yields 0 cuts, or fewer than 40% of hsv's cuts (wrong domain), fall back to hsv
     * and record `requested/applied/note` in the manifest. See `liquidDecision` in `shadow.js`.
     */
    sceneDetector = DEFAULT_SCENE_DETECTOR,
    /**
     * Note read from the config layer (`readSceneConfig().note`).
     *
     * Typical case: `~/.dsh/video.json` contains `"sceneDetector": "canny"` — `readSceneConfig`
     * doesn't recognize that name, so it **runs the default algorithm** and generates a note; previously board only passed
     * the normalized `mode`, dropping that note, so all the user saw was "misspelled algorithm name and nothing happened".
     */
    sceneNote: configSceneNote = null,
    /** Model path. Empty = use the **bundled model** (`shadow.js:BUNDLED_MODEL`); only overrides when set. */
    liquidModel = null,
    /** shadow's downsampling stride. >1 only supports divergence rate (`s_adj` gets raised, `theta` doesn't hold). */
    shadowStride = 1,
    /** shadow log path. Empty = `cacheDir()/shadow-cuts.jsonl`. */
    shadowLog = null,
    /**
     * Where the model pass gets its frames.
     *   `tap` (default)  Feeds the model during scanning; **the model no longer decodes separately** (measured: whole chain 6777ms → ≈2000ms / 60s)
     *   `decode`         Legacy behavior: the model decodes again on its own. Use to roll back just this item.
     */
    shadowFrames = 'tap',
    // Frame extraction concurrency: each ffmpeg decodes one frame, fully independent. Measured on 154 frames (16-core i9-12900HX):
    // 4 lanes 9.65s / 8 lanes 6.58s / 12 lanes 5.68s / 16 lanes 5.56s / 24 lanes 6.44s (beyond 16 the cores are contended).
    // Take 0.75× core count: 16 cores → 12, 14% faster than 8, without 24's thrashing of disk and memory bandwidth.
    frameConcurrency = Math.min(12, Math.max(2, Math.floor(cpus().length * 0.75))),
    strategy: strategyRaw = DEFAULT_STRATEGY,
    // Dry run only: scan + packing, **no frame extraction, no images, no transcript**. Lets the caller see
    // "how many cuts this segment has and how many images each tier needs" before spending the first image. The scan is cached,
    // so a second call is cheap.
    planOnly = false,
    // **0 = no cap**. Frame count follows cut points: a feature film with thousands of cuts gets thousands of frames; the user accepts the decode time.
    maxFrames = 0,
    // Sheet cap: zoom / watch-along need **a single image**; overview defaults to no cap either (many frames naturally make many sheets).
    maxSheets = 0,
    // Minimum frames to take: for zoom / watch-along ("short window + possibly one long shot") cut points alone would yield only 1 frame.
    // If fewer, split the longest segment into equal parts (topping up to minFrames) so "watch this part" always has a few images.
    minFrames = 0,
    // 'auto' = give all frames the ceil(sqrt(frameCount)) tier (zoom uses this: n frames fill exactly one sqrt(n)×sqrt(n) image)
    uniformTier = null,
    // Tier remap table: `{1:3, 5:4, 6:4}` — applied after strategy; whatever the caller says goes (unlisted tiers are kept as-is)
    tierMap = null,
    // Which of the seven-threshold sets to use: `docx` (default) / `perceptual` (calibrated on human instantaneous visual memory).
    // See PERCEPTUAL_THRESHOLDS in tiers.js — the same frames under this table pack into fewer, smaller cells.
    tierCurve = null,
    /**
     * Frame-rate normalization (`storyboard.timeNormalize` in `~/.dsh/video.json`, on by default).
     *
     * Off = legacy basis: window width fixed at 100 frames, so a 60fps source's window covers only 1.67 s,
     * computed density is half of 30fps's, and tiers land 2 levels low overall (cell area differs 4x).
     * See the comparison table in the `tiers.js` header comment.
     */
    timeNormalize = true,
    // Integral frame picking (pseudo-cut points): between real cut points, insert sampling points by the "time integral of visual change rate"; trigger on accumulation, reset to zero at each trigger.
    integral = true,
    integralSeconds = 6,
    pick = 'mid',
    burn = 'index',
    transcript = 'auto',
    transcriptFile,
    sourceHash = false,
    frameSource = null,
    fetchOptions = null,
    audioStrip = true,
    asrMaxChunk = 45,
    hotwords,
    ocr = false,
    asrKey,
    // ASR adapter passed in when the tool layer detects a host speechToText; CLI / headless hosts don't pass it, behavior unchanged.
    hostAsr = null,
    asrIdleMs = null,
    cache = true,
    textOnly = false,
    precomputed = null,
    // Image geometry: pixel budget / canvas side cap. Both are finalized in board.js and passed in.
    // The 640k here only serves callers bypassing board to call runStoryboard directly;
    // board / zoom / watch-along always pass explicit values.
    budget = 640_000,
    // When the floor raised the budget, the caller's original value (manifest bookkeeping only,
    // not used in calculations)
    budgetFloorRaisedFrom = null,
    maxCanvasSide = 800,
    // With only `from` given, the next segment is inferred automatically: segment seconds.
    // 0 = run to the end of the video (default for short clips).
    segment = 0,
    encode = true,
    ffmpegPath = DEFAULT_FFMPEG,
    ffprobePath = DEFAULT_FFPROBE,
    onProgress,
  } = opts;
  if (!inputRaw) throw new Error('input is required');
  if (!PICK_MODES.includes(pick)) throw new RangeError(`pick must be one of ${PICK_MODES.join('/')}`);
  if (!BURN_MODES.includes(burn)) throw new RangeError(`burn must be one of ${BURN_MODES.join('/')}`);
  // Old names (quality / balanced / saver / frugal / thrifty / ultra) are remapped here, without error
  const resolvedStrategy = resolveStrategy(strategyRaw);
  // `auto` is not a size strategy but a decision maker: first compute frames and tiers as "compact",
  // then pickAutoStrategy chooses among compact/standard/full (see the auto section below).
  const autoStrategy = resolvedStrategy === AUTO_STRATEGY;
  const strategy = autoStrategy ? DEFAULT_STRATEGY : resolvedStrategy;
  if (!STRATEGIES[strategy]) {
    throw new RangeError(`strategy must be one of ${[AUTO_STRATEGY, ...Object.keys(STRATEGIES)].join(' / ')}`
      + ` (old names quality/balanced/saver/frugal/thrifty/ultra still accepted)`);
  }
  // Minimum scan gap: the caller's explicit value wins, else the strategy default
  // (only thrifty, the luck tier, ships 0.35)
  const capGap = Number(scanGap) > 0
    ? Number(scanGap)
    : (STRATEGIES[strategy]?.defaultScanGap ?? 0);
  // 0 = unlimited (an explicit user choice for long videos). Only positive numbers act as a cap;
  // NaN also means unlimited.
  // Do not write `|| 96` — it would turn "no limit" into "96 frames", the exact complaint about
  // the previous release.
  const capFrames = Number.isFinite(Number(maxFrames)) && Number(maxFrames) > 0
    ? Math.min(10_000, Math.round(Number(maxFrames)))
    : Infinity;
  const capSheets = Number.isFinite(Number(maxSheets)) && Number(maxSheets) > 0
    ? Math.min(64, Math.round(Number(maxSheets)))
    : Infinity;

  const resolved = await resolveInput(inputRaw, { ...(fetchOptions ?? {}), ffmpegPath });
  const input = resolved.path;
  const sourceInfo = resolved.source;
  // zoom grabs frames from the hi-res URL; it must be able to fall back to local low-res, so record
  // "preferred source" only — never replace input
  const remoteFrame = frameSource?.uri
    ? { uri: frameSource.uri, http: { userAgent: frameSource.userAgent, referer: frameSource.referer } }
    : null;

  const info = { ...(await probeVideo(input, { ffprobePath })), path: input };
  const [ffmpeg, sha256] = await Promise.all([
    ffmpegVersion(ffmpegPath),
    sourceHash ? sha256File(input).catch(() => 'unavailable') : Promise.resolve(null),
  ]);
  const provenance = { ...(ffmpeg ? { ffmpeg } : {}), ...(sourceHash ? { sha256 } : {}) };
  const winStart = Math.max(0, Math.min(Number(from) || 0, Math.max(0, info.duration - 0.2)));
  const segSec = Number(segment) > 0
    ? Math.max(1, Math.round(Number(segment)))
    : (winStart > 0 ? 300 : 0);
  const autoWindow = !(Number(to) > 0) && segSec > 0;
  const winEnd = Math.min(
    info.duration,
    Number(to) > 0 ? Number(to) : (autoWindow ? winStart + segSec : info.duration),
  );
  const winDur = Math.max(0.2, winEnd - winStart);

  /**
   * The rectangle of the frame that actually holds content (letterbox removed). When portrait
   * footage sits inside a landscape container, forty percent of the paid pixels are black —
   * detect it, crop it, and let canvas aspect follow the content.
   *
   * Three boundaries:
   *   - remote URLs are not probed (ffmpeg URL grabs need UA/Referer context we don't have here);
   *   - any failure counts as "no letterbox" — better to keep it than crop blindly;
   *   - only fully-bounded boxes count: `detectContentBox` sanity-checks that internally.
   */
  const contentBox = /^https?:/i.test(String(input)) ? null : await detectContentBox({
    input, width: info.width, height: info.height, duration: info.duration, ffmpegPath,
  }).catch(() => null);
  const padX = contentBox ? Math.max(0, (info.width - contentBox.w) / info.width) : 0;
  const padY = contentBox ? Math.max(0, (info.height - contentBox.h) / info.height) : 0;
  // Canvas aspect follows the content; without letterboxing it is simply info.aspect
  const viewAspect = contentBox ? contentBox.w / contentBox.h : info.aspect;

  /**
   * Crop policy for hi-res frame grabs — meaningful only when a hi-res direct URL exists.
   *
   * The scan's contentBox lives in the SCAN coordinate system; the hi-res stream is a different
   * stream whose size often differs by 2-3x. Splicing it straight into the hi-res filter = grabbing
   * just the top-left region and scaling up (the bug fixed in this change).
   * With no significant letterbox there is no box at all: plain cover, zero extra probing.
   */
  const { remoteCrop, remoteFit } = await prepareRemoteCrop({
    remoteFrame,
    contentBox,
    padX,
    padY,
    viewAspect,
    duration: info.duration,
    ffprobePath,
    ffmpegPath,
    enabled: !textOnly && !planOnly,
  });

  let asrLife = null;
  let asrSeconds = null;
  let asrCached = null;

  const timing = {};
  let _t = Date.now();
  const mark = (name) => { timing[name] = ((Date.now() - _t) / 1000); _t = Date.now(); };

  // ---- Audio measurement (no model: loudness + silence). Exists only for the strip on the image;
  // no longer participates in layout.
  //
  // Runs serially BEFORE the scan (parallel was tried and is slower): two ffmpeg processes fight
  // the scan's cuda decode for IO and CPU — measured, parallel pushed scan from 2.2s to 3.7s while
  // audio alone is only 0.9s, a net loss of 0.6s. 0.9s is already the floor (each ffmpeg startup
  // costs ~240ms); no point optimizing further.
  const needAudio = info.hasAudio && !textOnly && !planOnly && audioStrip !== false;
  const audio = needAudio
    ? await analyzeAudio({ input, ffmpegPath, start: winStart, end: winStart + winDur })
    : null;
  const stripAudio = audioStrip !== false ? audio : null;
  const silences = audio?.silences ?? [];
  mark('audio');

  // Transcription runs concurrently with the scan: it depends only on audio-silence positions,
  // not cut points.
  // planOnly is the "just tell me how many cuts" dry run: it doesn't even need dialogue, so
  // transcription is switched off outright (otherwise a full ASR round would block it).
  const transcriptP = resolveTranscript({
    input, info, sourceInfo, fetchOptions, transcript: planOnly ? 'off' : transcript, transcriptFile,
    winStart, winDur, silences, ffmpegPath, hotwords, asrKey, asrMaxChunk, cache, hostAsr,
  }).then((r) => {
    asrLife = r.asrLife;
    asrSeconds = r.asrSeconds;
    asrCached = r.asrCached;
    return { transcriptInfo: r.transcriptInfo, textInSilence: r.textInSilence };
  });

  // Scan results are cached by (file, window, threshold policy): zoom after a storyboard run reuses them directly
  const key = cache ? await cacheKey({
    input, start: winStart, end: winStart + winDur, threshold, minGap: capGap,
    // The cut floor must be part of the key: it directly determines cuts. Leaving it out means
    // "changed a parameter, got the previous run's cache" — minGap hit this exact pit
    // (see the cacheKey comment).
    cutFloor,
  }) : null;
  let scanMeans = null;
  let scanPrints = null;
  let printFps = 0;
  let hwaccelUsed = null;
  /**
   * The three scene-detector modes, resolved BEFORE the scan (whether the frame tap opens
   * depends on it).
   *
   * Values: `lnn` (default) / `hsv` / `shadow` (log-only).
   * Both `lnn` and `liquid` are accepted; normalization (including "empty value -> default") lives
   * in one place, `shadow.js:normalizeSceneDetector` — a hand-rolled `wantedScene === 'liquid'`
   * check used to live here, and adding an alias without updating it meant "asked for lnn,
   * still ran hsv".
   */
  const wantedScene = String(sceneDetector ?? '').trim().toLowerCase();
  const sceneMode = normalizeSceneDetector(wantedScene);
  /**
   * Frame tap: the scan pass also feeds frames to the model so it needn't decode again
   * (see `shadow.openFrameTap`).
   *
   * Must be opened BEFORE the scan. Open in every case except three: `hsv` (default, zero
   * overhead), plan-only / text-only (those paths never run the model), and an explicit
   * `shadowFrames: 'decode'` (rollback switch).
   *
   * On model load failure `tap.md` and `onFrame` are null — the scan proceeds as usual,
   * and the later `shadowPass` loads it once more itself, recording `ok:false`.
   */
  let frameTap = null;
  // With `precomputed` there is no scan and hence no frames to feed; the model never runs
  // (see the takeover note below), so don't even load it — a wasted 210KB read.
  if (sceneMode !== 'hsv' && !planOnly && !textOnly && !precomputed && shadowFrames !== 'decode') {
    frameTap = await openFrameTap({
      modelPath: liquidModel,
      fps: info.fps,
      stride: shadowStride,
      estimate: Number.isFinite(winDur) ? Math.ceil((winDur * info.fps) / Math.max(1, shadowStride)) + 8 : 4096,
    });
  }
  const scan = precomputed
    ? {
      cuts: (precomputed.cuts ?? []).filter((c) => c.t >= winStart && c.t < winStart + winDur),
      summary: precomputed.summary ?? { frames: 0, p90: 0, p99: 0 },
      threshold: precomputed.threshold ?? threshold,
      cached: false,
      reused: true,
      ...(Array.isArray(precomputed.prints) ? { printsRaw: precomputed.prints } : {}),
    }
    : await withCache(key, async () => {
      // Hardware decoding serves exactly one thing: whole-stream sequential decode (see hwaccel.js).
      // It sits inside the cache callback: on a cache hit zero decoding happens — probing alone
      // would be 300ms wasted.
      const hwaccel = await resolveHwaccel({ ffmpegPath, input });
      hwaccelUsed = hwaccel;
      const s = await scanShots({
        input, fps: info.fps, threshold, start: winStart, end: winStart + winDur,
        minGap: capGap, ffmpegPath, hwaccel, onProgress,
        // Attach the frame tap only when the model is actually on; under `hsv` it is null, so the scan
        // gains not a single extra branch
        ...(frameTap?.onFrame ? { onFrame: frameTap.onFrame } : {}),
        // Motion-compensated scoring (see scan.js header and docs/REFERENCES.md):
        // short-form 69.8->74.4, documentary 86.1->89.4; per-frame scoring cost 0.04->0.155ms
        // (+5% over the whole scan). To restore the old baseline: runStoryboard({ scanMode: 'abs' }).
        scoreMode: scanMode,
        ...(Number.isFinite(Number(cutFloor)) && Number(cutFloor) > 0
          ? { minCutScore: Number(cutFloor) }
          : {}),
      });
      scanMeans = s.means;
      scanPrints = s.prints;
      return {
        cuts: s.cuts, stats: s.stats, frames: s.frames,
        threshold: s.threshold, degraded: s.degraded, summary: s.summary,
        printPack: s.prints?.length ? packPrints(s.prints, info.fps) : null,
      };
    }, { enabled: cache });
  if (scanPrints?.length) {
    printFps = info.fps;
  } else if (scan.printPack) {
    scanPrints = unpackPrints(scan.printPack);
    printFps = packedFps(scan.printPack, info.fps);
  } else if (scan.printsRaw) {
    scanPrints = scan.printsRaw;
    printFps = info.fps;
  }
  if (cache && !scan.cached && !precomputed) await pruneStorage();
  mark('scan');

  if (isOwned()) keepAlive();
  let cuts = scan.cuts;

  // ================================================================ Cut-point chain
  // All five stages are orchestrated in cuts.js (it holds the order table and the "no inserting
  // steps" rule). This file only feeds context in — do not add more "modify cuts" steps here.
  const cutChain = resolveCuts({
    scan, scanMode, capGap, strategy, refineBursts, textOnly, precomputed,
    fps: info.fps, winStart, winDur,
    prints: scanPrints, means: scanMeans,
  });
  cuts = cutChain.cuts;
  const refinedBursts = cutChain.refinedBursts;
  const trace = cutChain.trace;
  if (hwaccelUsed) trace.unshift(`hwaccel:${hwaccelUsed}`);

  /* ================================================================ Scene detector
   * Three modes (`sceneDetector` in `~/.dsh/video.json`):
   *
   *   hsv     existing behavior, unchanged (default)
   *   shadow  CfC's `cut` head runs alongside hsv, writing one JSONL line only; `cuts` untouched
   *   liquid  boundaries come from the model, with a fallback gate (`liquidDecision`) —
   *           on model failure, 0 cuts, or fewer than 40% of hsv's count, revert to hsv with a reason
   *
   * Both modes share one model inference (`shadowPass`), so liquid keeps the same logging:
   * "why cuts were / weren't made this run" must be traceable afterward, or liquid is a black box.
   *
   * Runs after `resolveCuts`: the comparison targets the cuts actually handed to layout, not the
   * coarse scan — refinement / near-silent patch cuts visibly change cut count and positions, so
   * comparing against the coarse scan underestimates divergence.
   * `shadowPass` never throws (it records `ok:false` itself), so no try is needed here.
   *
   * `wantedScene` / `sceneMode` are computed above (before the frame tap); no recomputation here.
   */
  let sceneApplied = 'hsv';
  /**
   * The manifest's "why this algorithm ended up in charge". Three sources, by priority:
   *   1. an unrecognized name in config (`readSceneConfig` already wrote the note; board passes
   *      it through);
   *   2. an unrecognized `sceneDetector` passed straight by the caller (only reachable when
   *      bypassing board);
   *   3. appended later on model takeover / downgrade (`sceneNote = sceneNote ?? ...`).
   *
   * Case 2 used to test `sceneMode === 'hsv'`, but the default algorithm had become lnn — that
   * branch never fired, so a misspelled name was silent at every entry point. The sentence's
   * subject now names the algorithm actually in effect.
   */
  let sceneNote = configSceneNote
    ?? (wantedScene && !SCENE_DETECTORS.includes(wantedScene)
      ? `Unrecognized sceneDetector: ${wantedScene}; running as ${sceneAlgorithmLabel(sceneMode)} this time`
      : null);
  let shadowInfo = null;
  let scenePred = null;
  if (sceneMode !== 'hsv') {
    if (precomputed) {
      /**
       * The `precomputed` contract is "cuts come from the caller; `resolveCuts` returns them as-is
       * and runs no stage" (see the comment at `cuts.js:resolveCuts`). Model takeover happens
       * AFTER that — unchecked, the 2 injected cuts would be swapped for the model's dozen,
       * hollowing out the contract.
       *
       * This pit was hit in practice: once lnn became default, `precomputed`'s 2 cuts turned
       * straight into 12. So skip the model entirely: frame reuse has nothing to reuse (no scan),
       * and decoding again just for a log entry isn't worth it.
       */
      shadowInfo = { ok: false, skipped: 'precomputed' };
      sceneNote = sceneNote ?? 'cuts provided by precomputed; model takeover skipped';
    } else if (planOnly || textOnly) {
      // No model and no log: these two paths have no "finished processing a clip" moment
      shadowInfo = { ok: false, skipped: planOnly ? 'plan-only' : 'text-only' };
      sceneNote = sceneNote ?? `plan-only/text-only mode skips the model (${shadowInfo.skipped}); hsv used for this run`;
    } else {
      const logPath = shadowLog || shadowLogPath();
      shadowInfo = await shadowPass({
        input, fps: info.fps, start: winStart, end: winStart + winDur,
        duration: info.duration, frames: scan.frames ?? null,
        cuts, thetaHsv: scan.threshold ?? null,
        modelPath: liquidModel, stride: shadowStride,
        logPath, ffmpegPath,
        tap: frameTap,
        // Used only on the self-decode path; same tier as the scan so cache hits and misses don't yield two pixel sets
        hwaccel: hwaccelUsed,
      });
      scenePred = shadowInfo.pred ?? null;
      shadowInfo = { ...shadowInfo, log: logPath };
      mark('shadow');

      if (sceneMode === 'liquid') {
        const verdict = liquidDecision({
          ok: shadowInfo.ok === true,
          cutsHsv: shadowInfo.cutsHsv ?? cuts.length,
          cutsLiquid: shadowInfo.cutsLiquid ?? 0,
          error: shadowInfo.error ?? null,
        });
        if (!verdict.accept) {
          sceneNote = verdict.reason;
          trace.push('scene:liquid-reject');
        } else if (!scenePred) {
          sceneNote = 'model produced points but no cuts; falling back to hsv';
        } else {
          /**
           * Takeover: replace `cuts` with the model's points, then apply only "cap cuts into one
           * sheet" (`capToOneSheet`) plus the type tags.
           *
           * Why not run the whole `resolveCuts`: that chain's near-silent patch cuts / burst
           * refinement are hsv patches (they re-derive cut points from `scan.stats`), so rerunning
           * it would drag the model's result back toward hsv. "Fit in one sheet" is a layout
           * concern, independent of who found the cuts — keep it, or thrifty would blow up into
           * many sheets.
           *
           * Timeline: `pred` is window-relative while the pipeline speaks in absolute time, so add
           * `winStart` back.
           */
          const absModel = scenePred.map((p) => ({
            t: +(p.t + winStart).toFixed(3),
            score: Number.isFinite(p.score) ? p.score : 0,
          }));
          const capped = capToOneSheet(absModel, { strategy, capGap });
          let next = capped.cuts;
          // The hsv chain's trace (near-silent patch cuts / burst refinement / merging) no longer matches
          // the current cuts; keep only the hwaccel entry
          const kept = trace.filter((x) => x.startsWith('hwaccel:'));
          trace.length = 0;
          trace.push(...kept);
          if (capped.trace) trace.push(`scene:${capped.trace}`);
          if (!textOnly && Array.isArray(scanPrints) && scanPrints.length) {
            next = tagCuts(next, {
              prints: scanPrints, means: scanMeans, fps: info.fps,
              scores: scan.stats?.map((s) => s.score),
            });
          }
          trace.push(`scene:liquid:${cuts.length}->${next.length}`);
          cuts = next;
          refinedBursts.length = 0;   // the hsv chain's burst-scan results no longer match the current cuts
          sceneApplied = 'liquid';
        }
      }
    }
  }

  // ---- Transcript: explicit file > subtitle track > ASR; with none of them, skip silently
  // (a storyboard run must never fail over this)
  const transcriptResult = await transcriptP;
  let { transcriptInfo } = transcriptResult;
  const { textInSilence } = transcriptResult;
  let ocrReport = null;
  if (ocr && transcriptInfo?.source === 'asr' && (transcriptInfo.segments?.length ?? 0) > 0) {
    ocrReport = await correctByOnScreenSubs({
      input, winStart, winDur, ffmpegPath, segments: transcriptInfo.segments, remoteFrame,
      sourceCopyHeight: sourceInfo ? (sourceInfo.scanActual ?? sourceInfo.scanHeight ?? null) : null,
    }).catch((e) => {
      if (process.env.DSH_OCR_DEBUG) console.error('[ocr]', e?.message ?? e);
      return { status: 'failed', reason: String(e?.message ?? e).slice(0, 160) };
    });
    if (ocrReport?.status === 'applied' && ocrReport.fixed > 0) {
      transcriptInfo = { ...transcriptInfo, segments: ocrReport.segments, ocrFixed: ocrReport.fixed };
    }
    delete ocrReport.segments;
  }
  const relSegments = (transcriptInfo?.segments ?? [])
    .map((seg) => ({ ...seg, from: seg.from - winStart, to: seg.to - winStart }))
    .filter((seg) => seg.to > 0 && seg.from < winDur);
  const transcriptChars = relSegments.reduce((n, seg) => n + String(seg.text ?? '').length, 0);
  /**
   * Transcript -> `locate.js`'s in-process cache (`video_locate` depends entirely on it).
   *
   * This used to be only `import { rememberSegments }`, never called anywhere in the file — so
   * `recallSegments()` always got null and `video_locate` still reported "no transcript available"
   * right after a storyboard run (#94). It lives here because every image-producing path passes
   * through this point.
   *
   * Two conventions must not change:
   *   - key is `input` (the absolute path from `resolveInput()`); the counterpart is
   *     `tools/locate.js`'s `recallSegments(resolved.path)`;
   *   - value is `transcriptInfo.segments` (**absolute timeline**). `relSegments` has already had
   *     `winStart` subtracted; feeding it to locate would shift every matched time a full window
   *     earlier.
   */
  if (transcriptInfo?.segments?.length) rememberSegments(input, transcriptInfo.segments);
  const externalSource = sourceInfo?.url ?? info.path ?? null;
  const suspectInjection = findInjection(
    [
      ...(sourceInfo?.title ? [{ text: sourceInfo.title }] : []),
      ...relSegments,
    ],
    { source: externalSource },
  );

  /* ================================================================ New pipeline stage */

  // ---- 1) Integral sampling (pseudo-cuts): added only between real cuts — real cuts are boundaries themselves
  const absCuts = cuts.map((c) => c.t);
  // The barest tier skips pseudo-cuts: those frames exist because "the picture keeps changing";
  // a money-saving tier shouldn't pay to grab more of them
  const wantIntegral = integral && !STRATEGIES[strategy]?.noIntegral;
  const sampleMarks = wantIntegral && scan.stats?.length
    ? integralMarks({
      duration: winDur,
      series: scan.stats,
      cuts: absCuts,
      start: winStart,
      equivSeconds: integralSeconds,
      fps: info.fps,          // thresholds are absolute; the frame duration must be known (see integralMarks)
    })
    : [];

  // ---- 2) frames = shots (+ sub-segments split at integral sample points), 3) tiers, 4) layout
  //
  // These three must happen together: the frame count shapes the tier sequence, and the tier
  // sequence decides the sheet count. So when the caller asks for "at most N images" (zoom and
  // watch-along both take one), the only lever is fewer frames repacked — trailing sheets cannot
  // be trimmed afterward, or the last cell would cover half a minute with a single frame.
  const curve = levelCurve({
    duration: winDur, fps: info.fps, cuts: absCuts, thresholds: thresholdsFor(tierCurve),
    timeNormalize,
  });
  const canvas = fitCanvas(viewAspect, { maxSide: maxCanvasSide, budget });
  // Layout keeps "fill by rows" (fillRows: true): relaxing it raises the fill rate but the sheet
  // count climbs (5 -> 7) — optimizing the wrong thing. A sheet's cost is its own pixels
  // (tiers.imageTokens): one more sheet adds another pixel floor plus fill loss, so "one fewer
  // sheet" still wins; just stop treating that as a constant. `fillRows:false` stays available
  // to callers.
  //
  // PACK / activeStrategy are mutable: auto packs the same frames under each candidate before
  // choosing, so build() reads the currently active pair rather than one nailed down in a closure.
  // After changing it here, restore activeStrategy/PACK to the finally chosen pair —
  // trimTail / fillGaps below still use them.
  const packFor = (name) => ({ binCost: BIN_COST[name] ?? DEFAULT_BIN_COST, fillRows: true });
  let activeStrategy = strategy;
  let PACK = packFor(activeStrategy);
  // Below minFrames, keep bisecting the longest segment (used by zoom / watch-along)
  const ensureMinFrames = (segsIn, min) => {
    let out = segsIn;
    while (out.length < min) {
      let idx = 0;
      let len = 0;
      for (let i = 0; i < out.length; i += 1) {
        const l = out[i].to - out[i].from;
        if (l > len) { len = l; idx = i; }
      }
      if (len < 0.25) break;                 // segment already too short, splitting further is pointless
      const s0 = out[idx];
      const mid = (s0.from + s0.to) / 2;
      out = [
        ...out.slice(0, idx),
        { ...s0, to: mid, t: (s0.from + mid) / 2 },
        { ...s0, from: mid, t: (mid + s0.to) / 2, cut: false },
        ...out.slice(idx + 1),
      ];
    }
    return out;
  };

  /**
   * Whether this version fell back to time-based splitting of static long shots (issue #87).
   * Recomputed on every `build()` call; what survives is the last version's value —
   * i.e. the one actually adopted.
   */
  let timeFloor = null;

  const build = (cap) => {
    let sg = framesFromBounds({
      duration: winDur, start: winStart, cuts: absCuts, marks: sampleMarks, maxFrames: cap,
    });
    if (Number(minFrames) > 1) sg = ensureMinFrames(sg, Math.min(24, Math.round(Number(minFrames))));
    /**
     * Time-based fallback when cuts cannot carry the density (issue #87).
     *
     * A 164-second slide narration with a single cut => the whole window becomes one shot, one
     * cell spanning 41s; every page flipped in between is invisible and the manifest says nothing.
     * Only when this window has "almost no cuts" do we split by time (each segment <= 30s, total
     * capped at 8 frames; an explicit caller maxFrames wins).
     */
    const floored = needsTimeFloor({ segs: sg, duration: winDur });
    if (floored) {
      sg = splitStaticShots(sg, {
        cap: Number.isFinite(capFrames) ? Math.min(capFrames, STATIC_SHOT_MAX_FRAMES) : STATIC_SHOT_MAX_FRAMES,
      });
    }
    // Say it in the manifest: this window's density was not computed from cuts — it was carried by
    // time-based fallback. Recorded here rather than re-derived from `via:'time'` in segs later:
    // gap filling reshuffles segments and washes the markers away.
    timeFloor = floored ? { frames: sg.length, maxSec: STATIC_SHOT_MAX_SEC } : null;
    // Tier = cut density; pseudo-cut segments get an extra MARK_BOOST tier (content changes
    // continuously there — one frame covers very little time)
    const base = sg.map((s) => levelAt(curve, s.t - winStart));
    const raw = applyMarkBoost(base, sg);
    let tr = applyStrategy(raw, activeStrategy);
    tr = applyTierMap(tr, tierMap);
    if (uniformTier === 'auto') {
      // zoom means "see n cells clearly in one image", not "size by content density":
      // unify to the ceil(sqrt(n)) tier, exactly filling a sqrt(n) x sqrt(n) grid.
      const k = Math.max(1, Math.min(8, Math.ceil(Math.sqrt(sg.length))));
      tr = sg.map(() => k);
    }
    return { segs: sg, raw, tiers: tr, plan: solve(tr, PACK) };
  };
  const minCellOf = (b) => {
    const minW = Math.min(...b.plan.cells.map((c) => Math.round(c.w * canvas.width)));
    const minH = Math.min(...b.plan.cells.map((c) => Math.round(c.h * canvas.height)));
    return { minW, minH, readability: readabilityOf(minW, minH) };
  };
  /** Can this version's smallest cell still be read as "same shot" (auto's readability floor). */
  const readableOf = (b) => {
    const m = minCellOf(b);
    return READABILITY_ORDER.indexOf(m.readability) >= READABILITY_ORDER.indexOf('shot');
  };
  // Sheet count is nearly monotonic in frame count (fewer frames -> fewer sheets), so binary-search
  // the largest frame set that fits cap. Never cut proportionally in one step: going from
  // 73 frames / 5 sheets straight down to 34 frames / 3 throws away half the frames for nothing.
  //
  // Squeeze tiers first, then frames: an overfull sheet is usually not "too many frames" but
  // "cells too large" — a tier-1 frame occupies the whole canvas, so one sheet can hold only it.
  // Measured on a 5-minute clip with 191 cuts: 26 of 161 frames at tier 1, needing 59 sheets
  // uncapped; dropping frames alone left **a single frame** once squeezed to one sheet —
  // which shows nothing. So coarsen every frame tier by tier (preserving time coverage) and touch
  // the frame count only as a last resort.
  const squeezeTiers = (b, cap) => {
    if (!(Number.isFinite(cap) && cap > 0)) return b;
    if (b.plan.bins <= cap) return b;
    for (let bump = 1; bump <= 7; bump += 1) {
      const tr = b.tiers.map((t) => (Number(t) === 0 ? 0 : Math.min(8, Number(t) + bump)));
      const p = solve(tr, PACK);
      if (p.bins <= cap) return { ...b, tiers: tr, plan: p };
    }
    return null;                                  // even 1/8 doesn't fit -> hand over to frame reduction
  };
  const buildWithin = (strat, cap) => {
    activeStrategy = strat;
    PACK = packFor(strat);
    const b0 = build(capFrames);
    // Uncapped / already fits: return as-is (this path must stay pixel-identical to 0.6.0)
    if (!(Number.isFinite(cap) && cap > 0 && b0.plan.bins > cap)) return b0;
    const squeezed = squeezeTiers(b0, cap);
    if (squeezed) return squeezed;
    let lo = 1;
    let hi = b0.segs.length;
    let best = null;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const c = build(mid);
      const f = squeezeTiers(c, cap);             // after frame reduction, squeeze tiers once more
      if (f) {
        if (!best || f.segs.length > best.segs.length) best = f;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best ?? b0;
  };

  // ---- Automatic tier selection (strategy:'auto')
  //
  // Two rules stacked, covering two different things:
  //   1. Pick the cheapest tier within budget: for the same money, compact fits more frames and
  //      thus carries the most information; only step up to standard / full (bigger cells, fewer
  //      frames) once compact's smallest cell becomes illegible (< shot).
  //   2. Sheet count follows duration (autoSheetCap): a 5-minute video is 1-2 sheets whether it has
  //      3 cuts or 300 — the user-facing "same length, same price".
  //
  // Rule 2 is a goal, not an iron law: if squeezing turns the smallest cell into color blocks,
  // double the budget and retry (up to three rounds) — an illegible sheet is worse than paying for
  // one more.
  let autoPlan = null;
  // Sheet squeezing happens after fillGaps (only then are the real cell sizes visible);
  // remember the chosen tier and "how many sheets uncapped" here.
  let autoName = null;
  let autoTargetCap = 0;
  let built;
  if (autoStrategy) {
    const perImage = Number(process.env.DSH_STORYBOARD_SECONDS_PER_IMAGE);
    autoTargetCap = autoSheetCap(winDur, {
      ...(Number.isFinite(perImage) && perImage > 0 ? { secondsPerImage: perImage } : {}),
    });
    // Compare once uncapped first: the image to deliver when cost is no object, and the fallback version
    const natural = AUTO_CANDIDATES.map((name) => {
      const b = buildWithin(name, Infinity);
      return { name, bins: b.plan.bins, frames: b.segs.length, ...minCellOf(b), built: b };
    });
    const nat = natural.find((v) => v.name === (pickAutoStrategy(natural) ?? strategy)) ?? natural[0];
    autoName = nat.name;
    activeStrategy = autoName;
    PACK = packFor(activeStrategy);
    built = nat.built;
    autoPlan = {
      chosen: autoName,
      targetCap: autoTargetCap,
      capSheets: 0,
      secondsPerImage: nat.bins > 0 ? +(winDur / nat.bins).toFixed(0) : null,
      options: natural.map(({ built: _b, ...rest }) => rest),
    };
  } else {
    built = buildWithin(activeStrategy, capSheets);
  }

  // Tail slimming: when the last sheet holds only 1-4 frames below 65% fill, bump those frames one
  // tier and repack. A sheet costs ~233 tokens (800x450); trading the last few frames down a tier
  // is worth it (end title + credits each eat half a sheet — common in practice).
  // Tiers only go up, frames never drop: time coverage and the uncapped count are unaffected.
  const trimTail = (b) => {
    const lastBin = b.plan.cells.filter((c) => c.bin === b.plan.bins - 1);
    if (b.plan.bins < 2 || lastBin.length === 0 || lastBin.length > 4) return b;
    const lastFill = lastBin.reduce((a, c) => a + c.w * c.h, 0);
    if (lastFill >= 0.65) return b;
    const from = lastBin[0].seq;
    for (let step = 1; step <= 2; step += 1) {
      const bumped = b.tiers.map((t, i) => (i >= from ? Math.min(8, t + step) : t));
      const p2 = solve(bumped, PACK);
      if (p2.bins < b.plan.bins) return { ...b, tiers: bumped, plan: p2 };
    }
    return b;
  };
  built = trimTail(built);

  // ---- Gap filling: when the layout leaves a hole, split that long shot and grab an extra frame
  // rather than leave the canvas blank.
  //
  // Holes have one fixed cause: a sheet covering too few segments (end title + credits, a 20s long
  // take) cannot fill its row. The fix is not "insert an unrelated frame" but one more cut through
  // the longest segment — the timeline stays contiguous, no two overlapping spans ever appear in
  // the manifest, and the extra frame is exactly something worth watching.
  // The cut point hashes the segment start to a position in 0.35-0.65 (reproducible per video,
  // yet not every cut lands dead center).
  const hash01 = (v) => {
    const x = Math.sin((Number(v) || 0) * 12.9898) * 43758.5453;
    return x - Math.floor(x);
  };
  const splitSeg = (seg, frac) => {
    const mid = seg.from + (seg.to - seg.from) * frac;
    return [
      { from: seg.from, to: mid, t: (seg.from + mid) / 2, cut: seg.cut, via: seg.via },
      { from: mid, to: seg.to, t: (mid + seg.to) / 2, cut: false, via: seg.via },
    ];
  };
  // Fill target: push every sheet toward 90%; anything below counts as underfill.
  const FILL_TARGET = 0.9;
  // Per-sheet fill ratio (= sum of cell areas), and total underfill = Σ max(0, FILL_TARGET - fill)
  const binFills = (plan) => {
    const m = new Map();
    for (const c of plan.cells) m.set(c.bin, (m.get(c.bin) ?? 0) + c.w * c.h);
    return [...m.entries()];
  };
  const deficitOf = (plan) => binFills(plan).reduce((n, [, a]) => n + Math.max(0, FILL_TARGET - a), 0);

  const fillGaps = (b, maxFrames = Infinity) => {
    let cur = b;
    const startFrames = b.segs.length;
    /** Gap filling must also respect the caller's maxFrames (default Infinity = unlimited). */
    const fits = (segs) => segs.length <= maxFrames;
    // Never let gap filling open an extra sheet: each one costs real money (~233 @800x450); fill within the existing count only.
    const binCap = b.plan.bins;
    for (let round = 0; round < 10; round += 1) {
      const fills = binFills(cur.plan);
      let worst = null;
      for (const [bin, area] of fills) if (!worst || area < worst.area) worst = { bin, area };
      if (!worst || worst.area >= FILL_TARGET) break;

      // Try "drop frames" first: when n squares cannot fill a bin, dropping to the nearest smaller
      // square fills it 100% and enlarges cells a tier (6 x 1/3 -> 4 x 1/2) for a clearer image.
      // That beats cutting toward the larger square on frame cost and never pushes the sheet count
      // up — the only price is a few fewer moments shown.
      {
        const cellsOfBin = cur.plan.cells.filter((c) => c.bin === worst.bin);
        const nb = cellsOfBin.length;
        const small = [4, 9, 16, 25].filter((k) => k < nb).pop();
        if (small && nb - small <= 3) {
          const first = cellsOfBin[0].seq;
          const last = cellsOfBin[cellsOfBin.length - 1].seq;
          const lo = cur.segs[first].from;
          const hi = cur.segs[last].to;
          const span = (hi - lo) / small;
          const tier = Math.round(Math.sqrt(small));
          const newSegs = Array.from({ length: small }, (_, j) => ({
            from: lo + span * j,
            to: lo + span * (j + 1),
            t: lo + span * (j + 0.5),
            cut: j === 0,
            via: 'start',
          }));
          const segs2 = [...cur.segs.slice(0, first), ...newSegs, ...cur.segs.slice(last + 1)];
          const tiers2 = [...cur.tiers.slice(0, first),
            ...new Array(small).fill(tier), ...cur.tiers.slice(last + 1)];
          if (!fits(segs2)) continue;
          const p2 = solve(tiers2, PACK);
          if (process.env.DSH_PLAN_DEBUG) {
            console.error(`[fillGaps] coarsen bin=${worst.bin} ${nb}->${small} tier=${tier}`
              + ` -> bins=${p2.bins} fill=${p2.fill.toFixed(3)}`
              + ` deficit=${deficitOf(cur.plan).toFixed(3)}->${deficitOf(p2).toFixed(3)}`);
          }
          if (p2.bins <= cur.plan.bins && deficitOf(p2) < deficitOf(cur.plan) - 1e-9) {
            cur = { ...cur, segs: segs2, tiers: tiers2, plan: p2 };
            if (cur.segs.length > startFrames * 2) break;
            continue;                       // this sheet is fixed; look for another underfilled one
          }
        }
      }

      // Third move: re-split this sheet's time span evenly and unify tiers (n -> nearest square).
      // With mixed tiers, the gap above shorter cells in a row is geometrically inevitable
      // (400 next to 133; the row height takes the larger), and only uniform cell size fills it
      // completely. The cost: this sheet no longer distinguishes long takes from fast cuts —
      // apply only while it is underfilled.
      {
        const cellsOfBin = cur.plan.cells.filter((c) => c.bin === worst.bin);
        const nb = cellsOfBin.length;
        const sq = [4, 9, 16, 25].reduce(
          (best, k) => (Math.abs(k - nb) < Math.abs(best - nb) ? k : best), 4,
        );
        if (sq !== nb && Math.abs(sq - nb) <= 4) {
          const tier = Math.round(Math.sqrt(sq));
          const first = cellsOfBin[0].seq;
          const last = cellsOfBin[cellsOfBin.length - 1].seq;
          const lo = cur.segs[first].from;
          const hi = cur.segs[last].to;
          const span = (hi - lo) / sq;
          const newSegs = Array.from({ length: sq }, (_, j) => ({
            from: lo + span * j,
            to: lo + span * (j + 1),
            t: lo + span * (j + 0.5),
            cut: j === 0,
            via: 'start',
          }));
          const segs2 = [...cur.segs.slice(0, first), ...newSegs, ...cur.segs.slice(last + 1)];
          const tiers2 = [...cur.tiers.slice(0, first),
            ...new Array(sq).fill(tier), ...cur.tiers.slice(last + 1)];
          if (!fits(segs2)) continue;
          const p2 = solve(tiers2, PACK);
          if (process.env.DSH_PLAN_DEBUG) {
            console.error(`[fillGaps] uniform bin=${worst.bin} ${nb}->${sq} tier=${tier}`
              + ` -> bins=${p2.bins} fill=${p2.fill.toFixed(3)}`
              + ` deficit=${deficitOf(cur.plan).toFixed(3)}->${deficitOf(p2).toFixed(3)}`);
          }
          if (p2.bins <= cur.plan.bins && deficitOf(p2) < deficitOf(cur.plan) - 1e-9) {
            cur = { ...cur, segs: segs2, tiers: tiers2, plan: p2 };
            if (cur.segs.length > startFrames * 2) break;
            continue;
          }
        }
      }

      // Frame reduction failed; next, cut a few frames to reach the larger square.
      // Only segments covered by THIS sheet count, sorted longest first. Segments under 1s
      // cannot yield two distinct frames.
      const seqs = cur.plan.cells.filter((c) => c.bin === worst.bin).map((c) => c.seq);
      const cand = [];
      for (let i = Math.min(...seqs); i <= Math.max(...seqs); i += 1) {
        const len = cur.segs[i].to - cur.segs[i].from;
        if (len >= 1.0) cand.push({ i, len });
      }
      if (cand.length === 0) break;
      cand.sort((x, y) => y.len - x.len);

      // The key to a full bin is a perfect-square frame count: n squares fill at most n/k^2 of the bin —
      // six 1/3 cells = 2 rows x 3 = 2/3 height (67%); only nine give the 3x3 = 100% fill.
      // So first cut toward the next larger perfect square; if that fails (or it is already square),
      // fill with free-size frames.
      const n = cur.plan.cells.filter((c) => c.bin === worst.bin).length;
      const target = [4, 9, 16].find((k) => k > n);
      const toSquare = target ? Math.min(6, target - n) : 0;
      const want = Math.max(toSquare, 1);      // fill at least one (possibly free-size)
      let accepted = false;
      for (const pick of cand.slice(0, 4)) {
        if (toSquare === 0) break;             // already square, go the free-size route
        const segs2 = [...cur.segs];
        const tiers2 = [...cur.tiers];
        // Make all toSquare cuts in one pass (fall back to whatever cand can provide)
        const cuts = cand.slice(0, toSquare).sort((x, y) => y.i - x.i);
        for (const c2 of cuts) {
          const fr = 0.35 + hash01(cur.segs[c2.i].from) * 0.3;
          const ps = splitSeg(cur.segs[c2.i], fr);
          segs2.splice(c2.i, 1, ...ps);
          tiers2.splice(c2.i, 1, cur.tiers[c2.i], cur.tiers[c2.i]);
        }
        if (!fits(segs2)) continue;
        const p2 = solve(tiers2, PACK);
        if (process.env.DSH_PLAN_DEBUG) {
          console.error(`[fillGaps] bin=${worst.bin} n=${n} toSquare=+${toSquare}`
            + ` -> bins=${p2.bins} fill=${p2.fill.toFixed(3)}`
            + ` deficit=${deficitOf(cur.plan).toFixed(3)}->${deficitOf(p2).toFixed(3)}`);
        }
        if (p2.bins <= binCap && deficitOf(p2) < deficitOf(cur.plan) - 1e-9) {
          cur = { ...cur, segs: segs2, tiers: tiers2, plan: p2 };
          accepted = true;
        }
        break;                                  // one attempt only (cand's sort decides which segments to cut)
      }
      if (!accepted && toSquare === 0) {
        // Already square but still underfilled -> fill the gap with a free-size frame (it stretches to the remaining width)
        for (const pick of cand.slice(0, 4)) {
          const segs2 = [...cur.segs];
          const tiers2 = [...cur.tiers];
          const frac = 0.35 + hash01(cur.segs[pick.i].from) * 0.3;
          const parts = splitSeg(cur.segs[pick.i], frac);
          segs2.splice(pick.i, 1, ...parts);
          tiers2.splice(pick.i, 1, cur.tiers[pick.i], 0);
          if (!fits(segs2)) continue;
          const p2 = solve(tiers2, PACK);
          if (process.env.DSH_PLAN_DEBUG) {
            console.error(`[fillGaps] bin=${worst.bin} free-filler seg=${pick.i}`
              + ` -> bins=${p2.bins} fill=${p2.fill.toFixed(3)}`
              + ` deficit=${deficitOf(cur.plan).toFixed(3)}->${deficitOf(p2).toFixed(3)}`);
          }
          if (p2.bins <= binCap && deficitOf(p2) < deficitOf(cur.plan) - 1e-9) {
            cur = { ...cur, segs: segs2, tiers: tiers2, plan: p2 };
            accepted = true;
            break;
          }
        }
      }
      if (!accepted) break;
      if (cur.segs.length > startFrames * 2) break;    // guard: at most double the frames
    }
    return cur;
  };
  // Gap filling must not run only when frames are unlimited: with an explicit maxFrames it may
  // still fill up to the cap, otherwise `maxFrames: 12` can end up with fewer frames than the
  // default 4 (issue #87). fits() inside guards that cap.
  built = fillGaps(built, capFrames);

  // ---- auto's sheet budget: squeeze by duration, but never crush the image into color blocks
  //
  // Ordering matters: this block must run after fillGaps — gap filling restructures cells (frame
  // reduction, uniform sizing, free-size fillers), so judging readability against the pre-fill
  // layout is self-deception. Therefore:
  //   1. First count sheets uncapped (0.6.0 behavior); within budget, stop there;
  //   2. Over budget: squeeze to the autoSheetCap count until the smallest cell is still readable
  //      (>= shot);
  //   3. If even 4x the budget stays unreadable (this window cuts too fast to fit physically),
  //      fall back to the uncapped version and note in the manifest that "the budget yielded to
  //      readability" — delivering an illegible image is worse than paying for one more sheet.
  if (autoPlan) {
    // activeStrategy / PACK are set by buildWithin itself (its first step); don't re-set them here.
    const tidy = (cap) => {
      let b = buildWithin(autoName, cap);
      b = trimTail(b);
      // Same fix as below: fillGaps also runs while squeezing sheets, bounded only by `capFrames`.
      // It used to be `if (!Number.isFinite(capFrames)) b = fillGaps(b)` — with explicit maxFrames,
      // the sheet-squeeze path silently disabled gap filling; same bug, different entry (#87).
      b = fillGaps(b, capFrames);
      return b;
    };
    // Budget: caller-supplied maxSheets wins; otherwise the autoSheetCap number applies.
    // No minimum of 2 sheets: a 25-second clip at 240s/sheet is honestly 1 sheet; forcing 2 would
    // make "a short video cost more than a 5-minute one" (many.mp4 at 56 cuts once produced 4).
    // With explicit maxSheets, try exactly that value and do not relax — it is the caller's stated intent.
    // capSheets === Infinity means "caller didn't set one" (not 0 — 0 also falls through to this path).
    // Do not write `capSheets > 0`: Infinity > 0 is true, which makes limit=Infinity and skips
    // the whole sheet squeeze.
    const explicitCap = Number.isFinite(capSheets);
    const limit = explicitCap ? capSheets : autoTargetCap;
    if (built.plan.bins > limit) {
      const naturalBins = built.plan.bins;
      let capped = null;
      let capUsed = 0;
      const tries = explicitCap ? [limit] : [limit, limit * 2, limit * 4];
      for (const cap of tries) {
        if (cap >= naturalBins) break;              // relaxing further means no squeeze at all
        const b = tidy(cap);
        capped = b;
        capUsed = cap;
        if (readableOf(b)) break;                   // still readable at this sheet count -> good enough
      }
      // An explicit cap must be honored: squeeze even if unreadable, but the manifest says
      // "this is the sheet count you asked for; cells are already tiny"
      if (explicitCap && capped) {
        built = capped;
        autoPlan = { ...autoPlan, capSheets: capUsed, forced: true };
      } else if (capped && readableOf(capped)) {
        built = capped;
        autoPlan = { ...autoPlan, capSheets: capUsed };
      } else if (capped && capped.plan.bins < built.plan.bins) {
        // No readable smallest cell at any squeeze. Default: fall back to the uncapped version
        // (cost yields to readability), but keep the reason on record.
        //
        // Exception: when uncapped goes absurd. bbc_02 (49-minute documentary, 316 cuts, 305 frames
        // at large tier-1 cells) would need **344 sheets ~= 80k tokens** uncapped — that is not
        // "one sheet more", it is runaway. There, prefer small cells: keep the 4x-budget squeeze
        // and say so plainly in the manifest.
        const skimTiers = applyStrategy(built.raw, 'skim');
        const runaway = shouldForceSheetCap(built.plan.bins, limit);
        const note = {
          targetCap: autoTargetCap,
          triedBins: capped.plan.bins,
          keptBins: built.plan.bins,
          cuts: absCuts.length,
          // Upper bound: skim also drops integral frames and merges cuts, so the real count is only lower
          skimBins: solve(skimTiers, packFor('skim')).bins,
        };
        if (runaway) {
          built = capped;
          autoPlan = {
            ...autoPlan,
            capSheets: capUsed,
            forced: true,
            relaxed: { ...note, keptBins: capped.plan.bins, overBudget: note.keptBins },
          };
        } else {
          autoPlan = { ...autoPlan, relaxed: note };
        }
      }
    }
  }

  const { segs, raw: rawTiers, tiers, plan: packed } = built;

  // Map every cell back to its frame: seq is the frame index (packing never reorders)
  const cellFrames = segs.map((s, i) => ({ ...s, tier: tiers[i], rawTier: rawTiers[i], seq: i }));

  const sheetRects = [];
  for (let b = 0; b < packed.bins; b += 1) {
    // Carry `via` onto the rect: composition relies on it to decide whether a cell gets its number burned in
    sheetRects.push(toRects(packed.cells, {
      width: canvas.width, height: canvas.height, bin: b,
    }).map((r) => ({ ...r, via: cellFrames[r.seq]?.via })));
  }

  if (segs.length < absCuts.length + 1) trace.push(`frames-merged:${absCuts.length + 1 + sampleMarks.length}->${segs.length}`);
  if (autoStrategy) trace.push(`auto:${activeStrategy}`);
  else if (activeStrategy !== DEFAULT_STRATEGY) trace.push(`strategy:${DEFAULT_STRATEGY}->${activeStrategy}`);

  const minCellW = Math.min(...packed.cells.map((c) => Math.round(c.w * canvas.width)));
  const minCellH = Math.min(...packed.cells.map((c) => Math.round(c.h * canvas.height)));

  // After fillGaps / trimTail the sheet count and smallest cell may have changed: refresh the
  // chosen tier to the numbers actually delivered, or the manifest's "auto chose compact — smallest
  // cell 400x250" won't match the `cell>=...` line next to it.
  if (autoPlan) {
    const m = minCellOf(built);
    autoPlan = {
      ...autoPlan,
      secondsPerImage: packed.bins > 0 ? +(winDur / packed.bins).toFixed(0) : null,
      options: autoPlan.options.map((o) => (o.name === autoPlan.chosen
        ? { ...o, bins: packed.bins, frames: segs.length, ...m } : o)),
    };
  }

  const planInfo = {
    // Legacy fields: `cells` is now "max cells in one sheet" (measured value), `sheets` the sheet count
    cells: Math.max(...sheetRects.map((r) => r.length)),
    sheets: packed.bins,
    frames: segs.length,
    produced: segs.length,
    strategy: activeStrategy,
    strategyNote: STRATEGIES[activeStrategy].note,
    // auto's candidates and winner: the manifest must say how much cheaper/pricier each other tier
    // would be, otherwise next run the model is back to guessing by feel (that is how full got picked)
    ...(autoPlan ? { auto: autoPlan } : {}),
    // The tier map goes into the manifest: overrides set by the model itself must be visible at review time
    ...(tierMap && Object.keys(tierMap).length ? { tierMap } : {}),
    // Spell out "unlimited" in the manifest: writing 0 makes the model think it may only take 0 frames
    maxFrames: Number.isFinite(capFrames) ? capFrames : 0,
    markBoost: MARK_BOOST,
    // Density fallback: `{ frames, maxSec }` — the manifest uses it to say "no cuts in this window; time-based splitting carried the density"
    ...(timeFloor ? { staticLongshot: timeFloor } : {}),
    budget,
    // Floor raised: { requested: 230000, used: 295936 } — the manifest must say "going smaller saves nothing"
    ...(budgetFloorRaisedFrom && budgetFloorRaisedFrom !== budget
      ? { budgetRaisedFrom: budgetFloorRaisedFrom } : {}),
    canvas: { width: canvas.width, height: canvas.height },
    // Letterboxed source (portrait footage in a landscape container is the usual case): state in
    // the manifest that canvas aspect follows the content. Report only when something was really
    // trimmed — writing "trimmed 1280x720 -> 1280x720" with no letterbox would make the model
    // believe processing happened this run.
    ...(contentBox && (padX > SIGNIFICANT_PAD || padY > SIGNIFICANT_PAD) ? {
      trimmed: {
        from: `${info.width}x${info.height}`,
        to: `${contentBox.w}x${contentBox.h}`,
        padX: +(padX * 100).toFixed(0),
        padY: +(padY * 100).toFixed(0),
      },
    } : {}),
    // The smallest cell is the number the manifest should report: what the model sees is that
    // smallest cell's readability
    cell: {
      w: minCellW, h: minCellH,
      readability: readabilityOf(minCellW, minCellH),
    },
    fill: +(packed.fill * 100).toFixed(1),
    // Per-sheet fill ratios: the average alone lies — mean 79% can be "four sheets at 95% + one at
    // 50%", leaving the last sheet half gray; the model would assume there is nothing in it.
    sheetFill: sheetRects.map((r) => {
      const a = r.reduce((n, x) => n + (x.pw * x.ph) / (canvas.width * canvas.height), 0);
      return +(a * 100).toFixed(0);
    }),
    tiers: tierHistogram(tiers),
    rawTiers: tierHistogram(rawTiers),
    sampleMarks: sampleMarks.length,
    pick, burn, scanGap: capGap,
    adaptive: false,
    trace,
    inputs: {
      duration: +winDur.toFixed(2),
      scanThreshold: scan.threshold,
      motion: +(Number(scan.summary?.p90) || 0).toFixed(1),
      cuts: cuts.length,
      hasSubtitle: Boolean(info.hasSubtitle),
      meanLufs: Number.isFinite(audio?.mean) ? +audio.mean.toFixed(1) : null,
    },
    fps: info.fps,
  };

  // planOnly: reports only "how many cuts this window has and how many sheets each tier needs" —
  // no images, no frame extraction, no transcription.
  //
  // This is the "tell the model the cut count first, then let it pick a tier" half: one text-only
  // call (the scan is cached, so the second run is nearly free) buys real numbers to choose from —
  // its full / standard / compact rows are the actual costs, not guesses.
  // skim is listed as well (an approximation: it also drops integral frames and merges cuts, so the
  // real count can only be lower).
  if (planOnly) {
    // The cost must be the UNLIMITED one: the model picks a tier from these three rows, so each row
    // must answer "how many sheets if run at this tier". Using `rawTiers` (the built tiers, already
    // squeezed by the sheet budget) made all three rows report the same number — a 191-cut clip
    // measured full 59 / standard 10 / compact 9 sheets, yet every row said "1 image"; picking a
    // tier on that is driving blindfolded.
    const freeSegs = framesFromBounds({
      duration: winDur, start: winStart, cuts: absCuts, marks: sampleMarks,
    });
    const freeRaw = applyMarkBoost(freeSegs.map((s) => levelAt(curve, s.t - winStart)), freeSegs);
    const variants = [...AUTO_CANDIDATES, 'skim'].map((name) => {
      const tr = name === 'skim'
        ? freeRaw.map((t) => (Number(t) === 0 ? 0 : 8))
        : applyStrategy(freeRaw, name);
      const p = solve(tr, packFor(name));
      const w = Math.min(...p.cells.map((c) => Math.round(c.w * canvas.width)));
      const h = Math.min(...p.cells.map((c) => Math.round(c.h * canvas.height)));
      return {
        name, bins: p.bins, frames: tr.length,
        minW: w, minH: h, readability: readabilityOf(w, h),
        // skim's frame set is smaller by construction (no integral frames + cuts merged at 0.35s): its
        // sheet count is an upper bound, not equality
        ...(name === 'skim' ? { approx: true } : {}),
      };
    });
    return {
      info,
      window: { from: winStart, to: winStart + winDur, duration: winDur },
      cuts,
      summary: scan.summary,
      threshold: scan.threshold,
      cached: Boolean(scan.cached),
      plan: planInfo,
      variants,
      planOnly: true,
      // Same shape as textOnly: callers always get sheets/cells and never need to check for the key first
      sheets: [],
      cells: [],
      ...(scan.degraded ? { degraded: scan.degraded } : {}),
      ...(refinedBursts.length ? { refinedBursts } : {}),
      ...(sourceInfo ? { source: sourceInfo } : {}),
    };
  }

  // textOnly: maps "frame -> transcript line" only; not a single frame is decoded and no image is composed.
  if (textOnly) {
    const aligned = alignCells(segs, transcriptInfo?.segments ?? []);
    const cellsMeta = segs.map((s, i) => {
      const t = aligned[i] ?? null;
      return {
        i: i + 1,
        t_start: +s.from.toFixed(3),
        t_end: +s.to.toFixed(3),
        tier: tiers[i],
        ...(t?.text ? { text: t.text, charsPerSec: t.charsPerSec } : {}),
        ...(t?.lines?.length > 1 ? { lines: t.lines } : {}),
      };
    });
    return {
      info,
      window: { from: winStart, to: winStart + winDur, duration: winDur },
      cuts,
      summary: scan.summary,
      threshold: scan.threshold,
      ...(scan.degraded ? { degraded: scan.degraded } : {}),
      cached: Boolean(scan.cached),
      // The scene-detector / shadow-comparison note must ride along too — otherwise text-only mode
      // leaves "why didn't shadow run" unanswered
      ...(sceneApplied !== 'hsv' || sceneNote ? {
        sceneDetector: {
          // User-facing algorithm name: internally liquid, but settings page and manifest call it lnn
          algorithm: sceneAlgorithmLabel(sceneMode),
          requested: wantedScene || 'hsv',
          applied: sceneApplied,
          ...(sceneNote ? { note: sceneNote } : {}),
        },
      } : {}),
      ...(shadowInfo ? { shadow: shadowInfo } : {}),
      audio: null,
      transcript: transcriptInfo
        ? { source: transcriptInfo.source, model: transcriptInfo.model ?? null,
          segments: relSegments.length, chars: transcriptChars,
          charsPerSec: +(transcriptChars / Math.max(1, winDur)).toFixed(2),
          ...(suspectInjection.length ? { suspectInjection } : {}) }
        : null,
      provenance,
      plan: { ...planInfo, bursts: [] },
      sheets: [],
      cells: cellsMeta,
      textOnly: true,
      ...(sourceInfo ? { source: sourceInfo } : {}),
      ...(refinedBursts.length ? { refinedBursts } : {}),
      totalDuration: +segs.reduce((n, s) => n + (s.to - s.from), 0).toFixed(3),
    };
  }

  // ---- 5) Frame extraction + composition
  //
  // Extraction spreads across ALL sheets at once (2026-11-01). The old version ran mapPool per
  // sheet: 9-17 frames each at 8-way concurrency, most threads idle after 2-3 rounds, and the 13
  // sheets waited on each other. Measured on 154 frames: per-sheet 7.8s vs 5.6s with all sheets
  // at 16-way. Frames are mutually independent (each ffmpeg call decodes one frame), so there is
  // no reason to segment by sheet.
  //
  // Memory is the one thing to manage: a frame = pw x ph x 3 bytes; large 800x450 cells ~1MB each,
  // and thousands of frames from a long video all in memory reach GB scale. So chunk by pixel
  // budget (default 96MB ~= 100 full cells), each chunk running its concurrency in one go,
  // chunks serially.
  const out = [];
  let fallbacks = 0;
  let globalIndex = 0;

  const jobs = [];
  for (let si = 0; si < sheetRects.length; si += 1) {
    for (let k = 0; k < sheetRects[si].length; k += 1) {
      const r = sheetRects[si][k];
      jobs.push({ si, k, rect: r, cell: cellFrames[r.seq] });
    }
  }
  // A block runs at most EXTRA concurrent rounds (too many rounds hurts fail-fast reporting) and is bounded by the pixel budget too
  const EXTRACT_BUDGET = 96 << 20;
  const batches = [];
  {
    let cur = [];
    let bytes = 0;
    const maxJobs = Math.max(1, frameConcurrency) * 4;
    for (const j of jobs) {
      const b = j.rect.pw * j.rect.ph * 3;
      if (cur.length && (bytes + b > EXTRACT_BUDGET || cur.length >= maxJobs)) {
        batches.push(cur); cur = []; bytes = 0;
      }
      cur.push(j); bytes += b;
    }
    if (cur.length) batches.push(cur);
  }
  const shotOf = new Map();
  const _ex0 = Date.now();
  // The batch path (one ffmpeg grabs many frames) is only valid for local inputs without sharpness picking:
  // - remote URLs need headers and pay ~1.9s per HTTP seek; batching only makes that worse;
  // - pick='sharp' decodes 3 candidate frames per cell and keeps the sharpest — different semantics
  //   from "decode once".
  //
  // `DSH_EXTRACT_MODE=single` forces per-frame extraction: the batch path rescales pixels "down to
  // source ratio first, then box-covers into the target cell" (two samples ~= one sample). Use it
  // when bit-exact reproduction of old output is required, or a source's select frame numbers look off.
  const useBatch = pick === 'mid' && !remoteFrame && process.env.DSH_EXTRACT_MODE !== 'single';
  if (useBatch) {
    const list = jobs.map((j) => ({
      at: j.cell.t, cellW: j.rect.pw, cellH: j.rect.ph, key: `${j.si}:${j.k}`,
    }));
    const got = await extractFramesBatched({
      input, jobs: list, fps: info.fps, ffmpegPath,
      srcW: info.width, srcH: info.height, crop: contentBox,
      // The scan already probed once by (ffmpeg, input); this hits the in-process cache. Unprobed => null
      hwaccel: await resolveHwaccel({ ffmpegPath, input }),
      // A batch block decodes ~20s of video — heavy work; too many lanes contend for the decoder. Measured: 4 lanes is near-linear
      concurrency: Math.max(2, Math.min(4, Math.round(frameConcurrency / 3))),
      fallback: async (j) => extractFrameWithFallback({
        input, remote: null, at: j.at, dur: 0,
        cellW: j.cellW, cellH: j.cellH, ffmpegPath, pick, crop: contentBox,
      }),
    });
    for (const [k, v] of got) shotOf.set(k, v);
  } else {
    for (const batch of batches) {
      const shots = await mapPool(batch, frameConcurrency, async (j) => extractFrameWithFallback({
        input, remote: remoteFrame, at: j.cell.t, dur: 0,
        cellW: j.rect.pw, cellH: j.rect.ph, ffmpegPath, pick, crop: contentBox,
        // The hi-res attempt uses the hi-res stream's own crop box (or contain-to-fit); the local fallback keeps the scan box
        remoteCrop, remoteFit,
      }));
      for (let i = 0; i < batch.length; i += 1) shotOf.set(`${batch[i].si}:${batch[i].k}`, shots[i]);
    }
  }
  timing.extract = (Date.now() - _ex0) / 1000;

  for (let si = 0; si < sheetRects.length; si += 1) {
    const rects = sheetRects[si];
    const aligned = alignCells(rects.map((r) => cellFrames[r.seq]), transcriptInfo?.segments ?? []);

    const frames = [];
    const cellMeta = [];
    for (let k = 0; k < rects.length; k += 1) {
      const r = rects[k];
      const f = cellFrames[r.seq];
      const shot = shotOf.get(`${si}:${k}`) ?? null;
      if (!shot) throw new Error(`internal: frame for sheet ${si + 1} cell ${k + 1} was never extracted`);
      if (shot.via === 'local-fallback') fallbacks += 1;
      globalIndex += 1;
      frames.push({ buffer: shot.buffer, w: r.pw, h: r.ph });
      const text = aligned[k] ?? null;
      const cutCount = absCuts.filter((t) => t >= f.from && t < f.to).length;
      cellMeta.push({
        i: globalIndex,
        sheet: si + 1,
        // Integral pseudo-cut: no number burned on the image (it is not a shot change), but flagged in
        // the manifest so callers can match it
        ...(f.via === 'mark' ? { via: 'mark' } : {}),
        // Absolute times (video_zoom's cellId direct addressing depends on them)
        t_start: +f.from.toFixed(3),
        t_end: +f.to.toFixed(3),
        t_frame: +shot.t.toFixed(3),
        tier: f.tier,
        cell: { w: r.pw, h: r.ph },
        ...(cutCount > 0 ? { cuts: cutCount } : {}),
        ...(shot.sharp !== undefined ? { sharp: +shot.sharp.toFixed(1) } : {}),
        ...(text?.text ? { text: text.text, charsPerSec: text.charsPerSec } : {}),
        // Attach per-line timings only when a cell holds >=2 lines. With one line the cell span suffices
        // (the model can find the midpoint); with multiple lines but no timings, the model treats the
        // whole span as "starting at the cell head" — and ASR segment starts measured 0.3-1s earlier
        // than actual speech onset (VAD counts the intake before voicing), which is how one line ends
        // up attached to the previous cell.
        ...(text?.lines?.length > 1 ? { lines: text.lines } : {}),
      });
    }

    // Crop the canvas to the content's bounding box: the gray bands at bottom/right are not "missing
    // content" — they just mean "this sheet's grid ends here". After cropping, each sheet's aspect
    // ratio follows its own row count (800x450 / 800x300 / 800x380...); no content is lost, tokens
    // drop, and frame-grab geometry stays exactly the same (rects are computed on the original canvas).
    const contentW = Math.max(...rects.map((r) => r.px + r.pw));
    const contentH = Math.max(...rects.map((r) => r.py + r.ph));
    const sheetW = Math.max(64, Math.min(canvas.width, contentW));
    const sheetH = Math.max(36, Math.min(canvas.height, contentH));

    let sheet = composePacked({
      frames, rects, width: sheetW, height: sheetH, burn,
    });
    const sheetFrom = cellFrames[rects[0].seq].from;
    const last = cellFrames[rects[rects.length - 1].seq];
    sheet = addSheetHeader(sheet, {
      text: `${clock(sheetFrom)}-${clock(last.to)} ${si + 1}/${sheetRects.length}`,
    });
    const stripHasSignal = hasAudibleSamples(stripAudio);
    if (stripHasSignal) {
      // Strip height must not exceed half the smallest cell: tier-1/8 cells are only 56px tall, and a taller strip would overpower them
      const stripH = Math.max(20, Math.min(Math.round(sheetW * 0.05), Math.round(minCellH * 0.5)));
      sheet = addAudioStrip(sheet, {
        loudness: stripAudio, silences: stripAudio.silences, cuts: absCuts,
        window: { from: winStart, to: winStart + winDur }, stripH,
      });
    }
    out.push({
      sheet: si + 1,
      cols: 0,
      rows: 0,
      cellW: minCellW,
      cellH: minCellH,
      width: sheet.width,
      // Ideal canvas before cropping: the manifest can show how much blank space this sheet lost
      ...(sheetW !== canvas.width || sheetH !== canvas.height
        ? { croppedFrom: `${canvas.width}x${canvas.height}` } : {}),
      height: sheet.height,
      buffer: sheet.buffer,
      cells: cellMeta,
      ...(sheet.headerH ? { headerH: sheet.headerH } : {}),
      ...(sheet.stripH ? { stripH: sheet.stripH } : {}),
    });
  }

  // PNG encoding runs in parallel: each sheet is an independent ffmpeg (rawvideo -> PNG), unrelated to the rest.
  // Serial encoding of 13 sheets costs ~2.6s — 15% of the whole export, spent purely queueing.
  if (encode) {
    const _en0 = Date.now();
    // One PNG costs 150-200ms and shares no resources with frame extraction (pure CPU + zlib),
    // so grant half the cores: 16 cores -> 8 lanes; 13 sheets finish in two rounds.
    const pngs = await mapPool(out, Math.min(8, Math.max(2, Math.floor(cpus().length / 2))),
      (s) => encodePngBuffer(s.buffer, s.width, s.height, { ffmpegPath }));
    for (let i = 0; i < out.length; i += 1) out[i].png = pngs[i];
    timing.encode = (Date.now() - _en0) / 1000;
  }

  const totalDuration = +segs.reduce((n, s) => n + (s.to - s.from), 0).toFixed(3);

  // Record what was watched: the next probe can then tell the model "you have already seen this video".
  await remember(info, {
    from: winStart, to: winStart + winDur, cells: segs.length, cuts: cuts.length,
  }).catch(() => {});

  mark('frames');
  if (asrLife?.owned || isOwned()) {
    const c = resolveAsrConfig();
    scheduleStop({
      owned: true, config: c, baseUrl: c.baseUrl,
      minIdleMs: Number.isFinite(asrIdleMs) ? asrIdleMs : undefined,
    });
  }

  const result = {
    timing,
    ...(ocrReport ? { ocr: ocrReport } : {}),
    info,
    provenance,
    // Scene detector: only appears in the manifest when non-default (a default config leaves it byte-identical)
    ...(sceneApplied !== 'hsv' || sceneNote ? {
      sceneDetector: {
        // User-facing algorithm name: internally liquid, but settings page and manifest call it lnn
        algorithm: sceneAlgorithmLabel(sceneMode),
        requested: wantedScene || 'hsv',
        applied: sceneApplied,
        ...(sceneNote ? { note: sceneNote } : {}),
      },
    } : {}),
    // The shadow-comparison line (keep it even on `ok:false` — failure is information too)
    ...(shadowInfo ? { shadow: shadowInfo } : {}),
    window: { from: winStart, to: winStart + winDur, duration: winDur },
    cuts,
    summary: scan.summary,
    threshold: scan.threshold,
    ...(scan.degraded ? { degraded: scan.degraded } : {}),
    cached: Boolean(scan.cached),
    ...(sourceInfo ? { source: sourceInfo } : {}),
    ...(refinedBursts.length ? { refinedBursts } : {}),
    ...(fallbacks > 0 ? { frameFallbacks: fallbacks } : {}),
    audio: stripAudio
      ? { ...stripAudio, summary: describeAudio(stripAudio, winDur) }
      : null,
    transcript: transcriptInfo
      ? { source: transcriptInfo.source, model: transcriptInfo.model ?? null,
        segments: relSegments.length,
        chars: transcriptChars,
        charsPerSec: +(transcriptChars / Math.max(1, winDur)).toFixed(2),
        ...(suspectInjection.length ? { suspectInjection } : {}),
        ...(transcriptInfo.chunks ? { chunks: transcriptInfo.chunks } : {}),
        ...(transcriptInfo.suspect ? {
          suspect: transcriptInfo.suspect, suspectDetail: transcriptInfo.suspectDetail,
        } : {}),
        ...(transcriptInfo.termsFixed ? { termsFixed: transcriptInfo.termsFixed } : {}),
        ...(textInSilence ? { textInSilence } : {}),
        ...(asrSeconds !== null ? { asrSeconds, asrCached: asrCached === true } : {}),
        ...(transcriptInfo.error ? { error: transcriptInfo.error } : {}) }
      : null,
    plan: planInfo,
    sheets: out,
    totalDuration,
    ...(segSec > 0 ? {
      segment: {
        sec: segSec,
        auto: autoWindow,
        index: Math.floor(winStart / segSec) + 1,
        total: Math.max(1, Math.ceil(info.duration / segSec)),
        watchedSec: +winStart.toFixed(2),
        leftSec: +Math.max(0, info.duration - winEnd).toFixed(2),
      },
    } : {}),
  };

  // Record "this cell = this absolute time span" so video_zoom({ cellId }) can address cells directly.
  if (!textOnly) {
    const cellTimes = [];
    for (const sheet of out) {
      for (const c of sheet.cells) cellTimes.push({ i: c.i, from: c.t_start, to: c.t_end });
    }
    await saveCells([inputRaw, input].filter(Boolean), cellTimes);
  }

  return result;
}

/* ---- Compatibility entry ----------------------------------------------------
 * `./pipeline` is a public subpath in package.json (older versions also rendered
 * the manifest here). Internal code imports directly from format.js / scan.js;
 * this section only keeps existing callers of
 * `import { formatManifest } from 'dsh-video-storyboard/pipeline'` working.
 */
export {
  DETAIL_CHARS, buildEvidence, compressRanges, countTextInSilence, formatForDetail, formatManifest,
  formatPlanPreview, formatProbe, formatRemoteProbe, formatTimeline, saveStoryboards, truncateAtSentence,
  withSheetSuffix,
} from './format.js';
export { refineCutsByWindow } from './scan.js';
