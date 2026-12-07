/**
 * Tier mapping exposed in the settings page (storyboard side): `storyboard.strategy` + `storyboard.tierMap`.
 *
 * Three invariants to hold:
 *   (1) identity entries (`3: 3`) are **not written to the file** — writing them is useless
 *       and only leaves the user unable to tell what they changed next time they open it;
 *   (2) empty values (`''` / `{}`) **really delete the entry**, not leave an empty shell;
 *   (3) out-of-range tiers must **error out**, not be silently swallowed — "the user thought
 *       it was set but nothing happened" is the hardest kind of bug to trace.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'dsh-vs-tiermap-'));
process.env.DSH_HOME = home;
mkdirSync(home, { recursive: true });

const { readVideoSettings, writeVideoSettings, videoConfigPath } =
  await import('../src/settings/config.js');

const path = videoConfigPath({ DSH_HOME: home });
const seed = (obj) => writeFileSync(path, JSON.stringify(obj, null, 2), 'utf8');
const onDisk = () => JSON.parse(readFileSync(path, 'utf8'));

test('read: with nothing configured, strategy is null and tierMap an empty object', () => {
  seed({});
  const v = readVideoSettings({ DSH_HOME: home });
  assert.equal(v.strategy, null);
  assert.deepEqual(v.tierMap, {});
});

test('read: identity entries are filtered out (present in the file but treated as absent)', () => {
  seed({ storyboard: { strategy: 'native', tierMap: { 1: 3, 2: 2, 5: 4 } } });
  const v = readVideoSettings({ DSH_HOME: home });
  assert.equal(v.strategy, 'native');
  assert.deepEqual(v.tierMap, { 1: 3, 5: 4 }, '2→2 is an identity mapping and must not appear in the read-back table');
});

test('write: only non-identity entries are written; other keys stay untouched', () => {
  seed({ storyboard: { auto: true, cutFloor: 60 } });
  writeVideoSettings({ strategy: 'native', tierMap: { 1: 3, 3: 3, 5: 4 } }, { DSH_HOME: home });
  const raw = onDisk();
  assert.equal(raw.storyboard.strategy, 'native');
  assert.deepEqual(raw.storyboard.tierMap, { 1: 3, 5: 4 }, '3→3 must not be written');
  assert.equal(raw.storyboard.auto, true, 'other keys must not be wiped');
  assert.equal(raw.storyboard.cutFloor, 60, 'other keys must not be wiped');
});

test('write: an empty tierMap means "delete the entry", not "leave a {}"', () => {
  seed({ storyboard: { tierMap: { 1: 3 }, strategy: 'native' } });
  writeVideoSettings({ tierMap: {} }, { DSH_HOME: home });
  const raw = onDisk();
  assert.equal('tierMap' in raw.storyboard, false, 'a leftover empty object forces the next read to re-judge');
  assert.equal(raw.storyboard.strategy, 'native', 'only tierMap is cleared; strategy must stay');
});

test('write: an empty strategy is also a delete, falling back to the kernel default', () => {
  seed({ storyboard: { strategy: 'skim', cutFloor: 60 } });
  writeVideoSettings({ strategy: '' }, { DSH_HOME: home });
  const raw = onDisk();
  assert.equal('strategy' in raw.storyboard, false);
  assert.equal(raw.storyboard.cutFloor, 60);
});

test('write: out-of-range tiers must error (never silently swallowed)', () => {
  seed({});
  assert.throws(() => writeVideoSettings({ tierMap: { 9: 3 } }, { DSH_HOME: home }), /between 1 and 8/);
  assert.throws(() => writeVideoSettings({ tierMap: { 1: 0 } }, { DSH_HOME: home }), /between 1 and 8/);
});

test('round trip: write then read back yields exactly the table the user set', () => {
  seed({});
  writeVideoSettings({ strategy: 'native', tierMap: { 1: 2, 5: 4, 6: 4, 7: 4, 8: 4 } }, { DSH_HOME: home });
  const v = readVideoSettings({ DSH_HOME: home });
  assert.equal(v.strategy, 'native');
  assert.deepEqual(v.tierMap, { 1: 2, 5: 4, 6: 4, 7: 4, 8: 4 });
});

// ---- parameter precedence: explicit > config > kernel default ------------------------------

const { boardOptions } = await import('../src/storyboard/board.js');

test('boardOptions: strategy / tierMap from config take effect', () => {
  seed({ storyboard: { strategy: 'skim', tierMap: { 5: 4 } } });
  const o = boardOptions({ input: 'x.mp4' }, { kind: 'board' });
  assert.equal(o.strategy, 'skim');
  assert.deepEqual(o.tierMap, { 5: 4 });
});

test('boardOptions: values passed explicitly on a call win (the settings page must not override a per-call choice)', () => {
  seed({ storyboard: { strategy: 'skim', tierMap: { 5: 4 } } });
  const o = boardOptions({ input: 'x.mp4', strategy: 'full', tierMap: { 1: 3 } }, { kind: 'board' });
  assert.equal(o.strategy, 'full');
  assert.deepEqual(o.tierMap, { 1: 3 });
});

test('boardOptions: nothing configured and nothing passed → kernel default, no tierMap forced in', () => {
  seed({});
  const o = boardOptions({ input: 'x.mp4' }, { kind: 'board' });
  // auto tier selection is on by default, so "nothing specified" lands on 'auto'; only with
  // auto off does it fall to compact
  assert.equal(o.strategy, 'auto', 'the default is auto tier selection (autoStrategyEnabled() defaults to true)');
  assert.equal('tierMap' in o, false, 'with no mapping, do not stuff an empty object in');
});

test('boardOptions: only with auto tier selection off does it fall back to compact', () => {
  seed({ storyboard: { auto: false } });
  const o = boardOptions({ input: 'x.mp4' }, { kind: 'board' });
  assert.equal(o.strategy, 'compact', 'with storyboard.auto=false the default is compact');
});

// ---- "fixed size per frame" = all eight entries pointing at the same tier ------------------
//
// Guard an **equivalence**: to keep cut density from influencing frame sizes, the correct
// move is mapping all eight entries to one tier. A dedicated "lock" switch once existed for
// this and was removed — it was byte-for-byte identical to mapping everything to one tier,
// and the extra concept only made people think there was something else to it.

const { applyStrategy, applyTierMap } = await import('../src/storyboard/tiers.js');

const allSame = (n) => Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((i) => [i, n]));

test('all eight entries on one tier = uniform frame size; cut density is absorbed by the whole table', () => {
  const apply = (tiers, n) => {
    const mapped = applyStrategy(tiers, 'native');
    return mapped.map((t) => allSame(n)[Math.round(Number(t))] ?? t);
  };
  assert.deepEqual(apply([1, 3, 6, 8], 4), [4, 4, 4, 4]);
  assert.deepEqual(apply([1, 5], 2), [2, 2]);
});

test('the full mapping leaves tier 0 alone (free-size filler frames)', () => {
  assert.deepEqual(applyTierMap([0, 5], allSame(3)), [0, 3]);
});

test('counterexample: compact is "each tier +1", so results still vary with density', () => {
  const base = [1, 5, 8];
  assert.deepEqual(applyStrategy(base, 'compact'), [2, 6, 8]);
  assert.notDeepEqual(applyStrategy(base, 'compact'), [2, 2, 2], 'this is what "not locked" looks like');
});
