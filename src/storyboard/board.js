/**
 * board.js — the single definition of "what gets passed to a storyboard run".
 *
 * The three entry points (storyboard / zoom / watch) each used to hand-write the runStoryboard
 * argument defaults, and three copies had already grown into three different behaviors.
 * Centralizing them means a new parameter only needs to be added once.
 *
 * 2026-11-01 parameter consolidation (alongside tiers + the variable grid):
 *   cells / sheets / need / maxPerSheet / adaptive / tileFirst / planThresholds were all removed.
 *   "Cells per sheet" is no longer an input — the sheet count is the packer's (pack.solve) output.
 *   Replaced by three knobs that actually shape the image: **how many frames (maxFrames), how large
 *   each is (strategy), and how big the canvas is (budget)**.
 */

import { configuredNumber, configuredText, readVideoFile } from './user-config.js';
import { readSceneConfig } from './shadow.js';

import {
  AUTO_STRATEGY, DEFAULT_STRATEGY, STRATEGIES, resolveStrategy,
  DEFAULT_BUDGET as TIER_DEFAULT_BUDGET,
  IMAGE_UPSCALE_AREA, MAX_CANVAS_SIDE as TIER_MAX_CANVAS_SIDE, MAX_IMAGE_AREA,
} from './tiers.js';

/** The three entry points. Their defaults differ, but all are decided here. */
export const BOARD_KINDS = Object.freeze(['board', 'zoom', 'watch']);

/**
 * Whether the auto tier picker may run. **On by default**; two switches turn it off:
 *
 *   - the `DSH_STORYBOARD_AUTO=0` environment variable (false/off/no also count)
 *   - `{"storyboard": {"auto": false}}` in `~/.dsh/video.json`
 *
 * When disabled, the default falls back to `compact`, i.e. the 0.6.0 default — reproducible
 * behavior, no surprise flavor change from an upgrade. The desktop DSH cannot read env vars set
 * via setx, which is why the config-file path exists at all.
 */
export function autoStrategyEnabled() {
  const env = process.env.DSH_STORYBOARD_AUTO;
  if (env !== undefined && env !== '') {
    return !/^(0|false|off|no)$/i.test(String(env).trim());
  }
  // Go through user-config's single entry point: the path rules (DSH_HOME / USERPROFILE / HOME) and
  // "treat a bad file as empty config" are written only there. This code used to re-derive the path
  // and re-parse video.json itself — one call hit the disk twice for the same file, and two copies
  // of error handling can slowly drift apart.
  const v = readVideoFile()?.storyboard?.auto;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return !/^(0|false|off|no)$/i.test(v.trim());
  return true;
}

/** board's default strategy. Used when the model does not name one: auto (disablable) > compact. */
export function defaultBoardStrategy() {
  return autoStrategyEnabled() ? AUTO_STRATEGY : DEFAULT_STRATEGY;
}

/**
 * `<detail>` → how many characters per cell. **Defined once here**, shared by
 * storyboard / zoom / watch. 60/120/400 are empirically tuned: dialogue text costs far more than
 * images, and med runs 12% cheaper than "hard-capping every cell at 180 characters".
 */
export const DETAIL_CHARS = Object.freeze({ low: 60, med: 120, high: 400 });
export const charsForDetail = (detail) => DETAIL_CHARS[detail] ?? DETAIL_CHARS.med;

/**
 * The canvas pixel budget range. **The constants live only in tiers.js**; this file just re-exports
 * them so two places don't each hardcode an 800.
 *
 * Cap = 1300×1300 (the official current resize target, see the tiers.MAX_CANVAS_SIDE comment);
 * **default = 360k**, i.e. 800×450 at 16:9 — **pixel-identical to pre-0.6.1 output**.
 * The default used to say 640k but was clamped to 360k by the 800 side cap, effectively "asking
 * for 640k while only ever giving 360k". Now the default is simply 360k so parameter and result
 * agree; pass a bigger budget yourself if you want a larger canvas.
 */
export const MAX_CANVAS_SIDE = TIER_MAX_CANVAS_SIDE;
export const MAX_BUDGET = MAX_IMAGE_AREA;
export const DEFAULT_BUDGET = TIER_DEFAULT_BUDGET;

/**
 * Output geometry: the pixel budget (clamped to [64k, 1300²]).
 *
 * The old version tied the pixel budget / cells per sheet / download resolution together via
 * `size`, with the result that small allowed 16 cells while large only got 9 — backwards from
 * intuition. Now there is a single number.
 */
export function boardGeometry(args = {}) {
  const raw = Number(args.budget);
  const requested = Number.isFinite(raw) && raw > 0
    ? Math.min(MAX_BUDGET, Math.max(64_000, Math.round(raw)))
    : DEFAULT_BUDGET;
  // **Floor**: images below 544² are billed at 544² (`tiers.imageTokens`), so a smaller budget only
  // buys more blur, never savings. Raise the area to the floor here and record that it happened —
  // the manifest states it; silently rewriting the user's number is not allowed.
  const budget = Math.max(IMAGE_UPSCALE_AREA, requested);
  return {
    budget,
    maxCanvasSide: MAX_CANVAS_SIDE,
    ...(budget !== requested ? { floorRaisedFrom: requested } : {}),
  };
}

/**
 * `<detail>` decides the characters per cell. Only storyboard/zoom use it; watch has its own total
 * budget. This is also the sole criterion for enabling OCR: only when original dialogue can be
 * quoted (high) is it worth spending 3 seconds on hard-subtitle correction.
 */
export function ocrFor(args = {}, detail = args.detail ?? 'med') {
  if (args.ocr === true) return true;
  if (args.ocr === false) return false;
  return detail === 'high';
}

/**
 * `quality` → download height (something the tool contract promises, see tool-spec/help).
 *
 * This used to **read only `scanHeight`**: the model passed `quality:"high"` per the docs, yet the
 * download height never changed and the manifest never mentioned it — a silent failure where the
 * docs promised what the code didn't do. The two mappings genuinely differ (board cells are small;
 * zoom wants detail), so keep one table per kind instead of forcing them together.
 */
const QUALITY_HEIGHT = Object.freeze({
  board: Object.freeze({ low: 360, medium: 720, high: 1080 }),
  zoom: Object.freeze({ low: 480, medium: 720, high: 1080 }),
});

function qualityHeight(args = {}, kind = 'board') {
  const q = String(args.quality ?? '').trim().toLowerCase();
  const table = QUALITY_HEIGHT[kind] ?? QUALITY_HEIGHT.board;
  return table[q] ?? null;
}

function fetchOptionsFor(args = {}, kind = 'board', geom = null) {
  // Download resolution tracks the **largest cell size**, not the budget's "nominal" value:
  // on the default 800×450 canvas a tier-1 cell is the whole frame, and 720p (1280×720) is already
  // 1.6x oversampling — anything higher is a wasted download.
  // The 300k threshold marks "canvas large enough to hold 800×450": past it you want 720p, so the
  // **default of 360k still gets 720p**. Changing the canvas budget must not silently drop frame
  // grabs to 480p (the output would stop being the same pixels).
  // Priority: `scanHeight` (exact value) > `quality` (tier name) > the canvas-derived default.
  const byQuality = qualityHeight(args, kind);
  const scanHeight = args.scanHeight
    ?? byQuality
    ?? (kind === 'board' ? ((geom ?? boardGeometry(args)).budget >= IMAGE_UPSCALE_AREA ? 720 : 480) : 360);
  return {
    cookies: args.cookies,
    allowAnonymous: args.allowAnonymous === true,
    scanHeight,
    // The cache key includes resolution: the local copy for zoom / watch exists only for probing
    // and as a fallback, so if another cached copy of the same URL is already there just reuse it
    // instead of re-resolving + re-downloading for a fallback file (anonymous HD re-downloads hit
    // 503; reported 2026-11-02).
    // **Must stay off for board**: its local copy IS the output source, so resolution must follow
    // the parameters exactly.
    ...(kind !== 'board' ? { reuseCached: true } : {}),
    // zoom goes back to the original stream for HD: it is "looking at detail" and must not be
    // dragged down by board's pixel budget.
    // On zoom `quality` means "close-up height", so both heights follow it together.
    ...(kind === 'zoom' ? { zoomHeight: args.zoomHeight ?? byQuality ?? 1080 } : {}),
  };
}

/**
 * Clamp maxFrames / maxSheets into a sane range.
 * **0 / negative / non-numeric = keep the fallback** (board's fallback is 0, meaning "no cap").
 */
export function clampFrames(v, fallback) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(10_000, Math.max(1, n));
}

/**
 * Assemble the runStoryboard arguments.
 *
 * @param {object} args tool arguments (or their merged result)
 * @param {{kind?: 'board'|'zoom'|'watch', frameSource?: object|null}} [o]
 * @returns {object} passed straight to runStoryboard
 */
export function boardOptions(args = {}, { kind = 'board', frameSource = null } = {}) {
  if (!BOARD_KINDS.includes(kind)) throw new RangeError(`unknown board kind: ${kind}`);
  const detail = args.detail ?? 'med';
  const geom = boardGeometry(args);
  // Legacy names are normalized here (quality→full / frugal→compact…); lower layers' logs and
  // manifests only know the new names.
  /**
   * User-level config (`~/.dsh/video.json`) is read once and shared by the strategy and tierMap
   * blocks below.
   *
   * One read, not one per knob: this function runs on every call, and an extra disk read just to
   * save a line of code is not worth it.
   */
  const userCfg = readVideoFile();
  const sbCfg = userCfg && typeof userCfg.storyboard === 'object' && !Array.isArray(userCfg.storyboard)
    ? userCfg.storyboard
    : {};
  /**
   * Frame-picking algorithm (top-level `sceneDetector` / `liquidModel` in `~/.dsh/video.json`).
   *
   * **The default is `lnn`** (`shadow.js:DEFAULT_SCENE_DETECTOR`). So even with nothing configured
   * this still passes `sceneDetector: 'liquid'` down — under the old hsv default not a single field
   * was added, which silently voided the "byte-identical output under default config" guarantee.
   * Don't read older comments that assume otherwise.
   *
   * To go back to plain pixel differencing: set `"sceneDetector": "hsv"` in the config, or pass
   * `sceneDetector: 'hsv'` as a tool argument.
   */
  const scene = readSceneConfig(userCfg);
  const sceneOpts = scene.mode === 'hsv'
    ? {}
    : {
      sceneDetector: scene.mode,
      ...(scene.model ? { liquidModel: scene.model } : {}),
      ...(scene.stride > 1 ? { shadowStride: scene.stride } : {}),
      // Default is `tap` (frame reuse); only an explicit `decode` falls back to "the model decodes
      // frames itself"
      ...(scene.frames === 'decode' ? { shadowFrames: 'decode' } : {}),
      shadowLog: scene.logPath,
    };
  const wanted = resolveStrategy(args.strategy);
  const configuredStrategy = resolveStrategy(sbCfg.strategy);
  // Unnamed → auto (disablable, see autoStrategyEnabled); a named strategy is honored as-is, and
  // `auto` itself is a legal value.
  // The config is consulted only when the caller passed nothing — a settings-page default must not
  // override an explicit per-call choice.
  const picked = wanted || configuredStrategy;
  const strategy = picked === AUTO_STRATEGY
    ? AUTO_STRATEGY
    : (STRATEGIES[picked] ? picked : defaultBoardStrategy());
  const base = {
    input: args.input,
    from: args.from ?? 0,
    to: args.to ?? 0,
    pick: args.pick ?? 'mid',
    // Scene detector (with the hsv default this block adds nothing, see sceneOpts above)
    ...sceneOpts,
    // `readSceneConfig`'s "unrecognized name" note must be passed down: only the normalized mode
    // used to be forwarded, so a mistyped algorithm name was silently swapped for the default and
    // the manifest never said a word about it.
    ...(scene.note ? { sceneNote: scene.note } : {}),
    // The three debug knobs pass through verbatim (pipeline applies its own defaults when undefined)
    ...(args.scanGap !== undefined ? { scanGap: args.scanGap } : {}),
    ...(args.integral !== undefined ? { integral: args.integral } : {}),
    ...(args.integralSeconds !== undefined ? { integralSeconds: args.integralSeconds } : {}),
    burn: args.burn ?? 'index',
    transcript: args.transcript ?? 'auto',
    ...(args.transcriptFile !== undefined ? { transcriptFile: args.transcriptFile } : {}),
    sourceHash: args.sourceHash === true,
    detail,
    ocr: ocrFor(args, detail),
    fetchOptions: fetchOptionsFor(args, kind, geom),
    /**
     * Tier remap table (the pipeline applies it after the strategy).
     *
     * Same three-level precedence as `cutFloor`: explicitly passed on this call >
     * `storyboard.tierMap` in `video.json` (the settings-page default) > absent (no remap).
     */
    ...(() => {
      const explicit = args.tierMap && typeof args.tierMap === 'object' && !Array.isArray(args.tierMap)
        ? args.tierMap : null;
      const configured = sbCfg.tierMap && typeof sbCfg.tierMap === 'object' && !Array.isArray(sbCfg.tierMap)
        ? sbCfg.tierMap : null;
      const m = explicit ?? configured;
      return m && Object.keys(m).length ? { tierMap: m } : {};
    })(),
    ...(typeof args.hotwords === 'string' ? { hotwords: args.hotwords } : {}),
  };

  if (kind === 'zoom') {
    return {
      ...base,
      // zoom is "look closer": few frames, each as large as possible (full = bump every frame a
      // tier; tier 1 stays)
      strategy: resolveStrategy(args.strategy) in STRATEGIES ? resolveStrategy(args.strategy) : 'full',
      maxFrames: clampFrames(args.maxFrames, 9),
      maxSheets: clampFrames(args.maxSheets, 1),   // zoom defaults to one sheet: a few large cells
      // A 23s long take may contain no cut at all in this window — split evenly into at least 4
      // frames, otherwise "re-watch" gets a single frame
      minFrames: 4,
      // Uniform tier: n frames laid out as a √n×√n sheet (6 → 1/3 tier, 2 rows × 3; 9 → 3×3 full)
      uniformTier: 'auto',
      budget: geom.budget,
      maxCanvasSide: geom.maxCanvasSide,
      frameSource,
    };
  }

  if (kind === 'watch') {
    return {
      ...base,
      // watch covers a 60–90s span; 5 frames suffice to convey "what happened in this stretch"
      strategy: resolveStrategy(args.strategy) in STRATEGIES ? resolveStrategy(args.strategy) : 'compact',
      maxFrames: clampFrames(args.maxFrames, 5),
      maxSheets: clampFrames(args.maxSheets, 1),   // a watch span sends exactly one sheet
      minFrames: 4,                                 // even watch should not return a single frame
      budget: geom.budget,
      maxCanvasSide: geom.maxCanvasSide,
      frameSource,
    };
  }

  return {
    ...base,
    strategy,
    // Cut-point threshold floor. Three-level precedence, consistent with the rest of this project:
    //   ① args.cutFloor explicitly passed on this call
    //   ② storyboard.cutFloor in ~/.dsh/video.json (the settings-page default)
    //   ③ absent — scanShots applies its own defaults (mc:80 / abs:12)
    // This is the entry point for "how aggressively to cut this footage": 80 suits film/documentary,
    // 60 suits short-form / fast-cut video.
    ...(() => {
      const explicit = Number(args.cutFloor);
      const v = Number.isFinite(explicit) && explicit > 0
        ? explicit
        : configuredNumber(userCfg, 'storyboard.cutFloor', { min: 1, max: 255 });
      return v ? { cutFloor: Math.min(255, Math.round(v)) } : {};
    })(),
    // Which of the seven-threshold tables to use (`storyboard.tierCurve` in `~/.dsh/video.json`).
    // Unknown names fall back to docx inside thresholdsFor; this block only reads the config.
    ...(() => {
      const v = configuredText(userCfg, 'storyboard.tierCurve');
      return v ? { tierCurve: v } : {};
    })(),
    /**
     * Frame-rate normalization (`storyboard.timeNormalize`, **on by default**).
     *
     * Turning it off restores the old semantics: a fixed 100-frame window judges 60fps footage as
     * tier 2 (30fps gets tier 4). Only "reproducing an old storyboard" warrants turning it off.
     */
    ...(() => {
      const v = configuredText(userCfg, 'storyboard.timeNormalize');
      if (v === null || v === undefined || String(v).trim() === '') return {};
      return { timeNormalize: !/^(0|false|off|no)$/i.test(String(v).trim()) };
    })(),
    // **No cap by default**: cuts decide the frame count, packing decides the sheet count; give the
    // user as much as they asked for
    maxFrames: clampFrames(args.maxFrames, 0),
    maxSheets: clampFrames(args.maxSheets, 0),
    budget: geom.budget,
    // When the floor raised the budget (<544² saves nothing), carry the original value along —
    // the manifest has to say so plainly
    ...(geom.floorRaisedFrom ? { budgetFloorRaisedFrom: geom.floorRaisedFrom } : {}),
    maxCanvasSide: geom.maxCanvasSide,
    textOnly: args.textOnly === true,
    // Dry run: scan + pack only, report cut counts and per-tier costs without emitting images
    // (also the entry point for "check the cut density before picking a tier")
    planOnly: args.dryRun === true,
    // Auto segmenting: when only `from` is given, the window defaults to this many seconds;
    // 0 = run all the way to the end
    ...(Number(args.segment) > 0 ? { segment: Math.round(Number(args.segment)) } : {}),
  };
}