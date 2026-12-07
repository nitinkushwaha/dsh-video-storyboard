/**
 * shadow.js — CfC `cut` head **inference** (`predictCuts`) + shadow A/B comparison
 * (`shadowPass`) + takeover gate (`liquidDecision`).
 *
 * ## The problem it solves
 *
 * The `cut` head scores 96.4 / 73.6 (±2 frames) on BBC / SHOT; the production
 * motion-compensation baseline is 90.1 / 69.1. But that is **someone else's footage**.
 * The only honest way to answer "will it get worse on my own clips" is to run both
 * sides at once and record, segment by segment, how much they diverge. That is
 * shadow — it changes no output, it only accumulates evidence.
 *
 * ## Three-way switch (`sceneDetector` in `~/.dsh/video.json`)
 *
 *   `hsv`     existing behavior, unchanged line for line (default)
 *   `shadow`  runs both pipelines and **only logs**; output boundaries still come from `hsv`
 *   `liquid`  boundaries switch to the model; **has a fallback gate** (`liquidDecision`) —
 *             on failure / 0 cuts / fewer than 40% of hsv's cut count it falls back to
 *             `hsv` and records why. The model was validated only on "live-action
 *             footage with hard cuts"; on screencasts/motion graphics it produces
 *             almost no cut points (measured 213 → 4).
 *
 * ## Two hard constraints
 *
 * 1. **Never touch the hsv path**. So instead of hooking into `scanShots`' callback,
 *    this file **decodes once more on its own**. The cost is one extra full decode
 *    per shadow/liquid pass (≈ the scan's own runtime); what it buys:
 *      - frames are still available when the scan hits cache or `precomputed` is
 *        reused (hooked onto the scan, that case would have no frames at all);
 *      - downsampling happens only in this layer and never pollutes the production scan;
 *      - rollback is just flipping config back to `hsv`, no code rollback.
 * 2. **Every error must be swallowed**. Missing model, version mismatch, OOM, ffmpeg
 *    crash — always log one `ok:false` line and return; never let the export fail.
 *    See the catch in `shadowPass()`.
 *
 * ## Three things that must match training exactly (get one wrong and the divergence rate is noise)
 *
 * 1. **Feature order and version**: a `FEATURE_VERSION` mismatch refuses to load outright.
 * 2. **Normalization**: `(x - mean) / std`, with mean/std read from the model file —
 *    never recomputed on this clip.
 * 3. **`dt` zeroed + `dropped` zeroed**: training had them at 0 (guards against
 *    frame-rate / in-clip position leakage); inference must do the same.
 *
 * These three follow the same convention as `bench/eval/detectors/liquid.mjs` — to
 * verify, run the same clip once through each path; `predCuts` must be bit-identical
 * (see the handoff §4 acceptance).
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DIM, FEATURES, FEATURE_VERSION, createFeatures } from './features.js';
import { SCAN_H, SCAN_W, frameDecodeArgs, frameToHsv, mcRatioScore, scorePair } from './scan.js';
import { DEFAULT_FFMPEG } from './probe.js';
import { decodeCuts, forward, pickTheta } from './cfc.js';
import { cacheDir } from './cache.js';

/**
 * Allowed `sceneDetector` values.
 *
 * ⚠️ **Order no longer encodes the default** — the default comes from
 * `DEFAULT_SCENE_DETECTOR` (below). It used to be implied by "the first entry is
 * the default", which forced shuffling this array on every default change — easy to miss.
 */
export const SCENE_DETECTORS = Object.freeze(['hsv', 'shadow', 'liquid', 'lnn']);

/**
 * User-visible name → internal name.
 *
 * The settings page and docs say **`lnn`** ("frame-differencing algorithm: hsv / lnn"),
 * while the internal implementation was first named `liquid` (it takes over boundaries
 * and hsv becomes the shadow). The name changed but **the value did not** — old
 * configs, old logs and all those `bench/` scripts still say `liquid`; renaming
 * everything at once would touch dozens of spots for zero behavioral gain. So `lnn`
 * is an entry alias only, normalized to `liquid` on read.
 */
const SCENE_ALIASES = Object.freeze({ lnn: 'liquid' });

/**
 * **Default frame-differencing algorithm.**
 *
 * On 2026-11-22 the user decided to switch from `hsv` to `lnn`: clean material +3.7
 * on real finished videos, cross-domain holdout +5.1/+8.4; and with frame reuse the
 * model pass adds almost no extra time (see `LNN-opt-handoff-20261122.md` §8.4).
 *
 * **Known cost** (must know before picking a default): fade-in / black lead-in
 * openings degrade (measured −8.8), and the fallback gate judges whole windows, so
 * it cannot stop a local collapse. `hsv` must therefore stay a **one-click rollback**:
 * pick hsv in settings, or `runStoryboard({ sceneDetector: 'hsv' })`.
 */
export const DEFAULT_SCENE_DETECTOR = 'lnn';

/**
 * Normalizes a user-written value into the internal mode name.
 *
 * Empty and unrecognized values **both fall back to the default**
 * (`DEFAULT_SCENE_DETECTOR`) — "misspelled" and "not set" are the same thing to a
 * user; they must not get the model in one case and not the other.
 *
 * @param {string} value `sceneDetector` from `video.json`, or a value passed in from settings/tool params
 * @returns {'hsv'|'shadow'|'liquid'}
 */
export function normalizeSceneDetector(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!v) return normalizeSceneDetector(DEFAULT_SCENE_DETECTOR);
  if (!SCENE_DETECTORS.includes(v)) return normalizeSceneDetector(DEFAULT_SCENE_DETECTOR);
  return SCENE_ALIASES[v] ?? v;
}

/**
 * Internal mode name → user-visible algorithm name.
 *
 * Settings and manifests say **`lnn`**; `liquid` is only the internal implementation
 * name (see `SCENE_ALIASES`).
 */
export function sceneAlgorithmLabel(mode) {
  return mode === 'liquid' ? 'lnn' : mode;
}

/**
 * **Bundled model** (shipped with the package, ~210 KB).
 *
 * The earlier decision was "no big files in the package; fall back to hsv when
 * `liquidModel` is unset". That held while "only developers enable liquid"; now it
 * is a user-facing setting — picking an algorithm and then hand-typing a model path
 * amounts to not shipping it. So the v4 deployment weights ship in-package, and
 * `liquidModel` stays as an override (fill it only to try other weights).
 *
 * The weights were trained with `--all-train` (in-sample), so they **only guarantee
 * the pipeline does not crash**; for accuracy look at the holdout folds
 * (`out/joint-v4/`), see `LNN-opt-handoff-20261122.md` §8.
 */
export const BUNDLED_MODEL = fileURLToPath(new URL('./lnn-model.json', import.meta.url));
/**
 * Tolerance (frames) for "two cut points count as the same". **Must equal
 * `bench/eval/datasets.mjs`'s `TOL_FRAMES`**: the divergence-rate criterion has to
 * share one ruler with those 96.4 / 73.6 numbers, otherwise "5% divergence" and
 * "F1 down 5 points" would be treated as two things when they are one.
 */
export const TOL_FRAMES = 2;

/** Max frames a single shadow run collects. Longer clips must raise `shadowStride` (no auto-downsampling — see file header). */
export const MAX_SHADOW_FRAMES = 1_200_000;

/**
 * `liquid`'s fallback gate: below this ratio of hsv's cut count, the model may not take over.
 *
 * Why it exists: the model was validated only on "live-action footage with hard
 * cuts" like BBC/SHOT. On screencasts/motion graphics it **produces almost no cut
 * points** (measured on a 29-minute motion-graphics explainer: hsv 213 cuts, model
 * 4 — a ratio of 1.9%). Without this gate `liquid` would flatten the whole video
 * into a few frames — not "slightly worse", but **output outright unusable**.
 *
 * 0.4 is not a tuned threshold; it is a whistle-blower: on real edited footage the
 * model's and hsv's cut counts stay in the same magnitude (BBC 31 vs 29, SHOT 12
 * vs 12), so dropping below 40% can only mean the domain is wrong.
 */
export const LIQUID_MIN_RATIO = 0.4;

/**
 * Whether `liquid` may take over. **Pure function** — criteria kept apart from
 * logging so it stays testable.
 *
 * Note this checks only "is it usable", not "which is more accurate": accuracy is
 * the question the shadow log answers; this gate only asks "would letting the model
 * produce boundaries break this segment".
 *
 * @param {{ok?:boolean, cutsHsv?:number, cutsLiquid?:number, error?:string|null}} o
 * @returns {{accept:boolean, reason:string|null}}
 */
export function liquidDecision({
  ok = true, cutsHsv = 0, cutsLiquid = 0, error = null,
} = {}) {
  if (!ok) return { accept: false, reason: `model run failed: ${error ?? 'unknown reason'}` };
  if (cutsLiquid === 0 && cutsHsv === 0) return { accept: false, reason: 'neither side produced cuts; no reason to switch' };
  if (cutsLiquid === 0) return { accept: false, reason: `model produced 0 cuts (hsv has ${cutsHsv}); this material type is not recognized` };
  if (cutsHsv > 0 && cutsLiquid < cutsHsv * LIQUID_MIN_RATIO) {
    return {
      accept: false,
      reason: `model produced only ${cutsLiquid} cuts, under ${Math.round(LIQUID_MIN_RATIO * 100)}% of hsv's ${cutsHsv} (wrong domain; falling back to hsv)`,
    };
  }
  return { accept: true, reason: null };
}

/**
 * Default log location: `cacheDir()/shadow-cuts.jsonl`.
 *
 * Same directory as `seen.jsonl` / `watch.json` — the plugin's data dir, where
 * `pruneCache()` only cleans `*.json`, so `.jsonl` is never deleted as cache. A
 * "discard after run" temp dir like `_pv_frames` would be wrong: divergence rates
 * are meant to accumulate into a judgment.
 */
export function shadowLogPath(env = process.env) {
  return join(cacheDir(env), 'shadow-cuts.jsonl');
}

/**
 * Reads the frame-differencing config from `~/.dsh/video.json`. **Both keys are
 * optional**; missing = `DEFAULT_SCENE_DETECTOR` (currently `lnn`; to return to
 * pure pixel differencing, write `"sceneDetector": "hsv"` explicitly).
 *
 * `shadowFrames`：
 *   `tap` (default)  the scan pass feeds frames to the model on the fly — **no separate decode**
 *   `decode`         old behavior: the model decodes again itself (use to roll back just "frame reuse")
 *
 * @param {object} cfg already-parsed video.json
 * @param {{env?:object}} [o] tests only; `shadowLog` overrides the log path
 * @returns {{mode:string, model:string|null, stride:number, logPath:string, note:string|null}}
 */
export function readSceneConfig(cfg = {}, { env = process.env } = {}) {
  const raw = cfg && typeof cfg === 'object' ? cfg : {};
  const modeRaw = String(raw.sceneDetector ?? '').trim().toLowerCase();
  const known = !modeRaw || SCENE_DETECTORS.includes(modeRaw);
  const model = typeof raw.liquidModel === 'string' && raw.liquidModel.trim()
    ? raw.liquidModel.trim()
    : null;
  const stride = Math.max(1, Math.min(60, Math.round(Number(raw.shadowStride) || 1)));
  const framesRaw = String(raw.shadowFrames ?? '').trim().toLowerCase();
  const frames = framesRaw === 'decode' ? 'decode' : 'tap';
  const logPath = typeof raw.shadowLog === 'string' && raw.shadowLog.trim()
    ? raw.shadowLog.trim()
    : shadowLogPath(env);
  // Unknown names do not silently become the default: a quiet downgrade would make
  // people think shadow is on while not a single log line appears
  if (!known) {
    return {
      mode: normalizeSceneDetector(''),
      model, stride, frames, logPath,
      note: `unknown sceneDetector: ${modeRaw}; running as ${DEFAULT_SCENE_DETECTOR} this time`,
    };
  }
  return {
    mode: normalizeSceneDetector(modeRaw), model, stride, frames, logPath, note: null,
  };
}

/** Ascending numeric array; drops NaN and non-numbers. */
function toSortedNums(list) {
  if (!Array.isArray(list)) return [];
  return list.map(Number).filter(Number.isFinite).sort((a, b) => a - b);
}

/** Index of the first element ≥ v in an ascending array. */
function lowerBound(arr, v) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < v) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/**
 * Matches two cut-point sets **one-to-one** within ≤ tol frames, then computes the divergence rate.
 *
 * Matching mirrors the eval side (`matchPoints` in `bench/eval/metrics.mjs`): greedy
 * pairing by smallest time difference, each point used at most once. This version adds
 * a binary-search window — only candidate pairs inside tol enter the sort, giving
 * O(n log m) on sparse material instead of degrading into an n×m all-pairs scan.
 *
 * `divergenceRate = 1 - 2·agreed/(cutsHsv + cutsLiquid)`：
 *   - perfect agreement → 0; zero overlap → 1 (does not saturate even when one side has far more points);
 *   - **when both sides have 0 cut points it must fall back to 0**, otherwise
 *     0/0 = NaN and that log line is wasted.
 *   A second invariant: `divergent = cutsHsv + cutsLiquid - 2·agreed`, so
 *   `divergenceRate === divergent / (cutsHsv + cutsLiquid)` — the two readings are
 *   always self-consistent.
 *
 * @param {number[]} cutsHsv    cut points from the production detector (seconds, may be unsorted)
 * @param {number[]} cutsLiquid cut points from the model detector (seconds)
 * @param {{fps?:number, tolFrames?:number}} [o]
 * @returns {{agreed:number, divergent:number, divergenceRate:number,
 *            onlyHsv:number[], onlyLiquid:number[], cutsHsv:number, cutsLiquid:number}}
 */
export function compareCuts(cutsHsv, cutsLiquid, { fps = 25, tolFrames = TOL_FRAMES } = {}) {
  const A = toSortedNums(cutsHsv);
  const B = toSortedNums(cutsLiquid);
  const tol = tolFrames / Math.max(1, Number(fps) || 25);

  const pairs = [];
  for (let i = 0; i < A.length; i += 1) {
    for (let j = lowerBound(B, A[i] - tol); j < B.length && B[j] <= A[i] + tol; j += 1) {
      pairs.push({ i, j, d: Math.abs(A[i] - B[j]) });
    }
  }
  pairs.sort((x, y) => x.d - y.d || x.i - y.i || x.j - y.j);

  const usedA = new Set();
  const usedB = new Set();
  for (const { i, j } of pairs) {
    if (usedA.has(i) || usedB.has(j)) continue;
    usedA.add(i);
    usedB.add(j);
  }

  const agreed = usedA.size;
  const onlyHsv = A.filter((_, i) => !usedA.has(i));
  const onlyLiquid = B.filter((_, j) => !usedB.has(j));
  const total = A.length + B.length;
  const divergent = total - 2 * agreed;
  const divergenceRate = total === 0 ? 0 : +(divergent / total).toFixed(3);
  return {
    agreed, divergent, divergenceRate, onlyHsv, onlyLiquid,
    cutsHsv: A.length, cutsLiquid: B.length,
  };
}

/**
 * Loads and validates the model. **Throws on validation failure** — the caller
 * (`shadowPass`) catches it and logs.
 *
 * With no `path`, uses the **bundled model** (`BUNDLED_MODEL`) — selecting lnn in
 * settings requires no path.
 *
 * @param {string} [path]
 * @returns {Promise<{path:string, model:object, mean:Float64Array, std:Float64Array,
 *                    theta:number, thetaQ:number, format:string, marksUsable:boolean,
 *                    dtIdx:number, dropped:Set<string>, units:number, dim:number}>}
 */
export async function loadLiquidModel(path) {
  const target = path || BUNDLED_MODEL;
  if (!existsSync(target)) {
    throw new Error(path
      ? `model file not found: ${target}`
      : `bundled model missing: ${target} (incomplete install; reinstall the plugin)`);
  }
  const j = JSON.parse(await readFile(target, 'utf8'));
  if (j.format !== 'cfc-json-v1' && j.format !== 'cfc-json-v2') {
    throw new Error(`unrecognized model format: ${j.format}`);
  }
  if (j.featureVersion !== FEATURE_VERSION) {
    throw new Error(`feature version mismatch: model ${j.featureVersion} / current ${FEATURE_VERSION}`);
  }
  if (!Array.isArray(j.mean) || !Array.isArray(j.std)) {
    throw new Error('model has no mean/std — training must include normalization, otherwise inference will "run but be entirely wrong"');
  }
  if (j.dim !== DIM || j.mean.length !== DIM || j.std.length !== DIM) {
    throw new Error(`model dimension mismatch: dim ${j.dim} / mean ${j.mean?.length} / std ${j.std?.length}, current features are ${DIM}-dim`);
  }
  if (!Array.isArray(j.heads) || !j.heads.includes('cut')) {
    throw new Error('model has no cut head — shadow only compares cut points; other heads go unused');
  }
  const m = { dim: j.dim, units: j.units, zdim: j.dim + j.units, heads: j.heads };
  for (const [k, v] of Object.entries(j.params ?? {})) m[k] = Float64Array.from(v);
  return {
    // Always the **real** path (the bundled model when unconfigured) so the log's
    // `model` field shows at a glance which one was used
    path: target,
    model: m,
    mean: Float64Array.from(j.mean),
    std: Float64Array.from(j.std),
    theta: j.theta ?? 0.5,
    thetaQ: j.thetaQ ?? 0.5,
    format: j.format,
    /** A model with `qWeight: 0` has a randomly initialized `q` head that must never be consumed (this file indeed does not consume it). */
    marksUsable: j.format === 'cfc-json-v2' && j.heads.includes('q') && j.qWeight !== 0,
    dtIdx: FEATURES.indexOf('dt'),
    dropped: new Set(j.dropped ?? []),
    units: j.units,
    dim: j.dim,
  };
}

/**
 * Feature collector: appends one frame's HSV as a row of an `n × DIM` matrix
 * (normalization + dt/dropped zeroing included).
 *
 * **Shared by the decode path and the "scan feeds frames" path**. Written as two
 * copies, normalization or zeroing would eventually drift — and after drifting, the
 * divergence rate still looks perfectly normal. This project hates exactly that kind of bug.
 */
function createSink({ md, fpsEff, stride, estimate = 4096 }) {
  const { mean, std, dtIdx, dropped } = md;
  const feats = createFeatures({
    w: SCAN_W, h: SCAN_H, fps: fpsEff, longSec: 0.4, scorePair,
    mcScore: mcRatioScore, mcOpts: { tau: 15, radius: 2 },
  });
  let cap = Math.max(1024, Math.min(estimate, MAX_SHADOW_FRAMES + 8));
  let X = new Float32Array(cap * DIM);
  let count = 0;
  let truncated = false;
  return {
    stride,
    get n() { return count; },
    /** Appends one frame. Returns false = full (`truncated` set); the caller should stop. */
    push(hsv, t) {
      if (count >= MAX_SHADOW_FRAMES) { truncated = true; return false; }
      const f = feats.push(hsv, t);
      if (count >= cap) {
        const nextCap = Math.min(MAX_SHADOW_FRAMES + 8, cap * 2);
        const next = new Float32Array(nextCap * DIM);
        next.set(X.subarray(0, count * DIM));
        X = next;
        cap = nextCap;
      }
      const base = count * DIM;
      for (let d = 0; d < DIM; d += 1) {
        let v = (f[d] - mean[d]) / std[d];
        if (d === dtIdx) v = 0;                        // matches training: guards against frame-rate leakage
        if (dropped.has(FEATURES[d])) v = 0;
        X[base + d] = v;
      }
      count += 1;
      return true;
    },
    done() { return { X, n: count, stride, truncated }; },
  };
}

/**
 * Opens the "frame tap" up front and hands it to `scanShots`' `onFrame`, **so the
 * model pass need not decode a second time**.
 *
 * ## Why it is worth it (measured, 60s 640×360)
 *
 *   scan (hw decode)          1885 ms
 *   model pass (sw decode)    4891 ms   ← doubles the whole pipeline's wall time
 *   reuse the scan's frames   ≈ 32 ms   ← only the CfC forward remains (features were
 *                                        amortized into the scan pass)
 *
 * ## Three guarantees (the file-header constraints — not one of them lost)
 *
 * 1. **Works even on cache hits**: when the scan hits cache, `onFrame` is never
 *    called and `result()` returns `null`; the caller falls back to decoding on its
 *    own (`collectMatrix`).
 * 2. **Does not pollute production**: this only **reads** the HSV buffers handed
 *    over by the scan, never writes; a throwing callback just closes the tap (the
 *    try/catch inside `scanShots`) and the scan still finishes.
 * 3. **Rollback stays config-only**: with `sceneDetector: 'hsv'` this function is
 *    never called at all. To roll back just "frame reuse": `shadowFrames: 'decode'`
 *    (see `readSceneConfig`).
 *
 * @returns {Promise<{md:object|null, error:string|null, onFrame:Function|null,
 *                    result:Function, seen:number}>} `md=null` when model loading fails;
 *          then `onFrame` is null too, and `shadowPass` logs an `ok:false` line as usual.
 */
export async function openFrameTap({ modelPath, fps, stride = 1, estimate = 4096 }) {
  // Do not build when fps is invalid (`t = n / (fps/step)` would yield Infinity and
  // dirty every feature). Return a dead one. --
  if (!(fps > 0)) {
    return {
      md: null, error: `invalid fps: ${fps}`, onFrame: null, result: () => null, seen: 0,
    };
  }
  let md;
  try {
    md = await loadLiquidModel(modelPath);
  } catch (e) {
    return {
      md: null, error: String(e?.message ?? e).slice(0, 200), onFrame: null, result: () => null, seen: 0,
    };
  }
  const step = Math.max(1, Math.round(stride));
  const fpsEff = fps / step;
  const sink = createSink({ md, fpsEff, stride: step, estimate });
  let seenRaw = 0;
  let dead = false;
  return {
    md,
    error: null,
    get seen() { return seenRaw; },
    /** Handed to `scanShots({ onFrame })`. **Never throws**; it can only "silently close itself". */
    onFrame(hsv) {
      if (dead) return;
      const keep = seenRaw % step === 0;
      seenRaw += 1;
      if (!keep) return;
      try {
        sink.push(hsv, sink.n / fpsEff);
      } catch {
        dead = true;
      }
    },
    /** Collect the result after the scan. Fewer than 2 frames (cache hit / decode failure / stride too large) returns null → fall back to decoding itself. */
    result() { return dead || sink.n < 2 ? null : sink.done(); },
  };
}

/**
 * Second decode pass + extract 14 dims + normalize, written straight into an `n × DIM` matrix.
 *
 * **Spawn args must match `scan.js:scanShots` verbatim** (`-skip_loop_filter all`,
 * `scale=W:H:flags=area`, `format=rgb24`) — change one arg and the model sees a
 * different batch of pixels; the divergence rate skews inexplicably. The
 * `_pv_frames`-era training features came out of this very command.
 *
 * With `stride > 1`, take one frame per stride and scale `fps` down by the same
 * factor into `createFeatures`, so `s_long`'s window stays 0.4 s. **But `s_adj`
 * inflates overall** (adjacent samples sit farther apart), and the model's `theta`
 * no longer holds — usable only to "look at the divergence rate", never to produce
 * boundaries.
 *
 * `hwaccel`: the same hardware-decode tier as the scan. **This pass used to be
 * software decode** — measured on the same 640×360 clip: sw 13.7s vs `cuda` 3.9s,
 * meaning the model half was a pointless 2.4× slower. ⚠️ Hardware-decoded 64×36
 * frames are **not always byte-identical** to software decode on some sources
 * (measured 4.4% of bytes differ, mean delta 0.08/255, max 15); so for the bit-exact
 * cross-check against `liquid.mjs`, both paths must take the same decode route
 * (`DSH_HWACCEL=none`, or simply frame reuse).
 *
 * @returns {Promise<{X:Float32Array, n:number, stride:number, truncated:boolean}>}
 */
async function collectMatrix({
  input, fps, start = 0, end, stride = 1, ffmpegPath = DEFAULT_FFMPEG, signal, md, hwaccel = null,
}) {
  const step = Math.max(1, Math.round(stride));
  const fpsEff = fps / step;
  const estimate = Number.isFinite(end) && end > start
    ? Math.ceil(((end - start) * fps) / step) + 8
    : 4096;
  const sink = createSink({ md, fpsEff, stride: step, estimate });

  const n = SCAN_W * SCAN_H;
  const frameBytes = n * 3;
  const hsv = new Float32Array(n * 3);

  await new Promise((resolve, reject) => {
    // Shares the scan's decode args (frameDecodeArgs): what the model sees must be
    // exactly the pixels the scan saw
    const child = spawn(ffmpegPath,
      frameDecodeArgs({ input, start, end, width: SCAN_W, height: SCAN_H, hwaccel }),
      { stdio: ['ignore', 'pipe', 'pipe'], signal, windowsHide: true });

    let pending = Buffer.alloc(0);
    let seen = 0;
    let killedByUs = false;
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      while (pending.length >= frameBytes) {
        const slice = pending.subarray(0, frameBytes);
        pending = pending.subarray(frameBytes);
        const keep = seen % step === 0;
        seen += 1;
        if (!keep) continue;
        frameToHsv(slice, hsv);
        if (!sink.push(hsv, sink.n / fpsEff)) {
          // Cap reached — stop here. **This must be recorded**: a divergence rate
          // computed off half a timeline is partial, yet it looks identical to a
          // complete one (this project hates "errors you cannot see" above all).
          killedByUs = true;
          child.kill('SIGKILL');
          return;
        }
      }
    });
    child.stderr.on('data', (d) => { if (stderr.length < 8192) stderr += d; });
    child.on('error', (e) => reject(new Error(`ffmpeg spawn failed: ${e.message}`)));
    child.on('close', (code) => {
      /**
       * Only two "successes" count: played through normally (0), or killed **by us**
       * at the frame cap.
       *
       * Do not write `|| count > 0` — that would treat "ffmpeg crashed mid-decode"
       * as a finished run, yielding an intact-looking partial divergence rate off
       * half a timeline.
       */
      if (code === 0 || killedByUs) { resolve(); return; }
      if (signal?.aborted) { reject(new Error('cancelled')); return; }
      reject(new Error(`ffmpeg exited with ${code}: ${String(stderr).slice(0, 300)}`));
    });
  });

  if (sink.n === 0) throw new Error('not a single frame was decoded');
  return sink.done();
}

/** Keep only the first 10 timestamps (rounded to ms) so the log does not blow up; totals are recorded separately. */
const HEAD = 10;
const headOf = (arr) => arr.slice(0, HEAD).map((v) => +Number(v).toFixed(3));

/**
 * Produces only the model-side cut points (no comparison, no logging). The first
 * half of `shadowPass`, exported separately so it can be **cross-checked against
 * `bench/eval/detectors/liquid.mjs`**: for the same clip, both paths' `predCuts`
 * must be bit-identical; otherwise "the three training-consistency items (features
 * / normalization / dropped)" are just a verbal promise.
 *
 * @param {object} o same as `shadowPass`, but requires the `md` obtained from `loadLiquidModel`
 * @param {object} o.md return value of `loadLiquidModel()`
 * @param {{X:Float32Array,n:number,stride:number,truncated:boolean}|null} [o.tapped]
 *   Frames fed over by the scan (`openFrameTap().result()`). If provided, use them
 *   and **do not decode again**; falls back to `collectMatrix` automatically when
 *   null / too few frames.
 * @returns {Promise<{predCuts:number[], pred:Array, theta:number, sampled:number,
 *                    stride:number, msPass:number, msForward:number, framesFrom:string}>}
 */
export async function predictCuts({
  input, fps, start = 0, end, stride = 1, ffmpegPath = DEFAULT_FFMPEG, signal, md,
  tapped = null, hwaccel = null,
}) {
  const t0 = Date.now();
  const useTap = Boolean(tapped && tapped.n >= 2);
  const matrix = useTap ? tapped : await collectMatrix({
    input,
    fps,
    start,
    end: Number.isFinite(Number(end)) ? Number(end) : undefined,
    stride,
    ffmpegPath,
    signal,
    md,
    hwaccel,
  });
  // `framesFrom` goes into the log and the return value: `tap` means this pass
  // decoded no frames (no decode in wall time); `decode` means the scan fed no
  // frames (cache hit / frame tap closed) and this pass decoded on its own.
  const framesFrom = useTap ? 'tap' : 'decode';
  const msPass = useTap ? 0 : Date.now() - t0;

  const rows = new Array(matrix.n);
  const dts = new Float64Array(matrix.n);
  const dt = 1 / (fps / matrix.stride);
  for (let i = 0; i < matrix.n; i += 1) { rows[i] = i; dts[i] = dt; }

  const fw0 = Date.now();
  const { out } = forward(md.model, matrix.X, rows, dts);
  const msForward = Date.now() - fw0;

  const fpsEff = fps / matrix.stride;
  /**
   * The threshold **adapts to this clip's noise**, not the fixed value in the model file.
   *
   * The model's own `md.theta` (0.92 on the deployment model) was calibrated on BBC
   * during training: fine for slow pacing, under-detects fast-cut material (SHOT
   * reports 1 of its 10 cuts). Measured with adaptation: BBC 94.8→95.3, SHOT
   * 69.5→76.9. The criterion reads only the probability series (see
   * `cfc.js:pickTheta`), never ground truth, so it can run in production.
   */
  const thetaAuto = pickTheta(out.cut, { fps: fpsEff });
  // Timeline mapping: sample i corresponds to `i / fpsEff` seconds; decodeCuts takes
  // fpsEff precisely for this
  const predCuts = decodeCuts(out.cut, { fps: fpsEff, theta: thetaAuto });
  /**
   * Cut points carry **their own probability** along.
   *
   * When `liquid` takes over, these points get laid out via `suppressClose` (the
   * thrifty tier's close-neighbor merge), which compares `cut.score` — without
   * scores it could only "keep the first", throwing away model confidence.
   */
  const pred = predCuts.map((t) => {
    const i = Math.min(out.cut.length - 1, Math.max(0, Math.round(t * fpsEff)));
    return { t, score: out.cut[i] };
  });
  return {
    predCuts,
    pred,
    theta: thetaAuto,
    sampled: matrix.n,
    stride: matrix.stride,
    truncated: matrix.truncated,
    framesFrom,
    msPass,
    msForward,
  };
}

/**
 * Runs one shadow comparison. **Never throws**.
 *
 * On success writes one `ok:true` JSONL line; on any failure (missing model /
 * version mismatch / decode crash) writes `ok:false` + `error` and returns — the
 * top risk of this integration: **the main flow must never fail**.
 *
 * @param {object} o
 * @param {string} o.input       local video path
 * @param {number} o.fps
 * @param {number} [o.start]     window start (seconds) — the cut timeline is **window-relative**
 * @param {number} [o.end]       window end (seconds)
 * @param {number} [o.duration]
 * @param {number} [o.frames]    frame count counted by the production scan (for log cross-check only)
 * @param {Array<{t:number}>|number[]} o.cuts final cut points from the production hsv detector
 * @param {number|null} [o.thetaHsv] threshold used by the production scan
 * @param {string} [o.modelPath]
 * @param {number} [o.stride]
 * @param {string} [o.logPath]
 * @param {string} [o.ffmpegPath]
 * @param {AbortSignal} [o.signal]
 * @param {boolean} [o.writeLog] false = compute only, do not write (for tests)
 * @returns {Promise<object>} the record written to the log
 */
export async function shadowPass(o) {
  const {
    input, fps, start = 0, end, duration, frames = null,
    cuts = [], thetaHsv = null, modelPath = null, stride = 1,
    logPath = shadowLogPath(), ffmpegPath = DEFAULT_FFMPEG,
    signal, writeLog = true,
    /** Return value of `openFrameTap()`: the scan already fed the frames, so this pass does not decode again. */
    tap = null,
    /** Same hardware-decode tier as the scan (takes effect only on the "decode separately" path). */
    hwaccel = null,
  } = o;

  const base = {
    /**
     * Log schema version. **Bump by 1 whenever a field's meaning changes** (same
     * reasoning as `FEATURE_VERSION`):
     *   v1: `onlyHsv` / `onlyLiquid` are **window-relative** seconds; added `path`
     *   (needed to extract frames).
     * Added after being bitten once: times did not subtract `window.from`, so two
     * time bases were mixed within one log batch and the report showed nothing —
     * old lines can only be flagged "old schema" by `shadow-report`.
     */
    v: 1,
    ts: new Date().toISOString(),
    video: input ? basename(String(input)) : null,
    // The full path is kept too: `shadow-report --montage` needs it to extract
    // frames around divergent points; with only the basename, that step would need
    // manual film hunting
    path: input ? String(input) : null,
    fps: Number(fps) || null,
    duration: Number.isFinite(Number(duration)) ? +Number(duration).toFixed(3) : null,
    window: { from: +Number(start).toFixed(3), to: Number.isFinite(Number(end)) ? +Number(end).toFixed(3) : null },
  };

  const t0 = Date.now();
  try {
    if (!(fps > 0)) throw new Error(`invalid fps: ${fps}`);
    // The model may already be loaded inside `openFrameTap()` (the frame tap needs
    // mean/std); do not load it twice
    const md = tap?.md ?? await loadLiquidModel(modelPath);
    const r = await predictCuts({
      input, fps, start, end, stride, ffmpegPath, signal, md,
      tapped: tap ? tap.result() : null,
      hwaccel,
    });

    const hsvTimes = Array.isArray(cuts)
      ? cuts.map((c) => (typeof c === 'number' ? c : c?.t)).filter(Number.isFinite)
      : [];

    /**
     * **Time bases must be aligned before comparing.**
     *
     * The pipeline's `cuts` are **absolute times** (`t = start + frame/fps` inside
     * `scanShots`, see `absCuts` in `pipeline.js`), while the model decodes from the
     * window start, so its `predCuts` are **window-relative seconds**. Off by one
     * `start`, material whose window does not begin at 0 gets fake divergence like
     * "0 agreed" (measured: the BBC 300–600s segment was exactly 100%, all of it
     * caused by this offset).
     *
     * Every time written to the log (including `onlyHsv` / `onlyLiquid`) is
     * **window-relative**; adding back `window.from` gives absolute time — this is
     * self-consistent only when kept next to the `window` field.
     */
    const rel = Number(start) || 0;
    const hsvRel = hsvTimes.map((t) => +(t - rel).toFixed(3));

    const cmp = compareCuts(hsvRel, r.predCuts, { fps, tolFrames: TOL_FRAMES });
    const record = {
      ...base,
      frames: frames ?? r.sampled,
      sampled: r.sampled,
      stride: r.stride,
      thetaHsv: Number.isFinite(Number(thetaHsv)) ? Number(thetaHsv) : null,
      thetaLiquid: r.theta,
      // The model file's fixed value is kept too: seeing both numbers together shows
      // what the adaptation actually changed
      thetaModel: md.theta,
      model: basename(String(md.path)),
      cutsHsv: cmp.cutsHsv,
      cutsLiquid: cmp.cutsLiquid,
      agreed: cmp.agreed,
      divergent: cmp.divergent,
      divergenceRate: cmp.divergenceRate,
      onlyHsv: headOf(cmp.onlyHsv),
      onlyLiquid: headOf(cmp.onlyLiquid),
      onlyHsvTotal: cmp.onlyHsv.length,
      onlyLiquidTotal: cmp.onlyLiquid.length,
      // msFeature = this pass's re-decode (decode + 14 dims) **minus** forward;
      // msForward is measured separately. With `framesFrom: 'tap'` there is no
      // re-decode, so msFeature lands near 0 — that is correct, not a missing measurement
      msFeature: Math.max(0, r.msPass - r.msForward),
      msForward: r.msForward,
      framesFrom: r.framesFrom,
      ...(r.truncated ? { truncated: true } : {}),
      ok: true,
    };
    const notes = [];
    if (r.truncated) {
      notes.push(`frame count exceeds the ${MAX_SHADOW_FRAMES} cap; only the first ${r.sampled} frames ran — the divergence rate is partial`);
    }
    if (r.stride > 1) {
      notes.push('stride>1: s_adj is inflated and theta no longer holds; read the divergence rate only, do not cut with it');
    }
    if (r.framesFrom === 'tap') {
      notes.push('frame reuse: no separate decode this pass; frames came from the scan pass');
    } else if (tap) {
      notes.push(`scan supplied no frames (${tap.error ?? 'cache hit or frame tap was closed'}); decoded separately`);
    }
    if (notes.length) record.note = notes.join('; ');
    if (writeLog) await appendShadowLog(logPath, record);
    /**
     * `pred` lives **only in the return value, not the log**: a `liquid` takeover
     * needs it for layout (probabilities attached), while the log is for humans and
     * for accumulation — a few hundred {t, score} entries would turn it into binary noise.
     */
    return { ...record, pred: r.pred };
  } catch (e) {
    const record = {
      ...base,
      frames,
      thetaHsv: Number.isFinite(Number(thetaHsv)) ? Number(thetaHsv) : null,
      cutsHsv: Array.isArray(cuts) ? cuts.length : 0,
      ok: false,
      error: String(e?.message ?? e).slice(0, 200),
      ms: Date.now() - t0,
    };
    if (writeLog) await appendShadowLog(logPath, record);
    return record;
  }
}

/**
 * Appends one JSONL line. **Never throws** — a failed log write (full disk, permissions)
 * must not fail the export.
 *
 * @returns {Promise<boolean>} whether the write succeeded (for tests and diagnostics only)
 */
export async function appendShadowLog(path, record) {
  try {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${JSON.stringify(record)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}
