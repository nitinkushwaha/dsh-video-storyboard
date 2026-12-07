import test from 'node:test';
import assert from 'node:assert/strict';

import {
  displayAspect, endEdge, normalizeRotation, parseCropdetect, parseRational, parseSar,
  uprightSize,
} from '../src/storyboard/probe.js';

test('parseRational: common frame-rate strings', () => {
  assert.equal(parseRational('25/1'), 25);
  assert.ok(Math.abs(parseRational('30000/1001') - 29.97) < 0.01);
  assert.equal(parseRational('60'), 60);
  assert.equal(parseRational('0/1'), null);
  assert.equal(parseRational(''), null);
  assert.equal(parseRational(undefined), null);
});

test('normalizeRotation: normalized to (-180, 180]', () => {
  assert.equal(normalizeRotation(90), 90);
  assert.equal(normalizeRotation(-90), -90);
  assert.equal(normalizeRotation(270), -90);
  assert.equal(normalizeRotation(180), 180);
  assert.equal(normalizeRotation(-180), 180);
  assert.equal(normalizeRotation(undefined), 0);
});

test('uprightSize: width/height swap at 90/270 rotation', () => {
  assert.deepEqual(uprightSize(1920, 1080, 0), { width: 1920, height: 1080 });
  assert.deepEqual(uprightSize(1920, 1080, 90), { width: 1080, height: 1920 });
  assert.deepEqual(uprightSize(1920, 1080, -90), { width: 1080, height: 1920 });
  assert.deepEqual(uprightSize(1920, 1080, 180), { width: 1920, height: 1080 });
});

test('endEdge: the higher the fps the smaller the allowance, and it is always > 0', () => {
  assert.ok(endEdge(25) > 0 && endEdge(25) < 0.05);
  assert.ok(endEdge(60) < endEdge(25));
  assert.ok(endEdge(0) > 0, 'there must be a fallback when fps is missing');
});

/* ---------------------------------------------------------------- sample aspect ratio */

test('displayAspect: square pixels give the coded ratio', () => {
  assert.ok(Math.abs(displayAspect(1920, 1080, 1) - 16 / 9) < 1e-9);
});

test('displayAspect: non-square pixels convert via SAR (1440×1080 + 4:3 = 16:9 display)', () => {
  assert.ok(Math.abs(displayAspect(1440, 1080, 4 / 3) - 16 / 9) < 1e-3);
});

test('displayAspect: inverted after 90° rotation (portrait must not read as landscape)', () => {
  assert.ok(Math.abs(displayAspect(1920, 1080, 1, 90) - 9 / 16) < 1e-9);
  assert.ok(Math.abs(displayAspect(1920, 1080, 1, 270) - 9 / 16) < 1e-9);
});

test('parseSar: 0:1 and missing both mean square pixels', () => {
  assert.equal(parseSar('0:1'), 1);
  assert.equal(parseSar(undefined), 1);
  assert.equal(parseSar('4:3'), 4 / 3);
});

/* ---------------------------------------------------------------- black-bar detection (8.0) */

test('parseCropdetect: take the last entry, not the first', () => {
  // cropdetect's early frames are often still unstable (full frame / 0:0:0:0); taking the first
  // would treat black bars as content
  const err = [
    'crop=0:0:0:0',
    'crop=1280:720:0:0',
    'crop=404:720:438:0',
  ].join('\n');
  assert.deepEqual(parseCropdetect(err), { x: 438, y: 0, w: 404, h: 720 });
});

test('parseCropdetect: no crop lines / zero sizes both return null', () => {
  assert.equal(parseCropdetect(''), null);
  assert.equal(parseCropdetect(undefined), null);
  assert.equal(parseCropdetect('crop=0:720:0:0'), null);
});

/* ---------------------------------------------------------------- HTTP headers for remote probing */

/**
 * HD zoom must probe dimensions and the content box on a **remote stream**. Bilibili's CDN 403s
 * empty UAs outright, so probing and frame extraction must carry the same set of headers —
 * `httpInputArgs` exists as its own module precisely for that.
 *
 * The server here only serves data when the UA matches (and implements Range, since ffprobe seeks).
 */
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { detectContentBox, probeVideo, DEFAULT_FFMPEG } from '../src/storyboard/probe.js';
import { httpInputArgs } from '../src/storyboard/http-input.js';

const runCmd = promisify(execFile);
let ffmpegOk = false;
try { await runCmd(DEFAULT_FFMPEG, ['-version']); ffmpegOk = true; } catch { /* no ffmpeg */ }

test('httpInputArgs: parameters only for http(s) with headers given, always ordered before -i', () => {
  assert.deepEqual(httpInputArgs('/local/file.mp4', { userAgent: 'x' }), []);
  assert.deepEqual(httpInputArgs('https://a/b.mp4', null), []);
  assert.deepEqual(httpInputArgs('https://a/b.mp4', { userAgent: 'UA', referer: 'R' }),
    ['-user_agent', 'UA', '-referer', 'R']);
  assert.deepEqual(httpInputArgs('https://a/b.mp4', { referer: 'R' }), ['-referer', 'R']);
});

test('remote probing: probe and content-box detection both carry the UA (403 when unrecognized)', async (t) => {
  if (!ffmpegOk) return t.skip('ffmpeg not available');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-probe-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'hd.mp4');
  await runCmd(DEFAULT_FFMPEG, [
    '-hide_banner', '-v', 'error', '-y', '-f', 'lavfi',
    '-i', 'color=c=white:s=640x360:r=10:d=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file,
  ]);

  const needUa = 'dsh-zoom-probe-test';
  const server = createServer(async (req, res) => {
    if (req.headers['user-agent'] !== needUa) {
      res.writeHead(403).end('forbidden');
      return;
    }
    const size = (await stat(file)).size;
    const range = req.headers.range;
    if (range) {
      const [startRaw, endRaw] = range.replace(/bytes=/, '').split('-');
      const start = Number(startRaw) || 0;
      const end = endRaw ? Number(endRaw) : size - 1;
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
      });
      createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': size,
    });
    createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/hd.mp4`;

  await assert.rejects(
    () => probeVideo(url, { timeoutMs: 5000 }),
    'probing without a UA should be rejected by the server with 403',
  );

  const info = await probeVideo(url, { http: { userAgent: needUa }, timeoutMs: 8000 });
  assert.equal(info.width, 640);
  assert.equal(info.height, 360);

  const box = await detectContentBox({
    input: url, width: 640, height: 360, duration: 2,
    http: { userAgent: needUa }, timeoutMs: 8000,
  });
  assert.ok(box, 'content-box detection with a UA should run through');
  assert.ok(box.w >= 600 && box.h >= 330, `all-white frame should be near the full frame, got ${box.w}x${box.h}`);
});
