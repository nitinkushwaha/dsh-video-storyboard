#!/usr/bin/env node
/**
 * probe — reads the container header only: no rendering, no scanning, no transcription.
 *
 * Why a separate bin: this is the **cheapest step**. Local files take milliseconds; URLs
 * are resolved but not downloaded. Probing first to decide "9 cells or not / segment or
 * not / is there an audio track" saves one blind full-video scan, and with it the vision
 * tokens for those images (~222 tokens each in practice; the text index is billed apart).
 *
 *   node bin/probe.mjs <video-or-url> [--json] [--cookies <cookies.txt>] [--allow-anonymous]
 *
 * Mirrors the tool layer's `video_probe` (src/tools/probe.js). No logic is copied — it
 * calls the same functions directly: local goes through probeVideo(), URLs through
 * probeUrl() (**resolves direct links only, no download**).
 *
 * ⚠️ There is deliberately **no `--quality`** here: probe does not download; quality is
 * decided at download time. The tool layer's video_probe has no such parameter either —
 * adding one would just be a silently useless switch.
 */
import { args as parse } from './_args.mjs';
import { probeVideo } from '../src/storyboard/probe.js';
import { probeUrl } from '../src/storyboard/fetch.js';
import { isHttpUrl } from '../src/storyboard/url.js';
import { formatProbe, formatRemoteProbe } from '../src/storyboard/format.js';

const opt = parse(process.argv.slice(2), {
  json: false, cookies: null, 'allow-anonymous': false,
});

if (opt.$unknown.length) {
  // Same convention as storyboard: unknown flags must be called out on the spot, never
  // silently ignored
  console.error(`[warn] unrecognized flags: ${opt.$unknown.map((k) => '--' + k).join(' ')} (ignored)`);
}

const input = opt._[0];
if (!input) {
  console.error('usage: node bin/probe.mjs <video-or-url> [--json] [--cookies <file>] [--allow-anonymous]');
  console.error('');
  console.error('  Reads the container header only: duration / resolution / fps / audio track presence / title and formats of a URL. No upload, no rendering, no download.');
  process.exit(1);
}

try {
  let info;
  let remote = false;
  if (isHttpUrl(input)) {
    remote = true;
    info = await probeUrl(input, {
      cookies: opt.cookies,
      allowAnonymous: opt['allow-anonymous'] === true,
    });
    info.path = input;
  } else {
    info = { ...(await probeVideo(input)), path: input };
  }

  if (opt.json) {
    // --json is for scripts/pipes: field names match the tool layer's return value, for easy comparison
    console.log(JSON.stringify({ ...info, remote }, null, 2));
  } else {
    // formatRemoteProbe is synchronous; the await is harmless but don't mistake it for async
    console.log(remote ? formatRemoteProbe(info) : await formatProbe(info));
  }
} catch (e) {
  // Errors print one plain sentence plus the raw message, never a full stack (in a CLI
  // context users can rerun and read the command line)
  console.error(`probe failed: ${e?.message || e}`);
  if (!isHttpUrl(input)) {
    console.error('  For a local file, first make sure the path exists and ffmpeg can read it (`ffmpeg -i <file>` should show a duration).');
  }
  process.exit(1);
}
