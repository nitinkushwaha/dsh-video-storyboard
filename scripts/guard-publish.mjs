#!/usr/bin/env node
/**
 * guard-publish.mjs — a gate in front of `npm publish`.
 *
 * Why it exists: `npm pack/publish` packs **the working tree on disk**, entirely unrelated
 * to git commits. 0.5.11 shipped under exactly that misconception — uncommitted changes
 * left in the working tree went out with the package. Now it is the other way around:
 * **refuse to publish while the working tree is dirty**. To ship, first commit (or stash)
 * to a clean state, so "what got published" and "what is in the repo" are always the same.
 *
 * Run directly: `node scripts/guard-publish.mjs` (status check only, does not publish).
 */
import { execFileSync } from 'node:child_process';

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

let dirty;
try {
  dirty = git(['status', '--porcelain']);
} catch (e) {
  console.error(`guard-publish: cannot read git status (${e.message.split('\n')[0]}) — skipping the check`);
  process.exit(0);
}

if (dirty) {
  const lines = dirty.split('\n');
  const show = lines.slice(0, 12).map((l) => `  ${l}`).join('\n');
  console.error([
    '',
    '✗ publish rejected: the working tree has uncommitted changes.',
    '',
    '  npm publish packs **files on disk**, not git commits — these changes would ship as-is.',
    `  Currently ${lines.length} path(s):`,
    show,
    lines.length > 12 ? `  …(${lines.length - 12} more)` : '',
    '',
    '  To publish: git add / git commit (or git stash) to a clean state first, then rerun.',
    '',
  ].filter(Boolean).join('\n'));
  process.exit(1);
}

console.log('guard-publish: working tree clean, safe to publish.');
