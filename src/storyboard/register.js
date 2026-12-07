/**
 * storyboard/register.js - registration entry point for the seven video-recognition tools
 * (storyboard / zoom / probe / locate / subtitles / index / danmaku / help).
 *
 * All of them live in this one directory: schemas in `./tool-spec.js`, handlers in
 * `../tools/`, registration here.
 * `video_help` is the only one that never produces images: it prints the manual from
 * `./help.js`, sparing the always-resident tokens that the schema's "asked maybe twice a
 * lifetime" tuning notes would otherwise cost.
 * `video_index` / `video_danmaku` are the only ones that **never decode**: both go through
 * Bilibili's public API (`./sprite-index.js` / `./danmaku.js`) - a separate resource path
 * from the other five "local frame extraction" tools, which is why they are standalone
 * tools rather than modes of another tool.
 * Watch-together (`watch_together`) used to mirror this file; it now lives in the separate
 * `dsh-watch-together` package.
 *
 * Why the handlers did not move into `storyboard/`: those add up to 154 lines and are
 * scanned by `test/schema-audit.test.mjs` under `src/tools/*.js`; moving them would be
 * cosmetic, whereas the watch handler had to move because it ships with its own plugin.
 * **Split what must be split, leave the rest alone.**
 */

import {
  danmakuToolSpec, helpToolSpec, indexToolSpec, locateToolSpec, probeToolSpec, storyboardToolSpec,
  subtitlesToolSpec, zoomToolSpec,
} from './tool-spec.js';
import * as danmaku from '../tools/video-danmaku.js';
import * as help from '../tools/help.js';
import * as locate from '../tools/locate.js';
import * as probe from '../tools/probe.js';
import * as storyboard from '../tools/storyboard.js';
import * as subtitles from '../tools/subtitles.js';
import * as videoIndex from '../tools/video-index.js';
import * as zoom from '../tools/zoom.js';

/**
 * @param {(spec: object) => object} defineTool  the host's defineTool
 * @param {object} ctx  host context (used to store images)
 * @returns {object[]} tools already passed through `defineTool()`
 */
export function storyboardTools(defineTool, ctx) {
  return [
    defineTool({ ...storyboardToolSpec(), execute: (args) => storyboard.execute(ctx, args) }),
    defineTool({ ...zoomToolSpec(), execute: (args) => zoom.execute(ctx, args) }),
    defineTool({ ...probeToolSpec(), execute: (args) => probe.execute(ctx, args) }),
    defineTool({ ...locateToolSpec(), execute: (args) => locate.execute(ctx, args) }),
    defineTool({ ...subtitlesToolSpec(), execute: (args) => subtitles.execute(ctx, args) }),
    // The index sits after the image tools: a cheap "glance at what is in the whole video"
    // entry, while storyboard/zoom remain the workhorses
    defineTool({ ...indexToolSpec(), execute: (args) => videoIndex.execute(ctx, args) }),
    // Danmaku is plain-text side data on the same path as the index (pagelist -> public
    // API); it never decodes either
    defineTool({ ...danmakuToolSpec(), execute: (args) => danmaku.execute(ctx, args) }),
    // The manual comes last: it must not outrank the four working tools for attention.
    defineTool({ ...helpToolSpec(), execute: (args) => help.execute(ctx, args) }),
  ];
}
