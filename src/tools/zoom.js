/**
 * tools/zoom.js - execute for `video_zoom`.
 *
 * Two things must be done here (boardOptions cannot do them):
 *   1. `cellId` -> the cell's absolute time range. On a miss, **fail loudly with pointers**,
 *      never silently fall back to some guessed window.
 *   2. In URL mode, try to obtain the high-res direct link first - the storyboard run's
 *      `-J` pass usually recorded it, so this is often a memory hit; only when that fails
 *      do we actually re-resolve (2.4 s).
 */

import { boardOptions } from '../storyboard/board.js';
import { lookupCell } from '../storyboard/cells.js';
import { resolveInput } from '../storyboard/fetch.js';
import { isHttpUrl } from '../storyboard/url.js';
import { frameSourceFromDirect, resolveDirectUrl } from '../storyboard/direct-url.js';
import { formatForDetail } from '../storyboard/format.js';
import { validateZoomArgs } from '../storyboard/tool-spec.js';
import { attachSheetImages, runWithHost } from './shared.js';

export async function execute(ctx, args) {
  const problems = validateZoomArgs(args);
  if (problems.length > 0) throw new Error(`invalid arguments: ${problems.join('; ')}`);

  // cellId -> the cell's absolute time range (the table recorded by the last storyboard run).
  let from = args.from;
  let to = args.to;
  if (args.cellId !== undefined && args.cellId !== null) {
    const hit = await lookupCell(args.input, args.cellId);
    if (!hit) {
      throw new Error(`no cell map recorded for this input (cellId ${args.cellId}). ` +
        'Run video_storyboard on it first, or pass from/to.');
    }
    from = hit.from;
    to = hit.to;
  }
  // zoom's arguments are defined in exactly one place (src/board.js). Resolve the direct
  // link with its fetchOptions first, so "scan resolution / zoom resolution" cannot end up
  // as two different values across resolution and frame extraction.
  const opts = boardOptions({ ...args, from, to }, { kind: 'zoom' });
  const fetchOptions = opts.fetchOptions;
  let frameSource = null;
  if (isHttpUrl(args.input)) {
    try {
      const resolved = await resolveInput(args.input, fetchOptions);
      // The two sources use different field names (fetch.js yields uri, resolveDirectUrl
      // yields url) while the pipeline only accepts uri. Normalize once here; otherwise a
      // successfully re-resolved direct link gets silently dropped and high-res zoom falls
      // back to low quality.
      frameSource = frameSourceFromDirect(
        resolved.frameSource
        ?? await resolveDirectUrl(args.input, { ...fetchOptions, height: fetchOptions.zoomHeight }),
      );
    } catch {
      /* without a direct link, fall back to local low-res: softer image, but the call
         must not fail as a whole */
    }
  }
  // Must go through shared.js's runWithHost(): calling runStoryboard() directly here skips
  // the host speechToText, so the same file could "transcribe fine for the sheet yet hit
  // no-key when zooming" (observed 2026-11-02).
  const result = await runWithHost(ctx, { ...opts, frameSource });
  return {
    images: await attachSheetImages(ctx, result),
    text: formatForDetail(result, { detail: args.detail ?? 'med' }),
  };
}
