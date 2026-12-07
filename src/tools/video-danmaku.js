/**
 * tools/video-danmaku.js - execute for `video_danmaku`.
 *
 * Fetch danmaku (`danmaku.js::fetchDanmaku`) -> merge and classify (pure functions) -> print
 * the report. No images are produced, so attachments is never touched.
 */

import { fetchDanmaku, formatDanmaku, summarizeDanmaku } from '../storyboard/danmaku.js';
import { validateDanmakuArgs } from '../storyboard/tool-spec.js';

export async function execute(ctx, args) {
  const problems = validateDanmakuArgs(args);
  if (problems.length > 0) throw new Error(`invalid arguments: ${problems.join('; ')}`);

  const log = (m) => { try { ctx?.logger?.info?.(`[video_danmaku] ${m}`); } catch { /* ignore */ } };
  const got = await fetchDanmaku({ input: args.input, page: args.page ?? 1 });
  if (got.rows.length === 0) {
    // An empty danmaku pool is a **legitimate** state (fresh upload / danmaku disabled),
    // not a fault - do not let it look like a bug
    return {
      text: `${got.bvid} part ${got.part.page} (cid ${got.part.cid}) has no danmaku`
        + ` (the API returned 0 rows). This may be a fresh upload, or the uploader disabled`
        + ` the danmaku pool - not a tool error.`,
    };
  }

  const report = summarizeDanmaku(got.rows, {
    topShort: args.topShort ?? 20,
    minChars: args.minChars ?? 10,
    maxLong: args.maxLong ?? 60,
    filterAds: args.filterAds ?? true,
  });
  log(`${got.bvid} p${got.part.page}: ${got.rows.length} rows -> ${report.groupCount} groups,`
    + ` coverage ${(report.coverage * 100).toFixed(0)}%`);
  return { text: formatDanmaku(report, { stats: got.stats }) };
}
