/**
 * probe-cli.test.mjs — gatekeeper tests for the `dsh-video-probe` thin shell.
 *
 * Why it exists: probe's whole value is "cheap and never crashes". It sits at the first
 * step of scripts/Pipeline; if it dumps a stack on bad input — or still exits 0 — the
 * upstream carries empty info into a full-video scan. Only three things are pinned here,
 * **never touching ffmpeg** (fast, runs on every platform):
 *   1. the bin is really registered in package.json and the file exists
 *   2. no input → exit 1 + a usage hint
 *   3. missing file → exit 1 + one plain sentence, not a bare stack
 * The real file-reading happy path is covered by environment tests like
 * test/binaries.test.mjs.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'probe.mjs');

/** Run the CLI once, capturing stdout/stderr/exit code together (never throws). */
async function cli(args) {
  try {
    const { stdout, stderr } = await run(process.execPath, [BIN, ...args], { cwd: ROOT, timeout: 20000 });
    return { code: 0, stdout, stderr };
  } catch (e) {
    return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

test('probe: dsh-video-probe is registered in package.json and the file exists', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  // `npm pkg fix` / `npm publish` both normalize `./bin/x.mjs` into `bin/x.mjs`,
  // so both spellings are accepted here — the assertion must not go red over an
  // unrelated prefix.
  const rel = String(pkg.bin['dsh-video-probe'] || '').replace(/^\.\//, '');
  assert.equal(rel, 'bin/probe.mjs');
  assert.ok(existsSync(path.join(ROOT, rel)));
});

test('probe: no input → exit 1 with a usage hint', async () => {
  const r = await cli([]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /usage:/);
});

test('probe: missing file → exit 1 with a plain error, not a bare stack', async () => {
  const r = await cli(['this-file-does-not-exist.mp4']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /probe failed:/);
  assert.match(r.stderr, /ffmpeg/);          // it points the way, not just "it failed"
  assert.doesNotMatch(r.stderr, /^\s+at\s/m); // no stack trace
});

test('probe: unknown switches are called out on the spot (the convention since 0.6)', async () => {
  const r = await cli(['missing.mp4', '--frames', '9']);
  assert.match(r.stderr, /unrecognized flags: --frames/);
});
