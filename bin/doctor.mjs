#!/usr/bin/env node
/**
 * doctor — run this right after install. **One command that shows what's missing and
 * where to fix it**.
 *
 *   node bin/doctor.mjs
 *
 * Why it exists: more than half of user reports are not bugs but "didn't know ASR needed
 * configuring / installed ffmpeg but never restarted the host / yt-dlp can't find ffmpeg
 * so it silently downloads a silent video". Error messages alone cannot explain these;
 * they must be laid out on one screen, each item followed directly by "what you should do".
 *
 * Exit codes: 0 all green / 1 hard failure (unusable until the next step is done).
 */
import { access, mkdir, stat, writeFile, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';

import { DEFAULT_FFMPEG, DEFAULT_FFPROBE, mediaCandidates } from '../src/storyboard/binaries.js';
import { canTranscribe, describeAsrTarget, resolveAsrConfig } from '../src/storyboard/asr.js';
import { ensureAsr, lifecycleConfig } from '../src/storyboard/asr-lifecycle.js';
import { mediaDir } from '../src/storyboard/media-store.js';
import { discoverYtdlp } from '../src/storyboard/ytdlp.js';
import { execFile } from 'node:child_process';

const ok = (m) => console.log(`  ✅ ${m}`);
const warn = (m) => console.log(`  ⚠️  ${m}`);
const bad = (m) => console.log(`  ❌ ${m}`);
console.log(''); // visual whitespace; a heading line is too cramped inside the host

function run(bin, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

async function exists(p) {
  try { await access(p, constants.X_OK); return true; } catch { return false; }
}

let hardFail = 0;

/* ------------------------------------------------------------------ 1. ffmpeg */

console.log('1) Video engine ffmpeg / ffprobe');
for (const [name, bin] of [['ffmpeg', DEFAULT_FFMPEG], ['ffprobe', DEFAULT_FFPROBE]]) {
  // Decide by "actually running it" rather than access(X_OK): the resolved value may be
  // a bare name (looked up via PATH), where access('ffmpeg') always fails even though
  // the binary does run.
  const r = await run(bin, ['-version']);
  if (r.code === 0 && r.stdout) {
    const v = r.stdout.split('\n')[0].replace(/\s+/g, ' ').trim();
    ok(`${name}: ${bin}`);
    console.log(`     ${v.slice(0, 78)}`);
  } else {
    bad(`${name} won't run (tried: ${bin})`);
    console.log(mediaCandidates(name).map((c) => `       - ${c.path}`).join('\n'));
    console.log('     → Install one: winget install Gyan.FFmpeg  /  brew install ffmpeg');
    console.log('       If already installed, set DSH_FFMPEG_PATH to the executable. **Restart DSH** after installing.');
    hardFail += 1;
  }
}

/* ------------------------------------------------------------------ 2. yt-dlp */

console.log('\n2) URL downloader yt-dlp (only needed when pasting a URL)');
const tool = await discoverYtdlp().catch((e) => ({ error: e }));
if (tool?.error || !tool?.bin) {
  warn('yt-dlp not found — local files keep working, but pasting Bilibili/YouTube links will fail');
  console.log('     → pip install --user -U yt-dlp   (or winget install yt-dlp)');
  console.log('       After installing, set DSH_YTDLP_PATH to yt-dlp.exe, then **restart DSH**');
} else {
  const r = await run(tool.bin, ['--version']);
  ok(`yt-dlp: ${tool.bin} (${(r.stdout || '?').trim()})`);
  // yt-dlp needs ffmpeg to mux audio and video; when it can't find one it **fails silently**
  // and hands back a soundless mp4.
  const ff = DEFAULT_FFMPEG;
  if (ff.includes('/') || ff.includes('\\')) {
    ok(`The ffmpeg used for muxing is passed to yt-dlp as --ffmpeg-location (${ff})`);
  } else {
    warn('ffmpeg is only on PATH (no absolute path resolved). If yt-dlp cannot find it, downloads silently become silent videos.');
    console.log('     → If step 1 came out green this is fine; otherwise install ffmpeg first');
  }
}

/* ------------------------------------------------------------------ 3. ASR */

console.log('\n3) Transcript ASR (only affects "hearing speech", not image output)');
const cfg = resolveAsrConfig();
console.log(`     target: ${describeAsrTarget()}`);
if (canTranscribe(cfg)) {
  // Local services need no key but must be reachable; cloud needs a key — probe it anyway
  const probeUrl = `${cfg.baseUrl.replace(/\/+$/, '')}/models`;
  const reachable = await fetch(probeUrl, { signal: AbortSignal.timeout(3000) })
    .then((r) => r.ok || r.status < 500).catch(() => false);
  if (reachable) ok('ASR endpoint reachable, transcription will run automatically');
  else if (lifecycleConfig(cfg)) {
    // On machines with manage.start configured, the endpoint is **off by default**
    // (it stops itself once idleMs expires). Probing without starting would report a
    // false failure on every checkup, making users think ASR is broken.
    console.log('     Endpoint not running; asr.json has manage.start, starting it once to verify…');
    try {
      await ensureAsr({ baseUrl: cfg.baseUrl, config: cfg, log: (m) => console.log(`     ${m}`) });
    } catch (e) {
      warn(`manage.start failed to start the service: ${e.message}`);
    }
    const again = await fetch(probeUrl, { signal: AbortSignal.timeout(5000) })
      .then((r) => r.ok || r.status < 500).catch(() => false);
    if (again) ok('local ASR started via manage.start, transcription available (it shuts itself down when idle)');
    else warn(`still unreachable after starting: ${probeUrl} — run the start command from asr.json manually to see its error`);
  } else {
    warn(`cannot reach ${probeUrl} (3s timeout)`);
    console.log('     → Local service not running? Start it first (e.g. D:\\asr-local\\start-asr.cmd)');
    console.log('       Remote service: check the baseUrl in ~/.dsh/asr.json');
  }
} else {
  warn('No usable ASR: storyboards **will still render**, but the manifest has no transcript ("can\'t hear speech" is this one)');
  console.log('     → Pick one of the two:');
  console.log('       a) Local service (free, offline): install funasr, run it, and put in ~/.dsh/asr.json:');
  console.log('          { "baseUrl": "http://127.0.0.1:8000/v1" }');
  console.log('       b) Cloud (needs a key): put in ~/.dsh/asr.json:');
  console.log('          { "key": "sk-...", "baseUrl": "https://api.siliconflow.cn/v1",');
  console.log('            "model": "FunAudioLLM/SenseVoiceSmall" }');
  console.log('       No restart needed after editing (hot-reloaded by file mtime since 0.5.0)');
}

/* ------------------------------------------------------------------ 4. Cache dir */

console.log('\n4) Cache directory (downloaded videos and scan results live here)');
const dir = mediaDir();
try {
  await mkdir(dir, { recursive: true });
  const probeFile = join(dir, '.doctor-write-test');
  await writeFile(probeFile, 'ok');
  await rm(probeFile, { force: true });
  ok(`writable: ${dir}`);
} catch (e) {
  bad(`not writable: ${dir} (${e.message})`);
  console.log('     → Set DSH_VIDEO_MEDIA_DIR to a different directory');
  hardFail += 1;
}

/* ------------------------------------------------------------------ 5. Self-check */

console.log('\n5) Suggested next steps');
console.log('  · Run any local video once end to end:');
console.log('      node bin/storyboard.mjs "D:/some-video.mp4" --out test.png --manifest test.json');
console.log('  · Just verify the transcript pipeline (ten-odd seconds of audio, cheap):');
console.log('      node bin/asr-check.mjs "D:/some-video.mp4"');
console.log('  · Full tutorial: docs/getting-started-5min.zh.md   FAQ: docs/FAQ.zh.md');

console.log('');
if (hardFail > 0) {
  console.log(`${hardFail} item(s) are not set up yet; follow the arrows above, then restart DSH.`);
  process.exit(1);
}
console.log('All set.');
