/**
 * cli-options.js - a pure mapping from CLI args to runStoryboard / manifest.
 *
 * Isolated here so it can be unit-tested: the CLI once failed to forward detail/ocr, so
 * --detail high only grew the manifest text without ever enabling burned-subtitle OCR (#44).
 * With the mapping in one place, both "high detail must enable OCR" and "the manifest must
 * preserve the OCR result" are test-enforceable.
 */

import { defaultBoardStrategy, ocrFor } from './board.js';

/** Whether the CLI's --detail should enable OCR (shares board.ocrFor as the single source
 * of truth with the tool path). */
export function cliOcr(opt = {}) {
  return ocrFor({ detail: String(opt.detail ?? 'med') });
}

/**
 * Translate parsed CLI args into runStoryboard() inputs.
 * @param {{opt:object, geom:object, input:string, fetchOptions:object,
 *          textOnly:boolean}} o
 */
export function runOptionsFromCli({
  opt = {}, geom = {}, input, fetchOptions, textOnly = false,
} = {}) {
  return {
    input,
    fetchOptions,
    transcriptFile: opt['transcript-file'] ?? undefined,
    sourceHash: opt['source-hash'] === true,
    from: Number(opt.from) || 0,
    to: Number(opt.to) || 0,
    // **Only three geometry knobs**: frame cap / tier strategy / canvas pixels (<= 640k).
    // 0 = not given (use pipeline defaults); forwarding 0 would mean "at most 1 frame".
    maxFrames: Number(opt.frames) || Number(opt['max-frames']) || undefined,
    maxSheets: Number(opt['max-sheets']) || undefined,
    // --tier-map '{"1":3,"5":4}' (JSON); bad JSON counts as absent rather than failing the run
    tierMap: (() => {
      const raw = opt['tier-map'];
      if (typeof raw !== 'string' || !raw.trim()) return undefined;
      try { return JSON.parse(raw); } catch { return undefined; }
    })(),
    // Unset -> board's default (auto, disable-able via DSH_STORYBOARD_AUTO); legacy names
    // get normalized by resolveStrategy.
    strategy: opt.strategy || defaultBoardStrategy(),
    integral: opt.integral === 'off' ? false : (opt.integral === 'on' ? true : undefined),
    integralSeconds: Number(opt['integral-seconds']) || undefined,
    threshold: opt.threshold === 'auto' ? 'auto' : Number(opt.threshold),
    scanGap: opt['scan-gap'] === undefined ? undefined : Number(opt['scan-gap']),
    budget: geom.budget,
    maxCanvasSide: geom.maxCanvasSide,
    segment: Number(opt.segment) || 0,
    pick: String(opt.pick),
    burn: String(opt.burn),
    transcript: String(opt.transcript),
    textOnly,
    // --dry-run: scan + layout only, reporting cut counts and per-tier image counts; no
    // images (same code path as the tool's dryRun)
    planOnly: opt['dry-run'] === true,
    /**
     * Shadow comparison (`--scene shadow --model <model.json>`). The CLI honors only
     * explicit switches (it does not read video.json's `storyboard.*` either), so there is
     * deliberately no config fallback here - without `--scene`, behavior matches the past
     * exactly.
     */
    ...(opt.scene ? { sceneDetector: String(opt.scene) } : {}),
    ...(opt.model ? { liquidModel: String(opt.model) } : {}),
    ...(Number(opt['shadow-stride']) > 1 ? { shadowStride: Math.round(Number(opt['shadow-stride'])) } : {}),
    ...(opt['shadow-log'] ? { shadowLog: String(opt['shadow-log']) } : {}),
    // The heart of #44: detail=high must hand ocr=true to the pipeline, otherwise the CLI
    // only changes manifest verbosity and burned-subtitle OCR is off from the very entrance.
    ocr: cliOcr(opt),
  };
}

/** The --manifest JSON payload (includes the OCR result; kept even at fixed=0 - the text
 * manifest still saves tokens by design). */
export function manifestFromCli({ input, r }) {
  return {
    input,
    window: r.window,
    threshold: r.threshold,
    summary: r.summary,
    provenance: r.provenance,
    audio: r.audio ? { mean: r.audio.mean, peak: r.audio.peak, silences: r.audio.silences } : null,
    transcript: r.transcript,
    plan: r.plan,
    // The manifest body intentionally stays empty at fixed=0 (token savings), but the
    // machine-readable manifest must not drop it too: otherwise "OCR ran yet changed nothing"
    // and "OCR never enabled" become indistinguishable in the file.
    ...(r.ocr ? { ocr: r.ocr } : {}),
    // Shadow comparison (present only with `--scene shadow`): the divergence rate is a
    // human-facing number and must reach the manifest.
    ...(r.shadow ? { shadow: r.shadow } : {}),
    // The scene detector's verdict (whether `liquid` took over, and why not) - the manifest
    // must carry it, otherwise "I clearly enabled liquid" vs "hsv ran all along" is
    // indistinguishable in the file.
    ...(r.sceneDetector ? { sceneDetector: r.sceneDetector } : {}),
    sheets: r.sheets.map((s) => ({
      sheet: s.sheet, width: s.width, height: s.height,
      stripH: s.stripH ?? null, cells: s.cells,
    })),
  };
}
