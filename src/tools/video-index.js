/**
 * tools/video-index.js - execute for `video_index`.
 *
 * Three steps only: validate args -> fetch the index (`sprite-index.js`) -> attach the sprite
 * sheets + print the mapping table. **No decoding, no ffmpeg, no cache** - this path's whole
 * value is that it never needs any of them.
 */

import { fetchSpriteIndex, formatIndex } from '../storyboard/sprite-index.js';
import { validateIndexArgs } from '../storyboard/tool-spec.js';
import { attachPngImages } from './shared.js';

export async function execute(ctx, args) {
  const problems = validateIndexArgs(args);
  if (problems.length > 0) throw new Error(`invalid arguments: ${problems.join('; ')}`);

  const log = (m) => { try { ctx?.logger?.info?.(`[video_index] ${m}`); } catch { /* ignore */ } };
  const idx = await fetchSpriteIndex({
    input: args.input,
    // `allParts` vs `page`: two spellings; allParts wins (an explicit "everything" beats
    // the default)
    page: args.allParts ? 'all' : (args.page ?? 1),
    maxGapSec: args.maxGapSec ?? 10,
    log,
  });

  /**
   * Attach every sprite sheet as-is. **No re-encoding** (the shape settled in #95): the
   * originals are already JPEG, and re-encoding would only lose detail plus burn one more
   * CPU pass.
   */
  const items = [];
  for (const part of idx.parts) {
    part.sheets.forEach((sheet, i) => {
      items.push({
        data: sheet.data,
        mediaType: 'image/jpeg',
        name: `index-${idx.bvid}-p${part.part.page}-${i + 1}.jpg`,
      });
    });
  }
  const images = await attachPngImages(ctx, items);

  return { images, text: formatIndex(idx) };
}
