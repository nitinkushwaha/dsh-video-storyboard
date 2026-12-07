import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { assertFetchableUrl, assertFetchableUrlResolved, isHttpUrl, isPrivateAddress, normalizeUrl } from '../src/storyboard/url.js';
import { discoverYtdlp, explainYtdlpError, formatSelector, loadVideoConfig, resolveAuth, summariseInfo, unwrapSingle } from '../src/storyboard/ytdlp.js';
import { audioEvidence, fetchMedia } from '../src/storyboard/fetch.js';
import { freeBytes, mediaDir, mediaKey, mediaMaxBytes, pruneMedia } from '../src/storyboard/media-store.js';
import { DEFAULT_FFMPEG, probeVideo } from '../src/storyboard/probe.js';
import { pickVideoFormat, resolveDirectUrl, __clearDirectCache } from '../src/storyboard/direct-url.js';

/* ---------------------------------------------------------------- link validation */

test('isHttpUrl: only http(s) counts; bare paths and file:// do not', () => {
  assert.equal(isHttpUrl('https://www.bilibili.com/video/BV1xx'), true);
  assert.equal(isHttpUrl('http://example.com/a.mp4'), true);
  assert.equal(isHttpUrl('D:/videos/a.mp4'), false);
  assert.equal(isHttpUrl('C:\\videos\\a.mp4'), false);
  assert.equal(isHttpUrl('file:///c:/a.mp4'), false);
  assert.equal(isHttpUrl(undefined), false);
});

test('assertFetchableUrl: refuses intranet and loopback (SSRF guard)', () => {
  for (const bad of [
    'http://127.0.0.1/a', 'http://localhost/a', 'http://10.0.0.5/a',
    'http://192.168.1.1/a', 'http://172.16.0.1/a', 'http://169.254.169.254/latest/meta-data',
  ]) {
    assert.throws(() => assertFetchableUrl(bad), /private\/loopback|only http/, bad);
  }
  assert.equal(assertFetchableUrl('https://www.bilibili.com/video/BV1xx'), 'https://www.bilibili.com/video/BV1xx');
});

/**
 * The three bypasses from AploSec's 2026-12-03 report (v6 mapping, link-local, trailing dot).
 * The point of this test is not "verify the regex one more time" but **pinning known bypasses
 * into cases** — whoever changes the guard later must first keep these lines green.
 */
test('assertFetchableUrl: known bypasses (IPv4-mapped / fe80 / trailing dot / single-label) must keep being refused', () => {
  for (const bad of [
    'http://[::ffff:127.0.0.1]:8080/mapped',
    'http://[::ffff:169.254.169.254]/',
    'http://[fe80::1]:8080/',
    'http://localhost.:8080/dot',
    'http://LOCALHOST:8080/',
    'http://[::1]/', 'http://[::]/', 'http://0.0.0.0/',
    'http://100.64.1.1/', 'http://[fd00::1]/', 'http://nas/', 'http://printer.local/',
  ]) {
    assert.throws(() => assertFetchableUrl(bad), /private\/loopback/, bad);
  }
  // Public v4/v6 must not be caught in the crossfire
  for (const good of ['http://8.8.8.8/a', 'https://[2606:4700:4700::1111]/a']) {
    assert.equal(assertFetchableUrl(good), good);
  }
});

test('assertFetchableUrlResolved: a hostname resolving to an intranet address is refused too (invisible in the literal)', async () => {
  const lookup = async () => [{ address: '10.1.2.3', family: 4 }];
  await assert.rejects(
    () => assertFetchableUrlResolved('http://innocent.example.com/a', { lookup }),
    /resolves to a private host/,
  );
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  assert.equal(await assertFetchableUrlResolved('http://ok.example.com/a', { lookup: publicLookup }),
    'http://ok.example.com/a');
  // Unresolvable ⇒ no fabricated error; let downstream report the original one
  const brokenLookup = async () => { throw Object.assign(new Error('nope'), { code: 'ENOTFOUND' }); };
  assert.equal(await assertFetchableUrlResolved('http://gone.example.com/a', { lookup: brokenLookup }),
    'http://gone.example.com/a');
});

/**
 * The raw AAAA from `dns.lookup` is **dotted** (`::ffff:127.0.0.1`), not the WHATWG-normalized
 * `::ffff:7f00:1`. When expanding `::` the dotted tail must land in the **last two groups** —
 * placed earlier it parses as `0:0:0:0:0:7f00:1:ffff`, the mapping criterion
 * (`g[5]===0xffff`) fails to recognize it, and loopback slips through the **resolution layer**.
 */
test('assertFetchableUrlResolved: dotted-tail IPv4-mapped addresses must be refused at the resolution layer (raw AAAA from dns.lookup)', async () => {
  for (const address of ['::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:10.0.0.1']) {
    const lookup = async () => [{ address, family: 6 }];
    await assert.rejects(
      () => assertFetchableUrlResolved('http://innocent.example.com/a', { lookup }),
      /resolves to a private host/,
      address,
    );
  }
  // The public version of the same mapped address must not be caught in the crossfire
  const lookup = async () => [{ address: '::ffff:93.184.216.34', family: 6 }];
  assert.equal(await assertFetchableUrlResolved('http://ok.example.com/a', { lookup }),
    'http://ok.example.com/a');
});

test('isPrivateAddress: private v4 embedded in NAT64 / 6to4 counts as private too', () => {
  // 64:ff9b::/96 and 2002::/16 are refused only when the embedded v4 is private, sparing
  // ordinary public v6
  for (const bad of ['64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::1', '2002:a00:1::1']) {
    assert.equal(isPrivateAddress(bad), true, bad);
  }
  for (const good of ['64:ff9b::5db8:d822', '2002:5db8:d822::1', '2606:4700:4700::1111']) {
    assert.equal(isPrivateAddress(good), false, good);
  }
  // Invalid syntax is not guessed: return false and let upstream treat it as "not an IP"
  for (const junk of ['::ffff:999.0.0.1', '1:2:3::4::5', 'gggg::1']) {
    assert.equal(isPrivateAddress(junk), false, junk);
  }
});

test('normalizeUrl: strips off-site tracking params but keeps the part number', () => {
  const a = normalizeUrl('https://www.bilibili.com/video/BV1xx?spm_id_from=333.999&vd_source=abc&p=2');
  assert.ok(!a.includes('spm_id_from'));
  assert.ok(!a.includes('vd_source'));
  assert.ok(a.includes('p=2'), 'the part number p must survive, otherwise different parts collide on one cache key');
});

test('normalizeUrl: two spellings of the same link get the same key', () => {
  const a = normalizeUrl('https://www.bilibili.com/video/BV1xx?spm_id_from=1');
  const b = normalizeUrl('https://WWW.bilibili.com/video/BV1xx');
  assert.equal(mediaKey(a, 360), mediaKey(b, 360));
});

test('mediaKey: different resolution → different key', () => {
  const u = 'https://example.com/v';
  assert.notEqual(mediaKey(u, 360), mediaKey(u, 1080));
});

/* ---------------------------------------------------------------- format selection */

test('formatSelector: Bilibili is DASH, so bv*+ba is required, not b', () => {
  // Progressive single-file first (fast, no merging); fall back to DASH when unavailable
  assert.equal(formatSelector(360), 'b[height<=360][acodec!=none]/bv*[height<=360]+ba/b[height<=360][acodec!=none]/bv*+ba/b');
  assert.equal(formatSelector(1080, { withAudio: false }), 'b[height<=1080]/bv*[height<=1080]/bv*/b');
  assert.equal(formatSelector(0), 'bv*+ba/b[acodec!=none]/b');
});

test('formatSelector: the tail must keep an unfiltered fallback (portrait height is the long edge and would match nothing)', () => {
  // a 9:16 video appears in yt-dlp as 360x640 / 480x852: height<=480 matches no format
  assert.ok(formatSelector(480).endsWith('/bv*+ba/b'));
  assert.ok(formatSelector(480).startsWith('b[height<=480][acodec!=none]'), 'try progressive first, but it must carry audio');
  assert.ok(formatSelector(480, { withAudio: false }).endsWith('/bv*/b'));
});

test('summariseInfo: counts only tracks with picture; heights deduped ascending', () => {
  const s = summariseInfo({
    title: 't', duration: 90.5,
    formats: [
      { vcodec: 'none', acodec: 'mp4a', height: null },
      { vcodec: 'avc1', height: 720 },
      { vcodec: 'avc1', height: 360 },
      { vcodec: 'avc1', height: 720 },
      { vcodec: 'avc1', height: 1080 },
    ],
  });
  assert.deepEqual(s.heights, [360, 720, 1080]);
  assert.equal(s.maxHeight, 1080);
  assert.equal(s.title, 't');
  assert.equal(s.duration, 90.5);
});

test('summariseInfo: with no video tracks at all maxHeight is null, not invented', () => {
  const s = summariseInfo({ formats: [{ vcodec: 'none', acodec: 'mp4a' }] });
  assert.deepEqual(s.heights, []);
  assert.equal(s.maxHeight, null);
});

test('unwrapSingle: playlists take the first entry; an empty list errors clearly', () => {
  assert.deepEqual(unwrapSingle({ _type: 'playlist', entries: [{ id: 'a' }] }, 'u'), { id: 'a' });
  assert.deepEqual(unwrapSingle({ id: 'b' }, 'u'), { id: 'b' });
  assert.throws(() => unwrapSingle({ _type: 'playlist', entries: [] }, 'u'), /no playable entry/);
});

/* ---------------------------------------------------------------- auth */

test('resolveAuth: no cookie does not block; returns anonymous + one warning', async () => {
  // Early versions threw here. Measured counter-example: BV1BK411Q7ys already gives 1080p
  // anonymously; a hard block only sends the model off on rounds of pointless debugging.
  // Now: "probe first, then judge".
  const auth = await resolveAuth({ env: { DSH_HOME: tmpdir() }, config: {} });
  assert.equal(auth.kind, 'anonymous');
  assert.equal(auth.cookiesPath, null);
  assert.match(auth.warning, /not guaranteed/);
  assert.match(auth.warning, /video\.json/);
});

test('resolveAuth: allowAnonymous means "I know it is anonymous, stop reminding me"', async () => {
  const auth = await resolveAuth({ env: {}, config: {}, allowAnonymous: true });
  assert.equal(auth.kind, 'anonymous');
  assert.equal(auth.warning, null, 'once anonymity is explicit, no more nagging');
});

test('resolveAuth: a nonexistent cookie file errors out instead of quietly going anonymous', async () => {
  await assert.rejects(() => resolveAuth({ cookies: join(tmpdir(), 'no-such-cookies.txt'), env: {}, config: {} }),
    /cookies file not found/);
});

test('loadVideoConfig: returns an empty object when unreadable, no throw', async () => {
  const config = await loadVideoConfig({ env: { DSH_HOME: join(tmpdir(), 'definitely-no-dsh-home') } });
  assert.deepEqual(config, {});
});

test('resolveAuth: cookies in ~/.dsh/video.json are honored (the desktop build cannot read setx variables)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cfg-'));
  try {
    const cookies = join(root, 'ck.txt');
    await writeFile(cookies, '# Netscape\n', 'utf8');
    await writeFile(join(root, 'video.json'), JSON.stringify({ cookies }), 'utf8');
    const auth = await resolveAuth({ env: { DSH_HOME: root } });
    assert.equal(auth.kind, 'cookies');
    assert.equal(auth.cookiesPath, cookies);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('resolveAuth: environment variable wins over the config file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cfg2-'));
  try {
    const fromFile = join(root, 'a.txt');
    const fromEnv = join(root, 'b.txt');
    await writeFile(fromFile, '# Netscape\n', 'utf8');
    await writeFile(fromEnv, '# Netscape\n', 'utf8');
    await writeFile(join(root, 'video.json'), JSON.stringify({ cookies: fromFile }), 'utf8');
    const auth = await resolveAuth({ env: { DSH_HOME: root, DSH_VIDEO_COOKIES: fromEnv } });
    assert.equal(auth.cookiesPath, fromEnv);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- error translation */

test('explainYtdlpError: four common failures each yield an actionable conclusion', () => {
  assert.match(explainYtdlpError('ERROR: Failed to decrypt with DPAPI'), /App-Bound/);
  assert.match(explainYtdlpError('ERROR: Sign in to confirm you are not a bot'), /SESSDATA may also have expired/);
  assert.match(explainYtdlpError('ERROR: HTTP Error 412: Precondition Failed'), /rate-limited/);
  assert.match(explainYtdlpError('ERROR: Requested format is not available'), /DASH tracks/);
});

test('explainYtdlpError: unrecognized errors keep the last three lines, nothing swallowed', () => {
  const msg = explainYtdlpError('line1\nline2\nline3\nline4', 3);
  assert.match(msg, /exited 3/);
  assert.match(msg, /line4/);
});

/* ---------------------------------------------------------------- end-to-end (fake yt-dlp) */

const FAKE_SOURCE = `
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const args = process.argv.slice(2);
if (process.env.FAKE_ARGS_FILE) writeFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify(args));
if (args.includes('--version')) { console.log('9999.01.01'); process.exit(0); }
if (process.env.FAKE_FAIL === '1') {
  console.error('ERROR: Sign in to confirm you are not a bot');
  process.exit(1);
}
if (args.includes('-J')) {
  console.log(JSON.stringify({
    title: 'fake video', duration: 60,
    filesize_approx: 1024 * 1024,
    formats: [
      { vcodec: 'none', acodec: 'mp4a', url: 'https://cdn/audio.m4a' },
      { vcodec: 'avc1', height: 360, tbr: 300, url: 'https://cdn/v360.mp4', http_headers: { Referer: 'https://www.bilibili.com/' } },
      { vcodec: 'avc1', height: 720, tbr: 900, url: 'https://cdn/v720.mp4' },
      { vcodec: 'avc1', height: 1080, tbr: 1500, url: 'https://cdn/v1080.mp4?deadline=1793121239' },
    ],
  }));
  process.exit(0);
}
const outAt = args.indexOf('-o');
if (outAt !== -1) {
  const real = args[outAt + 1].replace('%(ext)s', process.env.FAKE_EXT || 'mp4');
  mkdirSync(dirname(real), { recursive: true });
  writeFileSync(real, Buffer.alloc(2048, 7));
}
console.log('[download] 100%');
`;

async function makeHarness() {
  // The direct-link cache is module-level and must be isolated between tests — otherwise a
  // URL remembered by one case gets hit by the next
  __clearDirectCache();
  const root = await mkdtemp(join(tmpdir(), 'dsh-fetch-'));
  const fake = join(root, 'fake-ytdlp.mjs');
  await writeFile(fake, FAKE_SOURCE, 'utf8');
  const media = join(root, 'media');
  const cookies = join(root, 'cookies.txt');
  await writeFile(cookies, '# Netscape HTTP Cookie File\n.bilibili.com\tTRUE\t/\tFALSE\t1\tSESSDATA\tx\n', 'utf8');
  const ytdlp = { bin: process.execPath, prefix: [fake] };
  // DSH_HOME points at a temp dir: otherwise resolveAuth reads the real ~/.dsh/video.json,
  // making test results depend on whatever this machine happens to have configured
  const env = { DSH_VIDEO_MEDIA_DIR: media, DSH_VIDEO_MEDIA_MAX_MB: '300', DSH_HOME: root };
  return { root, media, cookies, ytdlp, env, fake, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('fetchMedia: resolve → download → second call hits the cache', async () => {
  const h = await makeHarness();
  try {
    const first = await fetchMedia('https://www.bilibili.com/video/BV1xx', {
      ytdlp: h.ytdlp, env: h.env, cookies: h.cookies,
    });
    assert.equal(first.source.cached, false);
    assert.equal(first.source.maxAvailable, 1080);
    assert.deepEqual(first.source.availableHeights, [360, 720, 1080]);
    assert.equal(first.source.auth, 'cookies');
    assert.equal(first.source.scanActual, 360);
    assert.equal(first.source.zoomTarget, 1080);
    assert.equal(first.source.degraded, undefined, 'with 1080 reachable there must be no degraded flag');
    assert.equal((await stat(first.path)).size, 2048);

    const second = await fetchMedia('https://www.bilibili.com/video/BV1xx', {
      ytdlp: h.ytdlp, env: h.env, cookies: h.cookies,
    });
    assert.equal(second.source.cached, true, 'a second call with the same link must hit, or every downstream cache breaks');
    assert.equal(second.path, first.path, 'the path must be stable');
    // meta.json is the only copy of "what this link can provide": when a hit cannot read it,
    // maxAvailable/zoomTarget vanish and downstream treats a 1080p source as an unknown tier.
    assert.equal(second.source.maxAvailable, 1080, 'a cache hit must keep the meta’s highest tier');
    assert.deepEqual(second.source.availableHeights, [360, 720, 1080], 'a cache hit must keep the selectable resolutions');
    assert.equal(second.source.zoomTarget, 1080, 'a cache hit must keep the zoom target tier');
  } finally {
    await h.cleanup();
  }
});

test('fetchMedia: passes the ffmpeg path to yt-dlp for DASH merging', async () => {
  const h = await makeHarness();
  const argsFile = join(h.root, 'args.json');
  const prev = process.env.FAKE_ARGS_FILE;
  process.env.FAKE_ARGS_FILE = argsFile;
  try {
    const ffmpegPath = join(h.root, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    await fetchMedia('https://www.bilibili.com/video/BV1dash-ffmpeg', {
      ytdlp: h.ytdlp, env: h.env, cookies: h.cookies, scanHeight: 360, ffmpegPath,
    });
    const args = JSON.parse(await readFile(argsFile, 'utf8'));
    const at = args.indexOf('--ffmpeg-location');
    assert.ok(at >= 0, 'the ffmpeg location must be passed to yt-dlp, otherwise DASH merging fails silently');
    assert.equal(args[at + 1], ffmpegPath);
  } finally {
    if (prev === undefined) delete process.env.FAKE_ARGS_FILE; else process.env.FAKE_ARGS_FILE = prev;
    await h.cleanup();
  }
});

test('fetchMedia: converges DASH-produced video.f100022.mp4 to video.mp4', async () => {
  const h = await makeHarness();
  const prev = process.env.FAKE_EXT;
  process.env.FAKE_EXT = 'f100022.mp4';
  try {
    const r = await fetchMedia('https://www.bilibili.com/video/BV1dash', {
      ytdlp: h.ytdlp, env: h.env, cookies: h.cookies, scanHeight: 360,
    });
    assert.equal(r.path.endsWith('video.mp4'), true, 'the final path must be the stable video.mp4');
    assert.equal((await stat(r.path)).size, 2048);
    assert.equal(r.source.bytes, 2048);
    assert.ok(!(await readdir(h.media, { recursive: true })).some((n) => String(n).includes('f100022')));
  } finally {
    if (prev === undefined) delete process.env.FAKE_EXT; else process.env.FAKE_EXT = prev;
    await h.cleanup();
  }
});

test('fetchMedia: audio-only output errors clearly instead of renaming the m4a into video.mp4', async () => {
  const h = await makeHarness();
  const prev = process.env.FAKE_EXT;
  process.env.FAKE_EXT = 'm4a';
  try {
    await assert.rejects(
      () => fetchMedia('https://www.bilibili.com/video/BV1audio', {
        ytdlp: h.ytdlp, env: h.env, cookies: h.cookies, scanHeight: 360,
      }),
      /audio only.*video\.m4a/s,
    );
    // no fake video.mp4 may be left in the cache directory
    const left = await readdir(h.media, { recursive: true }).catch(() => []);
    assert.equal(left.some((n) => String(n).endsWith('video.mp4')), false);
  } finally {
    if (prev === undefined) delete process.env.FAKE_EXT; else process.env.FAKE_EXT = prev;
    await h.cleanup();
  }
});

test('fetchMedia: when the source tops out at 720, flags source-max-720p instead of pretending success', async () => {
  const h = await makeHarness();
  try {
    const fake720 = join(h.root, 'fake720.mjs');
    await writeFile(fake720, FAKE_SOURCE.replace(
      /\{ vcodec: 'avc1', height: 1080[^}]*\},?\s*/,
      '',
    ), 'utf8');
    const { source } = await fetchMedia('https://example.com/v', {
      ytdlp: { bin: process.execPath, prefix: [fake720] }, env: h.env, cookies: h.cookies, zoomHeight: 1080,
    });
    assert.equal(source.maxAvailable, 720);
    assert.equal(source.zoomTarget, 720);
    assert.deepEqual(source.degraded, ['source-max-720p']);
  } finally {
    await h.cleanup();
  }
});

test('fetchMedia: cleans up half-finished directories when yt-dlp fails, no empty shells', async () => {
  const h = await makeHarness();
  try {
    const failing = join(h.root, 'fail.mjs');
    await writeFile(failing, FAKE_SOURCE, 'utf8');
    const prev = process.env.FAKE_FAIL;
    process.env.FAKE_FAIL = '1';
    try {
      await assert.rejects(
        () => fetchMedia('https://example.com/v', {
          ytdlp: { bin: process.execPath, prefix: [failing] }, env: h.env, cookies: h.cookies,
        }),
        /SESSDATA may also have expired/,
      );
    } finally {
      if (prev === undefined) delete process.env.FAKE_FAIL; else process.env.FAKE_FAIL = prev;
    }
    const left = await readdir(h.media).catch(() => []);
    assert.deepEqual(left, [], 'no half video directory may remain after failure');
  } finally {
    await h.cleanup();
  }
});

test('fetchMedia: non-http links are refused outright', async () => {
  await assert.rejects(() => fetchMedia('D:/a.mp4', {}), /only http\(s\) links/);
});

/* ---------------------------------------------------------------- direct link */

test('resolveDirectUrl: video only, highest tier under the cap, parses deadline', async () => {
  const h = await makeHarness();
  try {
    const direct = await resolveDirectUrl('https://example.com/v', {
      ytdlp: h.ytdlp, env: h.env, cookies: h.cookies, height: 1080,
    });
    assert.equal(direct.url, 'https://cdn/v1080.mp4?deadline=1793121239');
    assert.equal(direct.height, 1080);
    assert.equal(direct.expiresAt, 1793121239 * 1000);
    assert.ok(direct.userAgent.includes('Mozilla'), 'a missing UA gets 403 from the CDN');
  } finally {
    await h.cleanup();
  }
});

test('resolveDirectUrl: with cap 720 it will not jump tiers to grab 1080', async () => {
  const h = await makeHarness();
  try {
    const direct = await resolveDirectUrl('https://example.com/v', {
      ytdlp: h.ytdlp, env: h.env, cookies: h.cookies, height: 720,
    });
    assert.equal(direct.height, 720);
    assert.equal(direct.url, 'https://cdn/v720.mp4');
  } finally {
    await h.cleanup();
  }
});

/* ---------------------------------------------------------------- cache eviction */

test('pruneMedia: over the cap deletes oldest-first by mtime, whole directories at a time', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-prune-'));
  try {
    const dir = join(root, 'media');
    const old = join(dir, 'old');
    const fresh = join(dir, 'fresh');
    await mkdir(old, { recursive: true });
    await mkdir(fresh, { recursive: true });
    await writeFile(join(old, 'video.mp4'), Buffer.alloc(1024, 1));
    await writeFile(join(old, 'extra.bin'), Buffer.alloc(1024, 1));
    await writeFile(join(fresh, 'video.mp4'), Buffer.alloc(1024, 2));

    const past = new Date(Date.now() - 86_400_000);
    await utimes(join(old, 'video.mp4'), past, past);
    await utimes(join(old, 'extra.bin'), past, past);

    // Cap 1.5KB: the two directories total 3KB, so the oldest must go
    const result = await pruneMedia({ dir, maxBytes: 1536 });
    assert.equal(result.removed, 1);
    const left = await readdir(dir);
    assert.deepEqual(left, ['fresh'], 'the old directory should be deleted whole, not file-by-file');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pruneMedia: with headroom nothing is deleted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-prune2-'));
  try {
    const dir = join(root, 'media');
    await mkdir(join(dir, 'a'), { recursive: true });
    await writeFile(join(dir, 'a', 'video.mp4'), Buffer.alloc(100, 1));
    const result = await pruneMedia({ dir, maxBytes: 1024 * 1024 });
    assert.equal(result.removed, 0);
    assert.deepEqual(await readdir(dir), ['a']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pruneMedia: a single directory already over the cap must not delete itself (#81)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-prune3-'));
  try {
    const dir = join(root, 'media');
    const only = join(dir, 'key');
    await mkdir(only, { recursive: true });
    // A long video's 720p copy: 2KB, cap only 1KB
    await writeFile(join(only, 'video.mp4'), Buffer.alloc(2048, 3));
    const result = await pruneMedia({ dir, maxBytes: 1024 });
    assert.equal(result.removed, 0, 'the directory in use this round must survive');
    assert.deepEqual(await readdir(dir), ['key'], 'a freshly downloaded video must not be deleted by its own cleanup logic');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pruneMedia: an excluded directory is not even counted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-prune4-'));
  try {
    const dir = join(root, 'media');
    const current = join(dir, 'current');
    const older = join(dir, 'older');
    await mkdir(current, { recursive: true });
    await mkdir(older, { recursive: true });
    await writeFile(join(current, 'video.mp4'), Buffer.alloc(1024, 4));
    await writeFile(join(older, 'video.mp4'), Buffer.alloc(1024, 5));
    // current is actually the older one: without exclude it would be deleted
    const past = new Date(Date.now() - 86_400_000);
    await utimes(join(current, 'video.mp4'), past, past);

    const result = await pruneMedia({ dir, maxBytes: 512, exclude: current });
    assert.equal(result.removed, 1);
    assert.deepEqual((await readdir(dir)).sort(), ['current'], 'the in-use directory must live');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('freeBytes: measured on the media dir’s disk, walking up to the nearest existing ancestor', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-free-'));
  try {
    const seen = [];
    const statfs = async (path) => {
      seen.push(path);
      return { bavail: 2, bsize: 1024 };
    };
    // The target dir does not exist yet: fall back to the existing root, not the system tmpdir
    const bytes = await freeBytes(join(root, 'not-created', 'media'), { statfs });
    assert.equal(bytes, 2048);
    assert.deepEqual(seen, [root]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('mediaDir: env var > video.json > default tmpdir', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-home-'));
  try {
    const env = { DSH_HOME: home };
    // No config file: land in the system temp dir (old behavior unchanged)
    assert.equal(mediaDir(env), join(tmpdir(), 'dsh-video-storyboard', 'media'));
    // The desktop build cannot read setx variables, so config can only come via
    // ~/.dsh/video.json — this must work, otherwise the "media dir on another drive" fix
    // from #74/#75 is unreachable in the desktop build.
    await writeFile(join(home, 'video.json'),
      JSON.stringify({ mediaDir: 'D:/dsh-media', mediaMaxMb: 800 }));
    assert.equal(mediaDir(env), 'D:/dsh-media');
    // The env var still has top priority
    assert.equal(mediaDir({ ...env, DSH_VIDEO_MEDIA_DIR: 'E:/from-env' }), 'E:/from-env');
    assert.equal(mediaMaxBytes(env), 800 * 1024 * 1024);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('mediaDir: a broken config file falls back to defaults; a decorative file must not stop the work', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-home-'));
  try {
    await writeFile(join(home, 'video.json'), '{ this is not json');
    assert.equal(mediaDir({ DSH_HOME: home }), join(tmpdir(), 'dsh-video-storyboard', 'media'));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- discovery */

test('discoverYtdlp: when nothing is found the error carries install guidance', async () => {
  await assert.rejects(
    () => discoverYtdlp({ env: { PATH: join(tmpdir(), 'definitely-empty-dir') }, run: async () => { throw new Error('nope'); } }),
    (error) => {
      assert.equal(error.code, 'YTDLP_MISSING');
      assert.match(error.message, /pip install --user -U yt-dlp/);
      return true;
    },
  );
});

test('discoverYtdlp: an existing file that will not run does not count as found (beware broken installs)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-disc-'));
  try {
    const bin = join(dir, 'yt-dlp');
    await writeFile(bin, 'not really an executable', 'utf8');
    await assert.rejects(
      () => discoverYtdlp({ env: { DSH_YTDLP_PATH: bin, PATH: dir }, run: async () => { throw new Error('bad'); } }),
      /yt-dlp not found/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('fetchMedia: anonymous with a source that already has 1080p produces no warning at all (the false alarm DSH once hit)', async () => {
  const h = await makeHarness();
  try {
    const { source } = await fetchMedia('https://www.bilibili.com/video/BV1xx', {
      ytdlp: h.ytdlp, env: h.env,           // deliberately no cookies
    });
    assert.equal(source.auth, 'anonymous');
    assert.equal(source.maxAvailable, 1080);
    assert.equal(source.authWarning, undefined, 'anonymous and high-res enough should say not one extra word');
    assert.equal(source.degraded, undefined);
  } finally {
    await h.cleanup();
  }
});

test('fetchMedia: anonymous with a source capped at 360p flags degraded and attributes it to anonymity', async () => {
  const h = await makeHarness();
  try {
    const fakeLow = join(h.root, 'fake-low.mjs');
    await writeFile(fakeLow, FAKE_SOURCE.replace(
      /\{ vcodec: 'avc1', height: (720|1080)[^}]*\},?\s*/g,
      '',
    ), 'utf8');
    const { source } = await fetchMedia('https://example.com/v', {
      ytdlp: { bin: process.execPath, prefix: [fakeLow] }, env: h.env,
    });
    assert.equal(source.maxAvailable, 360);
    assert.deepEqual(source.degraded, ['source-max-360p']);
    assert.match(source.authWarning, /anonymous/);
  } finally {
    await h.cleanup();
  }
});

test('pickVideoFormat: portrait picked by short side; 1080x1920 is not dropped by height', () => {
  // issue #9: a portrait video's height is the long edge; height<=1080 excludes 1080x1920
  // and falls back to 480x852
  const formats = [
    { vcodec: 'h264', width: 360, height: 640, tbr: 500 },
    { vcodec: 'h264', width: 480, height: 852, tbr: 800 },
    { vcodec: 'h264', width: 720, height: 1280, tbr: 1800 },
    { vcodec: 'h264', width: 1080, height: 1920, tbr: 4000 },
  ];
  assert.equal(pickVideoFormat(formats, 1080).width, 1080, 'should pick 1080x1920');
  assert.equal(pickVideoFormat(formats, 480).width, 480);
});

test('explainYtdlpError: 567 must say it is Bilibili risk control and offer two ways out', () => {
  const msg = explainYtdlpError('ERROR: unable to download video data: HTTP Error 567: ');
  assert.match(msg, /risk control/, 'it must be clear this is not the plugin’s fault');
  assert.match(msg, /cookies/i, 'the cookies route');
  assert.match(msg, /local path/i, 'the local-file route');
});

test('explainYtdlpError: 412 is rate limiting, not a login problem', () => {
  const msg = explainYtdlpError('ERROR: HTTP Error 412: Precondition Failed');
  assert.match(msg, /rate-limited/);
  assert.doesNotMatch(msg, /567/);
});

/* ---------------------------------------------------------------- audio-missing evidence (#43) */

test('audioEvidence: a leftover video.<id>.m4a means the merge never ran (independent of acodec in formats)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-audio-'));
  try {
    await writeFile(join(dir, 'video.mp4'), Buffer.alloc(16));
    await writeFile(join(dir, 'video.f30280.m4a'), Buffer.alloc(16));
    const ev = await audioEvidence(dir, { localHasAudio: false });
    assert.equal(ev.audioMissing, true);
    assert.equal(ev.reason, 'unmerged-dash');
    assert.deepEqual(ev.companionAudio, ['video.f30280.m4a']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('audioEvidence: a finished file with audio stays silent (leftover companion files are not evidence)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-audio-'));
  try {
    await writeFile(join(dir, 'video.mp4'), Buffer.alloc(16));
    await writeFile(join(dir, 'video.f30280.m4a'), Buffer.alloc(16));
    const ev = await audioEvidence(dir, { localHasAudio: true });
    assert.equal(ev.audioMissing, false);
    assert.equal(ev.reason, null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('audioEvidence: the source declares audio but no file remains → silent-copy (time to change cookies/source)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-audio-'));
  try {
    await writeFile(join(dir, 'video.mp4'), Buffer.alloc(16));
    const ev = await audioEvidence(dir, { localHasAudio: false, sourceHasAudio: true });
    assert.equal(ev.audioMissing, true);
    assert.equal(ev.reason, 'silent-copy');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('audioEvidence: a source that never had sound is not reported as "missing audio"', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-audio-'));
  try {
    await writeFile(join(dir, 'video.mp4'), Buffer.alloc(16));
    const ev = await audioEvidence(dir, { localHasAudio: false, sourceHasAudio: false });
    assert.equal(ev.audioMissing, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('fetchMedia: an old cache hit still recognizes "the audio track was not merged" (#43’s symptom)', async () => {
  const h = await makeHarness();
  try {
    // Fabricate "bad cache left by a previous version": soundless video.mp4 + companion m4a
    // + no audioMissing in meta
    const url = 'https://www.bilibili.com/video/BV1stale';
    const dir = join(h.media, mediaKey(normalizeUrl(url), 360));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'video.mp4'), Buffer.alloc(2048, 7));
    await writeFile(join(dir, 'video.f30280.m4a'), Buffer.alloc(2048, 7));
    await writeFile(join(dir, 'meta.json'), JSON.stringify({
      kind: 'url', url, bytes: 2048, scanHeight: 360, maxAvailable: 1080,
      availableHeights: [360, 720, 1080], zoomTarget: 1080, title: 'stale', duration: 60,
      auth: 'cookies', cached: false,
    }), 'utf8');

    const r = await fetchMedia(url, { ytdlp: h.ytdlp, env: h.env, cookies: h.cookies });
    assert.equal(r.source.cached, true, 'the file exists, so it should hit');
    assert.equal(r.source.audioMissing, true, 'meta omitting the field must not turn into "this video has no sound"');
    assert.equal(r.source.audioMissingReason, 'unmerged-dash');
  } finally {
    await h.cleanup();
  }
});

/* ---------------------------------------------------------------- merging the audio track ourselves (#43 root cause) */

const hasFfmpeg = (() => {
  try { execFileSync(DEFAULT_FFMPEG, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

test('fetchMedia: when yt-dlp leaves only a video track, merge the neighboring m4a back ourselves', { skip: !hasFfmpeg }, async () => {
  const h = await makeHarness();
  try {
    const url = 'https://www.bilibili.com/video/BV1split';
    const dir = join(h.media, mediaKey(normalizeUrl(url), 360));
    await mkdir(dir, { recursive: true });
    // Really fabricate a "split DASH pair": one video-only mp4 + one audio-only m4a
    execFileSync(DEFAULT_FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x36:r=10:d=1',
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(dir, 'video.mp4')]);
    execFileSync(DEFAULT_FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-c:a', 'aac', join(dir, 'video.f30280.m4a')]);
    await writeFile(join(dir, 'meta.json'), JSON.stringify({
      kind: 'url', url, bytes: 1, scanHeight: 360, maxAvailable: 1080,
      availableHeights: [360], zoomTarget: 360, title: 'split', duration: 1, auth: 'cookies', cached: false,
    }), 'utf8');

    const r = await fetchMedia(url, { ytdlp: h.ytdlp, env: h.env, cookies: h.cookies });
    assert.equal(r.source.cached, true);
    assert.equal(r.source.audioMerged, true, 'it should merge the track back itself, not report "this video has no sound"');
    assert.equal(r.source.audioMissing, undefined);
    const after = await probeVideo(r.path);
    assert.equal(after.hasAudio, true, 'after the repair the finished file must have an audio track');
    // After merging, clean up the orphaned audio file so the next run does not read "an m4a
    // is there" as "the merge failed"
    assert.equal((await readdir(dir)).includes('video.f30280.m4a'), false);
  } finally {
    await h.cleanup();
  }
});

test('fetchMedia: reuseCached reuses another resolution’s copy of the same link; re-downloading for a fallback file is the 503 root cause', async () => {
  const h = await makeHarness();
  try {
    const url = 'https://www.bilibili.com/video/BV1reuse';
    // The storyboard tier stores a 720 copy — exactly the "scan copy already cached" scene
    const board = await fetchMedia(url, {
      scanHeight: 720, ytdlp: h.ytdlp, env: h.env, cookies: h.cookies,
    });
    assert.equal(board.source.scanHeight, 720);

    // A **bound-to-fail** yt-dlp: any touch of the network gives HTTP 503, matching the
    // reported scene
    const fail = join(h.root, 'fail-ytdlp.mjs');
    await writeFile(fail, [
      "console.error('ERROR: [download] Got error: HTTP Error 503: Service Unavailable');",
      'process.exit(1);',
    ].join('\n'), 'utf8');
    const failYtdlp = { bin: process.execPath, prefix: [fail] };

    // zoom's tier is 360; its key cannot match the 720 directory — without reuseCached it
    // re-downloads (503 here)
    await assert.rejects(
      () => fetchMedia(url, { scanHeight: 360, ytdlp: failYtdlp, env: h.env, cookies: h.cookies }),
      /HTTP 503/,
      'without reuseCached it must go to the network as before (the storyboard’s resolution must not be quietly swapped)',
    );

    const zoom = await fetchMedia(url, {
      scanHeight: 360, reuseCached: true, ytdlp: failYtdlp, env: h.env, cookies: h.cookies,
    });
    assert.equal(zoom.path, board.path, 'to reuse the neighboring copy, the path must match the storyboard run exactly');
    assert.equal(zoom.source.cached, true);
    assert.equal(zoom.source.scanHeight, 720, 'the manifest must honestly say the local copy is 720p, not lie about 360');
    assert.equal(zoom.source.maxAvailable, 1080, 'the meta’s source info must come back along with it');

    // A link never cached gets no such treatment: without a copy it reports the error
    // honestly — no silent downgrade
    await assert.rejects(
      () => fetchMedia('https://www.bilibili.com/video/BV1nobody', {
        scanHeight: 360, reuseCached: true, ytdlp: failYtdlp, env: h.env, cookies: h.cookies,
      }),
      /HTTP 503/,
    );
  } finally {
    await h.cleanup();
  }
});
