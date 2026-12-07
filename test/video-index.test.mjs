/**
 * video-index.test.mjs - `video_index` (#95).
 *
 * This one most easily "looks fine while silently misaligning": the seconds table is aligned
 * by **cell number**, so any wrong shape-check semantics (equality vs range) or dedup of the
 * repeated zeros shifts the whole table. Everything here tests "will it silently go wrong",
 * not "does it run".
 *
 * The shape semantics come from a real sample: BV1ris26hEa2 has 2 sheets x 10x10 = 200 cells
 * but only 185 timestamps - the last sheet's tail is empty. An `=== sheets*cells` check would
 * flag this real sample every single day.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  checkShape, fetchSpriteIndex, formatIndex, gapStats, parseBvid, trimIndexToGrid,
} from '../src/storyboard/sprite-index.js';

// ---------------------------------------------------------------- entry parsing

test('parseBvid: accepts bare BV ids and links; non-bilibili is rejected explicitly (pointing to video_storyboard)', () => {
  assert.deepEqual(parseBvid('BV1ris26hEa2'), { bvid: 'BV1ris26hEa2', page: null });
  assert.deepEqual(
    parseBvid('https://www.bilibili.com/video/BV1ris26hEa2/?spm_id_from=333'),
    { bvid: 'BV1ris26hEa2', page: null },
  );
  // the ?p= in a link is "which part" and must be carried through (otherwise multi-part
  // videos would always return part 1)
  assert.deepEqual(
    parseBvid('https://www.bilibili.com/video/BV1ris26hEa2?p=3'),
    { bvid: 'BV1ris26hEa2', page: 3 },
  );
  assert.throws(() => parseBvid('https://www.youtube.com/watch?v=abc'), /bilibili/i);
  assert.throws(() => parseBvid('/local/movie.mp4'), /bilibili/i);
  assert.throws(() => parseBvid(''), /bilibili/i);
});

// ---------------------------------------------------------------- shape (the easiest to get wrong)

test('checkShape: a partially filled last sheet is normal (185/200 must pass)', () => {
  const ok = checkShape({ index: new Array(185).fill(0), imgXLen: 10, imgYLen: 10, sheets: 2 });
  assert.equal(ok.ok, true, 'an equality check would false-positive here - the real sample is 185');
  assert.equal(ok.expected, 200);
  assert.equal(ok.actual, 185);
  assert.equal(ok.covered, 185);
});

test('checkShape: empty / over-grid / one sheet short are all caught, each naming its cause', () => {
  const empty = checkShape({ index: [], imgXLen: 10, imgYLen: 10, sheets: 2 });
  assert.equal(empty.ok, false);
  assert.match(empty.reason, /empty/);

  const tooMany = checkShape({ index: new Array(201).fill(0), imgXLen: 10, imgYLen: 10, sheets: 2 });
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.reason, /longer than the sheet grid/);

  // 100 entries = just the first sheet: `image` claims two while `index` lags behind, so
  // reading the second sheet would be misaligned end to end
  const short = checkShape({ index: new Array(100).fill(0), imgXLen: 10, imgYLen: 10, sheets: 2 });
  assert.equal(short.ok, false);
  assert.match(short.reason, /fewer sheets/);

  const noGeom = checkShape({ index: [1, 2], imgXLen: undefined, imgYLen: 10, sheets: 2 });
  assert.equal(noGeom.ok, false);
  assert.match(noGeom.reason, /geometry/);
});

// ---------------------------------------------------------------- one extra timestamp at the tail (#101)

/**
 * #101 measured: `BV1kS8H6VERt` is 10x10x1 = 100 cells, yet the API returned 101 timestamps;
 * the extra one sits at the **tail** (944 s has no matching frame). The two leading zeros are
 * real cells (mean pixel difference between cells 0/1 is 71.29). Trimming the tail makes this
 * video usable; trimming the head would shift the whole map by one cell - so only the tail
 * may be cut.
 */
test('trimIndexToGrid: trims the tail only, never the head, and tolerates only sporadic extras', () => {
  const body = Array.from({ length: 101 }, (_, i) => i);
  const t = trimIndexToGrid(body, 100);
  assert.equal(t.trimmed, 1);
  assert.equal(t.index.length, 100);
  assert.deepEqual(t.index.slice(0, 3), [0, 1, 2], 'the head must stay untouched');
  assert.equal(t.index.at(-1), 99, 'what gets cut is the **last** one (the 101st timestamp)');

  // not extra, exact, or missing geometry: always returned as-is
  assert.equal(trimIndexToGrid(new Array(185).fill(0), 200).trimmed, 0);
  assert.equal(trimIndexToGrid(new Array(100).fill(0), 100).trimmed, 0);
  assert.equal(trimIndexToGrid([1, 2], 0).trimmed, 0);

  // far too many => not a quirk but changed API semantics; do not guess (let checkShape fail)
  const many = trimIndexToGrid(new Array(140).fill(0), 100);
  assert.equal(many.trimmed, 0, 'still trimming when 40 extra means silently shortening the map');
  assert.equal(many.index.length, 140);
});

test('fetchSpriteIndex: index one longer than the grid trims from the tail (the #101 BV1kS8H6VERt shape)', async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/pagelist')) return jsonRes({ code: 0, data: [{ cid: 41074626031, page: 1, part: '', duration: 900 }] });
    if (u.includes('/videoshot')) return jsonRes(shot({ sheets: 1, cols: 10, rows: 10, count: 101 }));
    return binRes(Buffer.from([1]));
  };
  const idx = await fetchSpriteIndex({ input: 'BV1kS8H6VERt', page: 1, fetchImpl });
  const p = idx.parts[0];
  assert.equal(p.index.length, 100);
  assert.equal(p.shape.ok, true);
  assert.equal(p.shape.actual, 100);
  // the producer string (sprite-index.js): "trimmed N extras per #101"
  assert.match(p.warnings.join('\n'), /trimmed/, 'must say how many extras were trimmed - never silently');
  // the table tail is cell #100 (index 99 -> 6*99 = 594 s), not the extra 600 s one
  assert.equal(p.index.at(-1), 594);
  // producer string meaning "cells exactly fill the grid"
  assert.match(formatIndex(idx), /grid exactly filled/, 'when full it must not claim "cells from 101 onward are empty"');
});

// ---------------------------------------------------------------- sampling gaps
test('gapStats: the median is the "typical gap"; worst must carry its position (averages get fooled by dense runs)', () => {
  // first stretch one frame per 6 s, later one per 30 s: average ~12, typical = 6, worst = 30
  const index = [0, 6, 12, 18, 48, 78];
  const g = gapStats(index);
  assert.equal(g.median, 6);
  assert.equal(g.worst, 30);
  assert.equal(g.worstAt, 18, 'must report "from which second it gets sparse" (where the largest gap starts), not just a number');
  assert.ok(g.avg > 6 && g.avg < 30);

  // reversed / glitchy inputs producing negative deltas must not yield a negative worst gap
  const weird = gapStats([0, 10, 5, 15]);
  assert.ok(weird.worst >= 10);
  assert.equal(gapStats([1]).worst, null);
  assert.equal(gapStats([]).avg, null);
});

// ---------------------------------------------------------------- full path (fake API)

const UA_JSON = { ok: true, status: 200 };
const jsonRes = (obj) => ({ ...UA_JSON, json: async () => obj, arrayBuffer: async () => new ArrayBuffer(0) });
const binRes = (bytes) => ({
  ok: true,
  status: 200,
  json: async () => ({}),
  arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
});

function shot({ sheets = 2, cols = 10, rows = 10, count = 185, cell = 480 } = {}) {
  return {
    code: 0,
    data: {
      image: Array.from({ length: sheets }, (_, i) => `//bimp.hdslb.com/x-${i + 1}.jpg`),
      index: Array.from({ length: count }, (_, i) => i * 6),
      img_x_len: cols,
      img_y_len: rows,
      img_x_size: cell,
      img_y_size: Math.round(cell * 9 / 16),
    },
  };
}

test('fetchSpriteIndex: full path in a sandbox (parts -> index -> download sheets); sparse gaps must warn', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/pagelist')) {
      return jsonRes({ code: 0, data: [
        { cid: 111, page: 1, part: '\u7b2c\u4e00\u96c6', duration: 600 },
        { cid: 222, page: 2, part: '\u7b2c\u4e8c\u96c6', duration: 300 },
      ] });
    }
    if (u.includes('/videoshot')) return jsonRes(shot());
    if (u.includes('bimp.hdslb.com')) return binRes(Buffer.from([0xFF, 0xD8, 0xFF]));
    throw new Error(`unexpected url ${u}`);
  };

  const idx = await fetchSpriteIndex({ input: 'BV1ris26hEa2', fetchImpl, maxGapSec: 10 });
  assert.equal(idx.bvid, 'BV1ris26hEa2');
  assert.equal(idx.totalParts, 2);
  assert.equal(idx.parts.length, 1, 'multi-part defaults to part 1 only; never silently do all parts');
  assert.equal(idx.parts[0].part.cid, 111);
  assert.equal(idx.parts[0].sheets.length, 2);
  assert.ok(Buffer.isBuffer(idx.parts[0].sheets[0].data));
  // image direct links need the protocol prefixed (the API returns //bimp...)
  assert.match(calls.find((u) => u.includes('bimp')), /^https:\/\//);
  // one frame per 6 s < threshold 10 -> no sparse-gap warning (producer string "too sparse")
  assert.deepEqual(idx.parts[0].warnings.filter((w) => w.includes('too sparse')), []);

  // the text table must be "countable": all seconds printed, repeated zeros kept, and the
  // "good for locating only, not for reading" caveat stated (producer strings, now English)
  const text = formatIndex(idx);
  assert.match(text, /the k-th number = cell k/);
  assert.match(text, /do not deduplicate the repeated 0/);
  assert.match(text, /locating only, not for reading/);
  assert.match(text, /0,6,12/);
});

test('fetchSpriteIndex: sparse gaps (legacy uploads at 13.7 s per frame) must self-report with the actual gap', async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/pagelist')) return jsonRes({ code: 0, data: [{ cid: 9, page: 1, part: 'p', duration: 2000 }] });
    if (u.includes('/videoshot')) return jsonRes(shot({ count: 150, cell: 160 }));
    return binRes(Buffer.from([1]));
  };
  const idx = await fetchSpriteIndex({ input: 'BV1ris26hEa2', page: 1, fetchImpl, maxGapSec: 10 });
  const warns = idx.parts[0].warnings.join('\n');
  // one frame per 6 s is under the threshold, but a 160x90 grid gets its own warning
  assert.match(warns, /160x90/);
  // producer string meaning "do not read text off this one"
  assert.match(warns, /don't read text off/);
});

test('fetchSpriteIndex: an empty index retries, then fails with shape and expected cell count attached', async () => {
  let shots = 0;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/pagelist')) return jsonRes({ code: 0, data: [{ cid: 7, page: 1, part: '', duration: 100 }] });
    if (u.includes('/videoshot')) {
      shots += 1;
      return jsonRes({ ...shot(), data: { ...shot().data, index: [] } });
    }
    return binRes(Buffer.from([1]));
  };
  await assert.rejects(
    () => fetchSpriteIndex({ input: 'BV1ris26hEa2', fetchImpl }),
    (err) => {
      // what #95 explicitly asked for: with only "index empty" there is nothing to judge by,
      // so the error must carry the shape (producer strings "expected 200 cells" / "actual 0")
      assert.match(err.message, /expected 200 cells/);
      assert.match(err.message, /got 0/);
      assert.match(err.message, /cid=7/);
      assert.match(err.message, /video_storyboard/, 'must point to the fallback: even with a dead index, storyboard still works');
      return true;
    },
  );
  assert.equal(shots, 3, 'first attempt + 2 retries');
});

test('fetchSpriteIndex: success on the second try (intermittent empty arrays) must still deliver, not fail', async () => {
  let shots = 0;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/pagelist')) return jsonRes({ code: 0, data: [{ cid: 8, page: 1, part: '', duration: 100 }] });
    if (u.includes('/videoshot')) {
      shots += 1;
      return jsonRes(shots === 1 ? { ...shot(), data: { ...shot().data, index: [] } } : shot());
    }
    return binRes(Buffer.from([1]));
  };
  const idx = await fetchSpriteIndex({ input: 'BV1ris26hEa2', fetchImpl });
  assert.equal(shots, 2);
  assert.equal(idx.parts[0].index.length, 185);
});

test('fetchSpriteIndex: an out-of-range page states how many parts exist and the valid range', async () => {
  const fetchImpl = async (url) => jsonRes({
    code: 0,
    data: [{ cid: 1, page: 1, part: '', duration: 10 }, { cid: 2, page: 2, part: '', duration: 10 }],
  });
  await assert.rejects(
    () => fetchSpriteIndex({ input: 'BV1ris26hEa2', page: 9, fetchImpl }),
    /page 9 does not exist \(use 1-2, or "all"\)/,
  );
});