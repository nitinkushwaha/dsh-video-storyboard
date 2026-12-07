/**
 * tools/storyboard.js - execute for `video_storyboard`.
 *
 * args -> runStoryboard options all live in board.js's `boardOptions(args, {kind:'board'})`;
 * this wrapper only adds a "sheet pagination" cellRange.
 */

import { boardOptions } from '../storyboard/board.js';
import { validateToolArgs } from '../storyboard/tool-spec.js';
import { runAndAttach } from './shared.js';

export function execute(ctx, args) {
  return runAndAttach(
    ctx,
    boardOptions(args, { kind: 'board' }),
    validateToolArgs(args),
    args.cellRange ?? null,
  );
}
