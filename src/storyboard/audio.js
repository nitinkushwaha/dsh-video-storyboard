/**
 * audio.js — the "measurement layer" on the audio side. Zero models: only ffmpeg's ebur128 and
 * silencedetect.
 *
 * Goal: give the visuals a **timeline-aligned** reference track — where it is loud, where it is
 * quiet. It answers "where sound happens", not "why" — the latter is music understanding and
 * needs a model (see design doc §12).
 */

import { spawn } from 'node:child_process';

import { DEFAULT_FFMPEG } from './probe.js';

export const LUFS_FLOOR = -70;      // below this counts as silence (ebur128 outputs ~-120 for true silence)
export const SILENCE_DB = -40;
export const SILENCE_MIN = 0.6;

/** Run ffmpeg once and collect stderr (ebur128 / silencedetect both print to stderr) */
function runAudioFilter({ input, ffmpegPath, filter, start, end, timeoutMs = 180_000 }) {
  return new Promise((resolve, reject) => {
    const args = [ffmpegPath, '-hide_banner', '-nostdin', '-v', 'info'];
    if (start > 0) args.push('-ss', String(start));
    if (end !== undefined) args.push('-t', String(Math.max(0.1, end - start)));
    args.push('-i', input, '-vn', '-sn', '-dn', '-af', filter, '-f', 'null', '-');
    const child = spawn(args[0], args.slice(1), { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(err);
      const tail = err.trim().split('\n').slice(-2).join(' | ');
      reject(new Error(`ffmpeg audio filter exited ${code}${tail ? `: ${tail}` : ''}`));
    });
  });
}

const M_RE = /lavfi\.r128\.M=(-?[0-9.]+)/g;

/**
 * Momentary loudness curve (EBU R128 momentary, one point roughly every 100ms).
 * @returns {Promise<{series:number[], step:number, mean:number, peak:number, dynamic:number, samples:number}>}
 */
export async function measureLoudness({ input, ffmpegPath = DEFAULT_FFMPEG, start = 0, end } = {}) {
  const stderr = await runAudioFilter({
    input, ffmpegPath, start, end,
    filter: 'ebur128=metadata=1,ametadata=mode=print:key=lavfi.r128.M',
  });
  const series = [];
  for (const m of stderr.matchAll(M_RE)) {
    const v = Number(m[1]);
    if (Number.isFinite(v)) series.push(v);
  }
  const audible = series.filter((v) => v > LUFS_FLOOR);
  const mean = audible.length ? audible.reduce((s, v) => s + v, 0) / audible.length : LUFS_FLOOR;
  const peak = audible.length ? Math.max(...audible) : LUFS_FLOOR;
  return {
    series,
    step: 0.1,
    mean: +mean.toFixed(1),
    peak: +peak.toFixed(1),
    dynamic: +(peak - (audible.length ? Math.min(...audible) : LUFS_FLOOR)).toFixed(1),
    samples: series.length,
  };
}

const SS_RE = /silence_start: (-?[0-9.]+)/g;
const SE_RE = /silence_end: (-?[0-9.]+)/g;

/**
 * Silence spans (default -40dB lasting at least 0.6s). Speech pauses and BGM gaps all land here.
 * @returns {Promise<Array<{from:number,to:number}>>}
 */
export async function detectSilence({
  input, ffmpegPath = DEFAULT_FFMPEG, start = 0, end,
  noise = SILENCE_DB, minDur = SILENCE_MIN,
} = {}) {
  const stderr = await runAudioFilter({
    input, ffmpegPath, start, end,
    filter: `silencedetect=noise=${noise}dB:d=${minDur}`,
  });
  // ffmpeg reports times relative to this run's input; add start to restore absolute time
  const starts = [...stderr.matchAll(SS_RE)].map((m) => Number(m[1]));
  const ends = [...stderr.matchAll(SE_RE)].map((m) => Number(m[1]));
  const out = [];
  for (let i = 0; i < starts.length; i++) {
    const from = starts[i] + start;
    const to = (ends[i] ?? (end !== undefined ? end - start : from + minDur)) + start;
    if (to > from) out.push({ from: +from.toFixed(2), to: +to.toFixed(2) });
  }
  return out;
}

/**
 * Fetch loudness and silences in one call (saves an extra audio decode pass).
 */
export async function analyzeAudio({ input, ffmpegPath, start = 0, end } = {}) {
  // Audio analysis is **additive** information: no single failure may sink the whole storyboard
  const safe = async (fn, fallback) => {
    try {
      return await fn();
    } catch {
      try { return await fn(); } catch { return fallback; }   // transient failures under concurrency get one retry
    }
  };
  const [loudness, silences] = await Promise.all([
    safe(() => measureLoudness({ input, ffmpegPath, start, end }), null),
    safe(() => detectSilence({ input, ffmpegPath, start, end }), []),
  ]);
  if (!loudness || loudness.samples === 0) {
    // When loudness is unavailable but silence info exists, still hand the silences over
    // (ASR chunking needs them)
    return silences.length > 0 ? { series: [], step: 0.1, mean: NaN, peak: NaN, dynamic: NaN, samples: 0, silences, source: 'silencedetect' } : null;
  }
  return { ...loudness, silences, source: 'ebur128' };
}

/**
 * Sound-event detection: sudden loudness rises / sudden quiet.
 *
 * Why it exists (the single most useful piece of community feedback): frame differencing only
 * sees "the picture changed". A voice suddenly rising, a beat of dead silence, the moment an
 * audience bursts out laughing — the picture may not move at all while everything happens in
 * the audio.
 *
 * Criteria (all on the momentary loudness series, no models involved):
 *  - **rise**: up > 6 dB within 0.5s (a line turning excited, music hitting the chorus)
 *  - **drop**: falling from audible into silence territory by > 12 dB (a sudden hush, a line
 *    finished, a deliberate pause)
 * Neighboring events are kept at least `minGap` seconds apart so one crescendo does not shatter
 * into a chain.
 *
 * @param {{series:number[], step:number, silences?:Array}} loudness
 * @returns {Array<{t:number, kind:'rise'|'drop', delta:number}>}
 */
export function detectOnsets(loudness, {
  riseDb = 8, dropDb = 15, windowSec = 0.5, minGap = 1.5, maxDelta = 30,
} = {}) {
  const series = loudness?.series ?? [];
  const step = loudness?.step ?? 0.1;
  if (series.length === 0) return [];
  const win = Math.max(1, Math.round(windowSec / step));
  const out = [];
  const push = (t, kind, delta) => {
    const prev = out.at(-1);
    if (prev && t - prev.t < minGap) {
      if (Math.abs(delta) > Math.abs(prev.delta)) out[out.length - 1] = { t, kind, delta };
      return;
    }
    out.push({ t, kind, delta });
  };
  for (let i = win; i < series.length; i++) {
    const now = series[i];
    const before = series[i - win];
    if (now <= LUFS_FLOOR && before <= LUFS_FLOOR) continue;
    const raw = now - before;
    // An onset out of digital silence (-120 LUFS) computes a fake 100dB+ jump; clamp to maxDelta
    // so it cannot crowd the "real events" out of the ranking.
    const delta = Math.max(-maxDelta, Math.min(maxDelta, raw));
    if (delta > riseDb) push(+(i * step).toFixed(2), 'rise', +delta.toFixed(1));
    else if (delta < -dropDb) push(+(i * step).toFixed(2), 'drop', +delta.toFixed(1));
  }
  return out;
}

/** One-line fact for the text manifest (keeps "measured" and "observed" strictly apart) */
export function describeAudio(audio, window) {
  if (!audio) return 'no audio track';
  if (audio.samples === 0) return `${audio.silences.length} silence gaps (loudness unavailable)`;
  const quiet = audio.silences.length;
  const quietTime = audio.silences.reduce((s, r) => s + (r.to - r.from), 0);
  return `mean ${audio.mean} LUFS, peak ${audio.peak} LUFS, ` +
    `${audio.dynamic} dB dynamic range, ${quiet} silence gaps (${quietTime.toFixed(1)}s of ${window.toFixed(0)}s)`;
}

/**
 * Does this audio track contain anything "worth drawing".
 *
 * Purpose: decide whether to add the bottom waveform strip. All-silent input (or loudness never
 * measured) renders as a blank band that still eats 20–70px of canvas — the user report "the
 * strip is empty when there are no lines" was exactly this.
 * The criterion is **loudness**, not "are there transcript lines": a film with dialogue but no
 * ASR configured still has a useful waveform.
 */
export function hasAudibleSamples(audio, floor = -70) {
  const series = audio?.series;
  if (!Array.isArray(series) || series.length === 0) return false;
  for (const v of series) if (Number.isFinite(v) && v > floor) return true;
  return false;
}
