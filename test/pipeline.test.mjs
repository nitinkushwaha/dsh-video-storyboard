/**
 * pipeline.test.mjs — end-to-end: build a real clip with ffmpeg -> runStoryboard -> assert the product.
 * Also verifies apply() wiring (registers once, correct names) without depending on a real DSH host.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import {
  runStoryboard, formatManifest, formatPlanPreview, saveStoryboards, prepareRemoteCrop,
} from '../src/storyboard/pipeline.js';
import { imageTokens } from '../src/storyboard/tiers.js';
import { lookupCell } from '../src/storyboard/cells.js';
import { DEFAULT_FFMPEG } from '../src/storyboard/probe.js';

const run = promisify(execFile);
let hasFfmpeg = false;
try { await run(DEFAULT_FFMPEG, ['-version']); hasFfmpeg = true; } catch { /* none */ }

/** Two shots with a single cut between them: `maxFrames` must not disable gap filling (issue #87). */
async function makeOneCutFixture(dir, seconds = 30) {
  const out = join(dir, 'onecut.mp4');
  const half = seconds / 2;
  const args = ['-hide_banner', '-v', 'error', '-y'];
  for (const c of ['0xffffff', '0x000000']) {
    args.push('-f', 'lavfi', '-i', `color=c=${c}:s=320x180:r=5:d=${half}`);
  }
  args.push(
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', out,
  );
  await run(DEFAULT_FFMPEG, args);
  return out;
}

/** Six 1-second shots, one carrying a 0.5s blur (exercises sharp frame picking) */
async function makeFixture(dir) {
  const out = join(dir, 'f.mp4');
  const colors = ['0xff0000', '0x00ff00', '0x0000ff', '0xffff00', '0xff00ff', '0x00ffff'];
  const args = ['-hide_banner', '-v', 'error', '-y'];
  for (const c of colors) args.push('-f', 'lavfi', '-i', `color=c=${c}:s=320x180:r=25:d=1`);
  args.push(
    '-filter_complex', `${colors.map((_, i) => `[${i}]`).join('')}concat=n=6:v=1:a=0[v]`,
    '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', out,
  );
  await run(DEFAULT_FFMPEG, args);
  return out;
}

test('e2e: runStoryboard produces one image + the full manifest', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);

  const r = await runStoryboard({ input: file, maxFrames: 4, pick: 'sharp', sourceHash: true });
  assert.equal(r.sheets.length, 1);
  const sheet = r.sheets[0];
  assert.equal(sheet.buffer.length, sheet.width * sheet.height * 3);
  assert.equal(sheet.cells.length, 4);
  assert.ok(sheet.width * sheet.height <= 640_000, 'must not exceed the pixel budget');

  // timecodes monotonic, contiguous end-to-start, inside the window
  for (let i = 1; i < sheet.cells.length; i++) {
    assert.equal(sheet.cells[i].t_start, sheet.cells[i - 1].t_end);
    assert.ok(sheet.cells[i].t_frame > sheet.cells[i - 1].t_frame);
    assert.ok(sheet.cells[i].tier >= 1 && sheet.cells[i].tier <= 8, 'every cell needs a tier');
  }
  assert.equal(sheet.cells[0].t_start, 0);
  assert.ok(Math.abs(r.window.to - 6) < 0.2);

  const text = formatManifest(r);
  // the manifest reports the smallest cell (the blurriest one the model sees), not an average
  assert.match(text, new RegExp(`cell>=${sheet.cellW}x${sheet.cellH}`));
  // tokens must be computed from the actual pixels (pixels/1650, floor 544^2, cap 1024), not a constant.
  // No hard-coded number here: image height shifts with decorative bands like the top time header,
  // and a hard-coded value would need touching on every change.
  const expectTokens = imageTokens(sheet.width, sheet.height);
  assert.ok(expectTokens > 0 && expectTokens <= 1024);
  assert.match(text, new RegExp(`tokens="${expectTokens}"`),
    `an image must report tokens from its actual ${sheet.width}x${sheet.height} pixels; got ${expectTokens}`);
  assert.match(text, /ffmpeg="[^"]+"/);
  assert.match(text, /sha256="[0-9a-f]{64}"/);
  assert.match(text, /plan: strategy=compact/);
  assert.match(text, /tiers /, 'tier distribution must be written into the manifest');
});

test('e2e: maxFrames is only a cap; it must not disable gap filling (#87)', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-onecut-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeOneCutFixture(dir);

  const auto = await runStoryboard({ input: file, encode: false });
  const capped = await runStoryboard({ input: file, maxFrames: 12, encode: false });
  assert.ok(auto.sheets[0].cells.length > 1, 'the default should gap-fill into multiple frames');
  assert.equal(capped.sheets[0].cells.length, auto.sheets[0].cells.length,
    'a cap of 12 must not yield fewer than the default; gap filling still runs, it just cannot exceed the cap');

  // The converse must hold too: with a small cap, gap filling must NOT exceed it. Checking only
  // "not fewer" is not enough — a fits() bug that always returns true would still pass the above.
  const tight = await runStoryboard({ input: file, maxFrames: 2, encode: false });
  assert.ok(tight.sheets[0].cells.length <= 2,
    `maxFrames:2 produced ${tight.sheets[0].cells.length} frames — gap filling exceeded the cap`);

  // The sheet-squeeze path (auto budget) used to disable gap filling too; second entry of the same bug
  const sheets = (r) => r.sheets.length;
  assert.equal(sheets(capped), sheets(auto), 'the cap must not increase the sheet count (gap filling must not open a new sheet)');
});

test('e2e: what reaches attachments must be a real PNG (raw RGB gets judged malformed)', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);

  const r = await runStoryboard({ input: file, maxFrames: 4 });
  const { png, buffer, width, height } = r.sheets[0];
  assert.ok(png && png.length > 0, 'PNG bytes required');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG magic number');
  assert.equal(png.readUInt32BE(16), width, 'IHDR width must match the canvas');
  assert.equal(png.readUInt32BE(20), height, 'IHDR height must match the canvas');
  assert.ok(png.length < buffer.length, 'PNG should be smaller than raw RGB (proof it was really encoded)');
});

test('e2e: no PNG when encode=false (the CLI writes files itself)', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);
  const r = await runStoryboard({ input: file, maxFrames: 4, encode: false });
  assert.equal(r.sheets[0].png, undefined);
});

test('e2e: frames only cover inside the window; the manifest header states the window', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);

  const r = await runStoryboard({ input: file, from: 2, to: 4, maxFrames: 4 });
  assert.ok(r.window.from >= 1.99 && r.window.from <= 2.01);
  for (const c of r.sheets[0].cells) {
    assert.ok(c.t_frame >= 1.9 && c.t_frame <= 4.1, `frame ${c.t_frame} escaped the window`);
  }
  const text = formatManifest(r);
  assert.match(text, /window="2\.00-4\.00"/);
  // single-sheet output no longer writes "image 1" (pure redundancy); multi-sheet keeps it
  assert.match(text, /cell 1 = /);
  assert.match(text, /k=\d/);
  assert.match(text, /unlabeled cells are padding/);
});

test('e2e: saveStoryboards writes files (numbered when there are several)', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);

  // sheet count is no longer parameter-driven; the packer computes it. Here we only check files written == sheets
  const r = await runStoryboard({ input: file, maxFrames: 30, strategy: 'full' });
  assert.ok(r.sheets.length >= 1);
  const paths = await saveStoryboards(r, join(dir, 'out.png'));
  assert.equal(paths.length, r.sheets.length);
  if (paths.length > 1) assert.ok(paths[1].endsWith('out-2.png'));
  else assert.ok(paths[0].endsWith('out.png'));
});

test('e2e: the second call hits the cache (cuts are not rescanned)', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  const cacheDir = await mkdtemp(join(tmpdir(), 'dsh-cache-'));
  const prev = process.env.DSH_VIDEO_CACHE_DIR;
  process.env.DSH_VIDEO_CACHE_DIR = cacheDir;
  t.after(async () => {
    if (prev === undefined) delete process.env.DSH_VIDEO_CACHE_DIR;
    else process.env.DSH_VIDEO_CACHE_DIR = prev;
    await rm(dir, { recursive: true, force: true });
    await rm(cacheDir, { recursive: true, force: true });
  });
  const file = await makeFixture(dir);

  const first = await runStoryboard({ input: file, maxFrames: 4, encode: false });
  const second = await runStoryboard({ input: file, maxFrames: 4, encode: false });
  assert.equal(first.cached, false);
  assert.equal(second.cached, true, 'the second run should hit the cache');
  assert.deepEqual(first.cuts.map((c) => c.t), second.cuts.map((c) => c.t), 'cuts must be identical across both runs');
});

test('e2e: no cache reads or writes when cache=false', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);
  const r1 = await runStoryboard({ input: file, maxFrames: 4, encode: false, cache: false });
  const r2 = await runStoryboard({ input: file, maxFrames: 4, encode: false, cache: false });
  assert.equal(r1.cached, false);
  assert.equal(r2.cached, false);
});

test('e2e: an invalid pick throws immediately (no ffmpeg run)', async () => {
  await assert.rejects(() => runStoryboard({ input: 'x.mp4', pick: 'blurry' }), RangeError);
});

test('plugin wiring: apply() registers a tool named video_storyboard', async (t) => {
  const host = join(homedir(), '.dsh/profiles/node_modules/@deepseek-ai/dsh-tools/lib/index.js');
  // On CI there is no DSH host package, so apply() throws "cannot resolve" — intentional; just skip
  if (!existsSync(host)) return t.skip('no local DSH install (@deepseek-ai/dsh-tools)');
  if (!process.env.DSH_TOOLS_PATH) process.env.DSH_TOOLS_PATH = host;
  const { apply, name: pluginName, inject } = await import('../src/index.js');
  assert.equal(pluginName, 'dsh-video-storyboard');
  // Never declare attachments: cordis inject is a hard dependency; with the service missing,
  // apply() is never called and the plugin stays stuck "loading" (user-visible: DSH hangs after
  // installing the plugin). See src/index.js.
  assert.deepEqual(inject, ['tools']);

  const registered = [];
  let disposed = 0;
  const saved = [];
  const ctx = {
    tools: { register: (tool) => { registered.push(tool); return () => { disposed += 1; }; } },
    attachments: {
      saveImage: async (input) => {
        saved.push(input);
        return { attachmentId: 'stub', mediaType: input.mediaType, bytes: input.data.length };
      },
    },
  };
  try {
    const disposer = await apply(ctx);
    assert.deepEqual(registered.map((t) => t.name).sort(),
      ['video_help', 'video_locate', 'video_probe', 'video_storyboard', 'video_subtitles', 'video_zoom']);
    assert.equal(typeof disposer, 'function', 'apply must return a disposer');
    disposer();
    assert.equal(disposed, 6, 'all six tools should be disposed');
    // help touches no video and produces no image: it is the "always-available slim copy" half;
    // one call must return text immediately
    const help = registered.find((t) => t.name === 'video_help');
    const h1 = await help.execute({});
    assert.match(h1.text, /VIDEO TOOLS MANUAL/);
    assert.match(h1.text, /## tiers/, 'the full manual must contain the tiers section');
    const h2 = await help.execute({ topic: 'cost' });
    assert.match(h2.text, /## cost/);
    assert.doesNotMatch(h2.text, /## tiers/, 'with a topic given, return only that section');
    assert.equal(saved.length, 0, 'help must never submit images');
    // Run execute for real to make sure a true PNG reaches attachments (this catches the
    // production malformed incident)
    const dir2 = await mkdtemp(join(tmpdir(), 'dsh-exec-'));
    t.after(() => rm(dir2, { recursive: true, force: true }));
    const fixture = await makeFixture(dir2);
    const storyboard = registered.find((t) => t.name === 'video_storyboard');
    const value = await storyboard.execute({ input: fixture, maxFrames: 4 });
    assert.equal(saved.length, 1, 'exactly one image should be submitted');
    assert.equal(saved[0].mediaType, 'image/png');
    assert.equal(saved[0].data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'must be the PNG magic number');
    assert.match(value.text, /<storyboard[\s\S]*cell 1/);
    assert.equal(value.images.length, 1);

    // Run locate for real too: this test is the regression guard for that issue's ReferenceError
    // (0.4.1 missed `import ... from './locate.js'`; the tool crashed on first call, and tests
    // did not cover it back then)
    const locate = registered.find((t) => t.name === 'video_locate');
    const lv = await locate.execute({ input: fixture, query: 'test' });
    assert.equal(typeof lv.text, 'string');
    assert.ok(lv.text.length > 10, 'locate must return readable text');

    // Run zoom for real too: narrowed window, single sheet, default 6 cells
    saved.length = 0;
    const zoom = registered.find((t) => t.name === 'video_zoom');
    const z = await zoom.execute({ input: fixture, from: 1, to: 3 });
    assert.equal(saved.length, 1);
    assert.equal(saved[0].data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.match(z.text, /window="1\.00-3\.00"/);

    // Run probe for real too: no frames, no cost — the container header only
    const probe = registered.find((t) => t.name === 'video_probe');
    const p = await probe.execute({ input: fixture });
    assert.match(p.text, /<video[^>]*duration="6\.0/);
    // this fixture has a video stream only, which exactly covers the "no audio track" branch
    assert.match(p.text, /audio="no"/);
    assert.match(p.text, /no audio track/);
  } catch (error) {
    if (/Cannot find package|Cannot find module/.test(String(error))) {
      return t.skip('host @deepseek-ai/dsh-tools not resolvable here');
    }
    throw error;
  }
});

/* ---------------------------------------------------------------- Batch scan reuse */

test('e2e: with precomputed cuts, no own scan runs', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);          // this fixture clip has real cuts of its own

  // Explicit `hsv`: what is under test is "injected cuts must not be overwritten by our own scan",
  // unrelated to the extraction algorithm.
  // (The default is now lnn; unpinned, the model would join in and this would test something else)
  const own = await runStoryboard({ input: file, maxFrames: 4, encode: false, sceneDetector: 'hsv' });
  assert.ok(own.cuts.length > 0, 'a normal scan should find cuts');

  // Inject cuts outside the window: if the pipeline rescanned on its own, it would find real cuts
  // and this test would fail
  const injected = await runStoryboard({
    input: file, maxFrames: 4, encode: false, sceneDetector: 'hsv',
    precomputed: { cuts: [{ t: 99 }], summary: { frames: 0, p90: 0 }, threshold: 12 },
  });
  assert.equal(injected.cuts.length, 0, 'the injected cuts must be adopted wholesale (and filtered to the window)');
});

test('formatProbe: long videos get two readings with spoiler labels; short ones stay terse', async () => {
  const { formatProbe } = await import('../src/storyboard/pipeline.js');
  const base = {
    width: 1920, height: 1080, fps: 24, aspect: 16 / 9, rotation: 0,
    videoCodec: 'h264', container: 'mp4', hasAudio: true, audioCodec: 'aac',
    hasSubtitle: true, path: 'a.mp4',
  };
  const long = await formatProbe({ ...base, duration: 9300 });
  assert.match(long, /STRUCTURE \(spoils the ending\)/);
  assert.match(long, /SEQUENCE \(no spoilers/);

  const short = await formatProbe({ ...base, duration: 30 });
  assert.match(short, /one call is enough/);
  assert.ok(!/STRUCTURE/.test(short), 'the long-video template must not appear for short videos');
  assert.ok(short.split('\n').length <= 3, `short-video text should be very short; got ${short.split('\n').length} lines`);
});

test('formatProbe: no ASR mention when a subtitle track exists (free and the most accurate)', async () => {
  const { formatProbe } = await import('../src/storyboard/pipeline.js');
  const text = await formatProbe({
    width: 1920, height: 1080, fps: 24, aspect: 16 / 9, rotation: 0,
    videoCodec: 'h264', container: 'mp4', hasAudio: true, audioCodec: 'aac',
    hasSubtitle: true, path: 'a.mp4', duration: 300,
  });
  assert.ok(!/transcription is OFF/.test(text), 'with a subtitle track there should be no ASR complaint');
});

/**
 * With no key configured, probe must say up front that transcription will not happen; otherwise
 * the model reads "must come from ASR" as "transcript is coming", ends up with a silent empty
 * manifest — and no step in between tells it why.
 */
test('formatProbe: with no subtitle track and no key, it must say outright that transcription will not happen', async () => {
  const { formatProbe } = await import('../src/storyboard/pipeline.js');
  const prevKey = process.env.DSH_ASR_KEY;
  const prevBase = process.env.DSH_ASR_BASE_URL;
  const prevHome = process.env.DSH_HOME;
  delete process.env.DSH_ASR_KEY;
  delete process.env.DSH_ASR_BASE_URL;
  // Isolate local config: on dev machines ~/.dsh/asr.json often points at a local ASR, and reading
  // it would defeat this case
  const emptyHome = await mkdtemp(join(tmpdir(), 'dsh-home-'));
  process.env.DSH_HOME = emptyHome;
  try {
    const text = await formatProbe({
      width: 1920, height: 1080, fps: 24, aspect: 16 / 9, rotation: 0,
      videoCodec: 'h264', container: 'mp4', hasAudio: true, audioCodec: 'aac',
      hasSubtitle: false, path: 'a.mp4', duration: 300,
    });
    assert.match(text, /transcription is OFF/);
    assert.match(text, /NOT attempted/);
  } finally {
    if (prevKey !== undefined) process.env.DSH_ASR_KEY = prevKey;
    if (prevBase !== undefined) process.env.DSH_ASR_BASE_URL = prevBase;
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
    await rm(emptyHome, { recursive: true, force: true }).catch(() => {});
  }
});

test('manifest: with no ASR key, report "not run" instead of "no dialogue"', { skip: !hasFfmpeg }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tr-nokey-'));
  try {
    // Clip with an audio track and no subtitle track: sound exists but no cloud key — the old logic
    // wrote "ASR ran and found no speech"
    const out = join(dir, 'a.mp4');
    await run(DEFAULT_FFMPEG, ['-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=0x203040:s=320x180:r=25:d=3',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', out]);

    const prevKey = process.env.DSH_ASR_KEY;
    const prevBase = process.env.DSH_ASR_BASE_URL;
    const prevHome = process.env.DSH_HOME;
    delete process.env.DSH_ASR_KEY;
    delete process.env.DSH_ASR_BASE_URL;
    // Isolate the local asr.json too: a local service needs no key, and without isolation this would
    // really transcribe
    const emptyHome2 = await mkdtemp(join(tmpdir(), 'dsh-home2-'));
    process.env.DSH_HOME = emptyHome2;
    let r;
    try {
      r = await runStoryboard({ input: out, maxFrames: 2, cache: false, asrKey: null });
    } finally {
      if (prevKey !== undefined) process.env.DSH_ASR_KEY = prevKey;
      if (prevBase !== undefined) process.env.DSH_ASR_BASE_URL = prevBase;
      if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
      await rm(emptyHome2, { recursive: true, force: true }).catch(() => {});
    }

    assert.equal(r.transcript.source, 'no-key');
    const text = formatManifest(r);
    assert.match(text, /NOT attempted/);
    assert.ok(!/ASR ran and found no speech/.test(text), 'when it did not run, it must not claim "ran and heard nothing"');
    assert.ok(!/may be misheard/.test(text), 'when it did not run, "may be misheard" must not appear');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- External transcript */

test('transcriptFile: with a transcript given, ASR is skipped and it works without an audio track', { skip: !hasFfmpeg }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tf-pipe-'));
  try {
    const file = await makeFixture(dir);
    const srt = join(dir, 'a.srt');
    await writeFile(srt, '1\n00:00:00,500 --> 00:00:02,000\nfirst line from file\n\n' +
      '2\n00:00:02,000 --> 00:00:04,000\nsecond line\n', 'utf8');
    const r = await runStoryboard({ input: file, maxFrames: 4, transcriptFile: srt, cache: false });
    assert.equal(r.transcript.source, 'file');
    assert.equal(r.transcript.segments, 2);
    assert.equal(r.transcript.chars, 31);
    assert.equal(r.transcript.model, 'file:srt');
    // Key point: the fixture has no audio track; the old logic fell through to no-audio.
    // An explicit file must override it
    assert.match(formatManifest(r), /first line from file/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('transcriptFile: window stats count only in-window lines; whole-video chars are not divided by the window', { skip: !hasFfmpeg }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tf-window-'));
  try {
    const file = await makeFixture(dir);
    const srt = join(dir, 'long.srt');
    await writeFile(srt, '1\n00:00:00,000 --> 00:00:02,000\n' + 'A'.repeat(60) + '\n\n' +
      '2\n00:00:02,000 --> 00:00:04,000\nABCD\n', 'utf8');
    const r = await runStoryboard({
      input: file, from: 2, to: 4, maxFrames: 4, transcriptFile: srt, cache: false,
    });
    assert.equal(r.transcript.segments, 1, 'only the second segment should remain inside the window');
    assert.equal(r.transcript.chars, 4, 'the 60 chars outside the window must not be counted');
    assert.equal(r.transcript.charsPerSec, 2, '4 chars / 2 seconds');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('transcriptFile: a missing file is marked file-failed without failing the whole call', { skip: !hasFfmpeg }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tf-pipe2-'));
  try {
    const file = await makeFixture(dir);
    const r = await runStoryboard({
      input: file, maxFrames: 4, transcriptFile: join(dir, 'nope.srt'), cache: false,
    });
    assert.equal(r.transcript.source, 'file-failed');
    assert.match(r.transcript.error, /ENOENT|no such file/i);
    assert.ok(r.sheets.length > 0, 'a transcript failure must not affect image output');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('formatRemoteProbe: states what was not downloaded yet and the next step', async () => {
  const { formatRemoteProbe } = await import('../src/storyboard/pipeline.js');
  const text = formatRemoteProbe({
    url: 'https://www.bilibili.com/video/BV1xx', title: 'Sample', duration: 90,
    heights: [360, 480, 720, 1080], maxHeight: 1080, auth: 'cookies',
  });
  assert.match(text, /available: 360p, 480p, 720p, 1080p \(max 1080p\)/);
  assert.match(text, /nothing was downloaded yet/);
  assert.match(text, /video_zoom then reads the original stream at 1080p/);
});

test('formatRemoteProbe: anonymous mode clearly warns the resolution is not guaranteed', async () => {
  const { formatRemoteProbe } = await import('../src/storyboard/pipeline.js');
  const text = formatRemoteProbe({
    url: 'https://x/y', title: null, duration: 10, heights: [360], maxHeight: 360, auth: 'anonymous',
  });
  assert.match(text, /auth: anonymous \(resolution not guaranteed\)/);
});

/* ---------------------------------------------------------------- Per-window re-judgment */

const fps25 = 25;
// One cut every 4 frames (6.25 cuts/s at 25fps) — the density typical of flash cutting; one every
// 2 frames gets dense enough to be indistinguishable from camera motion (degraded flags motion),
// which is not what this test verifies.
const gapFrames = (n, score, from = 0) => Array.from({ length: n }, (_, i) => ({
  t: from + i / fps25, score: i % 4 === 3 ? score : 3,
}));
const smooth = (n, score, from = 0) => Array.from({ length: n }, (_, i) => ({
  t: from + i / fps25, score,
}));

test('refineCutsByWindow: flash-cut windows get refined; camera-pan windows stay coarse', async () => {
  const { refineCutsByWindow } = await import('../src/storyboard/pipeline.js');
  // 0-2s: a cut every two frames at score 70 (real editing); 2-4s: changing every frame but only 15 (camera pan)
  const stats = [...gapFrames(50, 70, 0), ...smooth(50, 15, 2)];
  const coarse = [{ t: 0.5, score: 70 }, { t: 4.9, score: 15 }];
  const r = refineCutsByWindow({ stats, fps: fps25, coarseCuts: coarse, winStart: 0, winDur: 4, winSec: 2 });
  const inFlash = r.cuts.filter((c) => c.t < 2).length;
  const inPan = r.cuts.filter((c) => c.t >= 2).length;
  assert.ok(inFlash >= 10, `the flash window should refine into many cuts; got ${inFlash}`);
  assert.ok(inPan <= 2, `the pan window must not be refined; got ${inPan}`);
  assert.equal(r.refined.length, 1);
  assert.equal(r.refined[0].from, 0);
});

test('refineCutsByWindow: the adoption threshold stays absolute (a relative baseline mistakes on-twos for cuts)', async () => {
  const { refineCutsByWindow } = await import('../src/storyboard/pipeline.js');
  // Score 20 with an in-window norm of 3: a relative rule would adopt it (6.7x jump), but that is
  // exactly the window class that broke the concept-PV case — a 20-point "jump" in animation is
  // usually just a swapped frame. Prefer under-reporting: the hard 25 threshold.
  const quiet = gapFrames(50, 20, 0);
  const r1 = refineCutsByWindow({
    stats: quiet, fps: fps25, coarseCuts: [{ t: 0.5, score: 20 }], winStart: 0, winDur: 2, winSec: 2,
  });
  assert.equal(r1.refined.length, 0, 'score 20 is not sharp enough; it must not be adopted');
  assert.equal(r1.cuts.length, 1, 'the coarse result must be kept');

  // A real big jump (score 70) is still adopted
  const loud = gapFrames(50, 70, 0);
  const r2 = refineCutsByWindow({
    stats: loud, fps: fps25, coarseCuts: [{ t: 0.5, score: 70 }], winStart: 0, winDur: 2, winSec: 2,
  });
  assert.equal(r2.refined.length, 1, 'score 70 should be adopted');
  assert.ok(r2.cuts.length >= 10, `it should refine into multiple cuts; got ${r2.cuts.length}`);
});

test('e2e: cells:1 really yields one frame — no 2x2 spread, and the manifest does not lie', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);
  const cuts = Array.from({ length: 9 }, (_, i) => ({ t: 0.2 + i * 0.2, score: 50 }));
  const r = await runStoryboard({
    input: file, from: 0, to: 2, maxFrames: 1, encode: false,
    precomputed: { cuts, summary: { p90: 50 }, threshold: 5 },
  });
  assert.equal(r.sheets[0].cells.length, 1, 'maxFrames:1 must produce exactly 1 frame');
  const cell = r.sheets[0].cells[0];
  assert.equal(cell.sub, undefined, 'the new architecture has no in-cell spread; always one frame per cell');
  assert.ok(Number.isFinite(cell.t_frame), 'a single frame must carry frame@');
  const text = formatManifest(r);
  assert.match(text, /grid="1 frames on 1 image\(s\)"/);
});


/**
 * Regression guard for near-static footage.
 *
 * This test guards against "the function was written but never wired up" mistakes: spikeCuts
 * landed in 9adba94 with green unit tests, but the pipeline never called it — so a pure
 * slide-deck video found zero cuts (confirmed by a user).
 * Below we build footage that "barely moves, with one small box appearing at second 2":
 * invisible to absolute thresholds, visible to the relative baseline.
 */
test('e2e: near-static footage (slide-deck style) still finds its cut', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-static-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, 'static.mp4');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  await promisify(execFile)('ffmpeg', [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=0x101010:s=320x180:r=25:d=6',
    // At second 2 a block of ~8% of the frame appears (like a line of text changing on a slide).
    // Measured: this class peaks at only ~12, so absolute thresholds of 12-15 miss it; the relative
    // baseline catches it.
    '-vf', "drawbox=x=160:y=80:w=90:h=50:color=0xffee66:t=fill:enable='gte(t,2)'",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', out,
  ]);
  const r = await runStoryboard({ input: out, maxFrames: 2, encode: false, transcript: 'off', cache: false });
  assert.ok(r.cuts.length >= 1, `small changes on near-static footage should be caught; got ${r.cuts.length} cuts`);
  assert.ok(r.cuts.some((c) => Math.abs(c.t - 2) < 0.6), `the cut should land near second 2; got ${r.cuts.map((c) => c.t.toFixed(2))}`);
});

test('e2e invariant: frames drawn in sheets == frames the planner reports', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);

  for (const cells of [0, 4, 9, 16]) {
    const r = await runStoryboard({ input: file, cells, pick: 'sharp' });
    const drawn = r.sheets.flatMap((s) => s.cells)
      .reduce((n, c) => n + (c.sub ? c.sub * c.sub : 1), 0);
    assert.equal(r.plan.frames, drawn,
      `cells=${cells}: planner says ${r.plan.frames} frames, actually drew ${drawn}`);
  }
});

test('e2e invariant: after sheet packing, time coverage and order stay unchanged', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);

  const r = await runStoryboard({ input: file, maxFrames: 0, pick: 'sharp' });
  const cells = r.sheets.flatMap((s) => s.cells);
  // order: start times strictly increasing
  for (let i = 1; i < cells.length; i++) {
    assert.ok(cells[i].t_start >= cells[i - 1].t_start, `cell ${i} moved backwards in time`);
  }
  // coverage: the first cell starts at the window start, the last ends at the window end
  assert.equal(cells[0].t_start, r.window.from);
  assert.ok(Math.abs(cells[cells.length - 1].t_end - r.window.to) < 0.05,
    'the tail does not cover up to the window end');
  // no overlaps, no gaps
  for (let i = 1; i < cells.length; i++) {
    assert.ok(Math.abs(cells[i].t_start - cells[i - 1].t_end) < 1e-6, `cell ${i} is not contiguous with the previous one`);
  }
});

test('e2e: from + segment alone infers the window and echoes progress in the result', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);
  const r = await runStoryboard({
    input: file, from: 1, segment: 4, maxFrames: 4, encode: false,
  });
  assert.equal(r.window.from, 1);
  assert.ok(r.window.to <= 5.01, `segment 4 should end at second 5; got ${r.window.to}`);
  assert.equal(r.segment.sec, 4);
  assert.equal(r.segment.index, 1);
  assert.equal(r.segment.total, 2);
  const text = formatManifest(r);
  assert.match(text, /segment 1\/2 · \d+% watched/);
  assert.match(text, /next: from=5/);
});


test('e2e: with from>0 the cell table stores absolute times and never adds the window start twice (issue #37)', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  const prev = process.env.DSH_VIDEO_CACHE_DIR;
  process.env.DSH_VIDEO_CACHE_DIR = dir;
  t.after(async () => {
    if (prev === undefined) delete process.env.DSH_VIDEO_CACHE_DIR;
    else process.env.DSH_VIDEO_CACHE_DIR = prev;
    await rm(dir, { recursive: true, force: true });
  });
  const file = await makeFixture(dir);
  const r = await runStoryboard({ input: file, from: 2, to: 4, maxFrames: 2, encode: false });
  const cell = r.sheets[0].cells[0];
  assert.ok(cell.t_start >= 1.9 && cell.t_start < 2.2,
    `t_start should be absolute 2s; got ${cell.t_start} (window start added twice)`);
  const hit = await lookupCell(file, 1);
  assert.ok(hit, 'the cell table should have been written');
  assert.equal(hit.from, cell.t_start, 'the cell table value must equal t_start; from must not be added again');
});

test('refineCutsByWindow: periodic frame deltas of step-shot animation (on twos) are not cuts', async () => {
  const { refineCutsByWindow } = await import('../src/storyboard/pipeline.js');
  // Reproduces the concept-PV measurements: mostly static across the window (mean 5-8), yet the
  // picture swaps every 2 frames — 20 "peaks" in 8 seconds, while sampled frames show a coin
  // moving within one shot. Live-action editing never cuts every 2 frames, so it is not adopted.
  const stats = [];
  for (let i = 0; i < 8 * fps25; i++) stats.push({ t: i / fps25, score: i % 2 ? 46 : 1.2 });
  const r = refineCutsByWindow({
    stats, fps: fps25, coarseCuts: [{ t: 1, score: 46 }], winStart: 0, winDur: 8, winSec: 8,
  });
  assert.equal(r.refined.length, 0, 'on-twos are not cuts');
  assert.equal(r.cuts.length, 1, 'keep the coarse result');

  // Same density but every 4 frames (0.16s) — that IS real fast cutting and should be adopted
  const real = [];
  for (let i = 0; i < 8 * fps25; i++) real.push({ t: i / fps25, score: i % 4 === 0 ? 46 : 1.2 });
  const r2 = refineCutsByWindow({
    stats: real, fps: fps25, coarseCuts: [{ t: 1, score: 46 }], winStart: 0, winDur: 8, winSec: 8,
  });
  assert.ok(r2.cuts.length >= 20, `cutting every 4 frames should be counted; got ${r2.cuts.length}`);
});

test('plugin wiring: without a host attachments service, apply still succeeds and tools still register', async (t) => {
  const host = join(homedir(), '.dsh/profiles/node_modules/@deepseek-ai/dsh-tools/lib/index.js');
  if (!existsSync(host)) return t.skip('no local DSH install (@deepseek-ai/dsh-tools)');
  if (!process.env.DSH_TOOLS_PATH) process.env.DSH_TOOLS_PATH = host;
  const { apply } = await import('../src/index.js');

  const registered = [];
  // Deliberately no attachments — the real shape when "the host is older / this bundle was not
  // enabled". This used to hang forever in cordis dependency waiting; now it must register
  // normally and only degrade image submission.
  const ctx = {
    tools: { register: (tool) => { registered.push(tool); return () => {}; } },
  };
  const dispose = await apply(ctx);
  assert.equal(typeof dispose, 'function');
  assert.ok(registered.length >= 5, `at least 5 tools should register; got ${registered.length}`);
  assert.ok(registered.some((t) => t.name === 'video_storyboard'));
});

test('e2e: planOnly (dryRun) only scans + lays out — no images, no transcription — and reports each tier cost', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);

  const r = await runStoryboard({ input: file, planOnly: true });
  assert.equal(r.planOnly, true);
  assert.deepEqual(r.sheets, [], 'a dry run must not produce a single image');
  assert.equal(r.variants.length, 4, 'compact/standard/full + skim');
  const names = r.variants.map((v) => v.name);
  assert.deepEqual(names, ['compact', 'standard', 'full', 'skim']);
  for (const v of r.variants) {
    assert.ok(v.bins >= 1 && v.minW > 0 && v.minH > 0, `${v.name}'s cost was not computed`);
    assert.ok(v.readability, `${v.name} missing readability`);
  }
  // A higher tier means larger cells: full's smallest cell is no smaller than compact's
  const full = r.variants.find((v) => v.name === 'full');
  const compact = r.variants.find((v) => v.name === 'compact');
  assert.ok(full.minW >= compact.minW);

  const text = formatPlanPreview(r);
  assert.match(text, /image="none \(dry run\)"/);
  assert.match(text, /cuts="\d+ \(avg /, 'the cut count must be there — it is what the model picks a tier on');
  assert.match(text, /recommended: \*\*(compact|standard|full)\*\*/);
  assert.match(text, /duration budget/, 'the sheet budget must be spelled out');
  assert.ok(!/tokens="\d+ \(\d+\/img/.test(text), 'a dry run must not report tokens that would be spent');
});

test('e2e: strategy=auto squeezes the sheet count by duration and writes all three tier costs into the manifest', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);

  const r = await runStoryboard({ input: file, strategy: 'auto' });
  assert.ok(r.plan.auto, 'auto must report "what was chosen and what the others would cost"');
  assert.ok(['compact', 'standard', 'full'].includes(r.plan.strategy), `chosen tier invalid: ${r.plan.strategy}`);
  assert.equal(r.plan.auto.options.length, 3);
  assert.equal(r.plan.auto.chosen, r.plan.strategy);
  // a 6-second clip's budget = 1 sheet (autoSheetCap(6) = 1)
  assert.equal(r.plan.auto.targetCap, 1);
  assert.ok(r.sheets.length <= 1, `the budget is 1 sheet; got ${r.sheets.length}`);

  const text = formatManifest(r);
  assert.match(text, /size policy: auto chose/);
  // The label was shortened from "same window under the other policies" to "other policies"
  // (resent every round; saves tokens);
  // but the three-tier costs plus the "full is expensive" warning must survive, or next round the
  // model is back to guessing.
  assert.match(text, /^other policies: /m);
  assert.match(text, /full=/, 'all three tier costs must be listed, or the model guesses again next round');
  assert.match(text, /"full" is the expensive one/, 'the full-is-expensive warning must not be deleted along with the prose');
});

test('auto: sheet squeezing still runs when maxSheets is absent (capSheets falls back to Infinity; never test >0)', async (t) => {
  // Hit-in-practice pit: when "the caller did not set one", capSheets falls back to Infinity while
  // the check read `capSheets > 0` — Infinity > 0 is true, so limit=Infinity and the whole sheet
  // squeeze was skipped; "sheets follow duration" never took effect.
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);

  const r = await runStoryboard({ input: file, strategy: 'auto' });
  const a = r.plan.auto;
  assert.ok(a, 'auto must report its plan');
  // Squeezing only happens when the budget was truly exceeded: either squeezed in (capSheets>0)
  // or readability yielded (relaxed)
  if (r.plan.sheets > a.targetCap) {
    assert.ok(a.capSheets > 0 || a.relaxed,
      `over the ${a.targetCap}-sheet budget (got ${r.plan.sheets}) with no squeeze trace: capSheets=${a.capSheets}`);
  }
  // When relaxed, skim's price must be present, or "ask whether to skim" never got asked
  if (a.relaxed) {
    assert.ok(Number.isFinite(a.relaxed.skimBins) && a.relaxed.skimBins > 0,
      'relaxed must report the skim sheet count');
    assert.match(formatManifest(r), /strategy:"skim" is ≤\d+ image/);
  }
});

test('formatPlanPreview: when the budget is pushed back by readability, it must not still say "-> 1 image"', async () => {
  // Short windows (<90s) default to "-> 1 image"; once auto falls back to multiple sheets because
  // cells got too small, that sentence becomes a lie (a 56-cut 25s flash edit once reported
  // 1 sheet and produced 4).
  const variants = [
    { name: 'compact', bins: 1, minW: 100, minH: 54, readability: 'composition' },
    { name: 'standard', bins: 3, minW: 114, minH: 54, readability: 'composition' },
    { name: 'full', bins: 4, minW: 133, minH: 75, readability: 'composition' },
  ];
  const base = { info: { path: 'C:/x/short.mp4', duration: 25 }, window: { duration: 25, from: 0, to: 25 }, variants };
  const relaxedPlan = {
    sheets: 4, frames: 63, cells: 16, produced: 63, canvas: { width: 800, height: 450 },
    auto: {
      chosen: 'full', targetCap: 1, capSheets: 0, options: [],
      relaxed: { targetCap: 1, triedBins: 2, keptBins: 4, cuts: 56 },
    },
  };
  const text = formatPlanPreview({ ...base, plan: relaxedPlan });
  assert.ok(!/→ \*\*1 image\*\*/.test(text), 'once fallen back to multiple sheets, "1 image" must not be written');
  assert.match(text, /kept \*\*4\*\*/, 'it must state how many sheets were actually delivered');

  // A short window without relaxed still says 1 sheet (that copy is correct on its own)
  const okPlan = {
    sheets: 1, frames: 9, cells: 9, produced: 9, canvas: { width: 800, height: 450 },
    auto: { chosen: 'compact', targetCap: 1, capSheets: 0, options: [] },
  };
  assert.match(formatPlanPreview({ ...base, plan: okPlan }), /→ \*\*1 image\*\*/);
});

/**
 * A pit discovered only after lnn became the default: the `precomputed` contract is "cuts come
 * from the caller, no stage runs" (`cuts.js:resolveCuts`), but model takeover happens after that —
 * unchecked, the 2 injected cuts get swapped for the model's dozen (measured 2 -> 12).
 */
test('e2e: precomputed cuts must not be taken over by the model (even with default lnn)', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pre-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);

  const r = await runStoryboard({
    input: file, transcript: 'off', audioStrip: false, encode: false,
    cache: false, maxFrames: 4, sceneDetector: 'lnn',
    // the fixture is only 6s — injected points must land inside the window, or "window filtering"
    // clears them first and takeover is never exercised
    precomputed: { cuts: [{ t: 1 }, { t: 4 }], summary: { frames: 0, p90: 0 }, threshold: 12 },
  });
  assert.deepEqual(r.cuts.map((c) => c.t), [1, 4], 'the injected cuts must come out unchanged');
  assert.equal(r.sceneDetector.applied, 'hsv', 'without takeover it must not claim takeover');
  assert.match(r.sceneDetector.note, /precomputed/, 'it must state why the model did not run');
});

/**
 * `sceneNote` is the config-layer notice ("unrecognized algorithm name in your config; running as
 * lnn this time"). board used to pass only the normalized mode and dropped this notice — the user
 * changed the config, nothing happened, and the manifest said not a word. This pins "whatever
 * comes in must appear in the manifest".
 */
test('e2e: the config-layer sceneNote must land on the manifest note (not a silent downgrade)', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-scenenote-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeFixture(dir);

  const r = await runStoryboard({
    input: file, transcript: 'off', audioStrip: false, encode: false,
    cache: false, maxFrames: 4, sceneDetector: 'lnn',
    sceneNote: 'Unrecognized sceneDetector: canny; running as lnn this time',
    precomputed: { cuts: [{ t: 1 }], summary: { frames: 0, p90: 0 }, threshold: 12 },
  });
  assert.match(r.sceneDetector.note, /canny/, 'the misspelled config name must appear in the manifest');
  assert.match(r.sceneDetector.note, /lnn/);
});

/* ---------------------------------------------------------------- Hi-res frame grab crop policy */

/**
 * The bug fixed in this change: `video_zoom` spliced the contentBox from the SCAN copy's
 * coordinate system into the hi-res stream filter — grabbing just the top-left region and scaling
 * it up (2.25x portrait, 3.00x landscape).
 *
 * Both ends are tested below:
 *  - the `prepareRemoteCrop` branch (pure decision; a local file plays "hi-res source", no network);
 *  - `runStoryboard` end to end: the hi-res source hides a marker the scan copy lacks, visible
 *    only if the hi-res stream was really used.
 */

/** Black background + white content in the middle + optional red marks; builds "letterboxed" footage */
async function makeBoxedVideo(file, [w, h], rect, marks = [], secs = 2) {
  const filters = [`drawbox=x=${rect.x}:y=${rect.y}:w=${rect.w}:h=${rect.h}:color=white@1:t=fill`];
  for (const m of marks) {
    filters.push(`drawbox=x=${m.x}:y=${m.y}:w=${m.w}:h=${m.h}:color=${m.color ?? 'red'}@1:t=fill`);
  }
  await run(DEFAULT_FFMPEG, [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=black:s=${w}x${h}:r=10:d=${secs}`,
    '-vf', filters.join(','), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file,
  ]);
  return file;
}

/** White background + top-left red block + optional magenta mark bottom-right: full-frame footage */
async function makeFullVideo(file, [w, h], withMarker, secs = 2) {
  const filters = [
    `drawbox=x=${Math.round(w * 0.05)}:y=${Math.round(h * 0.05)}:w=${Math.round(w * 0.05)}:h=${Math.round(h * 0.05)}:color=red@1:t=fill`,
  ];
  if (withMarker) {
    filters.push(`drawbox=x=${w - Math.round(w * 0.05)}:y=${h - Math.round(h * 0.05)}:w=${Math.round(w * 0.04)}:h=${Math.round(h * 0.04)}:color=magenta@1:t=fill`);
  }
  await run(DEFAULT_FFMPEG, [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=white:s=${w}x${h}:r=10:d=${secs}`,
    '-vf', filters.join(','), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file,
  ]);
  return file;
}

function countColor(sheet, pred) {
  const { buffer, width, height } = sheet;
  let n = 0;
  for (let i = 0; i < width * height * 3; i += 3) {
    if (pred(buffer[i], buffer[i + 1], buffer[i + 2])) n += 1;
  }
  return n;
}

const isMagenta = (r, g, b) => r > 140 && g < 110 && b > 140;
const isRed = (r, g, b) => r > 140 && g < 110 && b < 110;

test('prepareRemoteCrop: no hi-res source / scan copy without letterbox -> no probing, plain cover', async () => {
  const noRemote = await prepareRemoteCrop({
    remoteFrame: null, contentBox: { x: 0, y: 0, w: 640, h: 360 }, viewAspect: 16 / 9,
  });
  assert.deepEqual(noRemote, { remoteCrop: null, remoteFit: 'cover' });

  // Full frame + a definitely nonexistent URI: actually probing would take time/fail and land on
  // contain; returning cover here proves "no letterbox, no probing"
  const fullFrame = await prepareRemoteCrop({
    remoteFrame: { uri: join(tmpdir(), 'definitely-missing-zoom.mp4'), http: null },
    contentBox: { x: 0, y: 0, w: 640, h: 360 },
    padX: 0, padY: 0,
    viewAspect: 16 / 9,
  });
  assert.deepEqual(fullFrame, { remoteCrop: null, remoteFit: 'cover' });
});

test('prepareRemoteCrop: scan copy letterboxed but hi-res probing fails -> contain to be safe', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const strategy = await prepareRemoteCrop({
    remoteFrame: { uri: join(tmpdir(), 'definitely-missing-zoom.mp4'), http: null },
    contentBox: { x: 160, y: 0, w: 320, h: 360 },
    padX: 0.5, padY: 0,
    viewAspect: 320 / 360,
  });
  assert.deepEqual(strategy, { remoteCrop: null, remoteFit: 'contain' });
});

test('prepareRemoteCrop: the box is re-measured on the hi-res stream (not scaled from the scan box)', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-remote-box-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // hi-res: black pillars left/right + 960x1080 content centered (same ratio as the 320x360 scan
  // copy, different coordinates)
  const hd = await makeBoxedVideo(join(dir, 'hd-boxed.mp4'), [1920, 1080], { x: 480, y: 0, w: 960, h: 1080 });

  const strategy = await prepareRemoteCrop({
    remoteFrame: { uri: hd, http: null },
    contentBox: { x: 160, y: 0, w: 320, h: 360 },
    padX: 0.5, padY: 0,
    viewAspect: 320 / 360,
    duration: 2,
  });
  assert.equal(strategy.remoteFit, 'cover');
  assert.ok(strategy.remoteCrop, 'with real letterbox on the hi-res stream, a box in hi-res coordinates must be returned');
  assert.ok(Math.abs(strategy.remoteCrop.w - 960) <= 4, `hi-res box width should be ~960; got ${strategy.remoteCrop.w}`);
  assert.ok(Math.abs(strategy.remoteCrop.x - 480) <= 4, `hi-res box origin should be ~480; got ${strategy.remoteCrop.x}`);
});

test('prepareRemoteCrop: hi-res content ratio mismatches the layout -> contain', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-remote-mismatch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // hi-res is 2.37:1 wide content while the scan layout is 8:9 narrow -> its box cannot be reused
  const hd = await makeBoxedVideo(join(dir, 'hd-wide.mp4'), [1920, 1080], { x: 0, y: 135, w: 1920, h: 810 });

  const strategy = await prepareRemoteCrop({
    remoteFrame: { uri: hd, http: null },
    contentBox: { x: 160, y: 0, w: 320, h: 360 },
    padX: 0.5, padY: 0,
    viewAspect: 320 / 360,
    duration: 2,
  });
  assert.deepEqual(strategy, { remoteCrop: null, remoteFit: 'contain' });
});

test('e2e: full-frame scan + hi-res URL -> the hi-res-only marker must appear in the final image', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-hd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const scan = await makeFullVideo(join(dir, 'scan.mp4'), [640, 360], false);
  const hd = await makeFullVideo(join(dir, 'hd.mp4'), [1920, 1080], true);

  const r = await runStoryboard({
    input: scan, frameSource: { uri: hd, http: null },
    transcript: 'off', audioStrip: false, encode: false, cache: false,
    maxFrames: 2, burn: 'none',
  });
  const sheet = r.sheets[0];
  assert.equal(sheet.buffer.length, sheet.width * sheet.height * 3);
  assert.ok(countColor(sheet, isMagenta) > 0,
    'the bottom-right magenta mark exists only in the 1080p stream; it appearing = hi-res frames really used and not cropped by the scan box');
  assert.ok(countColor(sheet, isRed) > 0, 'the top-left red block must be there too');
});

test('e2e: letterboxed footage -> the box is measured afresh on the hi-res stream and no content is cut off', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pipe-hd-boxed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // scan: black pillars left/right, 320x360 content, one red mark near each content edge
  const scan = await makeBoxedVideo(join(dir, 'scan.mp4'), [640, 360], { x: 160, y: 0, w: 320, h: 360 }, [
    { x: 168, y: 20, w: 20, h: 40 }, { x: 452, y: 300, w: 20, h: 40 },
  ]);
  // hi-res: same ratio but 960x1080 content centered; marks scaled to the same relative positions
  const hd = await makeBoxedVideo(join(dir, 'hd.mp4'), [1920, 1080], { x: 480, y: 0, w: 960, h: 1080 }, [
    { x: 504, y: 60, w: 60, h: 120 }, { x: 1356, y: 900, w: 60, h: 120 },
  ]);

  const r = await runStoryboard({
    input: scan, frameSource: { uri: hd, http: null },
    transcript: 'off', audioStrip: false, encode: false, cache: false,
    maxFrames: 2, burn: 'none',
  });
  const sheet = r.sheets[0];
  // both edge marks present = the hi-res box did not clip content edges (reusing the scan box would
  // leave only the left half; the right mark vanishes)
  assert.ok(countColor(sheet, isRed) >= 2,
    `both red edge marks should survive; got ${countColor(sheet, isRed)} red pixels`);
});
