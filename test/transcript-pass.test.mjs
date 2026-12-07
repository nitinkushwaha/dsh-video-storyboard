/**
 * transcript-pass.test.mjs — the "transcribe only, no image scanning" path.
 *
 * It underpins the watch-together subtitle track, so its rules must match pipeline exactly — the only difference being "no images".
 * Each case below corresponds to a way it can "look like it worked while actually returning the wrong thing":
 *
 *   · cache already covers the window → must answer instantly and **must not** spin up ASR (a cold start costs seconds + hundreds of MB);
 *   · 10 extra seconds past the window → when a segment boundary lands mid-sentence, the next window is covered by the same result;
 *   · trim back to the requested range → those extra 10 seconds must not leak to the caller;
 *   · no audio / no backend configured → honestly report failure, never fake success.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { prefetchTranscript } from '../src/storyboard/transcript-pass.js';
import { DEFAULT_FFMPEG } from '../src/storyboard/probe.js';

const run = promisify(execFile);
let hasFfmpeg = false;
try { await run(DEFAULT_FFMPEG, ['-version']); hasFfmpeg = true; } catch { /* skip when ffmpeg is absent */ }

// **Isolate local config**: `~/.dsh/asr.json` may set `manage.start` + `waitMs: 60000`,
// and without isolation the tests would actually spin up the machine's ASR service and wait a minute — polluting machine state on every run.
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'tp-home-'));

async function makeMedia(dir, { audio = true } = {}) {
  const out = join(dir, audio ? 'with-audio.mp4' : 'silent.mp4');
  const args = ['-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=10:d=12'];
  if (audio) args.push('-f', 'lavfi', '-i', 'sine=frequency=440:duration=12', '-c:a', 'aac');
  args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', out);
  await run(DEFAULT_FFMPEG, args);
  return out;
}

/** Local clip with an audio track + embedded mov_text subtitles: proves "embedded subtitles take precedence over ASR" */
async function makeMediaWithSubtitles(dir) {
  const srt = join(dir, 'embedded.srt');
  const out = join(dir, 'with-subtitles.mp4');
  await writeFile(srt, [
    '1', '00:00:00,000 --> 00:00:02,500', '内嵌第一句', '',
    '2', '00:00:02,500 --> 00:00:05,500', '内嵌第二句', '',
  ].join('\n'));
  await run(DEFAULT_FFMPEG, [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=10:d=6',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
    '-i', srt,
    '-map', '0:v', '-map', '1:a', '-map', '2:s',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-c:s', 'mov_text', out,
  ]);
  return out;
}

/** Minimal OpenAI-compatible transcription service; records every request so tests can assert "was ASR actually invoked" */
async function startFakeAsr(segments) {
  const seen = [];
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain the body */ }
    seen.push({ url: req.url });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: segments.map((s) => s.text).join(''), segments }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    seen,
    close: () => new Promise((r) => server.close(r)),
  };
}

/** Point the ASR config at the fake service for a while (config reads env first, so changing env takes effect immediately), then restore */
async function withAsr(baseUrl, fn) {
  const prev = {
    base: process.env.DSH_ASR_BASE_URL,
    key: process.env.DSH_ASR_KEY,
    model: process.env.DSH_ASR_MODEL,
  };
  process.env.DSH_ASR_BASE_URL = baseUrl;
  process.env.DSH_ASR_KEY = 'test-key';
  process.env.DSH_ASR_MODEL = 'whisper-1';
  try { return await fn(); } finally {
    for (const [k, v] of [
      ['DSH_ASR_BASE_URL', prev.base], ['DSH_ASR_KEY', prev.key], ['DSH_ASR_MODEL', prev.model],
    ]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('no audio track: report failure outright, never fake success', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'tp-'));
  process.env.DSH_VIDEO_CACHE_DIR = dir;
  try {
    const media = await makeMedia(dir, { audio: false });
    const r = await prefetchTranscript({ input: media, from: 0, to: 5 });
    assert.equal(r.ok, false);
    assert.equal(r.source, 'no-audio');
    assert.deepEqual(r.segments, [], 'when nothing can be heard, say so — no empty shell segments');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('embedded subtitles + no ASR key: subtitles win, never fall back to no-key', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'tp-sub-'));
  process.env.DSH_VIDEO_CACHE_DIR = dir;
  const prev = {
    key: process.env.DSH_ASR_KEY,
    base: process.env.DSH_ASR_BASE_URL,
    model: process.env.DSH_ASR_MODEL,
  };
  delete process.env.DSH_ASR_KEY;
  delete process.env.DSH_ASR_BASE_URL;
  delete process.env.DSH_ASR_MODEL;
  try {
    const media = await makeMediaWithSubtitles(dir);
    const r = await prefetchTranscript({
      input: media, from: 0, to: 5, ffmpegPath: DEFAULT_FFMPEG,
    });
    assert.equal(r.source, 'subtitle', `expected the embedded track, got ${r.source}: ${r.reason ?? ''}`);
    assert.equal(r.ok, true, 'must be ok when the embedded track has lines');
    assert.ok(r.segments.some((s) => /内嵌第一句/.test(s.text)), 'the original subtitle line must come back');
  } finally {
    for (const [k, v] of [
      ['DSH_ASR_KEY', prev.key], ['DSH_ASR_BASE_URL', prev.base], ['DSH_ASR_MODEL', prev.model],
    ]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('local clip + ASR: segments stay inside the requested window, and the extra 10s never leak to the caller', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'tp2-'));
  process.env.DSH_VIDEO_CACHE_DIR = dir;
  // Lines fill 0–30s, one every 2s — for a 0–10s request, anything past 10s must be trimmed off
  const raw = [];
  for (let i = 0; i < 15; i += 1) raw.push({ start: i * 2, end: i * 2 + 2, text: `第${i + 1}句内容` });
  const fake = await startFakeAsr(raw);
  try {
    const media = await makeMedia(dir);
    const r = await withAsr(fake.baseUrl, () => prefetchTranscript({
      input: media, from: 0, to: 10, ffmpegPath: DEFAULT_FFMPEG, asrKey: 'test-key',
    }));
    assert.equal(r.ok, true, `expected success, got ${r.source} ${r.reason ?? ''}`);
    assert.ok(r.segments.length > 0, 'segments are required');
    for (const s of r.segments) {
      assert.ok(s.from >= 0 && s.to <= 10 + 0.001, `segment out of bounds: ${s.from}–${s.to} (requested 0–10)`);
    }
    assert.ok(fake.seen.length >= 1, 'this path must actually have hit ASR');
  } finally {
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('cache covers the window: instant answer, and ASR is not spun up again', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'tp3-'));
  process.env.DSH_VIDEO_CACHE_DIR = dir;
  const raw = [];
  for (let i = 0; i < 15; i += 1) raw.push({ start: i * 2, end: i * 2 + 2, text: `第${i + 1}句内容` });
  const fake = await startFakeAsr(raw);
  try {
    const media = await makeMedia(dir);
    const first = await withAsr(fake.baseUrl, () => prefetchTranscript({
      input: media, from: 0, to: 10, ffmpegPath: DEFAULT_FFMPEG, asrKey: 'test-key',
    }));
    assert.equal(first.ok, true);
    const callsAfterFirst = fake.seen.length;

    // The second call wants a small span **inside** it (0–5): already covered, so the service must not be hit again
    const second = await withAsr(fake.baseUrl, () => prefetchTranscript({
      input: media, from: 0, to: 5, ffmpegPath: DEFAULT_FFMPEG, asrKey: 'test-key',
    }));
    assert.equal(second.ok, true);
    assert.equal(fake.seen.length, callsAfterFirst, 'still hitting ASR on a cache hit — those cold-start hundreds of MB were saved for nothing');
    assert.ok(second.segments.length > 0, 'the cache must still slice out segments');
    // A segment straddling the window edge may survive whole (halving it is worse), but its start must fall inside the window
    for (const s of second.segments) {
      assert.ok(s.from < 5, `cut out a segment past the window: ${s.from}–${s.to} (requested 0–5)`);
      assert.ok(s.to > 0.001, `cut out a segment before the window: ${s.from}–${s.to}`);
    }
  } finally {
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('backend unreachable: failure carries a reason, never a silent empty segment list', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'tp4-'));
  process.env.DSH_VIDEO_CACHE_DIR = dir;
  try {
    const media = await makeMedia(dir);
    // Point at a port nobody can possibly be listening on: this path must "fail loudly and clearly", not ok:true + []
    const r = await withAsr('http://127.0.0.1:9/v1', () => prefetchTranscript({
      input: media, from: 0, to: 5, ffmpegPath: DEFAULT_FFMPEG, asrKey: 'test-key', cache: false,
    }));
    assert.equal(r.ok, false, 'must return ok:false when the service is unreachable');
    assert.deepEqual(r.segments, [], 'no empty shell segments allowed');
    assert.ok(String(r.reason ?? '').length > 0, 'failure must carry a reason');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
