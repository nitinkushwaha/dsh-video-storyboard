/**
 * hwaccel.js - sequential decoding may use a **hardware decoder** (NVDEC / D3D11VA);
 * per-frame seeking does not.
 *
 * ## Why scan-only
 *
 * Scanning decodes the whole video once in order, so hardware wins on **per-frame cost**:
 * measured on the same 212 s AV1 640x360 clip, software took 13.7 s and `-hwaccel cuda`
 * 3.9 s (3.5x).
 *
 * Frame extraction is the opposite: each single-frame `-ss` build pays for a fresh CUDA
 * context; measured over 8 serial frames, software took 3005 ms vs cuda 4212 ms -
 * **hardware is slower there**. So `extractFrameRaw` never touches this module.
 *
 * ## Why probe instead of just adding `-hwaccel cuda`
 *
 * Three assumptions can each be false: no NVIDIA card, the card lacks this codec (AV1 came
 * two generations after H.264), or a broken driver. When any fails, ffmpeg **exits with
 * failure** and one scan failure loses the whole sheet. So spend ~300 ms once to decode
 * 5 frames; only on success does the real scan use hardware.
 *
 * `-hwaccel auto` cannot replace probing: measured on this machine it **picked nothing**
 * (13.8 s, same as software), because ffmpeg's auto only chooses hardware when conditions
 * like `-hwaccel_device` are all met.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Probe order: NVDEC first (widest AV1/HEVC support, fastest measured), D3D11VA as the
 * fallback (Intel/AMD). */
export const HWACCELS = ['cuda', 'd3d11va'];

/** In-process cache keyed by `ffmpegPath|input`; repeated scans of the same video must not
 * re-probe (the same path within one process counts as the same file). */
const probeCache = new Map();

function explicitChoice(env) {
  const raw = String(env.DSH_HWACCEL ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'none' || raw === 'off' || raw === '0' || raw === 'false') return { hwaccel: null, forced: true };
  if (HWACCELS.includes(raw)) return { hwaccel: raw, forced: true };
  // A mistyped value is never swallowed silently: fall back to auto, but log one line so
  // nobody believes the override took effect.
  return { hwaccel: undefined, forced: false, unknown: raw };
}

/**
 * Whether this ffmpeg binary plus this source can hardware-decode.
 *
 * @param {{ffmpegPath:string, input:string, env?:NodeJS.ProcessEnv, timeoutMs?:number}} opts
 * @returns {Promise<'cuda'|'d3d11va'|null>}
 */
export async function resolveHwaccel({ ffmpegPath, input, env = process.env, timeoutMs = 8000 }) {
  const choice = explicitChoice(env);
  if (choice?.forced) return choice.hwaccel;
  if (env.DSH_HWACCEL_UNKNOWN && choice?.unknown) {
    process.stderr.write(`[hwaccel] unknown DSH_HWACCEL=${choice.unknown}; falling back to auto-probe\n`);
  }

  const key = `${ffmpegPath}|${input}`;
  if (probeCache.has(key)) return probeCache.get(key);

  // Decode only the first 5 frames: codec, hardware support and driver state all surface
  // within them. `-v error` plus a stderr check for "Failed"/"doesn't support": for an
  // unsupported hwaccel ffmpeg sometimes exits 0 while stderr reports the error (format
  // fallback), so exit codes alone would misread as "usable".
  for (const hw of HWACCELS) {
    try {
      const { stderr } = await run(ffmpegPath, [
        '-hide_banner', '-v', 'error', '-nostdin',
        '-hwaccel', hw, '-i', input, '-frames:v', '5', '-an', '-sn', '-f', 'null', '-',
      ], { timeout: timeoutMs, maxBuffer: 4 << 20 });
      // stderr not a string => this environment's promisify drops execFile's stderr
      // (recorded in probe.js's header note from host testing). The hwaccel verdict rests
      // **entirely on that text**; without it we could only wave things through as
      // "looks successful" - and a wrong guess kills the whole scan rather than slowing it.
      // So prefer software decoding here: no evidence, no hardware.
      if (typeof stderr !== 'string') continue;
      if (!/Failed|doesn't support|not supported|No device/i.test(stderr)) {
        probeCache.set(key, hw);
        return hw;
      }
    } catch {
      /* this tier unavailable, try the next */
    }
  }
  probeCache.set(key, null);
  return null;
}
