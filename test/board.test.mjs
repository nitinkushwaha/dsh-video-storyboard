/**
 * board.test.mjs — the entry points' parameters are defined in exactly one place.
 *
 * This test guards against "feature drift": storyboard having detail while the others don't is
 * what per-entry hand-written defaults lead to.
 * Now, as long as every kind of boardOptions is correct here, all entries stay consistent for free.
 *
 * The `kind: 'watch'` preset stays in this package because `dsh-watch-together` calls it for its
 * defaults — that side no longer repeats these numbers, so changing here is changing there. Keep
 * an eye on it.
 *
 * 2026-11-01: cells/sheets/need/maxPerSheet/adaptive were all removed, replaced by three knobs:
 * **maxFrames (frame cap) + strategy (tier up/down) + budget (canvas pixels, <=640k)**.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_BUDGET, MAX_BUDGET, boardGeometry, boardOptions, charsForDetail, DETAIL_CHARS, ocrFor,
} from '../src/storyboard/board.js';
import { IMAGE_UPSCALE_AREA } from '../src/storyboard/tiers.js';

test('board: defaults for the whole-video overview', () => {
  const o = boardOptions({ input: 'a.mp4' }, { kind: 'board' });
  assert.equal(o.maxFrames, 0, '0 = uncapped: the frame count is decided by the cut points');
  // since 2026-11-01 the default is **auto**: tier picking moves back into the tool instead of the
  // model guessing from the first name in an enum (that is how full got picked)
  assert.equal(o.strategy, 'auto', 'default is auto tier selection (disablable, see next test)');
  assert.equal(o.detail, 'med');
  assert.equal(o.ocr, false);
  // default budget 360k = 800×450 at 16:9 (≈218 tokens).
  // **default output is pixel-identical to pre-0.6.1** — it used to say 640k but got clamped to
  // 360k by the single-side 800 cap; now it just tells the truth.
  assert.equal(o.budget, DEFAULT_BUDGET);
  assert.equal(DEFAULT_BUDGET, 360_000);
  assert.equal(MAX_BUDGET, 1300 * 1300, 'cap aligned with the official resize target (1300×1300)');
  assert.equal(o.maxCanvasSide, 1300, 'per-side cap matches the official resize target; default canvas is still 800×450');
  assert.equal(o.fetchOptions.scanHeight, 720, 'largest cell 800×450; 720p is already 2.5x oversampling');
  assert.equal(o.fetchOptions.zoomHeight, undefined, 'board needs no hi-res direct link');
  assert.equal(o.cells, undefined, 'the cells knob no longer exists');
});

test('auto can be turned off: DSH_STORYBOARD_AUTO=0 falls back to compact (reproducible behavior)', () => {
  const prev = process.env.DSH_STORYBOARD_AUTO;
  try {
    process.env.DSH_STORYBOARD_AUTO = '0';
    assert.equal(boardOptions({ input: 'a.mp4' }, { kind: 'board' }).strategy, 'compact');
    // a named auto still works — what gets disabled is the "default", not this option
    assert.equal(boardOptions({ input: 'a.mp4', strategy: 'auto' }, { kind: 'board' }).strategy, 'auto');
    process.env.DSH_STORYBOARD_AUTO = '1';
    assert.equal(boardOptions({ input: 'a.mp4' }, { kind: 'board' }).strategy, 'auto');
  } finally {
    if (prev === undefined) delete process.env.DSH_STORYBOARD_AUTO;
    else process.env.DSH_STORYBOARD_AUTO = prev;
  }
});

test('with auto off, an unknown strategy still falls back to compact', () => {
  const prev = process.env.DSH_STORYBOARD_AUTO;
  try {
    process.env.DSH_STORYBOARD_AUTO = '0';
    assert.equal(boardOptions({ input: 'a.mp4', strategy: 'turbo' }, { kind: 'board' }).strategy, 'compact');
  } finally {
    if (prev === undefined) delete process.env.DSH_STORYBOARD_AUTO;
    else process.env.DSH_STORYBOARD_AUTO = prev;
  }
});

test('zoom: few frames, large image; quality strategy; brings back hi-res clarity', () => {
  const o = boardOptions({ input: 'a.mp4', from: 12, to: 15 }, { kind: 'zoom' });
  assert.equal(o.from, 12);
  assert.equal(o.to, 15);
  assert.equal(o.maxFrames, 9, 'zoom defaults to 9 frames = a full 3×3 grid');
  assert.equal(o.strategy, 'full');
  // the actual tier is overridden by uniformTier:'auto' to ceil(sqrt(n)), so one image always
  // fills a √n×√n grid
  assert.equal(o.uniformTier, 'auto');
  assert.equal(o.minFrames, 4, 'a long-take window is split into at least 4 frames');
  assert.equal(o.fetchOptions.zoomHeight, 1080);
  assert.equal(o.fetchOptions.scanHeight, 360, 'zoom still keeps the local low-res fallback');
});

test('watch: 5 frames, balanced strategy', () => {
  const o = boardOptions({ input: 'a.mp4', from: 120, to: 240 }, { kind: 'watch' });
  assert.equal(o.maxFrames, 5);
  assert.equal(o.strategy, 'compact', 'default since 0.6.0 is the compact tier');
});

test('detail is one scale: 60 / 120 / 400; unknown levels fall back to med', () => {
  assert.deepEqual({ ...DETAIL_CHARS }, { low: 60, med: 120, high: 400 });
  assert.equal(charsForDetail('low'), 60);
  assert.equal(charsForDetail('high'), 400);
  assert.equal(charsForDetail('nonsense'), 120);
});

test('ocr has exactly one activation rule: it defaults on only for detail=high', () => {
  assert.equal(ocrFor({}, 'med'), false);
  assert.equal(ocrFor({}, 'high'), true);
  assert.equal(ocrFor({ ocr: false }, 'high'), false, 'an explicit off must take effect');
  assert.equal(ocrFor({ ocr: true }, 'low'), true, 'an explicit on must also take effect');
});

test('watch now also accepts detail / ocr (these two used to exist only on storyboard)', () => {
  const o = boardOptions({ input: 'a.mp4', detail: 'high' }, { kind: 'watch' });
  assert.equal(o.detail, 'high');
  assert.equal(o.ocr, true, 'detail=high auto-enables hard-subtitle correction');
});

test('board-only parameters do not leak into other entries', () => {
  const args = { input: 'a.mp4', hotwords: '菠萝', textOnly: true };
  const b = boardOptions(args, { kind: 'board' });
  assert.equal(b.hotwords, '菠萝');
  assert.equal(b.textOnly, true);
  const w = boardOptions(args, { kind: 'watch' });
  // hotwords is a transcript parameter and watch-with-me needs it too (it also runs ASR);
  // textOnly belongs only to board's paging mechanism
  assert.equal(w.hotwords, '菠萝');
  assert.equal(w.textOnly, undefined);
});

test('board: the watch-with-me preset defaults (dsh-watch-together depends on it)', () => {
  const w = boardOptions({}, { kind: 'watch' });
  assert.equal(w.maxFrames, 5, 'watch-with-me defaults to 5 frames per segment');
  // an explicit maxFrames wins over the default
  assert.equal(boardOptions({ maxFrames: 9 }, { kind: 'watch' }).maxFrames, 9);
  assert.equal(boardOptions({ maxFrames: 0 }, { kind: 'watch' }).maxFrames, 5, '0 counts as not given');
});

test('budget is clamped to 64k..1.69M: over 1300x1300 no longer means "bigger and clearer"', () => {
  assert.equal(boardOptions({ input: 'a.mp4', budget: 9_999_999 }, { kind: 'board' }).budget, MAX_BUDGET);
  // the lower bound is raised to a "floor": below 544² you are billed at 544² anyway — drawing
  // smaller saves nothing, it only blurs
  assert.equal(boardOptions({ input: 'a.mp4', budget: 1000 }, { kind: 'board' }).budget, IMAGE_UPSCALE_AREA);
  assert.equal(boardGeometry({}).budget, 360_000, 'default 360k (≈233 tokens, pixel-identical to the old output)');
});

test('budget landing in the floor tier is raised to 544² with the original value recorded (the manifest must say so, no silent changes)', () => {
  const under = boardOptions({ input: 'a.mp4', budget: 120_000 }, { kind: 'board' });
  assert.equal(under.budget, IMAGE_UPSCALE_AREA, 'below the floor → raised to the floor');
  assert.equal(under.budgetFloorRaisedFrom, 120_000, 'keep the original value; the manifest must show it');
  // the default budget sits above the floor and must not be flagged as "raised"
  assert.equal(boardOptions({ input: 'a.mp4' }, { kind: 'board' }).budgetFloorRaisedFrom, undefined);
  // the floor tier still gets 720p frame grabs (otherwise the canvas is raised but fed 480p — a
  // pointless raise)
  assert.equal(under.fetchOptions.scanHeight, 720);
});

test('unknown strategy falls back to the default without throwing (tool args are model-filled; favor tolerance)', () => {
  // the default is now auto (disablable via DSH_STORYBOARD_AUTO), so only assert "does not throw
  // and is a legal value"
  const o = boardOptions({ input: 'a.mp4', strategy: 'turbo' }, { kind: 'board' });
  assert.ok(['auto', 'compact'].includes(o.strategy), `unknown values should fall back to the default, got ${o.strategy}`);
  // legacy names are normalized at the board layer (frugal → compact)
  assert.equal(boardOptions({ input: 'a.mp4', strategy: 'frugal' }, { kind: 'board' }).strategy, 'compact');
});

/**
 * `quality` is a contract-level tool parameter (low/medium/high = 360/720/1080), but before 0.8.4
 * **only `scanHeight` was actually read** — the model passed `quality:"high"` per the docs, the
 * download height never changed and the manifest never mentioned it. This test pins the mapping,
 * and the precedence along with it.
 */
test('quality maps to download height per kind; scanHeight still wins', () => {
  const board = (q) => boardOptions({ input: 'a.mp4', quality: q }, { kind: 'board' }).fetchOptions;
  assert.equal(board('low').scanHeight, 360);
  assert.equal(board('medium').scanHeight, 720);
  assert.equal(board('high').scanHeight, 1080);
  // when absent it is still computed from the canvas (default 720); do not let the mapping table
  // clobber it
  assert.equal(board(undefined).scanHeight, 720);
  // exact value > level name
  assert.equal(boardOptions({ input: 'a.mp4', quality: 'low', scanHeight: 900 },
    { kind: 'board' }).fetchOptions.scanHeight, 900);

  // zoom's levels are "close-up heights": both heights move together (the docs say 480/720/1080)
  const zoom = (q) => boardOptions({ input: 'a.mp4', quality: q }, { kind: 'zoom' }).fetchOptions;
  assert.equal(zoom('low').scanHeight, 480);
  assert.equal(zoom('low').zoomHeight, 480);
  assert.equal(zoom('high').zoomHeight, 1080);
  assert.equal(zoom(undefined).zoomHeight, 1080, 'when absent, still the original 1080');
  // invalid values do not blow up or silently downgrade (same policy as unknown strategy)
  assert.equal(board('ultra').scanHeight, 720);
});

/**
 * When the config names an unknown algorithm, `readSceneConfig` generates a note — board used to
 * pass down only the normalized `mode`, dropping that note, so the user saw "renamed a setting,
 * nothing happened".
 */
test('sceneDetector unrecognized: the note must pass through to the pipeline (otherwise silent downgrade)', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'dsh-board-scene-'));
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'video.json'), JSON.stringify({ sceneDetector: 'canny' }));

  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const o = boardOptions({ input: 'a.mp4' }, { kind: 'board' });
    assert.match(o.sceneNote, /canny/, 'must name what the user wrote');
    assert.match(o.sceneNote, /lnn/, 'and name the algorithm actually used this run');
    assert.equal(o.sceneDetector, 'liquid', 'the internal name stays liquid (lnn is just an entry alias)');
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
});
