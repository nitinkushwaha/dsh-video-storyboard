import test from 'node:test';
import assert from 'node:assert/strict';

import { isLoopback,
  alignCells, asrBackendId, CELL_BREAK_GAP, chunkWindows, mergeSegments, shortStamp, transcribeLong,
} from '../src/storyboard/asr.js';

/* ---------------------------------------------------------------- honesty of empty results */

test('transcribeLong: returns null when no key is configured (not an empty shell object)', async () => {
  const long = await transcribeLong({
    input: 'nope.mp4', start: 0, end: 300, apiKey: null, baseUrl: 'https://api.example.com/v1',
  });
  assert.equal(long, null, 'multiple windows and no key anywhere → the whole span must be null');
});

test('transcribeLong: must not throw on a degenerate window (ASR only runs when end > start)', async () => {
  await assert.rejects(
    () => transcribeLong({ input: 'nope.mp4', start: 10, end: 10, apiKey: null }),
    /end must be greater than start/,
  );
});

/* ---------------------------------------------------------------- chunking and merging */

test('chunkWindows: cut points land in silence midpoints and never span too long', () => {
  const windows = chunkWindows({ start: 0, end: 120, silences: [{ from: 41, to: 45 }], maxChunk: 45 });
  assert.ok(windows.length >= 3);
  for (const w of windows) assert.ok(w.to - w.from <= 46, `window too long: ${w.from}-${w.to}`);
  // one cut should land inside the silence interval near 41–45
  const near = windows.some((w) => w.to > 41 && w.to < 45);
  assert.ok(near, `the cut should snap near the silence midpoint, got ${windows.map((w) => w.to).join(',')}`);
});

test('mergeSegments: a line duplicated across chunks is kept once', () => {
  // the same transcript line at the end of one chunk and the start of the next
  // (duplication caused by chunk boundaries)
  const merged = mergeSegments([
    { from: 0, to: 5, text: '同一句话' },
    { from: 4.8, to: 9, text: '同一句话' },
    { from: 20, to: 25, text: '另一句' },
  ]);
  assert.equal(merged.length, 2, 'duplicates must merge into one segment');
  assert.equal(merged[0].to, 9, 'the later end time is kept');
  assert.equal(merged[1].text, '另一句');
});

test('mergeSegments: different lines never merge even when times overlap', () => {
  const merged = mergeSegments([
    { from: 0, to: 5, text: '甲' },
    { from: 4, to: 9, text: '乙' },
  ]);
  assert.equal(merged.length, 2);
});

/* ---------------------------------------------------------------- attaching lines to cells (timestamps no longer lost by join) */

const seg = (from, to, text) => ({ from, to, text });

test('shortStamp: m:ss.s, minutes do not carry into hours', () => {
  assert.equal(shortStamp(0), '0:00.0');
  assert.equal(shortStamp(9.4), '0:09.4');
  assert.equal(shortStamp(609.42), '10:09.4');
  assert.equal(shortStamp(3725.5), '62:05.5');
});

test('alignCells: two consecutive lines inside a cell stay fluent, no timestamp inserted', () => {
  const [cell] = alignCells(
    [{ from: 0, to: 10 }],
    [seg(0, 3, '前半句'), seg(3.2, 6, '后半句')],
  );
  assert.equal(cell.text, '前半句 后半句');
  assert.equal(cell.broken, false);
  assert.equal(cell.segments, 2);
});

test('alignCells: inserts an inline timestamp at a clear break point (the root of the 30s misalignment)', () => {
  // recreates the real case: in cell 09:38.9–10:20.5, 10:09.4 is where the next topic truly starts
  const [cell] = alignCells(
    [{ from: 578.9, to: 620.5 }],
    [seg(578.9, 600.0, '…这类海洋巨怪视频。'), seg(609.4, 620.5, '第六，歌曲说爱请…')],
  );
  assert.equal(cell.broken, true);
  assert.match(cell.text, /\[10:09\.4\] 第六，歌曲/);
  // the first line gets no prefix (it starts the cell; a prefix would be redundant)
  assert.ok(!cell.text.startsWith('['), `the first line must not carry a prefix: ${cell.text}`);
});

test('alignCells: break-point threshold boundary — just below does not insert, at the threshold it does', () => {
  const tight = alignCells([{ from: 0, to: 10 }], [seg(0, 3, 'a'), seg(3 + CELL_BREAK_GAP - 0.01, 6, 'b')])[0];
  assert.equal(tight.broken, false);
  const loose = alignCells([{ from: 0, to: 10 }], [seg(0, 3, 'a'), seg(3 + CELL_BREAK_GAP, 6, 'b')])[0];
  assert.equal(loose.broken, true);
});

test('alignCells: lines keep each segment its own timeline (the info was always on hits)', () => {
  const [cell] = alignCells(
    [{ from: 0, to: 10 }],
    [seg(1, 2, 'a'), seg(5, 6, 'b')],
  );
  assert.deepEqual(cell.lines, [
    { from: 1, to: 2, text: 'a' },
    { from: 5, to: 6, text: 'b' },
  ]);
});

test('alignCells: with no line hits, text is empty and broken stays false', () => {
  const [cell] = alignCells([{ from: 0, to: 10 }], []);
  assert.equal(cell.text, '');
  assert.equal(cell.broken, false);
  assert.deepEqual(cell.lines, []);
});

test('isLoopback: local services need no key', () => {
  assert.equal(isLoopback('http://127.0.0.1:8000/v1'), true);
  assert.equal(isLoopback('http://localhost:8000/v1'), true);
  assert.equal(isLoopback('http://[::1]:8000/v1'), true);
  assert.equal(isLoopback('https://api.siliconflow.cn/v1'), false);
  assert.equal(isLoopback('not a url'), false);
});


/* ---------------------------------------------------------------- cache identity (issue #38) */

test('asrBackendId: any change to hotwords / language / model must change the key', () => {
  const base = { baseUrl: 'http://127.0.0.1:8000/v1', model: 'm', language: 'zh', maxChunk: 45, hotwords: '' };
  assert.match(asrBackendId(base), /^asr2\|/, 'the asr2 prefix invalidates the 0.5.3-era cache naturally');
  assert.notEqual(asrBackendId(base), asrBackendId({ ...base, hotwords: '位错 滑移' }),
    'different hotwords must not share the cache');
  assert.notEqual(asrBackendId(base), asrBackendId({ ...base, language: 'en' }),
    'different languages must not share the cache');
  assert.notEqual(asrBackendId(base), asrBackendId({ ...base, model: 'm2' }));
  assert.equal(asrBackendId(base), asrBackendId({ ...base }));
});
