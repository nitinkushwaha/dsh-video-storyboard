/**
 * sheet.test.mjs — collage and bitmap glyphs.
 *
 * 2026-11-01: the uniform grid (layoutCanvas / composeSheet) was replaced by
 * variable rectangles (pack.toRects / composePacked). This layer tests the
 * geometry itself: ordering, seams, number positions, and no row skew when the
 * source width doesn't match.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { DEFAULT_FFMPEG } from '../src/storyboard/probe.js';
import {
  BACKGROUND, BADGE_FG, PAD_FILL, SEAM, addSheetHeader, badgeScale, blit, composePacked, drawBadgePlain,
  drawGlyphs, encodeRaw, extractFrameRaw, extractSharpest, fillRect, sharpness,
} from '../src/storyboard/sheet.js';

const run = promisify(execFile);
const px = (buf, width, x, y) => {
  const i = (y * width + x) * 3;
  return [buf[i], buf[i + 1], buf[i + 2]];
};

/* ---------------------------------------------------------------- numbering */

test('badgeScale: floor of 3 (blind test: scale 2 reads 86 as 88)', () => {
  assert.equal(badgeScale(200), 3);
  assert.equal(badgeScale(800), 3);
  assert.equal(badgeScale(1600), 5, 'only wide canvases scale up; cap is 5');
});

test('drawBadgePlain: outlined digits only, no black plate', () => {
  const w = 40;
  const h = 20;
  const buf = Buffer.alloc(w * h * 3, 200);
  drawBadgePlain(buf, w, h, 2, 2, 7, 3);
  let yellow = 0;
  for (let i = 0; i < buf.length; i += 3) {
    if (buf[i] === BADGE_FG[0] && buf[i + 1] === BADGE_FG[1]) yellow += 1;
  }
  assert.ok(yellow > 10, `expected yellow glyph pixels, got ${yellow}`);
  // Bottom-right stays background color (no black plate; the outline may cover
  // the top-left corner, which is fine)
  assert.deepEqual(px(buf, w, w - 1, h - 1), [200, 200, 200]);
});

test('drawGlyphs: spaces only advance the cursor, no pixels drawn', () => {
  const w = 60;
  const h = 12;
  const buf = Buffer.alloc(w * h * 3, 0);
  const box = drawGlyphs(buf, w, h, ' ', 0, 0, 2, [255, 255, 255]);
  assert.ok(box.width > 0);
  assert.equal(buf.reduce((n, v) => n + v, 0), 0);
});

/* ---------------------------------------------------------------- collage */

test('composePacked: ordering and 1px seam both right (rect i gets frame i)', () => {
  const width = 24;
  const height = 12;
  const rects = [
    { px: 0, py: 0, pw: 12, ph: 12, index: 1 },
    { px: 12, py: 0, pw: 12, ph: 12, index: 2 },
  ];
  const frames = [
    { buffer: Buffer.alloc(12 * 12 * 3, 0).fill(0).map((_, i) => (i % 3 === 0 ? 200 : 0)), w: 12, h: 12 },
    { buffer: Buffer.alloc(12 * 12 * 3, 0).fill(0).map((_, i) => (i % 3 === 1 ? 200 : 0)), w: 12, h: 12 },
  ];
  const sheet = composePacked({ frames, rects, width, height, burn: 'none' });
  assert.equal(sheet.width, width);
  assert.equal(sheet.height, height);
  // First cell red, second green
  assert.deepEqual(px(sheet.buffer, width, 2, 2), [200, 0, 0]);
  assert.deepEqual(px(sheet.buffer, width, 14, 2), [0, 200, 0]);
  // The seam (column 11) shows the canvas background
  assert.deepEqual(px(sheet.buffer, width, 11, 2), [...BACKGROUND]);
  assert.equal(SEAM, 1);
});

test('composePacked: null frames draw the gray pad (empty slot is not pure black)', () => {
  const width = 10;
  const height = 10;
  const sheet = composePacked({
    frames: [null], rects: [{ px: 0, py: 0, pw: 10, ph: 10, index: 1 }], width, height, burn: 'none',
  });
  // Sample the corner: the center is taken by the "dash" (an empty-slot marker,
  // not a solid block)
  const [r, g, b] = px(sheet.buffer, width, 1, 1);
  assert.deepEqual([r, g, b], [...PAD_FILL], 'empty slot must be gray fill, not pure black');
});

test('composePacked: padding areas are filled with the gray slab (pure black reads as render failure)', () => {
  const width = 40;
  const height = 20;
  const frames = [{ buffer: Buffer.alloc(20 * 20 * 3, 200), w: 20, h: 20 }];
  const rects = [{ px: 0, py: 0, pw: 20, ph: 20, index: 1 }];
  const sheet = composePacked({ frames, rects, width, height, burn: 'none' });
  // The right half is padding: must be gray fill (PAD_FILL), not canvas background
  assert.deepEqual(px(sheet.buffer, width, 35, 2), [...PAD_FILL]);
});

test('composePacked: burn="none" skips numbering, default burns it', () => {
  const width = 40;
  const height = 20;
  const frames = [{ buffer: Buffer.alloc(40 * 20 * 3, 90), w: 40, h: 20 }];
  const rects = [{ px: 0, py: 0, pw: 40, ph: 20, index: 12 }];
  const plain = composePacked({ frames, rects, width, height, burn: 'none' });
  const burned = composePacked({ frames, rects, width, height });
  const diff = plain.buffer.compare(burned.buffer) !== 0;
  assert.ok(diff, 'the numbered image must differ from the unnumbered one');
});

test('blit: no row skew when source stride differs from target cell width', () => {
  const dst = Buffer.alloc(40 * 10 * 3, 0);
  // Source is 20 wide but only 10 are pasted: each row must take exactly the
  // source's first 10 pixels
  const src = Buffer.alloc(20 * 10 * 3, 0);
  for (let y = 0; y < 10; y += 1) {
    for (let x = 0; x < 20; x += 1) {
      const i = (y * 20 + x) * 3;
      src[i] = x < 10 ? 255 : 1;
    }
  }
  blit(dst, 40, 10, 0, 0, 10, 10, src, 20);
  for (let y = 0; y < 10; y += 1) {
    assert.equal(px(dst, 40, 0, y)[0], 255, `row ${y} first pixel misaligned`);
    assert.equal(px(dst, 40, 9, y)[0], 255);
    assert.equal(px(dst, 40, 10, y)[0], 0, `row ${y} must not be written at x=10`);
  }
});

test('addSheetHeader: adds a header strip, original content shifts down', () => {
  const width = 120;
  const height = 40;
  const base = { buffer: Buffer.alloc(width * height * 3, 0), width, height };
  fillRect(base.buffer, width, height, 0, 0, width, 4, [200, 0, 0]);
  const out = addSheetHeader(base, { text: '0:00-1:00 1/2' });
  assert.ok(out.height > height);
  assert.equal(out.buffer.length, width * out.height * 3);
  // The 4 red rows that were at the top of the original image now sit after the header
  assert.deepEqual(px(out.buffer, width, 2, out.headerH + 1), [200, 0, 0]);
});

/* ---------------------------------------------------------------- e2e (real ffmpeg) */

async function hasFfmpeg() {
  try {
    await run(DEFAULT_FFMPEG, ['-version']);
    return true;
  } catch {
    return false;
  }
}

test('e2e: extract frame → compose → encode PNG, pixels and size both right', async (t) => {
  if (!(await hasFfmpeg())) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sheet-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'clip.mp4');
  await run(DEFAULT_FFMPEG, ['-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=25:d=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file]);

  const cellW = 160;
  const cellH = 90;
  const f = await extractFrameRaw({ input: file, at: 0, dur: 1, cellW, cellH });
  assert.equal(f.buffer.length, cellW * cellH * 3, 'must be exactly one cell');
  assert.ok(f.t >= 0.4 && f.t <= 0.6, `midpoint should be near 0.5s, got ${f.t}`);

  const sheet = composePacked({
    frames: [{ buffer: f.buffer, w: cellW, h: cellH }],
    rects: [{ px: 0, py: 0, pw: cellW, ph: cellH, index: 1 }],
    width: cellW, height: cellH,
  });
  const out = join(dir, 'sheet.png');
  await encodeRaw(sheet.buffer, sheet.width, sheet.height, out);
  const { size } = await stat(out);
  assert.ok(size > 200, `PNG too small, possibly an empty image: ${size}B`); // solid-color images compress tiny anyway

  const [r, g, b] = px(sheet.buffer, sheet.width, 40, 40);
  assert.ok(r > 150 && g < 90 && b < 90, `red clip should yield a red frame, got rgb(${r},${g},${b})`);
});

test('e2e: extractSharpest avoids the blurred frame', async (t) => {
  if (!(await hasFfmpeg())) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-blur-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'blur.mp4');
  await run(DEFAULT_FFMPEG, ['-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=3',
    '-vf', "boxblur=8:enable='lt(t,1.5)'",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file]);

  const opts = { input: file, at: 0, dur: 3, cellW: 320, cellH: 180 };
  const sharpPick = await extractSharpest(opts);
  const midPick = await extractFrameRaw({ input: file, at: 1.5, cellW: 320, cellH: 180 });
  assert.ok(sharpPick.t > 1.4, `should pick a sharp frame from the second half, got t=${sharpPick.t}`);
  const midSharp = sharpness(midPick.buffer, 320, 180);
  assert.ok(sharpPick.sharp >= midSharp, `sharp=${sharpPick.sharp} mid=${midSharp}`);
});
