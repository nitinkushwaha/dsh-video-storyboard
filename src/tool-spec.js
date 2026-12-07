/**
 * tool-spec.js - the **public entry point**: re-exports the video-recognition tools'
 * contracts.
 *
 * The real definitions live in `storyboard/tool-spec.js`
 * (video_storyboard / zoom / probe / locate / subtitles / index / help).
 *
 * Why this file stays: `dsh-video-storyboard/tool-spec` is a public subpath in package.json,
 * and external consumers (CLI, tests, possibly third parties) have always taken specs from
 * here. **Moving the implementation must not break that entry point**.
 *
 * The watch-together contract (`watch_together`) is **not here** - it belongs to the
 * `dsh-watch-together` package and is imported from `dsh-watch-together/tool-spec`.
 */

export {
  DANMAKU_TOOL_NAME, HELP_TOOL_NAME, INDEX_TOOL_NAME, LOCATE_TOOL_NAME, PROBE_TOOL_NAME, TOOL_NAME,
  ZOOM_TOOL_NAME,
  danmakuToolSpec, helpToolSpec, indexToolSpec, locateToolSpec, probeToolSpec, storyboardToolSpec,
  subtitlesToolSpec,
  validateDanmakuArgs, validateIndexArgs, validateToolArgs, validateZoomArgs, zoomToolSpec,
} from './storyboard/tool-spec.js';
