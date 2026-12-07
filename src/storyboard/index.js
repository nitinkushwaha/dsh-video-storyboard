/**
 * storyboard/index.js - the **public API** of this side.
 *
 * Who consumes it:
 *   1. `src/index.js` - registers the four tools (via `./register.js`, not through here)
 *   2. the split-out watch plugin - imports via `dsh-video-storyboard/storyboard`
 *
 * Only "what others actually need" is exported here. The cache directory, the ffmpeg path
 * and ASR lifecycle are implementation details; they stay in their own modules and never
 * reach the public surface - once exposed, they can no longer change.
 *
 * The dependency direction is **one-way**: storyboard imports nothing from watch (a layered
 * test enforces this). So this side can be packaged and published alone, and removing the
 * watch plugin affects nothing here.
 */

// ---- main pipeline: run one storyboard pass, get the sheet grid + manifest
export { runStoryboard, formatManifest, formatPlanPreview } from './pipeline.js';

// ---- scanning: per-frame scores, cut points, plus per-frame luma averages and 16x9
// fingerprints
export { scanShots, decideCuts, scanSummary, refineCutsByWindow } from './scan.js';
// The criteria primitives (dark-scene/bar letterbox score normalization, event clustering,
// gradual transitions) - the watch side needs these to re-judge the same stats itself
// instead of duplicating a threshold set externally.
export {
  normalizeScores, barFraction, cutBudget, cutsFromEvents, detectGradual, detectDarkRuns,
  REF_V, GAIN_MAX, LONG_SEC,
} from './scan.js';

// ---- cut classification: flash / white / black / hardcut / dissolve / motion (labels
// only, never removes points)
export { tagCuts, flashEvidence } from './flash.js';

// ---- tiers: cut density -> tier 1..8 (cell edge length 1/k), integral frame sampling,
// up/down-tier strategy
export {
  LEVEL_THRESHOLDS, HYSTERESIS, TIER_MIN, TIER_MAX, STRATEGIES, STRATEGY_NAMES,
  DEFAULT_STRATEGY, applyStrategy, fitCanvas, framesFromBounds, integralMarks, levelAt,
  levelCurve, readabilityOf, tierHistogram, tierSizes, tierSide,
} from './tiers.js';

// ---- layout: tier sequence -> normalized rectangles (exact per-row optimum), plus compositing
export { solve, toRects, bestPlan, rowOptions, precompute, bounds, UNIT, DEFAULT_GROW, DEFAULT_STRETCH } from './pack.js';
export { composePacked, badgeScale, drawBadgePlain, drawGlyphsOutlined, blit } from './sheet.js';

// ---- stream probing: reads container headers only; spends no image tokens
export { probeVideo } from './probe.js';
