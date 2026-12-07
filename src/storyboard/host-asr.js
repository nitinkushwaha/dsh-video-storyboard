/**
 * host-asr.js — optional bridge to the DSH host's speechToText.
 *
 * The DSH desktop build ships SenseVoice, but its SPEECH SERVICE only returns whole-block text
 * (no word-level timestamps), so this slices 16k mono WAV per window and hands blocks to the
 * host one at a time; each block becomes one transcript line with from/to.
 *
 * **Enabled only when the host provides speechToText**: the CLI and other hosts have no such
 * service and keep using the original asr.json / OpenAI-compatible HTTP path, unchanged.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { chunkWindows } from './asr.js';
import { DEFAULT_FFMPEG } from './probe.js';

const run = promisify(execFile);

export const HOST_ASR_ID = 'host:speechToText';
const MAX_HOST_CHUNK = 30;

/**
 * Rewrite the WAV ffmpeg emits into the **canonical** form the host accepts.
 *
 * The host's `validateWave()` (`dsh-experimental-speech-to-text/lib/types/wave.js`) does not
 * just "check that it decodes" — it enforces three byte-exact invariants:
 *   - `RIFF size === len - 8`
 *   - the `data` chunk **must sit exactly at offset 36**
 *   - `data size === len - 44`
 *
 * `-f wav -` over a pipe breaks two of those for sure:
 *   1. pipes cannot seek → `RIFF size` / `data size` are written as `0xFFFFFFFF` (no backfill);
 *   2. ffmpeg also injects a default `LIST/INFO` (`ISFT=Lavf61…`), pushing `data` from 36 to 70.
 * All three checks fail → the host throws "Audio must be a canonical 16 kHz mono PCM16 WAV
 * recording" → folded into `transcript="asr-failed"` with no visible clue in the logs
 * (reported 2026-11-02 on macOS).
 *
 * **No temp files**: the lengths a pipe cannot carry are trivial to compute ourselves
 * (`len-8` / `len-44`). Walk the RIFF chunks, keep only `fmt ` + `data`, and rebuild a 44-byte
 * header — zero extra disk I/O, one code path for win/mac, and no leftover temp files.
 *
 * @param {Buffer|Uint8Array} input  bytes ffmpeg wrote straight to stdout
 * @returns {Buffer} 44-byte header + PCM payload
 * @throws a clear error when the structure cannot be recognized (prefer failing over silently
 *   skipping an entire transcript block)
 */
export function canonicalizeWav(input) {
  const bytes = Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (bytes.length < 44 || bytes.toString('latin1', 0, 4) !== 'RIFF'
    || bytes.toString('latin1', 8, 12) !== 'WAVE') {
    throw new Error('host ASR: ffmpeg output is not a RIFF/WAVE stream');
  }
  let fmt = null;
  let payload = null;
  for (let p = 12; p + 8 <= bytes.length;) {
    const id = bytes.toString('latin1', p, p + 4);
    const size = bytes.readUInt32LE(p + 4);
    const body = p + 8;
    if (id === 'data') {
      // size written through a pipe is 0xFFFFFFFF (streaming cannot backfill) → read as far
      // as bytes actually exist
      const end = size === 0xFFFFFFFF ? bytes.length : Math.min(bytes.length, body + size);
      payload = bytes.subarray(body, end - ((end - body) & 1)); // PCM16 length must be even
      break;
    }
    if (id === 'fmt ' && size >= 16 && body + 16 <= bytes.length) fmt = bytes.subarray(body, body + 16);
    if (size === 0xFFFFFFFF || body + size > bytes.length) break;  // cannot walk past here
    p = body + size + (size & 1);   // chunks are 2-byte aligned
  }
  if (!fmt) throw new Error('host ASR: WAV has no `fmt ` chunk');
  if (!payload) throw new Error('host ASR: WAV has no `data` chunk');

  const out = Buffer.alloc(44 + payload.length);
  out.write('RIFF', 0, 'latin1');
  out.writeUInt32LE(out.length - 8, 4);
  out.write('WAVE', 8, 'latin1');
  out.write('fmt ', 12, 'latin1');
  out.writeUInt32LE(16, 16);       // the PCM fmt chunk is fixed at 16 bytes
  fmt.copy(out, 20);               // keep the format fields as-is; sample-rate sanity is the host's call
  out.write('data', 36, 'latin1');
  out.writeUInt32LE(payload.length, 40);
  payload.copy(out, 44);
  return out;
}

/**
 * The host provider does not load its model just because "the service exists"; prepare it
 * first and wait until ready. When the snapshot is unavailable, pass straight through and let
 * transcribe() surface its own error.
 */
async function ensureHostReady(service, timeoutMs) {
  if (typeof service.snapshot !== 'function') return undefined;
  const initial = service.snapshot();
  const id = initial?.selection?.providerId;
  if (!id) return undefined;
  const view = () => service.snapshot()?.providers?.find((p) => p.id === id);
  if (!view()?.preparation) return id;
  const phase = () => view()?.preparation?.phase;
  let p = phase();
  if (p === 'ready' || p === 'standby') return id;
  if (p === 'failed') throw new Error('host speech provider is in failed state');
  if (typeof service.prepare !== 'function') {
    throw new Error('host speech provider is not prepared and cannot be prepared');
  }
  service.prepare(id);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    p = phase();
    if (p === 'ready' || p === 'standby') return id;
    if (p === 'failed') throw new Error('host speech provider preparation failed');
  }
  throw new Error(`host speech provider did not become ready within ${timeoutMs} ms`);
}

/**
 * Probe the host service and return a transcribe adapter; null when unavailable (never throws).
 *
 * @param {object|null|undefined} ctx
 * @returns {null | ((options:object) => Promise<{segments:Array,model:string,language:string,empty:boolean}>)}
 */
export function hostSpeechToText(ctx) {
  // Same mechanism as `serviceOf()` in `tools/shared.js`: `ctx.get(name)`, returning undefined
  // when the service is not registered. **Must not become `ctx.speechToText`** — cordis throws
  // inside the get trap for undeclared services and `?.` cannot shield it (the 0.5.9 regression).
  // serviceOf is not imported directly here to avoid the shared.js → host-asr.js → shared.js
  // dependency cycle.
  let service = null;
  try {
    service = ctx?.get?.('speechToText') ?? null;
  } catch {
    service = null;
  }
  if (!service || typeof service.resolve !== 'function' || typeof service.transcribe !== 'function') {
    return null;
  }

  return async function transcribeViaHost({
    input, ffmpegPath = DEFAULT_FFMPEG, start = 0, end,
    silences = [], maxChunk = MAX_HOST_CHUNK, language = 'zh', timeoutMs = 180_000,
  } = {}) {
    if (!(end > start)) throw new RangeError('end must be greater than start');
    const providerId = await ensureHostReady(service, timeoutMs);
    const windows = chunkWindows({
      start, end, silences, maxChunk: Math.min(Number(maxChunk) || MAX_HOST_CHUNK, MAX_HOST_CHUNK),
    });
    const segments = [];
    for (const win of windows) {
      const args = [ffmpegPath, '-hide_banner', '-v', 'error', '-nostdin'];
      if (win.from > 0) args.push('-ss', String(win.from));
      args.push('-t', String(Math.max(0.1, win.to - win.from)));
      args.push('-i', input, '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav', '-');
      const { stdout } = await run(args[0], args.slice(1), {
        encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs,
      });
      if (stdout.length < 1024) continue;
      // The piped WAV's two header fields cannot be backfilled → fix them here, or the host
      // rejects it outright (see canonicalizeWav)
      const audio = canonicalizeWav(stdout);
      if (audio.length < 1024) continue;
      const spec = service.resolve({ audio: new Uint8Array(audio), language, ...(providerId ? { providerId } : {}) });
      // The host provider's transcribe needs an explicit signal; the per-call timeout governs it here.
      const result = await service.transcribe(spec, AbortSignal.timeout(timeoutMs));
      const text = String(result?.text ?? '').trim();
      if (!text) continue;
      segments.push({
        from: +win.from.toFixed(3),
        to: +win.to.toFixed(3),
        text,
      });
    }
    return { segments, model: HOST_ASR_ID, language, empty: segments.length === 0 };
  };
}
