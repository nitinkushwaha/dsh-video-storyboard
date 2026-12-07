/**
 * test/shadow.test.mjs — shadow comparison conventions and "never drag down the export".
 *
 * Three parts:
 *   (1) `compareCuts` divergence-rate conventions — the handoff lists four self-check
 *       points, each pinned here (especially "both sides at 0 cut points → 0, not NaN").
 *   (2) `readSceneConfig`'s three-way switch — missing must mean `hsv` (behavior exactly as today).
 *   (3) `shadowPass`'s failure path — **the export proceeds even when the model is
 *       missing**, leaving just one `ok:false` line.
 *
 * The e2e tests need ffmpeg and the deployment model to run (the model lives in
 * `bench/`, not shipped in the npm package — hence the skip guard).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { DEFAULT_FFMPEG, probeVideo } from '../src/storyboard/probe.js';
import { scanShots } from '../src/storyboard/scan.js';
import { runStoryboard } from '../src/storyboard/pipeline.js';
import {
  compareCuts, liquidDecision, loadLiquidModel, normalizeSceneDetector, openFrameTap, predictCuts,
  readSceneConfig, sceneAlgorithmLabel, shadowPass, shadowLogPath, TOL_FRAMES,
} from '../src/storyboard/shadow.js';
import {
  bucketOf, parseShadowLog, summarizeShadow, verdictOf,
} from '../src/storyboard/shadow-report.js';

const run = promisify(execFile);

/**
 * The whole suite runs in an **isolated cache dir**: `shadowPass`'s default log and
 * `saveCells`' cell mapping both land under `cacheDir()`; without isolation they
 * would stuff the user's real cache.
 * (node --test runs one process per file, so this env cannot leak into other tests.)
 */
process.env.DSH_VIDEO_CACHE_DIR = await mkdtemp(join(tmpdir(), 'dsh-shadow-cache-'));

/** Deployment model (bench is a local dir, absent from the npm package — when missing, e2e skips rather than fails). */
const DEPLOY_MODEL = 'bench/eval/legacy/out/deploy-joint-v4/model-bbc-fold1.json';

let hasFfmpeg = false;
try {
  await run(DEFAULT_FFMPEG, ['-version']);
  hasFfmpeg = true;
} catch { hasFfmpeg = false; }

// ---------------------------------------------------------------- divergence-rate conventions

const seq = (n, step = 0.5) => Array.from({ length: n }, (_, i) => +(i * step).toFixed(3));

test('compareCuts: 100/100 all matched → divergence rate 0', () => {
  const r = compareCuts(seq(100), seq(100));
  assert.equal(r.agreed, 100);
  assert.equal(r.divergent, 0);
  assert.equal(r.divergenceRate, 0);
  assert.equal(r.onlyHsv.length, 0);
  assert.equal(r.onlyLiquid.length, 0);
});

test('compareCuts: 100 vs 102, 96 matched → 0.050 (not the divergent-count/total-points variant)', () => {
  const a = seq(100);
  // the first 96 cuts align; after that each side goes its own way: A has 4 left, B has 6
  const b = [...a.slice(0, 96), ...Array.from({ length: 6 }, (_, i) => +(50.1 + i * 0.5).toFixed(3))];
  const r = compareCuts(a, b);
  assert.equal(r.agreed, 96);
  assert.equal(r.cutsHsv, 100);
  assert.equal(r.cutsLiquid, 102);
  // 1 - 2*96/(100+102) = 0.0495 → 0.05
  assert.equal(r.divergenceRate, 0.05);
  // invariant: divergenceRate === divergent / total points
  assert.equal(r.divergent, 100 + 102 - 2 * 96);
});

test('compareCuts: 100/100 fully staggered → 1.000', () => {
  const a = seq(100);
  const b = a.map((t) => +(t + 0.3).toFixed(3));    // 0.3s = 7.5 frames, far beyond the 2-frame tolerance
  const r = compareCuts(a, b);
  assert.equal(r.agreed, 0);
  assert.equal(r.divergenceRate, 1);
});

test('compareCuts: both sides at 0 cut points → 0, not NaN', () => {
  const r = compareCuts([], []);
  assert.equal(r.divergenceRate, 0);
  assert.ok(Number.isFinite(r.divergenceRate), 'NaN would ruin that whole log line');
});

test('compareCuts: one-to-one — a point can be used only once', () => {
  // both hsv cut points fall inside one liquid cut point's tolerance → agreed counts 1
  const r = compareCuts([1.0, 1.04], [1.02], { fps: 25 });
  assert.equal(r.agreed, 1);
  assert.equal(r.onlyHsv.length, 1);
  assert.equal(r.onlyLiquid.length, 0);
});

test('compareCuts: tolerance scales by frames (2 frames = 0.08s at 25fps, 0.067s at 30fps)', () => {
  assert.equal(TOL_FRAMES, 2, 'must equal the TOL_FRAMES in datasets.mjs');
  assert.equal(compareCuts([1.0], [1.08], { fps: 25 }).agreed, 1, 'exactly 2 frames still agrees');
  assert.equal(compareCuts([1.0], [1.09], { fps: 25 }).agreed, 0, 'beyond 2 frames it must not');
  assert.equal(compareCuts([1.0], [1.06], { fps: 30 }).agreed, 1);
  assert.equal(compareCuts([1.0], [1.07], { fps: 30 }).agreed, 0);
});

test('compareCuts: unsorted input still works (cut lists are not guaranteed sorted)', () => {
  const r = compareCuts([5, 1, 3], [3.01, 1.01, 5.01], { fps: 25 });
  assert.equal(r.agreed, 3);
  assert.equal(r.divergenceRate, 0);
});

// ---------------------------------------------------------------- three-way switch

test('readSceneConfig: nothing configured → default algorithm (lnn)', () => {
  const c = readSceneConfig({}, { env: { DSH_HOME: 'X:/nope' } });
  assert.equal(c.mode, 'liquid', 'default is lnn (internal name liquid), see DEFAULT_SCENE_DETECTOR');
  assert.equal(c.model, null, 'no model path = use the bundled model');
  assert.equal(c.note, null);
});

test('readSceneConfig: only explicit hsv turns the model off', () => {
  const c = readSceneConfig({ sceneDetector: 'hsv' }, { env: { DSH_HOME: 'X:/nope' } });
  assert.equal(c.mode, 'hsv');
  assert.equal(c.note, null);
});

test('readSceneConfig: shadow + model path + stride', () => {
  const c = readSceneConfig(
    { sceneDetector: ' SHADOW ', liquidModel: ' D:/m.json ', shadowStride: 3 },
    { env: { DSH_HOME: 'X:/nope' } },
  );
  assert.equal(c.mode, 'shadow');
  assert.equal(c.model, 'D:/m.json');
  assert.equal(c.stride, 3);
});

test('readSceneConfig: unrecognized value falls back to the default but leaves a note (no silence allowed)', () => {
  // do not use lnn as the counterexample: it is a legal alias of liquid
  // (see "public names for the frame-differencing algorithm" at the end of this file)
  const c = readSceneConfig({ sceneDetector: 'canny' }, { env: { DSH_HOME: 'X:/nope' } });
  assert.equal(c.mode, 'liquid', 'unrecognized = same as unset; use the default');
  assert.match(c.note, /unknown sceneDetector/);
});

test('readSceneConfig: stride clamped to [1, 60]', () => {
  const env = { DSH_HOME: 'X:/nope' };
  assert.equal(readSceneConfig({ shadowStride: 0 }, { env }).stride, 1);
  assert.equal(readSceneConfig({ shadowStride: -9 }, { env }).stride, 1);
  assert.equal(readSceneConfig({ shadowStride: 999 }, { env }).stride, 60);
});

test('shadowLogPath: default lands under cacheDir as shadow-cuts.jsonl', () => {
  const p = shadowLogPath({ DSH_VIDEO_CACHE_DIR: 'X:/cache' });
  assert.equal(p, join('X:/cache', 'shadow-cuts.jsonl'));
});

// ---------------------------------------------------------------- failure paths

test('shadowPass: missing model path → ok:false, **no throw**, export unaffected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-shadow-'));
  try {
    const log = join(dir, 'shadow-cuts.jsonl');
    const r = await shadowPass({
      input: 'nope.mp4', fps: 25, cuts: [], modelPath: join(dir, 'missing.json'), logPath: log,
    });
    assert.equal(r.ok, false);
    assert.match(r.error, /not found/);
    const line = (await readFile(log, 'utf8')).trim();
    assert.equal(line.split('\n').length, 1, 'one failure leaves exactly one line');
    assert.equal(JSON.parse(line).ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('shadowPass: explicitly wrong model path → ok:false, export proceeds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-shadow-'));
  try {
    /**
     * ⚠️ Do not use `modelPath: null` as the counterexample anymore — now
     * null = use the **bundled model** (`BUNDLED_MODEL`), which is what makes
     * "pick lnn in settings and it just works" possible.
     * To test the failure path, pass an explicit nonexistent path.
     */
    const r = await shadowPass({
      input: 'nope.mp4', fps: 25, cuts: [], modelPath: 'X:/no-such-model.json', logPath: join(dir, 'l.jsonl'),
    });
    assert.equal(r.ok, false);
    assert.match(r.error, /model file not found/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- e2e

const COLORS = ['0xff0000', '0x00ff00', '0x0000ff', '0xffff00', '0xff00ff'];

/** Hand-built test clip: 5 solid-color shots of 1s each (same approach as e2e.scan; no binaries in the repo). */
async function makeColorFixture(dir) {
  const out = join(dir, 'fixture.mp4');
  const args = ['-hide_banner', '-v', 'error', '-y'];
  for (const c of COLORS) args.push('-f', 'lavfi', '-i', `color=c=${c}:s=320x180:r=25:d=1`);
  args.push(
    '-filter_complex', `${COLORS.map((_, i) => `[${i}]`).join('')}concat=n=${COLORS.length}:v=1:a=0[v]`,
    '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', out,
  );
  await run(DEFAULT_FFMPEG, args);
  return out;
}

test('e2e: 5 solid-color shots → shadowPass writes one ok:true line; cut counts are recorded independently per side', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  if (!existsSync(DEPLOY_MODEL)) return t.skip(`deployment model missing: ${DEPLOY_MODEL}`);

  const dir = await mkdtemp(join(tmpdir(), 'dsh-shadow-e2e-'));
  try {
    const file = await makeColorFixture(dir);
    const info = await probeVideo(file);
    const { cuts } = await scanShots({ input: file, fps: info.fps });

    const log = join(dir, 'shadow-cuts.jsonl');
    const r = await shadowPass({
      input: file, fps: info.fps, start: 0, end: info.duration,
      duration: info.duration, frames: Math.round(info.duration * info.fps),
      cuts, thetaHsv: 80, modelPath: DEPLOY_MODEL, logPath: log,
    });

    assert.equal(r.ok, true, `shadow failed: ${r.error}`);
    assert.equal(r.cutsHsv, cuts.length, 'the hsv-side cut count must be exactly the scan result — not one more, not one fewer');
    assert.ok(r.cutsLiquid >= 0);
    assert.ok(r.divergenceRate >= 0 && r.divergenceRate <= 1);
    assert.equal(r.stride, 1);
    assert.ok(Array.isArray(r.onlyHsv) && r.onlyHsv.length <= 10, 'keep only the first 10 timestamps');

    const lines = (await readFile(log, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1);
    const rec = JSON.parse(lines[0]);
    assert.equal(rec.ok, true);
    assert.equal(rec.fps, info.fps);
    assert.ok(rec.msFeature >= 0 && rec.msForward >= 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('e2e: enabling shadow changes no output — cuts and PNGs byte-identical to hsv', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  if (!existsSync(DEPLOY_MODEL)) return t.skip(`deployment model missing: ${DEPLOY_MODEL}`);

  const dir = await mkdtemp(join(tmpdir(), 'dsh-shadow-pipe-'));
  try {
    const file = await makeColorFixture(dir);
    // shared params: no transcript, no cache, no audio strip — only the
    // "cut points → frame grabs → sheet assembly" backbone remains
    const common = {
      input: file, transcript: 'off', cache: false, audioStrip: false, encode: true,
    };
    // the baseline must be **explicitly** hsv: the default is now lnn; without it,
    // this is not the pure pixel-differencing version
    const plain = await runStoryboard({ ...common, sceneDetector: 'hsv' });
    const log = join(dir, 'shadow-cuts.jsonl');
    const shadowed = await runStoryboard({
      ...common, sceneDetector: 'shadow', liquidModel: DEPLOY_MODEL, shadowLog: log,
    });

    // (1) the hsv run's manifest has neither sceneDetector nor shadow (hsv output gains not a single field)
    assert.equal(plain.shadow, undefined);
    assert.equal(plain.sceneDetector, undefined);

    // (2) cut points identical to the last one
    assert.deepEqual(
      shadowed.cuts.map((c) => c.t),
      plain.cuts.map((c) => c.t),
      'shadow may only watch; it must not touch cut points',
    );

    // (3) sheets byte-identical — this is the rollback guarantee "if anything breaks,
    // flip config back to hsv and you are done"
    assert.equal(shadowed.sheets.length, plain.sheets.length);
    for (let i = 0; i < plain.sheets.length; i += 1) {
      assert.ok(
        plain.sheets[i].png.equals(shadowed.sheets[i].png),
        `sheet ${i + 1} is not the same bytes as the hsv run's`,
      );
    }

    // (4) one log line, ok:true, cut count matches the hsv side
    assert.equal(shadowed.shadow.ok, true, `shadow failed: ${shadowed.shadow.error}`);
    assert.equal(shadowed.shadow.cutsHsv, shadowed.cuts.length);
    const lines = (await readFile(log, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('e2e: text-only/dry-run mode does not run shadow (that is the lightweight "peek at cut counts" entry)', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-shadow-text-'));
  try {
    const file = await makeColorFixture(dir);
    const log = join(dir, 'shadow-cuts.jsonl');
    const r = await runStoryboard({
      input: file, transcript: 'off', cache: false, textOnly: true,
      sceneDetector: 'shadow', liquidModel: DEPLOY_MODEL, shadowLog: log,
    });
    assert.deepEqual(r.shadow, { ok: false, skipped: 'text-only' });
    assert.equal(existsSync(log), false, 'a skipped run must not stuff noise into the log');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('e2e: when the window start is not 0, time bases must align (hsv absolute, model window-relative)', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  if (!existsSync(DEPLOY_MODEL)) return t.skip(`deployment model missing: ${DEPLOY_MODEL}`);

  const dir = await mkdtemp(join(tmpdir(), 'dsh-shadow-offset-'));
  try {
    const file = await makeColorFixture(dir);
    const md = await loadLiquidModel(DEPLOY_MODEL);
    const start = 1;
    const end = 5;
    const p = await predictCuts({ input: file, fps: 25, start, end, md });
    assert.ok(p.predCuts.length > 0, 'the model should produce cuts on a solid-color clip; otherwise this test is pointless');

    // add the window start back onto the model's window-relative cuts, pretending they
    // are the absolute cuts from the pipeline — must agree perfectly
    const absCuts = p.predCuts.map((x) => x + start);
    const r = await shadowPass({
      input: file, fps: 25, start, end, cuts: absCuts, modelPath: DEPLOY_MODEL,
      logPath: join(dir, 'l.jsonl'),
    });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.agreed, p.predCuts.length, 'being off by one start would turn this into 0 agreed');
    assert.equal(r.divergenceRate, 0);
    // times in the log are window-relative: add back window.from to get absolute time
    for (const x of [...r.onlyHsv, ...r.onlyLiquid]) assert.ok(x < end - start + 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- log summarization

/** Build one log record (v1 schema). */
const rec = (over = {}) => ({
  v: 1,
  ts: '2026-11-20T11:00:00.000Z',
  video: 'a.mp4',
  fps: 25,
  cutsHsv: 10,
  cutsLiquid: 10,
  agreed: 9,
  divergenceRate: 0.1,
  ok: true,
  ...over,
});

test('parseShadowLog: bad lines skipped, good lines kept', () => {
  const text = [
    JSON.stringify(rec()),
    '{"broken":',                    // line truncated mid-write
    '',
    JSON.stringify(rec({ video: 'b.mp4' })),
  ].join('\n');
  const rows = parseShadowLog(text);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.video), ['a.mp4', 'b.mp4']);
});

test('summarizeShadow: 0/0 and failed rows do not count as valid reads', () => {
  const s = summarizeShadow([
    rec(),
    rec({ cutsHsv: 0, cutsLiquid: 0, agreed: 0, divergenceRate: 0 }),  // screencast: looks "perfectly consistent" but carries no information
    rec({ ok: false, error: 'model file not found' }),
    rec({ v: undefined }),                                            // old schema
  ]);
  assert.equal(s.totals.records, 4);
  assert.equal(s.totals.usable, 1, 'only the first row can be used for judgment');
  assert.equal(s.totals.failed, 1);
  assert.match(s.rows[1].flags.join(), /both sides at 0 cuts/);
  assert.match(s.rows[3].flags.join(), /old log schema/);
});

test('summarizeShadow: the weighted divergence rate weights by cut counts, not an average of percentages', () => {
  // two segments: the 100-cut one at 10%, the 1-cut one at 100% — an average would
  // be 55%; weighted it is ~11.9%
  const s = summarizeShadow([
    rec({ cutsHsv: 50, cutsLiquid: 50, agreed: 45, divergenceRate: 0.1 }),
    rec({ cutsHsv: 1, cutsLiquid: 1, agreed: 0, divergenceRate: 1 }),
  ]);
  assert.equal(s.totals.sumHsv, 51);
  assert.equal(s.totals.sumAgreed, 45);
  assert.equal(s.totals.rate, +(1 - 90 / 102).toFixed(3));
  assert.equal(s.totals.rate, 0.118);
});

test('verdictOf: all four levels — three verdict tiers plus not-enough-reads — are distinct', () => {
  assert.equal(verdictOf({ usable: 0 }).level, 'insufficient');
  const few = verdictOf({ usable: 5, rate: 0.05 });
  assert.equal(few.level, 'insufficient');
  assert.match(few.text, /5 valid reads/);

  // 20/20 cuts per record, half agreeing → weighted rate exactly 0.5, firmly inside >15%
  const many = (agreed) => Array.from({ length: 20 }, () => rec({
    cutsHsv: 20, cutsLiquid: 20, agreed, divergenceRate: 1 - (2 * agreed) / 40, v: 1,
  }));
  const good = summarizeShadow(many(19));       // 1 - 38/40 = 0.05
  assert.equal(good.totals.usable, 20);
  assert.equal(good.totals.rate, 0.05);
  assert.equal(good.verdict.level, 'promising', `rate=${good.totals.rate}`);

  const bad = summarizeShadow(many(10));        // 1 - 20/40 = 0.5
  assert.equal(bad.totals.rate, 0.5);
  assert.equal(bad.verdict.level, 'risky');
});

test('bucketOf / BUCKETS: boundaries land in the right-hand bucket (3% counts as 3~8%)', () => {
  assert.equal(bucketOf(0.029), '<3%');
  assert.equal(bucketOf(0.03), '3~8%');
  assert.equal(bucketOf(0.08), '8~15%');
  assert.equal(bucketOf(0.15), '>15%');
  assert.equal(bucketOf(null), null);
});

// ---------------------------------------------------------------- liquid takeover

/** Build a biased model (`w_cut=0, b_cut=bias`): -30 ≈ no cuts at all, +6 ≈ fires on every frame. */
async function makeBiasedModel(dir, bias) {
  const raw = JSON.parse(await readFile(DEPLOY_MODEL, 'utf8'));
  const n = raw.params.w_cut.length;
  raw.params.w_cut = new Array(n).fill(0);
  raw.params.b_cut = [bias];
  const out = join(dir, `model-bias${bias}.json`);
  await writeFile(out, JSON.stringify(raw), 'utf8');
  return out;
}

test('liquidDecision: crash / 0 cuts / fewer than 40% of hsv — none may take over', () => {
  assert.deepEqual(liquidDecision({ ok: true, cutsHsv: 10, cutsLiquid: 10 }), { accept: true, reason: null });
  // model above hsv (filling cuts hsv missed) is still accepted
  assert.equal(liquidDecision({ ok: true, cutsHsv: 10, cutsLiquid: 14 }).accept, true);
  // hsv produced none, the model did → accept too
  assert.equal(liquidDecision({ ok: true, cutsHsv: 0, cutsLiquid: 3 }).accept, true);

  const fail = liquidDecision({ ok: false, error: 'model file not found' });
  assert.equal(fail.accept, false);
  assert.match(fail.reason, /model run failed/);

  const zero = liquidDecision({ ok: true, cutsHsv: 213, cutsLiquid: 0 });
  assert.equal(zero.accept, false);
  assert.match(zero.reason, /0 cuts/);

  const both = liquidDecision({ ok: true, cutsHsv: 0, cutsLiquid: 0 });
  assert.equal(both.accept, false, 'with neither side producing cuts, do not switch — nothing would differ');

  // 39% rejected, 40% accepted (boundary is >=)
  assert.equal(liquidDecision({ ok: true, cutsHsv: 100, cutsLiquid: 39 }).accept, false);
  assert.equal(liquidDecision({ ok: true, cutsHsv: 100, cutsLiquid: 40 }).accept, true);
});

test('e2e: liquid takeover — boundaries really come from the model, not hsv', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  if (!existsSync(DEPLOY_MODEL)) return t.skip(`deployment model missing: ${DEPLOY_MODEL}`);

  const dir = await mkdtemp(join(tmpdir(), 'dsh-liquid-'));
  try {
    const file = await makeColorFixture(dir);
    const base = {
      input: file, transcript: 'off', cache: false, audioStrip: false, encode: true,
    };
    const plain = await runStoryboard({ ...base });
    const log = join(dir, 'shadow-cuts.jsonl');

    // (1) real model: takes over, and the cut count equals the model side (the hsv side is just the comparison)
    const r = await runStoryboard({
      ...base, sceneDetector: 'liquid', liquidModel: DEPLOY_MODEL, shadowLog: log,
    });
    assert.equal(r.sceneDetector.requested, 'liquid');
    assert.equal(r.sceneDetector.applied, 'liquid', r.sceneDetector.note);
    assert.equal(r.shadow.ok, true);
    assert.equal(r.cuts.length, r.shadow.cutsLiquid);
    // on a solid-color clip the model cuts at 1/2/3/4s — every cut point sits near an integer second
    for (const c of r.cuts) {
      assert.ok(Math.abs(c.t - Math.round(c.t)) < 0.2, `cut ${c.t} does not look like it came from the model`);
    }
    assert.equal(JSON.parse((await readFile(log, 'utf8')).trim()).ok, true);

    /**
     * (2) biased model (fires on every frame): the cut count must follow the model.
     *
     * This is the real evidence that "boundaries actually switched" — in (1) model
     * and hsv happen to both have 4 cuts, which proves nothing.
     * ⚠️ Do not assert "cell count = cut count + 1": `fillGaps` re-splits segments
     * within a sheet to fill it; that is layout business (hsv also yields 4 cells on
     * the same clip), unrelated to cut points.
     */
    const many = await makeBiasedModel(dir, 6);
    const r2 = await runStoryboard({
      ...base, sceneDetector: 'liquid', liquidModel: many, shadowLog: join(dir, 'b.jsonl'),
    });
    assert.equal(r2.sceneDetector.applied, 'liquid', r2.sceneDetector.note);
    assert.ok(r2.shadow.cutsLiquid >= 10, `the biased model should produce many cuts; got ${r2.shadow.cutsLiquid}`);
    assert.equal(r2.cuts.length, r2.shadow.cutsLiquid);
    assert.notEqual(r2.cuts.length, plain.cuts.length, 'the cut count must differ from hsv, otherwise the model did not truly take over');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('e2e: liquid model produces no cuts → fall back to hsv, export proceeds, manifest records why', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  if (!existsSync(DEPLOY_MODEL)) return t.skip(`deployment model missing: ${DEPLOY_MODEL}`);

  const dir = await mkdtemp(join(tmpdir(), 'dsh-liquid-zero-'));
  try {
    const file = await makeColorFixture(dir);
    const broken = await makeBiasedModel(dir, -30);      // sigmoid(-30) ≈ 0 → no cuts at all
    const r = await runStoryboard({
      input: file, transcript: 'off', cache: false, audioStrip: false, encode: true,
      sceneDetector: 'liquid', liquidModel: broken, shadowLog: join(dir, 'l.jsonl'),
    });
    assert.equal(r.sceneDetector.applied, 'hsv');
    assert.match(r.sceneDetector.note, /0 cuts/);
    assert.ok(r.cuts.length > 0, 'after falling back to hsv the cuts must still be there');
    assert.equal(r.sheets.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('e2e: liquid model file missing → fall back to hsv, export proceeds', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-liquid-miss-'));
  try {
    const file = await makeColorFixture(dir);
    const r = await runStoryboard({
      input: file, transcript: 'off', cache: false, audioStrip: false, encode: true,
      sceneDetector: 'liquid', liquidModel: join(dir, 'nope.json'), shadowLog: join(dir, 'l.jsonl'),
    });
    assert.equal(r.sceneDetector.applied, 'hsv');
    assert.match(r.sceneDetector.note, /model run failed/);
    assert.ok(r.sheets.length >= 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('capToOneSheet: only the brief (one-sheet) tier merges, and the merge is recorded in trace', async () => {
  const { capToOneSheet } = await import('../src/storyboard/cuts.js');
  // 120 cuts at one per 0.1s — no strategy fits them on one sheet, but only brief acts
  const many = Array.from({ length: 120 }, (_, i) => ({ t: +(i * 0.1).toFixed(2), score: 90 }));

  const plain = capToOneSheet(many, { strategy: 'compact', capGap: 0 });
  assert.equal(plain.cuts.length, 120);
  assert.equal(plain.trace, null);

  const brief = capToOneSheet(many, { strategy: 'brief', capGap: 0 });
  assert.ok(brief.cuts.length < 120, 'brief must squeeze the cuts onto one sheet');
  assert.ok(brief.cuts.length + 1 <= 56, `a sheet holds at most 56 cells; got ${brief.cuts.length + 1}`);
  assert.match(brief.trace, /^merge:120->\d+@[\d.]+s$/);
  // merging only drops points, never changes timestamps
  for (const c of brief.cuts) assert.ok(many.some((m) => m.t === c.t));
});

test('wiring: video.json sceneDetector/liquidModel become runStoryboard inputs', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { boardOptions } = await import('../src/storyboard/board.js');
  const { runOptionsFromCli } = await import('../src/storyboard/cli-options.js');

  const home = await mkdtemp(join(tmpdir(), 'dsh-scene-cfg-'));
  const prev = process.env.DSH_HOME;
  try {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'video.json'), JSON.stringify({
      sceneDetector: 'liquid',
      liquidModel: 'D:/models/x.json',
      shadowStride: 2,
    }), 'utf8');
    process.env.DSH_HOME = home;

    // tool path (board): the default kind must come along too — the three tool
    // entries share one options object
    const o = boardOptions({ input: 'a.mp4' }, { kind: 'board' });
    assert.equal(o.sceneDetector, 'liquid');
    assert.equal(o.liquidModel, 'D:/models/x.json');
    assert.equal(o.shadowStride, 2);
    assert.ok(o.shadowLog, 'the log path must be passed down explicitly; do not make the downstream guess again');

    /**
     * When unconfigured, the **default algorithm** is passed (lnn → internal name liquid).
     *
     * This used to assert "not a single field gets added" (back when the default was
     * hsv; adding fields then would have changed behavior). After 2026-11-22 switched
     * the default to lnn, "configure nothing" itself means enabling the model, so it
     * must be passed down explicitly — otherwise `runStoryboard` would have to
     * re-guess the default, and the two copies would eventually drift.
     */
    writeFileSync(join(home, 'video.json'), JSON.stringify({}), 'utf8');
    const plain = boardOptions({ input: 'a.mp4' }, { kind: 'board' });
    assert.equal(plain.sceneDetector, 'liquid', 'empty config = default lnn');
    assert.equal('liquidModel' in plain, false, 'with no model path configured, pass empty and let shadow fall back to the bundled model');
    assert.ok(plain.shadowLog, 'the log path must be passed down explicitly');

    // only explicit hsv means "model off", and only then does it return to the
    // "add no extra fields" old shape
    writeFileSync(join(home, 'video.json'), JSON.stringify({ sceneDetector: 'hsv' }), 'utf8');
    const off = boardOptions({ input: 'a.mp4' }, { kind: 'board' });
    assert.equal('sceneDetector' in off, false, 'explicit hsv = byte-identical to before the change');
    assert.equal('liquidModel' in off, false);
    assert.equal('shadowLog' in off, false);

    // CLI path: only explicit switches pass through (CLI has never read video.json storyboard.*)
    const cli = runOptionsFromCli({
      opt: { scene: 'liquid', model: 'D:/m.json', 'shadow-stride': 3, 'shadow-log': 'D:/l.jsonl' },
      geom: { budget: 1000, maxCanvasSide: 800 },
      input: 'a.mp4',
      fetchOptions: {},
    });
    assert.equal(cli.sceneDetector, 'liquid');
    assert.equal(cli.liquidModel, 'D:/m.json');
    assert.equal(cli.shadowStride, 3);
    assert.equal(cli.shadowLog, 'D:/l.jsonl');
    const bare = runOptionsFromCli({ opt: {}, geom: { budget: 1000, maxCanvasSide: 800 }, input: 'a.mp4', fetchOptions: {} });
    assert.equal('sceneDetector' in bare, false, 'without --scene it must behave exactly as before');
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
    await rm(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- frame reuse (frame tap)

/**
 * Frame reuse is the "scan feeds frames to the model on the fly" path
 * (`shadow.openFrameTap`). It saves the model pass's **entire decode** (measured:
 * 6779ms → 1522ms on 60s material), but breaking any of its guarantees is hard to
 * trace, so they are pinned here:
 *
 *   (1) on by default (`shadowFrames` missing = `tap`); only writing `decode` restores old behavior;
 *   (2) model load failure does not throw: `onFrame` is null, the scan proceeds;
 *   (3) frames fed → `framesFrom: 'tap'`, and cuts are **point-identical** to "decode itself";
 *   (4) no frames fed (cache-hit look) → automatically falls back to decoding itself;
 *   (5) callback throws → the scan still finishes, `tapError` records why.
 */

test('readSceneConfig: shadowFrames defaults to tap; only explicit decode falls back', () => {
  const env = { DSH_HOME: 'X:/nope' };
  assert.equal(readSceneConfig({}, { env }).frames, 'tap');
  assert.equal(readSceneConfig({ sceneDetector: 'shadow' }, { env }).frames, 'tap');
  assert.equal(readSceneConfig({ shadowFrames: 'decode' }, { env }).frames, 'decode');
  assert.equal(readSceneConfig({ shadowFrames: 'DECODE' }, { env }).frames, 'decode');
  // unrecognized values must not count as decode (silent slowdown = looks like "the optimization did nothing")
  assert.equal(readSceneConfig({ shadowFrames: 'nope' }, { env }).frames, 'tap');
});

test('openFrameTap: model missing → no throw, onFrame null, result null', async () => {
  const tap = await openFrameTap({ modelPath: 'X:/definitely-not-here.json', fps: 25 });
  assert.equal(tap.md, null);
  assert.equal(tap.onFrame, null);
  assert.equal(tap.result(), null);
  assert.ok(tap.error && /model file not found/.test(tap.error), `error=${tap.error}`);
});

test('e2e: frame reuse — cuts point-identical to decoding itself, and no second decode actually happens', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  if (!existsSync(DEPLOY_MODEL)) return t.skip(`deployment model missing: ${DEPLOY_MODEL}`);

  const dir = await mkdtemp(join(tmpdir(), 'dsh-tap-'));
  try {
    const file = await makeColorFixture(dir);          // 5 solid-color segments of 1s each
    const md = await loadLiquidModel(DEPLOY_MODEL);
    // the window must be **exactly** the one scanned below; otherwise two different
    // timelines are being compared
    const win = { input: file, fps: 25, start: 0, end: 4 };

    // baseline: the model decodes itself
    const plain = await predictCuts({ ...win, md });
    assert.equal(plain.framesFrom, 'decode');
    assert.equal(plain.sampled, 100);

    // frame reuse: the scan feeds frames on the fly
    const tap = await openFrameTap({ modelPath: DEPLOY_MODEL, fps: 25 });
    const scan = await scanShots({
      input: file, fps: 25, threshold: 15, start: 0, end: 4, minGap: 0.35,
      ffmpegPath: DEFAULT_FFMPEG, scoreMode: 'mc', onFrame: tap.onFrame,
    });
    assert.equal(scan.tapError, null, `frame tap was closed: ${scan.tapError}`);
    assert.equal(tap.seen, scan.frames, 'the frame tap should see every frame (stride=1)');

    const reused = await predictCuts({ ...win, md: tap.md, tapped: tap.result() });
    assert.equal(reused.framesFrom, 'tap');
    assert.equal(reused.sampled, plain.sampled);
    assert.deepEqual(reused.predCuts, plain.predCuts, 'both paths\' cut points must be point-identical');

    // (4) no frames fed (= scan cache hit) → must decode itself, not report "0 frames"
    const empty = await openFrameTap({ modelPath: DEPLOY_MODEL, fps: 25 });
    assert.equal(empty.result(), null);
    const fallback = await predictCuts({ ...win, md: empty.md, tapped: empty.result() });
    assert.equal(fallback.framesFrom, 'decode');
    assert.deepEqual(fallback.predCuts, plain.predCuts);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('e2e: frame-tap callback throws → scan still finishes, tapError records why', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');

  const dir = await mkdtemp(join(tmpdir(), 'dsh-tap-boom-'));
  try {
    const file = await makeColorFixture(dir);
    let calls = 0;
    const s = await scanShots({
      input: file, fps: 25, threshold: 15, start: 0, end: 4, minGap: 0.35,
      ffmpegPath: DEFAULT_FFMPEG, scoreMode: 'mc',
      onFrame: () => { calls += 1; throw new Error('model side blew up'); },
    });
    // a thrown error only closes the tap; not a single scan output may go missing
    assert.equal(calls, 1, 'after the first frame throws it must not be called again');
    assert.equal(s.tapError, 'model side blew up');
    assert.equal(s.frames, 100);
    assert.ok(s.cuts.length >= 3, `the hsv side should still produce cuts; got ${s.cuts.length}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- public name of the frame-differencing algorithm

/**
 * Settings and manifests say **`lnn`**; the internal implementation is `liquid`.
 * This mapping should live in exactly one place (`normalizeSceneDetector`) — the
 * pipeline used to hand-code `=== 'liquid'` checks, and when adding an alias, one
 * missed spot meant "picked lnn but still got hsv", invisibly.
 */
test('frame-differencing algorithm: lnn aliases liquid, with case and whitespace tolerated', () => {
  assert.equal(normalizeSceneDetector('lnn'), 'liquid');
  assert.equal(normalizeSceneDetector(' LNN '), 'liquid');
  assert.equal(normalizeSceneDetector('liquid'), 'liquid');
  assert.equal(normalizeSceneDetector('hsv'), 'hsv');
  assert.equal(normalizeSceneDetector('shadow'), 'shadow');
  // unrecognized values take the **default** (lnn): a typo and unset are the same
  // thing to a user
  assert.equal(normalizeSceneDetector('canny'), 'liquid');
  assert.equal(normalizeSceneDetector(''), 'liquid', 'empty = default algorithm, no longer hsv');
  assert.equal(normalizeSceneDetector(undefined), 'liquid');
});

test('frame-differencing algorithm: manifests display lnn, not the internal name liquid', () => {
  assert.equal(sceneAlgorithmLabel('liquid'), 'lnn');
  assert.equal(sceneAlgorithmLabel('hsv'), 'hsv');
  assert.equal(sceneAlgorithmLabel('shadow'), 'shadow');
});

test('readSceneConfig: sceneDetector written as lnn also enables the model', () => {
  const c = readSceneConfig({ sceneDetector: 'lnn' }, { env: { DSH_HOME: 'X:/nope' } });
  assert.equal(c.mode, 'liquid');
  assert.equal(c.note, null);
});

test('bundled model: loadLiquidModel uses it when no path is configured, and the path is real', async () => {
  const md = await loadLiquidModel(null);
  assert.ok(md.path.endsWith('lnn-model.json'), md.path);
  assert.ok(md.model.heads.includes('cut'));
  assert.equal(md.model.dim, md.dim);
});
