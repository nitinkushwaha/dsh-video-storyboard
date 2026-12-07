/**
 * cli-args.test.mjs — the argument parser must hand over "unknown switches".
 *
 * Background: 0.6 removed `--cells` / `--sheets` / `--need`, but tutorials and user scripts
 * still carry the old spellings. The parser accepts them all and nobody reads them, so
 * `--cells 9` silently becomes "the flag did nothing" and users just wonder why the cell
 * count is out of control. This test pins `$unknown` so the CLI can call it out on the spot.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { args } from '../bin/_args.mjs';

const DEFAULTS = { frames: 0, strategy: null, 'dry-run': false };

test('args: known keys live on defaults, never enter $unknown', () => {
  const o = args(['a.mp4', '--frames', '16', '--dry-run'], DEFAULTS);
  assert.deepEqual(o._, ['a.mp4']);
  assert.equal(o.frames, '16');
  assert.equal(o['dry-run'], true);
  assert.deepEqual(o.$unknown, []);
});

test('args: --cells, removed in 0.6, must be recorded', () => {
  const o = args(['a.mp4', '--cells', '9'], DEFAULTS);
  assert.deepEqual(o.$unknown, ['cells']);
  // accepted, but no downstream should treat it as real: the value is there, nobody reads it
  assert.equal(o.cells, '9');
});

test('args: all unknown switches are listed; bare positionals do not affect the check', () => {
  const o = args(['--cells', '9', 'a.mp4', '--need', '5', '--frames', '16'], DEFAULTS);
  assert.deepEqual(o.$unknown, ['cells', 'need']);
  assert.deepEqual(o._, ['a.mp4']);
});

test('args: the = syntax is unsupported (treated as a value); it must at least not crash', () => {
  const o = args(['--frames=16'], DEFAULTS);
  assert.deepEqual(o.$unknown, ['frames=16']);
});
