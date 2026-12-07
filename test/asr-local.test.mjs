/**
 * asr-local.test.mjs — exercise the ASR client against a **local fake server**: no key, no model.
 *
 * The value of this layer: it cleanly separates "is our side correct" from "is the server up".
 * If deployment on a real machine fails, whether this suite passes tells client bug from server
 * problem instantly.
 *
 * It also pins the contract any server must satisfy (see docs/ASR-CONTRACT.md).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import {
  ASR_DEFAULTS, applyTermMap, canTranscribe, chunkWindows, describeAsrTarget, filterSuspectSegments,
  mergeSegments, needsCloudKey, resolveAsrConfig, transcribe, transcribeLong,
} from '../src/storyboard/asr.js';
import { DEFAULT_FFMPEG } from '../src/storyboard/probe.js';

const run = promisify(execFile);
let hasFfmpeg = false;
try { await run(DEFAULT_FFMPEG, ['-version']); hasFfmpeg = true; } catch { /* none */ }

/** Start a minimal OpenAI-compatible transcription server, recording each request */
async function startFakeAsr(handler) {
  const seen = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    seen.push({
      url: req.url,
      auth: req.headers.authorization,
      contentType: req.headers['content-type'] ?? '',
      bytes: body.length,
      body: body.toString('latin1'),   // used for assertions on multipart fields
    });
    const { status = 200, json } = handler(req, body);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(json));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}/v1`, seen, close: () => new Promise((r) => server.close(r)) };
}

async function makeAudio(dir) {
  const out = join(dir, 'a.m4a');
  await run(DEFAULT_FFMPEG, ['-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12', '-c:a', 'aac', out]);
  return out;
}

test('ASR client: parses verbose_json and shifts timecodes back by the window start', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-asr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeAudio(dir);

  const fake = await startFakeAsr(() => ({
    json: {
      text: '第一句。第二句。',
      language: 'zh',
      segments: [
        { start: 0.0, end: 1.2, text: '第一句。' },
        { start: 1.2, end: 2.4, text: '第二句。' },
      ],
    },
  }));
  t.after(() => fake.close());

  const result = await transcribe({
    input: file, start: 4, end: 10,
    baseUrl: fake.baseUrl, apiKey: 'test-key', model: 'fake-asr',
  });

  assert.equal(result.segments.length, 2);
  assert.equal(result.model, 'fake-asr');
  assert.equal(result.language, 'zh');
  // the server returns relative times; the client must add start
  assert.ok(Math.abs(result.segments[0].from - 4) < 1e-6, `got ${result.segments[0].from}`);
  assert.ok(Math.abs(result.segments[1].to - 6.4) < 1e-6, `got ${result.segments[1].to}`);

  // the request itself must be well-formed
  assert.equal(fake.seen.length, 1);
  assert.match(fake.seen[0].url, /\/v1\/audio\/transcriptions$/);
  assert.equal(fake.seen[0].auth, 'Bearer test-key');
  assert.match(fake.seen[0].contentType, /multipart\/form-data/);
  assert.ok(fake.seen[0].bytes > 1024, 'the audio must actually be uploaded');
});

test('ASR client: degrades to a single segment when the server only returns whole text', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-asr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeAudio(dir);

  const fake = await startFakeAsr(() => ({ json: { text: '整段一句话' } }));
  t.after(() => fake.close());

  const result = await transcribe({
    input: file, start: 2, end: 8, baseUrl: fake.baseUrl, apiKey: 'k',
  });
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].text, '整段一句话');
  assert.equal(result.segments[0].from, 2);
});

test('ASR client: throws on a server 4xx (so upper layers can mark asr-failed)', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-asr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeAudio(dir);

  const fake = await startFakeAsr(() => ({ status: 401, json: { error: 'bad key' } }));
  t.after(() => fake.close());

  await assert.rejects(
    () => transcribe({ input: file, baseUrl: fake.baseUrl, apiKey: 'bad' }),
    /ASR 401/,
  );
});

test('ASR client: cloud with no key configured → returns null without a request', async () => {
  // cloud endpoints require a key (otherwise always 401). Local services are exempt — see next test.
  const result = await transcribe({ input: 'whatever.mp4', baseUrl: 'https://api.example.com/v1', apiKey: null });
  assert.equal(result, null);
});

test('ASR client: sends configured hotwords as the hotword field', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeAudio(dir);
  const fake = await startFakeAsr(() => ({ json: { text: '测试', segments: [{ start: 0, end: 1, text: '测试' }] } }));
  t.after(() => fake.close());

  await transcribe({ input: file, baseUrl: fake.baseUrl, apiKey: 'x', hotwords: '像差 焦段' });
  const body = fake.seen.at(-1).body;
  assert.match(body, /name="hotword"/, 'the hotword field must be present');
  // in multipart the CJK text travels as raw UTF-8 and turns to mojibake via latin1; verify once
  // more through a Buffer
  const raw = Buffer.from(body, 'latin1').toString('utf8');
  assert.match(raw, /像差 焦段/);
});

test('ASR client: a local service with no configured key still makes the request (no fake key required)', async () => {
  // self-run FunASR does not check Authorization; forcing a key would tie "works or not" to the docs
  await assert.rejects(
    () => transcribe({ input: 'whatever.mp4', baseUrl: 'http://127.0.0.1:9/v1', apiKey: null }),
    /./,
    'should attempt the connection (and fail), not return null early',
  );
});

/**
 * These two tests lock **both sides of the same predicate**: `canTranscribe()` must share its
 * source of truth with `transcribe()`'s gate. A key-only check would misreport "local service is
 * running" as "will not transcribe" — the exact opposite of reality: the manifest would claim
 * "no key configured, will not transcribe" while the request really went out. Since 0.4.1 local
 * services need no key, so the predicate can only be "has a key or baseUrl points at localhost".
 */
test('canTranscribe / needsCloudKey: the predicate must match transcribe()\'s gate', () => {
  const cloud = { baseUrl: 'https://api.example.com/v1', keyEnv: '__NO_SUCH_ENV__' };
  const local = { baseUrl: 'http://127.0.0.1:8000/v1', keyEnv: '__NO_SUCH_ENV__' };

  assert.equal(needsCloudKey(cloud.baseUrl, undefined), true);
  assert.equal(needsCloudKey(local.baseUrl, undefined), false);

  assert.equal(canTranscribe(cloud, undefined), false, 'cloud without a key → will not transcribe');
  assert.equal(canTranscribe(cloud, 'k'), true);
  assert.equal(canTranscribe(local, undefined), true, 'a local service without a key still really sends the request');
  assert.equal(canTranscribe(local, null), true, 'explicit null only means "skip env"; local still runs');
});

test('transcribeLong: a local service without a key returns empty, not null (it really ran and heard nothing)', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-asr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeAudio(dir);

  // the service is up and returns zero segments — semantically "ran, heard nothing",
  // never reportable as "did not run"
  const fake = await startFakeAsr(() => ({ json: { text: '', segments: [] } }));
  t.after(() => fake.close());

  const r = await transcribeLong({
    input: file, start: 0, end: 12, maxChunk: 45,
    baseUrl: fake.baseUrl, apiKey: null, model: 'fake-asr',
  });
  assert.ok(r, 'the local service really was called; must not return null');
  assert.equal(r.empty, true, 'empty is the correct expression of "ran but got nothing"');
  assert.equal(fake.seen.length, 1, 'a request must really have been sent');
  assert.equal(fake.seen[0].auth, undefined, 'local services must not send Authorization');
});


/* ---------------------------------------------------------------- chunking and drift */

test('chunkWindows: respects the cap, tiles back-to-back, covers the whole span', () => {
  const w = chunkWindows({ start: 0, end: 100, maxChunk: 45 });
  assert.deepEqual(w.map((x) => [x.from, x.to]), [[0, 45], [45, 90], [90, 100]]);
});

test('chunkWindows: a single window when shorter than the cap', () => {
  assert.deepEqual(chunkWindows({ start: 10, end: 40, maxChunk: 45 }), [{ from: 10, to: 40 }]);
});

test('chunkWindows: cut points prefer silence midpoints (no splitting words)', () => {
  // a line sits exactly at the ideal 45s mark; silences are at 38.5–40.5
  const w = chunkWindows({
    start: 0, end: 100, maxChunk: 45,
    silences: [{ from: 38.5, to: 40.5 }, { from: 82, to: 84 }],
  });
  assert.deepEqual(w.map((x) => +x.to.toFixed(1)), [39.5, 83, 100]);
});

test('chunkWindows: ignores a too-close silence when the window would get too short (avoids fragment requests)', () => {
  // the silence at 3–4s is too close to the start; ignore it and use the fixed step
  const w = chunkWindows({ start: 0, end: 100, maxChunk: 45, silences: [{ from: 3, to: 4 }] });
  assert.equal(w[0].to, 45);
});

test('mergeSegments: adjacent duplicate text is kept once', () => {
  const merged = mergeSegments([
    { from: 0, to: 1, text: 'A' },
    { from: 0.9, to: 2, text: 'A' },
    { from: 2, to: 3, text: 'B' },
  ]);
  assert.deepEqual(merged.map((s) => s.text), ['A', 'B']);
  assert.equal(merged[0].to, 2, 'duplicates merge into one segment with the union of their spans');
});

/**
 * This fake server **reproduces the bug observed in the wild**: the longer the requested audio,
 * the more timecodes compress (SEACO-Paraformer measured 13s early at 299s ≈ 4.5%).
 * Without client-side chunking, long-audio timecodes would drift wholesale.
 */
function driftingHandler(req, body) {
  const duration = body.length / 32000;            // 16k mono, 16-bit
  const compress = duration > 6 ? 0.955 : 1;
  const segments = [];
  for (let t = 0; t + 1 <= Math.floor(duration); t += 1) {
    segments.push({ start: +(t * compress).toFixed(3), end: +((t + 1) * compress).toFixed(3), text: `t${t}` });
  }
  return { json: { text: segments.map((s) => s.text).join(''), segments, model: 'drift-fake', language: 'zh' } };
}

test('drift regression: a single long request drifts, chunking restores the timeline', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-asr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await makeAudio(dir);                 // 12s

  const fake = await startFakeAsr(driftingHandler);
  t.after(() => fake.close());

  // (1) a single 12s request (>6s) → the fake server compresses timecodes
  const single = await transcribe({ input: file, start: 0, end: 12, baseUrl: fake.baseUrl, apiKey: 'k' });
  const singleLast = single.segments.at(-1).from;
  assert.ok(singleLast < 10.7, `the drift must reproduce, got ${singleLast}`);

  // (2) chunked into 4s windows (<=6s) → no compression, timecodes land back
  const chunked = await transcribeLong({
    input: file, start: 0, end: 12, maxChunk: 4, baseUrl: fake.baseUrl, apiKey: 'k',
  });
  const chunkedLast = chunked.segments.at(-1).from;
  assert.ok(Math.abs(chunkedLast - 11) < 0.2, `after chunking the last segment should be ≈11s, got ${chunkedLast}`);
  assert.equal(chunked.chunks, 3);
  assert.equal(chunked.model, 'drift-fake', 'model must be backfilled from the server\'s actual id');
  // timecodes must be monotonic
  for (let i = 1; i < chunked.segments.length; i++) {
    assert.ok(chunked.segments[i].from >= chunked.segments[i - 1].from);
  }
});


/* ---------------------------------------------------------------- config resolution */

test('resolveAsrConfig: env vars take priority over asr.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cfg-'));
  await writeFile(join(dir, 'asr.json'), JSON.stringify({ baseUrl: 'http://file/v1', key: 'file-key', model: 'file-model' }));
  try {
    const env = { DSH_HOME: dir, DSH_ASR_BASE_URL: 'http://env/v1', DSH_ASR_KEY: 'env-key' };
    const cfg = resolveAsrConfig(env);
    assert.equal(cfg.baseUrl, 'http://env/v1');
    assert.equal(cfg.source, 'env');
    assert.equal(cfg.model, 'file-model', 'fields not overridden by env must fall through to the file');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveAsrConfig: reads $DSH_HOME/asr.json when env is unset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cfg-'));
  await writeFile(join(dir, 'asr.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:8000/v1', key: 'local-key' }));
  try {
    const cfg = resolveAsrConfig({ DSH_HOME: dir });
    assert.equal(cfg.baseUrl, 'http://127.0.0.1:8000/v1');
    assert.equal(cfg.fileKey, 'local-key');
    assert.equal(cfg.source, 'file');
    assert.ok(cfg.configPath.endsWith('asr.json'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveAsrConfig: falls back to defaults on broken JSON / missing file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cfg-'));
  await writeFile(join(dir, 'asr.json'), '{ broken');
  try {
    const cfg = resolveAsrConfig({ DSH_HOME: dir });
    assert.equal(cfg.source, 'default');
    assert.equal(cfg.baseUrl, 'https://api.siliconflow.cn/v1');
    assert.equal(cfg.fileKey, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('describeAsrTarget: names the target and config source but never the key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cfg-'));
  await writeFile(join(dir, 'asr.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:8000/v1', key: 'super-secret' }));
  try {
    const label = describeAsrTarget(resolveAsrConfig({ DSH_HOME: dir }));
    assert.match(label, /127\.0\.0\.1:8000/);
    assert.match(label, /config file/);
    assert.ok(!label.includes('super-secret'), 'the key must never reach the log');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- hallucination-segment filtering */

test('filterSuspectSegments: long span + very low chars/sec is judged a hallucination', () => {
  const { kept, dropped } = filterSuspectSegments([
    { from: 2.68, to: 5.42, text: '所以你连他也要忘记吗' },      // 9 chars / 2.74s = 3.3 chars/sec
    { from: 45.35, to: 74.33, text: 'the 的不个就是嗯。' },       // 8 chars / 29s = 0.28
    { from: 13.51, to: 32.35, text: '不多' },                    // 2 chars / 18.8s = 0.11
  ]);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].from, 2.68);
  assert.equal(dropped.length, 2);
  assert.equal(dropped[0].reason, 'music-like');
  assert.ok(dropped[0].charsPerSec < 0.8);
});

test('filterSuspectSegments: punctuation-only segments are dropped outright', () => {
  const { kept, dropped } = filterSuspectSegments([
    { from: 1, to: 2, text: '。' },
    { from: 3, to: 4, text: '  ' },
    { from: 5, to: 6, text: '正常一句' },
  ]);
  assert.equal(kept.length, 1);
  assert.equal(dropped.length, 2);
  assert.equal(dropped[0].reason, 'punctuation-only');
});

test('filterSuspectSegments: a normal long sentence is not falsely killed', () => {
  // 40 chars in 10s = 4 chars/sec, a normal speaking rate
  const { kept, dropped } = filterSuspectSegments([
    { from: 0, to: 10, text: '这一段话有四十个字用来验证正常语速不会被当成音乐噪声处理掉的情况' },
  ]);
  assert.equal(kept.length, 1);
  assert.equal(dropped.length, 0);
});

test('filterSuspectSegments: empty input does not explode', () => {
  assert.deepEqual(filterSuspectSegments([]), { kept: [], dropped: [] });
  assert.deepEqual(filterSuspectSegments(undefined), { kept: [], dropped: [] });
});

/* ---------------------------------------------------------------- term correction */

test('applyTermMap: deterministic substitution with counted replacements', () => {
  const { segments, replaced, touched } = applyTermMap([
    { from: 0, to: 1, text: '这个绘插很明显，绘插也是' },
    { from: 1, to: 2, text: '无关的一句' },
  ], { 绘插: '彗差' });
  assert.equal(replaced, 2);
  assert.equal(touched, 1);
  assert.equal(segments[0].text, '这个彗差很明显，彗差也是');
  assert.equal(segments[1].text, '无关的一句');
});

test('applyTermMap: longer terms win (a term vs its own shorter prefix)', () => {
  const { segments } = applyTermMap([{ from: 0, to: 1, text: '球差彗差像散' }],
    { 像: 'X', 像散: '像散(AST)' });
  assert.equal(segments[0].text, '球差彗差像散(AST)');
});

test('applyTermMap: empty dictionary / empty input does not explode', () => {
  assert.deepEqual(applyTermMap([], {}), { segments: [], replaced: 0, touched: 0 });
  assert.deepEqual(applyTermMap(undefined, undefined), { segments: [], replaced: 0, touched: 0 });
});

test('resolveAsrConfig: reads terms from asr.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cfg-'));
  await writeFile(join(dir, 'asr.json'), JSON.stringify({
    baseUrl: 'http://127.0.0.1:8000/v1', key: 'k', terms: { 苍野: '沧野' },
  }));
  try {
    const cfg = resolveAsrConfig({ DSH_HOME: dir });
    assert.deepEqual(cfg.terms, { 苍野: '沧野' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveAsrConfig: asr.json edits take effect immediately (no host restart)', async () => {
  // the pitfall users actually hit: ASR_DEFAULTS was a module-load snapshot, so editing asr.json
  // required restarting all of DSH. Now memoized by mtime — changed means re-read.
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cfg-'));
  const cfgPath = join(dir, 'asr.json');
  try {
    await writeFile(cfgPath, JSON.stringify({ baseUrl: 'http://127.0.0.1:8001/v1', key: 'k1' }));
    assert.equal(resolveAsrConfig({ DSH_HOME: dir }).baseUrl, 'http://127.0.0.1:8001/v1');
    // sleep 10ms so the mtime definitely changes (a same-millisecond overwrite would hit the memo)
    await new Promise((r) => setTimeout(r, 10));
    await writeFile(cfgPath, JSON.stringify({ baseUrl: 'http://127.0.0.1:8002/v1', key: 'k2' }));
    assert.equal(resolveAsrConfig({ DSH_HOME: dir }).baseUrl, 'http://127.0.0.1:8002/v1');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ASR_DEFAULTS: a live view, not a snapshot', async () => {
  // point DSH_HOME at a temp dir; never touch the user's real ~/.dsh/asr.json
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cfg-'));
  const prevHome = process.env.DSH_HOME;
  const prevBase = process.env.DSH_ASR_BASE_URL;
  process.env.DSH_HOME = dir;
  // env outranks the file: without clearing it, this assertion would test env, not the file
  delete process.env.DSH_ASR_BASE_URL;
  try {
    await writeFile(join(dir, 'asr.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:8123/v1', key: 'k' }));
    assert.equal(ASR_DEFAULTS.baseUrl, 'http://127.0.0.1:8123/v1');
    await new Promise((r) => setTimeout(r, 10));
    await writeFile(join(dir, 'asr.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:8124/v1', key: 'k' }));
    assert.equal(ASR_DEFAULTS.baseUrl, 'http://127.0.0.1:8124/v1');
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    if (prevBase !== undefined) process.env.DSH_ASR_BASE_URL = prevBase;
    await rm(dir, { recursive: true, force: true });
  }
});
