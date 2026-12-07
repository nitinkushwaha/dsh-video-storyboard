/**
 * tools/shared.js - host glue shared by the storyboard-style tools (storyboard / zoom).
 *
 * This layer only turns library results into return values the host understands: attaching
 * images and rendering sheets. **Do not read args here** - each tool's schema stands alone;
 * a shared read would leave `test/schema-audit.test.mjs` unable to tell which tool owns
 * a parameter.
 */

import { runStoryboard } from '../storyboard/pipeline.js';
import { formatForDetail, formatPlanPreview } from '../storyboard/format.js';
import { hostSpeechToText } from '../storyboard/host-asr.js';
import { notifyDelivery } from '../storyboard/offload.js';

/**
 * Fetch an **optional** service from the cordis context (returns null when absent, never throws).
 *
 * ## Why `ctx?.attachments?.saveImage` is not enough
 *
 * cordis's `ctx` is a Proxy: when the service **was not declared in `inject`**, its `get`
 * trap **throws outright** with `cannot get property "attachments" without inject`.
 * `?.` only guards against `null` / `undefined`, **not exceptions** - so
 * `ctx?.attachments?.saveImage` looks like a runtime probe yet still blows up in a real host.
 *
 * This is a 0.5.9 regression: `attachments` was dropped from `inject` to fix "plugin install
 * hangs", while the access point merely gained a `?.`, so using it after installing produced
 * `cannot get property "attachments" without inject` (user report, 2026-11-01).
 *
 * `ctx.get(name)` is cordis's sanctioned way to read an optional dependency: it returns
 * `undefined` when the service is not registered. Old hosts without `get()` fall back to
 * plain property access, with the **whole chain wrapped in try**.
 */
export function serviceOf(ctx, name) {
  if (!ctx) return null;
  try {
    if (typeof ctx.get === 'function') {
      const viaGet = ctx.get(name);
      if (viaGet) return viaGet;
    }
  } catch { /* no get(), or the service is not registered: fall through */ }
  try {
    return ctx[name] ?? null;
  } catch {
    return null;      // swallows the Proxy's "without inject" throw
  }
}

/**
 * Submit several PNGs as attachments. **Every image-producing tool routes through here**
 * (storyboard / zoom / video_index).
 *
 * @param {object} ctx
 * @param {{data:Buffer, name:string, mediaType?:string}[]} items
 * @returns {Promise<object[]>} the attachment references returned by the host
 */
export async function attachPngImages(ctx, items) {
  // **Runtime probe, not an inject declaration** (see the inject note in src/index.js):
  // when the host has not registered attachments, the plugin must still load and tools
  // must still run - only image output is unavailable.
  const attachments = serviceOf(ctx, 'attachments');
  const saveImage = attachments?.saveImage;
  if (typeof saveImage !== 'function') {
    throw new Error('this DSH build has no `attachments` service, so the image '
      + 'cannot be shown. Upgrade DSH, or use `video_probe` / `video_locate` (text only).');
  }
  const images = [];
  for (const item of items) {
    // **Must call `.call(attachments, ...)`**: the newer host's saveImage reads
    // `this.compression` internally; calling the method bare off the service leaves `this`
    // undefined and fails with
    // `Cannot read properties of undefined (reading 'compression')` (seen on 0.2.1-rc.5).
    images.push(await saveImage.call(attachments, {
      data: item.data,
      mediaType: item.mediaType ?? 'image/png',
      name: item.name,
    }));
  }
  // Images are now in history; check whether earlier ones can be elided
  // (**never at the cost of this turn's delivery**).
  notifyDelivery();
  return images;
}

/**
 * Submit each storyboard sheet as an attachment. Both entry points used to duplicate this
 * loop; it now lives in one place so mediaType / naming only need changing once.
 *
 * Delivery then calls `notifyDelivery()`: once the images enter session history they ride
 * along with every turn's request, and `src/storyboard/offload.js` elides older ones per
 * `imageKeep` / `imageKeepMB` (async, non-blocking, failures only logged).
 */
export async function attachSheetImages(ctx, result) {
  return attachPngImages(ctx, result.sheets.map((sheet) => ({
    data: sheet.png,
    mediaType: 'image/png',
    name: `storyboard-${sheet.sheet}.png`,
  })));
}

/**
 * Run the pipeline once, **with the host's speechToText when available** (otherwise fall
 * straight back to asr.json / HTTP).
 *
 * Both tools must go through here instead of calling `runStoryboard()` themselves:
 * `video_zoom` once called it directly, so the same file could "transcribe fine for the
 * sheet yet hit no-key when zooming" (reported 2026-11-02). Wire any new entry point
 * through this function first.
 */
export async function runWithHost(ctx, options) {
  const hostAsr = hostSpeechToText(ctx);
  return runStoryboard(hostAsr ? { ...options, hostAsr } : options);
}

/**
 * Run the pipeline once, attach every image, and return the canonical { images, text }.
 *
 * Budget: a single tool result has a size cap; beyond it the host folds the overflow to
 * disk (and the model often never reads it back). 24k characters ~ a full listing for one
 * 16-cell storyboard sheet with headroom; past that we truncate at cell boundaries and say
 * how to read the rest.
 */
export async function runAndAttach(ctx, options, problems, cellRange) {
  if (problems.length > 0) throw new Error(`invalid arguments: ${problems.join('; ')}`);
  // Prefer the host's local speechToText when present; otherwise leave options untouched
  // and continue with asr.json / HTTP.
  const result = await runWithHost(ctx, options);
  // Dry run: nothing to attach, and **do not touch the attachments service**
  // (a dry run must not require the host to have image support).
  if (result.planOnly) {
    return { images: [], text: formatPlanPreview(result) };
  }
  return {
    images: await attachSheetImages(ctx, result),
    text: formatForDetail(result, { detail: options.detail, cellRange }),
  };
}
