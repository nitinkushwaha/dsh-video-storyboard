/**
 * schema-audit.test.mjs — **the host filters parameters by schema**: an argument the handler
 * reads but the schema does not declare never reaches the handler — **no error, no warning**,
 * it just quietly falls back to the default.
 *
 * This class of bug kept recurring in this repo: zoom's `transcriptFile`/`detail`, watch's
 * `browserPort`, locate's `cookies`/`allowAnonymous` — four independent PRs fixed the same thing.
 * Eyeballing two tables cannot keep up, so this file performs a static audit:
 *
 *   1. scan each tool's handler modules for `args.X` → "which parameters it actually reads";
 *   2. assert those names are all in the tool's `parameters` (otherwise the host swallows them);
 *   3. assert the schema has no duplicate keys (in an object literal a later key silently
 *      overwrites the earlier one);
 *   4. assert the `dsh.plugin.json` version matches `package.json`.
 *
 * No host needed, no network — a pure text audit, so it always runs in CI.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  danmakuToolSpec, helpToolSpec, indexToolSpec, locateToolSpec, probeToolSpec,
  storyboardToolSpec, subtitlesToolSpec, zoomToolSpec,
} from '../src/tool-spec.js';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
// normalize line endings on read: this test does **text slicing**, and CRLF would break every `\n` match
const read = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const src = (name) => read(join(ROOT, 'src', name));

/**
 * Which modules make up each tool's handler.
 *
 * **It must be exact per tool**: cram two handlers into one module and the scan yields their
 * union, instantly invalidating the audit. `storyboard/board.js` is the shared parameter
 * normalization layer for storyboard / zoom, so it counts for both sides.
 *
 * Paths are relative to `src/`; see the module table in the README for how `src/storyboard/` is split.
 * The watch-together handler is not here — it moved with `dsh-watch-together`, which has the same audit.
 */
const HANDLER_MODULES = {
  video_storyboard: ['tools/storyboard.js', 'tools/shared.js', 'storyboard/board.js'],
  video_zoom: ['tools/zoom.js', 'tools/shared.js', 'storyboard/board.js'],
  video_probe: ['tools/probe.js'],
  video_locate: ['tools/locate.js'],
  video_help: ['tools/help.js'],
  // these three tools were added after 0.8.0 and kept missing from the audit — the `times`
  // "missing declaration" incident slipped out through here
  video_subtitles: ['tools/subtitles.js'],
  video_index: ['tools/video-index.js'],
  video_danmaku: ['tools/video-danmaku.js'],
};

/**
 * `board.js` branches on kind when reading parameters; a static scan cannot tell branches
 * apart, so it picks up a few names belonging to the other side.
 * Each entry here explains **why that tool truly does not need it** — a new entry must come
 * with a reason, otherwise this audit degenerates into box-ticking.
 */
const SHARED_NOISE = {
  video_storyboard: [
    'zoomHeight', // read in fetchOptionsFor only when kind === 'zoom'
  ],
  video_zoom: [
    'sheets', 'hotwords', 'textOnly', 'planThresholds', 'adaptive', // boardOptions' kind==='board' branch
    // dryRun hangs only off the kind==='board' branch: zoom itself is "re-look at a small span",
    // and rehearsing it first pays less than just producing the image (its window is a few
    // dozen seconds and one picture at most)
    'dryRun',
    // boardGeometry() / segment are read only in the kind==='board' branch; zoom's sharpness goes through zoomHeight+quality
    'budget', 'maxPerSheet', 'need', 'segment',
  ],
};

/** Scans a module for every `args.X` / `args?.X` — the parameter names the handler actually reads */
function readArgNames(source) {
  const names = new Set();
  for (const m of source.matchAll(/\bargs\??\.([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  return names;
}

const SPECS = {
  video_storyboard: storyboardToolSpec,
  video_zoom: zoomToolSpec,
  video_probe: probeToolSpec,
  video_locate: locateToolSpec,
  video_help: helpToolSpec,
  video_subtitles: subtitlesToolSpec,
  video_index: indexToolSpec,
  video_danmaku: danmakuToolSpec,
};

test('schema audit: every args name a tool handler reads is declared in its schema', () => {
  const problems = [];
  for (const [tool, modules] of Object.entries(HANDLER_MODULES)) {
    const declared = new Set(Object.keys(SPECS[tool]().parameters ?? {}));
    const read = new Set();
    for (const mod of modules) {
      for (const name of readArgNames(src(mod))) {
        if (declared.has(name)) continue;
        if ((SHARED_NOISE[tool] ?? []).includes(name)) continue;
        read.add(name);
      }
    }
    if (read.size > 0) {
      problems.push(`${tool}: handler reads but schema does not declare [${[...read].sort().join(', ')}] `
        + `(the host would silently drop them; see ${modules.join(' / ')})`);
    }
  }
  assert.deepEqual(problems, [], `\n${problems.join('\n')}\n`);
});

test('schema audit: parameters has no duplicate keys (a later one silently overwrites the earlier)', () => {
  // between `parameters:` and `output:`, a `^      name: ` line is a direct child key of the parameter table
  const regions = {
    video_storyboard: storyboardToolSpec, video_zoom: zoomToolSpec, video_probe: probeToolSpec,
    video_locate: locateToolSpec,
  };
  // each tool reads its own spec file; if the slicing convention drifts it slices to an empty
  // string, which is why keys being non-empty is asserted below.
  const FILES = {
    video_storyboard: 'src/storyboard/tool-spec.js', video_zoom: 'src/storyboard/tool-spec.js',
    video_probe: 'src/storyboard/tool-spec.js', video_locate: 'src/storyboard/tool-spec.js',
  };
  const problems = [];
  for (const tool of Object.keys(regions)) {
    // slice each spec function body separately: one file holds several functions, so no whole-file scan
    const all = read(join(ROOT, FILES[tool]));
    const fn = all.slice(all.indexOf(`export function ${regions[tool].name}(`) === -1
      ? 0 : all.indexOf(`export function ${regions[tool].name}(`));
    const body = fn.slice(0, fn.indexOf('\n}\n') + 1);
    const from = body.indexOf('parameters: {');
    const to = body.indexOf('\n    output: {');
    assert.ok(from > 0 && to > from, `${tool}: could not locate the parameters → output span`);
    const keys = [...body.slice(from, to).matchAll(/\n {6}([A-Za-z_$][\w$]*): /g)].map((m) => m[1]);
    assert.ok(keys.length > 0, `${tool}: sliced out zero parameter keys — the slicing convention no longer matches the code`);
    const seen = new Set();
    for (const k of keys) {
      if (seen.has(k)) problems.push(`${tool}: parameter ${k} is defined twice`);
      seen.add(k);
    }
  }
  assert.deepEqual(problems, [], `\n${problems.join('\n')}\n`);
});

test('schema audit: dsh.plugin.json version matches package.json', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const plugin = JSON.parse(readFileSync(join(ROOT, 'dsh.plugin.json'), 'utf8'));
  assert.equal(plugin.version, pkg.version,
    'a stale dsh.plugin.json version makes people install a plugin that "looks like the old release"');
});

test('schema audit: the tool names match their registration entry points', () => {
  // storyboard registers in storyboard/register.js; index.js only orchestrates — hence that file.
  const sb = src('storyboard/register.js');
  for (const [tool, makeSpec] of Object.entries(SPECS)) {
    assert.equal(makeSpec().name, tool);
    assert.ok(sb.includes('ToolSpec()'),
      `${tool} should be registered in its own register.js (spread via ...xxxToolSpec())`);
  }
});
