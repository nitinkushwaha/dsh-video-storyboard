#!/usr/bin/env node
/**
 * asr-check — verify the transcript pipeline once on a real machine, for the price of
 * roughly ten-odd seconds of audio.
 *
 *   node bin/asr-check.mjs <video> [--from 60] [--seconds 12]
 *
 * Order: subtitle track → ASR.
 * "Will this actually transcribe" is decided by `canTranscribe()` — the very same rule
 * as `video_storyboard`: local addresses (127.0.0.1 / localhost / [::1]) by design
 * **need no key**; only cloud endpoints do.
 * With `manage.start` configured, the managed service is started first; on failure it
 * prints a plain-language message instead of dumping a stack.
 */
import { args as parse } from './_args.mjs';
import { probeVideo } from '../src/storyboard/probe.js';
import {
  canTranscribe, describeAsrTarget, effectiveAsrKey, explainFetchError, extractSubtitleTrack,
  filterSuspectSegments, resolveAsrConfig, transcribeLong,
} from '../src/storyboard/asr.js';
import { ensureAsr, isOwned, scheduleStop } from '../src/storyboard/asr-lifecycle.js';
import { analyzeAudio } from '../src/storyboard/audio.js';

const opt = parse(process.argv.slice(2), { from: 0, seconds: 12 });
const input = opt._[0];
if (!input) {
  console.error('usage: node bin/asr-check.mjs <video> [--from 60] [--seconds 12]');
  process.exit(2);
}
const from = Number(opt.from) || 0;
const seconds = Number(opt.seconds) || 12;

const info = await probeVideo(input);
console.log(`[probe] ${info.width}x${info.height} ${info.duration.toFixed(1)}s  ` +
  `${info.hasAudio ? 'audio' : 'NO AUDIO'}${info.hasSubtitle ? ' + subtitle track' : ''}`);
if (!info.hasAudio) {
  console.log('This file has no audio track; the transcript pipeline has nothing to do.');
  process.exit(0);
}

// 1) Subtitle track
if (info.hasSubtitle) {
  const subs = await extractSubtitleTrack({ input });
  if (subs?.length) {
    console.log(`[subtitle] extracted ${subs.length} subtitles, first 3:`);
    for (const s of subs.slice(0, 3)) console.log(`  ${s.from.toFixed(1)}–${s.to.toFixed(1)}  ${s.text}`);
    console.log('\nWith a subtitle track there is no need to call ASR at all — this path is free and the most accurate.');
    process.exit(0);
  }
  console.log('[subtitle] subtitle track declared but could not be extracted; falling back to ASR');
}

// 2) ASR config: the check must be the **same one** as the tool (`canTranscribe`);
// don't re-derive "is there a key" yourself
//
// issue #41: this used to check only `ASR_DEFAULTS.fileKey || process.env[keyEnv]`,
// so "a local 127.0.0.1:8000 service is running and needs no key by design" was misread
// as "not configured → won't transcribe", while `video_storyboard` judged it correctly
// via canTranscribe — same environment, script says no, tool says yes.
// Side note: this script never imported asr-lifecycle, so a configured `manage.start`
// would not start the service — exactly what step 5 of `doctor.mjs` hands to people
// who are troubleshooting.
const asrCfg = resolveAsrConfig();
const apiKey = effectiveAsrKey(asrCfg);
console.log(`[asr] ${describeAsrTarget(asrCfg)}`);
if (!canTranscribe(asrCfg, apiKey)) {
  console.log(`\nThis is a cloud endpoint (${asrCfg.baseUrl}) but no key is configured — it will not actually transcribe this run. Set the key and rerun:`);
  console.log('  Windows PowerShell:  $env:' + asrCfg.keyEnv + ' = "sk-..."');
  console.log('  Git Bash / WSL:      export ' + asrCfg.keyEnv + '=sk-...');
  console.log('Optional: DSH_ASR_BASE_URL / DSH_ASR_MODEL / DSH_ASR_LANG (default zh)');
  console.log('      A self-hosted funasr-server works too, as long as it is OpenAI /audio/transcriptions compatible.');
  process.exit(1);
}
if (!apiKey) {
  console.log('[asr] local address, no key needed (same rule as video_storyboard)');
}

// 2.5) A locally managed service may need to be started on demand (only when asr.json
// configures manage.start)
let asrLife = null;
try {
  asrLife = await ensureAsr({ baseUrl: asrCfg.baseUrl, config: asrCfg });
  if (asrLife?.started) console.log('[asr] local service started via manage.start');
} catch (e) {
  if (process.env.DSH_ASR_DEBUG) console.error('[asr-lifecycle]', e?.message ?? e);
}

// 3) One real call
const t0 = Date.now();
console.log(`[asr] transcribing ${from}s–${from + seconds}s (≈${(seconds * 31.25).toFixed(0)}KB @16k mono)…`);
// Same chunking logic as the tool (>45s is auto-split into multiple requests, with split
// points preferred at silences)
const { silences } = (await analyzeAudio({ input, start: from, end: from + seconds })) ?? { silences: [] };
let result = null;
try {
  result = await transcribeLong({
    input, start: from, end: from + seconds, silences, maxChunk: 45,
    // apiKey passed explicitly: otherwise transcribe re-resolves it, and the key used may
    // not be this very one
    apiKey, language: asrCfg.language,
  });
} catch (error) {
  // A troubleshooting script must never throw an uncaught exception. Connection failure
  // is the most common case: one plain sentence plus the exact address.
  console.error(`\n[asr] request failed: ${explainFetchError(error).slice(0, 400)}`);
  if (/ECONNREFUSED|ENOTFOUND|fetch failed/i.test(String(error?.message ?? error) + String(error?.cause?.code ?? ''))) {
    console.error(`      Nothing is listening on ${asrCfg.baseUrl}. For a local service, run start-asr.cmd first,`);
    console.error('      or configure manage.start in ~/.dsh/asr.json so the plugin starts it on demand.');
  }
  process.exit(1);
} finally {
  // Only schedule idle shutdown for instances we started (we must not kill anyone else's)
  if (asrLife?.owned || isOwned()) {
    scheduleStop({ owned: true, config: asrCfg, baseUrl: asrCfg.baseUrl });
  }
}
const ms = Date.now() - t0;
if (!result) {
  console.log('No content returned (the audio may be entirely silent).');
  process.exit(0);
}
console.log(`[asr] ${ms}ms, ${result.segments.length} segments` +
  `${result.chunks ? ` (${result.chunks} chunks)` : ''}, model=${result.model}`);
for (const s of result.segments) {
  console.log(`  ${s.from.toFixed(2)}–${s.to.toFixed(2)}  ${s.text}`);
}
const { kept, dropped } = filterSuspectSegments(result.segments);
const chars = kept.reduce((n, s) => n + s.text.length, 0);
if (dropped.length > 0) {
  console.log(`\n[filter] ${dropped.length} segments look like non-speech (music/noise), ignored:`);
  for (const d of dropped.slice(0, 5)) {
    console.log(`  ${d.from.toFixed(2)}–${d.to.toFixed(2)}  ${d.charsPerSec} chars/sec  ${d.reason}  "${d.text.slice(0, 20)}"`);
  }
}
console.log(`\n[stats] ${chars} chars / ${seconds}s = ${(chars / seconds).toFixed(2)} chars/sec`);
console.log('[hint] These timecodes are attached to storyboard cells by overlap; chars/sec also serves as a third density signal.');
