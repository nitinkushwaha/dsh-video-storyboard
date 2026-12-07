/**
 * browser-time.test.mjs — reading the real playback position from the browser.
 *
 * This is the fallback for "SMTC refreshes too sparsely": `currentTime` inside the browser
 * is a millisecond-accurate truth. But it is **opt-in** (the browser must start with
 * --remote-debugging-port), and the host's own pages must be excluded.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { hasDebugPort, listTargets, pickVideoTarget, probeBrowser, readBrowserPosition } from '../src/storyboard/browser-time.js';

test('returns null when the port is closed (no throw, no noise)', async () => {
  const port = 6553;                       // nobody listens
  assert.equal(await listTargets({ port, timeoutMs: 400 }), null);
  assert.equal(await hasDebugPort({ port }), false);
  assert.equal(await readBrowserPosition({ port, timeoutMs: 400 }), null);
});

/**
 * The sole reason probeBrowser exists: **"browser not running" and "running but no video"
 * must be distinguishable**. Both used to be plain `null`, and the upper layer had to infer
 * "is the browser there" from "is there a position".
 */
test('probeBrowser: no port configured → unconfigured (not closed, not error)', async () => {
  const r = await probeBrowser({ port: null });
  assert.equal(r.state, 'unconfigured');
  assert.equal(r.port, null);
});

test('probeBrowser: port unreachable → closed', async () => {
  const r = await probeBrowser({ port: 6553, timeoutMs: 400 });
  assert.equal(r.state, 'closed');
  assert.equal(r.port, 6553);
});

test('target picking prefers Bilibili pages', () => {
  const targets = [
    { type: 'page', id: 'a', url: 'https://example.com/', webSocketDebuggerUrl: 'ws://a' },
    { type: 'page', id: 'b', url: 'https://www.bilibili.com/video/BV1xx', webSocketDebuggerUrl: 'ws://b' },
    { type: 'background_page', id: 'c', url: 'https://x/', webSocketDebuggerUrl: 'ws://c' },
  ];
  assert.equal(pickVideoTarget(targets).id, 'b');
});

test('null when there are no page targets (not a throw)', () => {
  assert.equal(pickVideoTarget([]), null);
  assert.equal(pickVideoTarget([{ type: 'service_worker', url: 'x' }]), null);
});

test('file:// URLs decode back to local paths (how locally opened videos become inputs)', async () => {
  const { fileUrlToPath } = await import('../src/storyboard/browser-time.js');
  assert.equal(fileUrlToPath('file:///D:/a%20b.mp4'), 'D:/a b.mp4');
  assert.equal(fileUrlToPath('file:///D:/JiJiDown/x.mp4'), 'D:/JiJiDown/x.mp4');
  assert.equal(fileUrlToPath('https://www.bilibili.com/video/BV1'), null);
  assert.equal(fileUrlToPath(''), null);
  assert.equal(fileUrlToPath(null), null);
});

test('port config can live in ~/.dsh/video.json (the desktop build cannot see setx env vars)', async () => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { configuredPort } = await import('../src/storyboard/browser-time.js');

  const home = await mkdtemp(join(tmpdir(), 'vcfg-'));
  try {
    // No file + no env → not enabled
    assert.equal(configuredPort({ DSH_HOME: home }), null);
    // Port in the file → use it
    await writeFile(join(home, 'video.json'), JSON.stringify({ browserPort: 9444 }), 'utf8');
    assert.equal(configuredPort({ DSH_HOME: home }), 9444);
    // Explicitly disabled
    await writeFile(join(home, 'video.json'), JSON.stringify({ browserPort: false }), 'utf8');
    assert.equal(configuredPort({ DSH_HOME: home }), null);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('cookies convert to Netscape format (what yt-dlp understands)', async () => {
  const { cookiesToNetscape } = await import('../src/storyboard/browser-time.js');
  const txt = cookiesToNetscape([
    { name: 'SESSDATA', value: 'abc%2C123', domain: '.bilibili.com', path: '/', expires: 1800000000, secure: true },
    { name: 'buvid3', value: 'x', domain: 'www.bilibili.com', path: '/', expires: -1, secure: false },
    { value: 'no-name' },                       // dirty data must be skipped
  ]);
  const lines = txt.split('\n').filter((l) => l && !l.startsWith('#'));
  assert.equal(lines.length, 2, 'exactly two valid cookies');
  assert.match(lines[0], /^\.bilibili\.com\tTRUE\t\/\tTRUE\t1800000000\tSESSDATA\tabc%2C123$/);
  assert.match(lines[1], /^www\.bilibili\.com\tFALSE\t\/\tFALSE\t0\tbuvid3\tx$/);
});
