/**
 * contract.test.mjs - validates the tool definitions with the **host's real** defineTool / validateArgs.
 *
 * Why this exists: stubs in unit tests can always "replicate it wrong". And when a schema uses
 * keywords the host does not know, the result is not "the tool misbehaves" but `ctx.tools.register()`
 * throwing during apply() - the whole plugin tree fails to come up along with the app (dsh-video-lens 0.3.1 crashed exactly like that).
 *
 * Auto-skips when the host package cannot be found (no local DSH install in CI is normal).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  helpToolSpec, locateToolSpec, probeToolSpec, storyboardToolSpec, subtitlesToolSpec,
  validateToolArgs, validateZoomArgs, zoomToolSpec,
} from '../src/tool-spec.js';

const HOST_TOOLS = join(homedir(), '.dsh/profiles/node_modules/@deepseek-ai/dsh-tools/lib/index.js');
const CANDIDATES = [
  process.env.DSH_TOOLS_PATH,
  HOST_TOOLS,
  '/usr/local/lib/node_modules/@deepseek-ai/dsh-tools/lib/index.js',
].filter(Boolean);

let host;
let hostPath;
for (const candidate of CANDIDATES) {
  if (!existsSync(candidate)) continue;
  try {
    host = await import(pathToFileURL(candidate).href);
    hostPath = candidate;
    break;
  } catch {
    /* try the next candidate */
  }
}

test('contract: the host defineTool accepts this tool schema', async (t) => {
  if (!host) return t.skip('host @deepseek-ai/dsh-tools not found');
  t.diagnostic(`host: ${hostPath}`);

  const spec = storyboardToolSpec();
  const tool = host.defineTool({ ...spec, execute: async () => ({ images: [], text: '' }) });

  assert.equal(tool.name, 'video_storyboard');
  assert.equal(tool.description.length > 100, true, 'the description must give the model enough context');
  assert.ok(tool.parameters?.properties?.input, 'the compiled JSON schema must have an input property');
  assert.equal(tool.parameters.properties.input.type, 'string');
  assert.deepEqual(tool.parameters.required, ['input']);
  assert.ok(tool.output?.schema, 'the output schema must exist');
});

test('contract: the host validateArgs accepts these args (valid passes; missing input errors)', async (t) => {
  if (!host) return t.skip('host @deepseek-ai/dsh-tools not found');
  const spec = storyboardToolSpec();

  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'D:/a.mp4' }), []);
  assert.deepEqual(
    host.validateArgs(spec.parameters, { input: 'D:/a.mp4', from: 10, to: 20, cells: 9 }),
    [],
  );
  assert.ok(host.validateArgs(spec.parameters, {}).length > 0, 'missing input must error');
  assert.ok(host.validateArgs(spec.parameters, { input: 123 }).length > 0, 'a type mismatch must error');
  assert.ok(
    host.validateArgs(spec.parameters, { input: 'a', pick: 'blurry' }).length > 0,
    'values outside the enum must error',
  );
  // `tierMap` deliberately skips declaring 8 sub-properties (saving 480 chars of resident JSON), so two things are pinned:
  // a normal mapping must pass and non-objects must be blocked here; the 1..8 keys/values are validateToolArgs' job.
  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'a', tierMap: { 1: 3, 5: 4 } }), []);
  assert.ok(
    host.validateArgs(spec.parameters, { input: 'a', tierMap: 'nope' }).length > 0,
    'non-object tierMap must error',
  );
  assert.ok(validateToolArgs({ input: 'a', tierMap: { 9: 3 } }).length > 0, 'out-of-range tiers must be blocked by execute');
  assert.ok(validateToolArgs({ input: 'a', tierMap: { 1: 'x' } }).length > 0, 'non-integer values must be blocked too');
});

test('contract: render emits both image and text content blocks', async (t) => {
  if (!host) return t.skip('host @deepseek-ai/dsh-tools not found');
  const spec = storyboardToolSpec();
  const blocks = spec.output.render({ input: 'x' }, { images: [{ attachmentId: 'a' }], text: 'hi' });
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, 'image');
  assert.equal(blocks[1].type, 'text');
  assert.equal(blocks[1].text, 'hi');
});

test('contract: the video_zoom schema passes the host defineTool as well', async (t) => {
  if (!host) return t.skip('host @deepseek-ai/dsh-tools not found');
  const spec = zoomToolSpec();
  const tool = host.defineTool({ ...spec, execute: async () => ({ images: [], text: '' }) });
  assert.equal(tool.name, 'video_zoom');
  // from/to are only required without a cellId: the schema must admit { input, cellId },
  // otherwise cell addressing would die during host-side args validation.
  assert.deepEqual(tool.parameters.required.sort(), ['input']);
  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'a.mp4', cellId: 8 }), []);
  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'a.mp4', from: 10, to: 20 }), []);
  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'a.mp4' }), [],
    'the schema layer admits it; a missing window is reported more precisely by validateZoomArgs');
  assert.ok(validateZoomArgs({ input: 'a.mp4' }).length > 0, 'missing from/to with no cellId must be blocked locally');
  // these two params used to be read only inside the handler without being in the schema, so the host could not pass them.
  assert.equal(spec.parameters.transcriptFile.type, 'string');
  assert.deepEqual(spec.parameters.detail.enum, ['low', 'med', 'high']);
  assert.deepEqual(host.validateArgs(spec.parameters, {
    input: 'a.mp4', cellId: 1, transcriptFile: 'subs.srt', detail: 'high',
  }), []);
  assert.deepEqual(validateZoomArgs({
    input: 'a.mp4', cellId: 1, transcriptFile: 'subs.srt', detail: 'high',
  }), []);
  assert.ok(validateZoomArgs({ input: 'a.mp4', cellId: 1, transcriptFile: '' }).length > 0);
  assert.ok(validateZoomArgs({ input: 'a.mp4', cellId: 1, detail: 'ultra' }).length > 0);
  // both are also read by board.js and used to be missing from the schema (found by audit)
  assert.equal(spec.parameters.ocr.type, 'boolean');
  assert.equal(spec.parameters.scanHeight.type, 'integer');
  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'a.mp4', from: 0, to: 5, ocr: false, scanHeight: 720 }), []);
  assert.ok(validateZoomArgs({ input: 'a.mp4', from: 0, to: 5, scanHeight: 40 }).length > 0);
  // the host schema has no numeric cap, so maxFrames:300 would pass - exactly why local validation must exist
  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'a', from: 1, to: 2, maxFrames: 300 }), []);
  assert.ok(validateZoomArgs({ input: 'a', from: 1, to: 2, maxFrames: 300 }).length > 0, 'must be blocked locally');
});

test('contract: video_locate exposes cookies / allowAnonymous', async (t) => {
  if (!host) return t.skip('host @deepseek-ai/dsh-tools not found');
  const spec = locateToolSpec();
  const tool = host.defineTool({ ...spec, execute: async () => ({ text: '' }) });
  assert.equal(tool.name, 'video_locate');
  assert.equal(spec.parameters.cookies.type, 'string');
  assert.equal(spec.parameters.allowAnonymous.type, 'boolean');
  assert.deepEqual(
    host.validateArgs(spec.parameters, {
      input: 'a.mp4', query: 'x', cookies: 'c.txt', allowAnonymous: true,
    }),
    [],
  );
});

test('contract: the video_probe schema passes the host defineTool too', async (t) => {
  if (!host) return t.skip('host @deepseek-ai/dsh-tools not found');
  const spec = probeToolSpec();
  const tool = host.defineTool({ ...spec, execute: async () => ({ text: '' }) });
  assert.equal(tool.name, 'video_probe');
  assert.deepEqual(tool.parameters.required, ['input']);
  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'a.mp4' }), []);
  assert.ok(host.validateArgs(spec.parameters, {}).length > 0);
  // text only - there must be no image block
  const blocks = spec.output.render({ input: 'a' }, { text: 'hi' });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'text');
});

test('local fallback validation: out-of-range args are blocked locally (the schema subset cannot express min/max)', () => {
  assert.deepEqual(validateToolArgs({ input: 'a.mp4' }), []);
  assert.ok(validateToolArgs({}).length > 0);
  assert.ok(validateToolArgs({ input: 'a', maxFrames: 9999 }).length > 0 === false, '9999 is still inside the legal cap');
  assert.deepEqual(validateToolArgs({ input: 'a', maxFrames: 0 }), [], '0 = uncapped, legal');
  assert.ok(validateToolArgs({ input: 'a', maxFrames: -1 }).length > 0);
  assert.ok(validateToolArgs({ input: 'a', maxFrames: 20_000 }).length > 0);
  assert.ok(validateToolArgs({ input: 'a', from: 10, to: 5 }).length > 0);
  assert.ok(validateToolArgs({ input: 'a', strategy: 'turbo' }).length > 0);
  assert.ok(validateToolArgs({ input: 'a', budget: 1_700_000 }).length > 0, 'budget beyond the 1300x1300 ceiling must be blocked');
  assert.deepEqual(validateToolArgs({ input: 'a', budget: 1_200_000 }), [], '1.2M is legal now (within the 1300 side)');
});

test('local fallback validation: the frame cap and tier strategies are inside the allowed sets', () => {
  assert.deepEqual(validateToolArgs({ input: 'a', maxFrames: 96 }), []);
  assert.deepEqual(validateToolArgs({ input: 'a', maxFrames: 10_000 }), [], '10000 is the cap');
  assert.ok(validateToolArgs({ input: 'a', maxFrames: 10_001 }).length > 0, '10001 must be blocked');
  for (const s of ['quality', 'balanced', 'saver', 'frugal']) {
    assert.deepEqual(validateToolArgs({ input: 'a', strategy: s }), []);
  }
});


test('local fallback validation: zoom requires from/to and a valid range', () => {
  assert.deepEqual(validateZoomArgs({ input: 'a', from: 0, to: 5 }), []);
  assert.ok(validateZoomArgs({ input: 'a' }).length > 0);
  assert.ok(validateZoomArgs({ input: 'a', from: 5, to: 5 }).length > 0);
  assert.ok(validateZoomArgs({ input: 'a', from: -1, to: 5 }).length > 0);
  assert.ok(validateZoomArgs({ input: 'a', from: 0, to: 5, maxFrames: 300 }).length > 0);
});

test('contract: resident copy has a budget (six tools and their parameter notes are resent every turn)', () => {
  // after 2026-11-06 moved the why/token-cost/measured-numbers into video_help: the five tools' resident copy
  // went 6306 -> 5770, plus video_help's own 274 for 6044 total. This budget keeps it from growing back -
  // anything more belongs in src/storyboard/help.js (fetched on demand, zero resident cost).
  const sizeOf = (s) => (s.description ?? '').length
    + Object.values(s.parameters ?? {}).reduce((n, v) => n + (v?.description?.length ?? 0), 0);
  const specs = [
    storyboardToolSpec(), zoomToolSpec(), probeToolSpec(), locateToolSpec(),
    subtitlesToolSpec(), helpToolSpec(),
  ];
  const total = specs.reduce((n, s) => n + sizeOf(s), 0);
  assert.ok(total <= 6400, `six tools' resident copy totals ${total} chars, over the 6400 budget - move it into help.js`);
  for (const s of specs) {
    assert.ok(sizeOf(s) <= 2400, `${s.name} resident copy is ${sizeOf(s)} chars, over the per-tool budget of 2400`);
  }
});
