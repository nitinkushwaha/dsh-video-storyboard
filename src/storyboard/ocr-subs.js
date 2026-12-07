/**
 * ocr-subs.js — **correct ASR text** against burned-in subtitles in the frames (only enabled at detail=high).
 *
 * Split out of pipeline.js. This is the only path that "reads pixels to change words",
 * and its failure modes (rapidocr not installed / no subtitle band detected / similarity too low) are entirely unlike transcription's own,
 * so burying it in the orchestration makes it both hard to debug and impossible to switch off alone.
 *
 * Hard constraints: replace only when all three hold (confidence sufficient / lengths comparable / similarity in 0.2–0.9).
 * Everything else keeps the ASR text as-is — better one known wrong character than an imported sentence of unknown origin.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { detectAndRead, OCR_MAX_ITEMS, ocrPython, shouldReplace } from './ocr.js';

const runFile = promisify(execFile);

/**
 * Correct ASR with on-screen hard subtitles. The flow is deliberately two-step, because detection is the costliest link:
 *   ① grab 2–3 **full-resolution** frames for one whole-image detection to fix the band   (≈3 s)
 *   ② for a handful of lines, crop just that band and recognize (no detection)            (≈0.26 s/line)
 *
 * Replace only when all three hold (see shouldReplace): OCR confidence sufficient, lengths comparable, similarity within 0.2–0.9.
 * Every other case keeps the ASR text as-is — better one known wrong character than an imported sentence of unknown origin.
 */
export function planOcrSamples(segments, { winStart = 0, winDur = Infinity, max = OCR_MAX_ITEMS } = {}) {
  const list = Array.isArray(segments) ? segments : [];
  const n = Math.min(Math.max(0, Math.round(Number(max) || 0)), list.length);
  if (n === 0) return [];
  const step = list.length / n;
  const limit = Number.isFinite(winDur) ? Math.max(0, winStart + winDur) : Infinity;
  const samples = [];
  for (let i = 0; i < n; i += 1) {
    const idx = Math.floor(i * step);
    const from = Number(list[idx]?.from);
    const to = Number(list[idx]?.to);
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    const mid = (from + to) / 2;
    // The segment's from/to are already **absolute times across the whole video**; winStart must not be added again here,
    // or a window starting at 261.5s would seek the frame at 269.6s to 531.1s (#45).
    samples.push({ idx, at: Math.min(Math.max(0, mid), limit) });
  }
  return samples;
}

export function applyOcrSamples(segments, samples, items) {
  const out = segments.map((x) => ({ ...x }));
  const changes = [];
  for (const [k, sample] of samples.entries()) {
    const seg = segments[sample.idx];
    const ocrText = (items[k]?.text ?? '').replace(/\s+/g, '');
    const verdict = shouldReplace({ asr: seg.text, ocr: ocrText, conf: items[k]?.conf ?? 0 });
    if (process.env.DSH_OCR_DEBUG) {
      console.error('[ocr]', seg.from.toFixed(1), JSON.stringify(seg.text), '| ocr:', JSON.stringify(ocrText),
        '| conf', items[k]?.conf, '|', verdict.reason, verdict.cover ?? '');
    }
    if (verdict.replace) {
      const fixedText = verdict.text ?? ocrText;
      changes.push({ from: seg.from, was: seg.text, now: fixedText, cover: verdict.cover });
      out[sample.idx] = { ...seg, text: fixedText };
    }
  }
  return { segments: out, changes };
}

export async function correctByOnScreenSubs({
  input, winStart, winDur, ffmpegPath, segments, remoteFrame, sourceCopyHeight = null,
}) {
  // Direct links use a different frame-grabbing path (with headers); v1 doesn't do them — say "skipped" explicitly rather than failing silently
  if (remoteFrame?.uri) return { status: 'skipped', reason: 'remote-frame-source' };
  const python = await ocrPython();
  if (!python) return { status: 'skipped', reason: 'no-python-with-rapidocr' };

  const dir = await mkdtemp(join(tmpdir(), 'dsh-ocr-'));
  try {
    const grab = async (at, outName, crop) => {
      const out = join(dir, outName);
      const args = ['-hide_banner', '-v', 'error', '-y', '-ss', String(Math.max(0, at)), '-i', input,
        '-frames:v', '1', '-q:v', '2'];
      if (crop) args.push('-vf', crop);
      args.push(out);
      await runFile(ffmpegPath, args);
      return out;
    };

    // ① Fix the subtitle band: three moments evenly spread across the window
    const probes = await Promise.all([0.2, 0.5, 0.8].map((r, i) => grab(
      winStart + winDur * r, `probe${i}.jpg`, null,
    )));
    // ② Sample a handful of lines evenly (not all of them — cost and benefit don't scale) — **grab the full frame**;
    //    band cropping is delegated to the bridge script (it already computed the band, so the Node side needn't spawn N more ffmpeg crops)
    const samples = planOcrSamples(segments, { winStart, winDur });
    const frames = [];
    for (const [k, sample] of samples.entries()) {
      frames.push(await grab(sample.at, `band${k}.jpg`, null));
    }

    // One Python call does detect + read (saves one model load, ≈1.5s)
    const res = await detectAndRead({ python, probes, targets: frames });
    // Failure causes must pass through verbatim: `detect-failed` used to mean "script missing", "timeout", and "detection genuinely failed" at once,
    // so a mistyped `ocr_bridge.py` path stayed hidden for an entire release (#39).
    if (!res.ok) return { status: 'failed', reason: res.kind, detail: res.message };
    // **No detected band means nothing gets accepted.** When "no candidate box" is found, the bridge script hands back a fallback band over the lower-middle area
    // ([0.42,0.68]); the old code accepted it wholesale and ran OCR against the middle of the frame —
    // measured on a film with no hard subs: 2.6s detect + 3×0.8s read spent for nothing, not a single line replaced.
    // `detected=false` simply means "this film has no hard subtitles" — say so outright, don't guess.
    if (!res.detected) {
      return { status: 'skipped', reason: 'no-subtitle-band', checked: samples.length };
    }
    const [y0, y1] = res.band;
    const items = res.items;

    const applied = applyOcrSamples(segments, samples, items);
    return {
      status: 'applied',
      fixed: applied.changes.length,
      checked: samples.length,
      band: { y0: +y0.toFixed(3), y1: +y1.toFixed(3), detected: res.detected },
      // In URL mode this runs on a downloaded re-encode: the subtitles themselves are blurry, so corrections carry less weight than from a local high-res file.
      // This fact must reach the manifest, otherwise it reads as "the original lines were verified".
      ...(sourceCopyHeight
        ? { basedOn: 'low-res-copy', copyHeight: sourceCopyHeight }
        : { basedOn: 'source' }),
      changes: applied.changes.slice(0, 5),
      segments: applied.segments,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
