/**
 * subtitle-failed.test.mjs — "fetching site subtitles failed" must be kept apart from "ASR not configured" (issue #86).
 *
 * The bug: `fetchOnce()` in `subtitles.js` returns `no-ytdlp` / `no-subs` / `failed` / `needs-login`,
 * but only `needs-login` was surfaced separately. The others fell straight through to `transcript="no-key"`,
 * and `no-key` means "ASR not configured, never even attempted" — so the user goes to configure ASR
 * when what actually needs fixing is yt-dlp.
 *
 * The decision lives in `subtitleMissSource()` (pure) and `memoizable()` (pure),
 * so this file bites all four reasons directly.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { subtitleMissSource } from '../src/storyboard/transcript-pass.js';
import { memoizable } from '../src/storyboard/subtitles.js';

test('no-ytdlp: attempted but the tool is absent → subtitle-failed, not no-key', () => {
  const got = subtitleMissSource({ remote: { ok: false, reason: 'no-ytdlp' }, willTranscribe: false });
  assert.equal(got.source, 'subtitle-failed');
  assert.equal(got.reason, 'no-ytdlp');
});

test('failed: detail passes through with it (the tail of stderr is the only clue)', () => {
  const got = subtitleMissSource({
    remote: { ok: false, reason: 'failed', detail: 'ENOSPC: no space left on device' },
    willTranscribe: false,
  });
  assert.equal(got.source, 'subtitle-failed');
  assert.equal(got.reason, 'failed');
  assert.match(got.detail, /ENOSPC/);
  assert.ok(got.detail.length <= 300, 'the manifest must not swallow a whole stderr dump');
});

test('no-subs: this video genuinely has no site subtitles → still no-key (a verdict must not be told as a failure)', () => {
  const got = subtitleMissSource({ remote: { ok: false, reason: 'no-subs' }, willTranscribe: false });
  assert.equal(got.source, 'no-key');
});

test('needs-login: surfaced separately via subtitleNeedsLogin; stays no-key here', () => {
  const got = subtitleMissSource({ remote: { ok: false, reason: 'needs-login' }, willTranscribe: false });
  assert.equal(got.source, 'no-key');
});

test('no verdict while ASR will run (a missed subtitle fetch is just background info)', () => {
  assert.equal(subtitleMissSource({ remote: { ok: false, reason: 'no-ytdlp' }, willTranscribe: true }), null);
  assert.equal(subtitleMissSource({ remote: null, willTranscribe: true }), null);
});

test('no remote-subtitle step at all (local file / explicitly disabled) → no-key', () => {
  assert.equal(subtitleMissSource({ remote: null, willTranscribe: false }).source, 'no-key');
  assert.equal(subtitleMissSource({}).source, 'no-key');
});

// ---- memo: cache only verdicts that "cannot change" ----

test('memo: success and "genuinely no subtitles" are remembered; environment failures are not', () => {
  assert.equal(memoizable({ ok: true, segments: [] }), true);
  assert.equal(memoizable({ ok: false, reason: 'no-subs' }), true, 'this video having no subtitles is a verdict; it does not change with the environment');

  assert.equal(memoizable({ ok: false, reason: 'no-ytdlp' }), false, 'once yt-dlp is installed it should retry');
  assert.equal(memoizable({ ok: false, reason: 'failed' }), false, 'failing to write a temp dir is transient');
  assert.equal(memoizable({ ok: false, reason: 'needs-login' }), false, 'once logged in it should retry');
  assert.equal(memoizable(null), false);
});
