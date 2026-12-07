/**
 * tools/help.js - execute for `video_help`.
 *
 * Its entire value is "**no video touched, no images produced, zero tokens**": when the
 * model is guessing what a parameter means, the cheapest confirmation is to read one page.
 * The body lives in `../storyboard/help.js` (the same text is printed for dry runs).
 */

import { videoHelp } from '../storyboard/help.js';

export async function execute(ctx, args) {
  return { text: videoHelp(args?.topic) };
}
