import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { hostSpeechToText, canonicalizeWav, HOST_ASR_ID } from '../src/storyboard/host-asr.js';
import { resolveTranscript } from '../src/storyboard/transcript-pass.js';
import { DEFAULT_FFMPEG } from '../src/storyboard/probe.js';

const run = promisify(execFile);
let hasFfmpeg = false;
try { await run(DEFAULT_FFMPEG, ['-version']); hasFfmpeg = true; } catch { /* skip when ffmpeg is missing */ }

/**
 * Recreates the host's `validateWave()` (dsh-experimental-speech-to-text/lib/types/wave.js).
 * These assertions are that gate — as long as they stay green, the host never again throws
 * "Audio must be a canonical 16 kHz mono PCM16 WAV recording"。
 */
function canonicalWavProblem(a, maxSeconds = 60) {
  const b = Buffer.from(a.buffer, a.byteOffset, a.byteLength);
  if (b.length < 46) return `too short (${b.length})`;
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE'
    || b.toString('ascii', 12, 16) !== 'fmt ') return 'not RIFF/WAVE/fmt';
  if (b.readUInt32LE(16) !== 16 || b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1
    || b.readUInt32LE(24) !== 16000 || b.readUInt32LE(28) !== 32000
    || b.readUInt16LE(32) !== 2 || b.readUInt16LE(34) !== 16) return 'fmt is not 16k mono PCM16';
  if (b.toString('ascii', 36, 40) !== 'data') return `data chunk at ${b.indexOf('data', 12, 'ascii')}, expected 36`;
  if (b.readUInt32LE(4) !== b.length - 8) return `RIFF size ${b.readUInt32LE(4)} != ${b.length - 8}`;
  if (b.readUInt32LE(40) !== b.length - 44) return `data size ${b.readUInt32LE(40)} != ${b.length - 44}`;
  if ((b.length - 44) % 2 !== 0) return 'odd payload length';
  if ((b.length - 44) / 32000 > maxSeconds) return 'too long';
  return null;
}

test('canonicalizeWav: piped header (0xFFFFFFFF + LIST/INFO) becomes a 44-byte canonical WAV', () => {
  // recreates actual `ffmpeg … -f wav -` output: RIFF/data sizes are 0xFFFFFFFF with a LIST/INFO wedged in between
  const pcm = Buffer.alloc(3200, 7);
  const info = Buffer.from('INFOISFT\r\0\0\0Lavf61.100', 'latin1');   // 20 bytes
  const piped = Buffer.alloc(12 + 24 + 8 + info.length + 8 + pcm.length);
  let p = 0;
  const chunk = (id, body) => {
    piped.write(id, p, 'latin1'); p += 4;
    piped.writeUInt32LE(body.length, p); p += 4;
    body.copy(piped, p); p += body.length;
    if (body.length % 2) { piped[p] = 0; p += 1; }
  };
  piped.write('RIFF', 0, 'latin1');
  piped.writeUInt32LE(0xFFFFFFFF, 4);
  piped.write('WAVE', 8, 'latin1');
  p = 12;
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0); fmt.writeUInt16LE(1, 2);
  fmt.writeUInt32LE(16000, 4); fmt.writeUInt32LE(32000, 8);
  fmt.writeUInt16LE(2, 12); fmt.writeUInt16LE(16, 14);
  chunk('fmt ', fmt);
  chunk('LIST', info);
  // data: the size field is deliberately 0xFFFFFFFF, mimicking a stream that cannot backfill
  piped.write('data', p, 'latin1'); p += 4;
  piped.writeUInt32LE(0xFFFFFFFF, p); p += 4;
  pcm.copy(piped, p);

  assert.notEqual(canonicalWavProblem(piped), null, 'the raw pipe must fail host validation (that is the bug)');
  const fixed = canonicalizeWav(piped);
  assert.equal(canonicalWavProblem(fixed), null, 'after rewriting it must pass the host\'s validateWave unchanged');
  assert.deepEqual(fixed.subarray(44), pcm, 'not a single audio byte may change');
});

test('canonicalizeWav: non-WAV input fails loudly, never silently passes', () => {
  assert.throws(() => canonicalizeWav(Buffer.alloc(100, 1)), /not a RIFF\/WAVE/);
});

test('returns null when the host has no speechToText', () => {
  assert.equal(hostSpeechToText(null), null);
  assert.equal(hostSpeechToText({ get: () => undefined }), null);
  assert.equal(hostSpeechToText({ get: () => ({}) }), null);
});

test('enabled only for a host service with resolve/transcribe', () => {
  const service = { resolve() {}, transcribe() {} };
  assert.equal(typeof hostSpeechToText({ get: (name) => name === 'speechToText' ? service : null }), 'function');
});

test('resolveTranscript: prefers local via hostAsr, no longer requires an ASR key', async () => {
  let called = null;
  const hostAsr = async (opts) => {
    called = opts;
    return {
      segments: [{ from: opts.start, to: opts.end, text: '本地转写成功' }],
      model: HOST_ASR_ID,
      language: 'zh',
      empty: false,
    };
  };
  const r = await resolveTranscript({
    input: 'dummy.mp4',
    info: { hasAudio: true, hasSubtitle: false, duration: 5 },
    winStart: 0,
    winDur: 5,
    cache: false,
    hostAsr,
  });
  assert.ok(called, 'hostAsr must be called');
  assert.equal(called.start, 0);
  assert.equal(called.end, 5);
  assert.equal(r.transcriptInfo.source, 'asr');
  assert.equal(r.transcriptInfo.model, HOST_ASR_ID);
  assert.equal(r.transcriptInfo.segments[0].text, '本地转写成功');
});

test('hostSpeechToText: slices 16k WAV and returns the service text per window', async (t) => {
  if (!hasFfmpeg) return t.skip('ffmpeg not on PATH');
  const dir = await mkdtemp(join(tmpdir(), 'host-asr-'));
  const media = join(dir, 'with-audio.mp4');
  await run(DEFAULT_FFMPEG, [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=10:d=5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', media,
  ]);
  const seen = [];
  const service = {
    snapshot: () => ({
      selection: { providerId: 'fake' },
      providers: [{ id: 'fake', preparation: { phase: 'ready' } }],
    }),
    resolve: (req) => ({ ...req, provider: { info: { id: 'fake' } } }),
    transcribe: async (spec, signal) => {
      seen.push({ bytes: spec.audio.length, signal: signal instanceof AbortSignal, problem: canonicalWavProblem(spec.audio) });
      return { text: '本地一句话', audioSeconds: 3, inferenceSeconds: 0.1 };
    },
  };
  try {
    const bridge = hostSpeechToText({ get: (name) => name === 'speechToText' ? service : null });
    const r = await bridge({ input: media, start: 1, end: 4, ffmpegPath: DEFAULT_FFMPEG });
    assert.equal(seen.length, 1, 'one window means exactly one host transcribe call');
    assert.ok(seen[0].bytes > 1024, 'real WAV bytes must be handed over');
    // regression net: before 0.6.2 the raw pipe WAV was handed over, all three host checks
    // failed, and it only reported asr-failed
    assert.equal(seen[0].problem, null, `what reaches the host must be a canonical WAV: ${seen[0].problem}`);
    assert.equal(seen[0].signal, true, 'the host transcribe must receive an AbortSignal');
    assert.deepEqual(r.segments.map((s) => [s.from, s.to, s.text]), [[1, 4, '本地一句话']]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
