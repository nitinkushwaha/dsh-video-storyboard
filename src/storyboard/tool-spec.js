/**
 * storyboard/tool-spec.js — schemas and fallback validation for the four video-recognition tools.
 *
 * The contracts of `video_storyboard` / `video_zoom` / `video_probe` / `video_locate` all
 * live here. The watch-along contract is not here — `watch_together` belongs to the other
 * package `dsh-watch-together`, whose contract is its own `src/tool-spec.js`. Each side owns
 * its contract; never edit the other's directory.
 *
 * ## Why this file deserves to exist on its own
 *
 * The host **filters arguments by schema**: anything a handler reads but the schema doesn't
 * declare is silently dropped, with no error. This bug surfaced as four PRs in one day
 * (#24 #26 #33 plus loop/ocr/scanHeight/adaptive found by the audit itself). So "which args
 * does the handler read" must be statically scannable — five handlers in one file have no
 * scannable boundary, and five schemas in one file invite edits at the wrong place.
 *
 * When adding an argument, run `test/schema-audit.test.mjs`.
 */

/**
 * tool-spec.js — tool definitions (**no execute**).
 *
 * Extracted separately so that test/contract.test.mjs can feed the same spec through the
 * host's real `defineTool` compiler. This step is mandatory: when a schema uses keywords the
 * host doesn't recognize, `ctx.tools.register()` throws during apply() and the whole plugin
 * tree (application included) fails to start.
 *
 * Host-supported subset (see @deepseek-ai/dsh-tools's ValueSchemaSpec):
 *   string / number / integer / boolean / null / array(items) / object(properties, additionalProperties) / json / oneOf
 * **Not supported**: annotation-style constraints like minimum, maximum, pattern, maxItems,
 * minLength, format. Ranges (e.g. cells 1..16) therefore go into the description and are
 * re-checked by execute as a fallback.
 */

export const TOOL_NAME = 'video_storyboard';
export const ZOOM_TOOL_NAME = 'video_zoom';
export const PROBE_TOOL_NAME = 'video_probe';
export const LOCATE_TOOL_NAME = 'video_locate';
export const HELP_TOOL_NAME = 'video_help';
export const INDEX_TOOL_NAME = 'video_index';
export const DANMAKU_TOOL_NAME = 'video_danmaku';

/**
 * `video_help` — the manual, fetched on demand (body lives in `./help.js`).
 *
 * Tool contracts are always-resident text **resent every turn**, so answers like "why / how
 * many tokens / what are the 6 strategies" — things rarely asked twice — don't go into the
 * description; this tool serves them live instead.
 * It must itself be extremely short: its sole reason to exist is saving resident tokens.
 */
export function helpToolSpec() {
  return {
    name: HELP_TOOL_NAME,
    description: 'Manual for the video_* tools: token cost, strategies, tiers/tierMap, cutFloor, text '
      + 'index. Free — no image tokens, no video needed. Read it when an option or its price is '
      + 'unclear ("6 cells / 12 cells?").',
    parameters: {
      topic: {
        type: 'string',
        description: 'cost | strategy | tiers | cuts | text | links | order | subtitles | index | danmaku'
          + ' — omit for all.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true, description: 'The manual (all topics or the one asked).' },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: value.text }];
      },
    },
    timeoutMs: 5_000,
    isConcurrencySafe() {
      return true;
    },
  };
}

/* ---- Parameter text shared by several tools -------------------------------
 *
 * `video_storyboard` and `video_zoom` accept the same content parameters (scanGap / integral /
 * integralSeconds / tierMap); each used to copy the text separately. The cost of duplicated
 * text has already been paid: one place edited, the other forgotten, schema and implementation
 * saying different things (fixed in 0.6.1). Text for semantically identical things should
 * exist exactly once.
 */
const DESC_SCAN_GAP = 'Min seconds between cuts (0 = merge none).';
const DESC_INTEGRAL = 'Add frames inside long takes (default true).';
const DESC_INTEGRAL_SECONDS = 'Change per sampled frame, 1-30 (default 6); NOT "N s per frame".';
/**
 * Per-tier overrides (`tierMap`) schema. **Deliberately no 8 sub-properties**: that would add
 * 8 lines of `"1":{"type":"integer"}` per tool — 480 characters of resident JSON across two
 * tools — while constraining nothing but "is the value an integer"; the keys (`"1".."8"`)
 * could only be caught by `validateToolArgs` anyway. execute now enforces it, with clearer
 * errors (which key is wrong and what the legal range is).
 */
const TIER_MAP_SCHEMA = {
  type: 'object',
  description: 'Override tiers after the policy: {"1":3,"5":4} → tier 1..8 (keys and values both 1..8).',
  additionalProperties: true,
};
// The probe / locate / segment-strip tools are read-only; cookies only fetch the stream — one line suffices.
const DESC_COOKIES_SHORT = 'cookies.txt for links (or DSH_VIDEO_COOKIES).';

export function storyboardToolSpec() {
  return {
    name: TOOL_NAME,
    description: [
      'Turn a video into storyboard images you can cite (cell 7 = 00:12.76-00:31.40), instead of',
      'guessing what is in it. One frame per shot — a 20 s take gets a full-width cell, a machine-gun',
      'montage gets 1/8 cells — and cells are numbered across images, so you can cite a moment or',
      're-read one with video_zoom({ cellId: 7 }).',
      '',
      '**Do not pass `strategy`** unless the user asked for a specific look: "full" means BIGGER cells',
      '= MORE images, never a safe default, while "auto" (the default) already picks the cheapest',
      'readable policy. Images bill by PIXELS on a 42px grid (~222 tokens at the default 800x450',
      'whatever the frame count) and the text index on top is often the bigger bill — `dryRun: true`',
      'prices a run before you spend an image token.',
      '',
      'Long film / episode: read it in windows (`from` + `segment`), not in one overview.',
      'Cost table, strategies, tiers/tierMap, cutFloor: video_help.',
    ].join('\n'),
    parameters: {
      input: {
        type: 'string',
        required: true,
        description: 'Path or http(s) link. Required.',
      },
      from: {
        type: 'number',
        description: 'Start seconds (default 0).',
      },
      to: {
        type: 'number',
        description: 'End seconds — or give `segment` with `from`.',
      },
      scanGap: {
        type: 'number',
        description: 'Min seconds between cuts (0 = merge none).',
      },
      integral: {
        type: 'boolean',
        description: 'Add frames inside long takes (default true).',
      },
      integralSeconds: {
        type: 'number',
        description: 'Change per sampled frame, 1-30 (default 6); NOT "N s per frame".',
      },
      maxFrames: {
        type: 'integer',
        description: 'Cap on frames (0 = no cap).',
      },
      tierMap: { ...TIER_MAP_SCHEMA },
      maxSheets: {
        type: 'integer',
        description: 'Cap on images (0 = no cap).',
      },
      strategy: {
        type: 'string',
        enum: ['auto', 'compact', 'standard', 'native', 'skim', 'full', 'brief'],
        description: 'Size policy. Omit → auto picks the cheapest readable one.',
      },
      cutFloor: {
        type: 'integer',
        description: 'Shot-change sensitivity, 0-255 (omit → 80: film/documentary; 60: fast-cut '
          + 'short-form). Lower = more shots, more images.',
      },
      budget: {
        type: 'integer',
        description: 'Pixels per image (default 360000 = 798x449 ≈222 tokens).',
      },
      dryRun: {
        type: 'boolean',
        description: 'Plan only: cut count + per-policy image counts, no image.',
      },
      segment: {
        type: 'integer',
        description: 'Window seconds when only `from` given (default 300).',
      },
      pick: {
        type: 'string',
        enum: ['sharp', 'mid', 'thumb'],
        description: 'Frame choice: mid (default) / sharp / thumb. sharp decodes 3 candidates per cell — only worth it for near-stills.',
      },
      burn: {
        type: 'string',
        enum: ['index', 'none'],
        description: 'Burn cell numbers: index (default) / none.',
      },
      transcript: {
        type: 'string',
        enum: ['auto', 'off'],
        description: 'auto (default) or off.',
      },
      transcriptFile: {
        type: 'string',
        description: 'Existing SRT/JSON transcript → skips track and ASR.',
      },
      ocr: {
        type: 'boolean',
        description: 'Force hard-subtitle OCR on/off (default: only at detail=high).',
      },
      hotwords: {
        type: 'string',
        description: 'Space-separated terms to bias transcription.',
      },
      quality: {
        type: 'string',
        enum: ['low', 'medium', 'high'],
        description: 'Link download height: low/medium/high = 360/720/1080p.',
      },
      scanHeight: {
        type: 'integer',
        description: 'Exact link download height (wins over quality).',
      },
      cookies: {
        type: 'string',
        description: 'cookies.txt for links (or DSH_VIDEO_COOKIES).',
      },
      allowAnonymous: {
        type: 'boolean',
        description: 'Allow links without cookies (default false).',
      },
      detail: {
        type: 'string',
        enum: ['low', 'med', 'high'],
        description: 'Transcript chars per cell: low 60 / med 120 / high 400.',
      },
      cellRange: {
        type: 'array',
        items: { type: 'integer' },
        description: 'Render only cells [first,last] of the text index.',
      },
      textOnly: {
        type: 'boolean',
        description: 'Text index only — no image, no frame decode.',
      },
      sourceHash: {
        type: 'boolean',
        description: 'Internal: scan cache key.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true, description: 'The addressable cell index for the model.' },
          images: {
            type: 'array',
            required: true,
            items: { type: 'json' },
            description: 'Committed image attachments, one per storyboard sheet.',
          },
        },
      },
      render(args, value) {
        return [
          ...value.images.map((attachment) => ({ type: 'image', attachment })),
          { type: 'text', text: value.text },
        ];
      },
    },
    timeoutMs: 300_000,
    isConcurrencySafe() {
      return true;
    },
  };
}

/**
 * Second tool: a close re-read of one segment. Shares the storyboard pipeline, with a narrower
 * window and fewer cells, so each cell gets close-to-native-resolution pixels.
 */
export function zoomToolSpec() {
  return {
    name: ZOOM_TOOL_NAME,
    description: [
      'Re-read a short window at higher per-cell resolution.',
      '',
      'Use it after video_storyboard when one cell needs a closer look ("what is on screen at',
      '01:12-01:20?"), or pass the `cellId` storyboard printed. Returns ONE image with few large cells',
      '(default 6), so faces, subtitles and on-screen text become legible where a 16-cell overview',
      'cannot. Costs one image (~233 tokens). For another wide pass use video_storyboard.',
    ].join('\n'),
    parameters: {
      input: {
        type: 'string',
        required: true,
        description: 'Path or http(s) link. Required.',
      },
      from: { type: 'number', description: 'Window start in seconds. Required unless cellId is given.' },
      to: { type: 'number', description: 'Window end in seconds. Required unless cellId is given.' },
      scanGap: {
        type: 'number',
        description: 'Min seconds between cuts (0 = merge none).',
      },
      integral: {
        type: 'boolean',
        description: 'Add frames inside long takes (default true).',
      },
      integralSeconds: {
        type: 'number',
        description: 'Change per sampled frame, 1-30 (default 6); NOT "N s per frame".',
      },
      maxFrames: {
        type: 'integer',
        description: 'Frames in this window (default 9, max 48).',
      },
      tierMap: { ...TIER_MAP_SCHEMA },
      maxSheets: {
        type: 'integer',
        description: 'Cap on images (default 1).',
      },
      strategy: {
        type: 'string',
        enum: ['full', 'standard', 'compact', 'native', 'skim', 'brief'],
        description: 'Size policy, default full.',
      },
      // zoom's window is usually a few dozen seconds with very few cells, so the cut threshold
      // declared only because boardOptions shares the same parameter set (the schema audit requires both sides to match).
      cutFloor: {
        type: 'integer',
        description: 'Shot-change sensitivity, 0-255 (omit → 80). Rarely matters for zoom.',
      },
      pick: {
        type: 'string',
        enum: ['sharp', 'mid', 'thumb'],
        description: 'Frame choice: mid (default) / sharp / thumb. sharp decodes 3 candidates per cell — only worth it for near-stills.',
      },
      burn: {
        type: 'string',
        enum: ['index', 'none'],
        description: 'Burn cell numbers: index (default) / none.',
      },
      transcript: {
        type: 'string',
        enum: ['auto', 'off'],
        description: 'auto (default) or off.',
      },
      transcriptFile: {
        type: 'string',
        description: 'Existing SRT/JSON transcript → skips track and ASR.',
      },
      detail: {
        type: 'string',
        enum: ['low', 'med', 'high'],
        description: 'Transcript chars per cell: low 60 / med 120 / high 400.',
      },
      cellId: {
        type: 'integer',
        description: 'Cell number from the last storyboard of this input.',
      },
      quality: {
        type: 'string',
        enum: ['low', 'medium', 'high'],
        description: 'Close-up height: low/medium/high = 480/720/1080p.',
      },
      zoomHeight: {
        type: 'integer',
        description: 'Read the original stream at this height (default 1080).',
      },
      scanHeight: {
        type: 'integer',
        description: 'Fallback scan copy height (default 360).',
      },
      ocr: {
        type: 'boolean',
        description: 'Force hard-subtitle OCR on/off.',
      },
      cookies: {
        type: 'string',
        description: 'cookies.txt for links (or DSH_VIDEO_COOKIES).',
      },
      allowAnonymous: {
        type: 'boolean',
        description: 'Allow links without cookies (default false).',
      },
      sourceHash: {
        type: 'boolean',
        description: 'Internal: scan cache key.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true, description: 'Cell index for this window.' },
          images: { type: 'array', required: true, items: { type: 'json' } },
        },
      },
      render(args, value) {
        return [
          ...value.images.map((attachment) => ({ type: 'image', attachment })),
          { type: 'text', text: value.text },
        ];
      },
    },
    timeoutMs: 300_000,
    isConcurrencySafe() {
      return true;
    },
  };
}

/**
 * `video_index` — builds a whole-video index from Bilibili's **pre-assembled** sprite sheets
 * (issue #95).
 *
 * The fundamental difference from the other five tools: **no decoding at all**. Its
 * description must therefore state up front "this is for locating, not reading" — an 18-minute
 * video is covered by just two images, at the cost of 480×270 per cell (160×90 in the old
 * draft), downscaled once more on the way into the model.
 */
export function indexToolSpec() {
  return {
    name: INDEX_TOOL_NAME,
    description: [
      'Bilibili only. Get a whole-video INDEX without downloading or decoding anything: the site has',
      'already tiled 100 frames per sprite sheet, so an 18-minute video is covered by two images plus a',
      'table of "the k-th cell = the n-th second".',
      '',
      'Use it when the content is all in the picture (rankings, slides, tutorials) and you need to find',
      'WHICH moments matter before paying for full frames. This is the cheap first pass:',
      'video_index → pick cells from the table → video_zoom({from, to}) for the ones that matter.',
      '',
      '**It is a map, not a page.** Each cell is ~480×270 (older uploads 160×90) and gets downsampled',
      'again on the way into the model: good enough to recognise "this is the ranking table", not enough',
      'to read the numbers. Never quote figures off the index image — zoom in first.',
      '',
      'The table is positional: the k-th number is the k-th cell, row-major, from 0. The first two cells',
      'are both 0s but are different pictures — do not deduplicate them, the whole map shifts.',
      '',
      'Only the first part of a multi-part video is indexed by default (say `allParts: true` for all).',
      'If the index is too sparse (a gap wider than `maxGapSec`) it says so — that upload is better read',
      'with video_storyboard, which decodes and can sample anywhere.',
    ].join('\n'),
    parameters: {
      input: {
        type: 'string',
        required: true,
        description: 'A BV id (BV1xxxxxxxxx) or a bilibili.com/video/BV… link. Required.',
      },
      page: {
        type: 'integer',
        description: 'Which part to index (1-based, default 1).',
      },
      allParts: {
        type: 'boolean',
        description: 'Index every part instead of just `page` (default false).',
      },
      maxGapSec: {
        type: 'number',
        description: 'Warn when the worst sampling gap exceeds this many seconds (default 10).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: {
            type: 'string',
            required: true,
            description: 'Geometry, sampling gaps, the cell→second table, and what this image cannot do.',
          },
          images: { type: 'array', required: true, items: { type: 'json' } },
        },
      },
      render(args, value) {
        return [
          ...value.images.map((attachment) => ({ type: 'image', attachment })),
          { type: 'text', text: value.text },
        ];
      },
    },
    timeoutMs: 120_000,
    isConcurrencySafe() {
      return true;
    },
  };
}

/**
 * `video_danmaku` — turns thousands of danmaku into one table (issue #98).
 *
 * Same family as `video_index`: **side-channel data, no decoding**. Both landed together in
 * 0.8.0 because they share one shape: fetch the cid via pagelist, then hit one public API.
 *
 * The description's point is not "how to call it" but **telling the model how NOT to use it**:
 * it is not the video's content ("what the audience typed" ≠ "what the video says"), and
 * high frequency does not mean importance.
 */
export function danmakuToolSpec() {
  return {
    name: DANMAKU_TOOL_NAME,
    description: [
      'Bilibili only. Gather the whole comment track (danmaku) of a video and hand it back as ONE table',
      'instead of thousands of lines — no video download, no decoding.',
      '',
      'It merges identical lines (NFKC-normalised, so full-width and half-width punctuation collapse),',
      'keeps counts and time spans, drops the "2–5 times" middle band, and filters link-farm spam.',
      'It first measures how concentrated the comments are, because that decides what the content IS:',
      '',
      '- concentrated (top-10 groups cover >50% of all comments): a fandom/cheer video — the repeated',
      '  line IS the content ("Yang-power Naruto" ×395); the long tail is leftovers;',
      '- scattered: a review/talk video — the repeats are noise ("?" ×24, "scared to tears" ×27) and the real',
      '  information is in long one-off sentences.',
      '',
      '**This is what the audience typed, not what the video says.** Never treat it as a transcript or',
      'a summary of the content, and never assume the most-repeated line is the main point.',
      '',
      'Bilibili caps what this endpoint returns: a video with 120k comments may only give ~10k. The',
      'report says how much it got — if it warns about sampling, do not make claims like "most viewers',
      'think X" from it.',
      '',
      'Only the first part of a multi-part video is read by default (pass `page`).',
    ].join('\n'),
    parameters: {
      input: {
        type: 'string',
        required: true,
        description: 'A BV id (BV1xxxxxxxxx) or a bilibili.com/video/BV… link. Required.',
      },
      page: {
        type: 'integer',
        description: 'Which part to read (1-based, default 1).',
      },
      topShort: {
        type: 'integer',
        description: 'How many frequent groups to list (default 20; 0 = none).',
      },
      minChars: {
        type: 'integer',
        description: 'A one-off line needs at least this many characters to count as "content" (default 10).',
      },
      maxLong: {
        type: 'integer',
        description: 'Cap on how many long one-off lines are listed, sampled evenly across time '
          + '(default 60; 0 = none). A fandom video can have 1000+ of them.',
      },
      filterAds: {
        type: 'boolean',
        description: 'Drop link-farm / contact-info spam (default true); the count is still reported.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: {
            type: 'string',
            required: true,
            description: 'Concentration verdict, the tables, what was left out, and the sampling ratio.',
          },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: value.text }];
      },
    },
    timeoutMs: 60_000,
    isConcurrencySafe() {
      return true;
    },
  };
}

/**
 * Third tool: reads only container headers, milliseconds. Lets the model learn "how long,
 * how big, audio/subtitle tracks present?, what granularity to read at" before spending the
 * first image (≈233 tokens).
 */
export function probeToolSpec() {
  return {
    name: PROBE_TOOL_NAME,
    description: [
      'Read container metadata without decoding a frame: duration, resolution, frame rate, rotation,',
      'audio and subtitle tracks. No image tokens.',
      '',
      'Call this FIRST when you do not know how long the file is. Then read it as a SEQUENCE:',
      'video_storyboard({ input, from: 0, segment: 300 }) and follow the "next: from=..." it prints.',
    ].join('\n'),
    parameters: {
      input: {
        type: 'string',
        required: true,
        description: 'Path or http(s) link. Required.',
      },
      cookies: {
        type: 'string',
        description: 'cookies.txt for links (or DSH_VIDEO_COOKIES).',
      },
      allowAnonymous: {
        type: 'boolean',
        description: 'Allow links without cookies (default false).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true, description: 'Metadata plus a suggested reading plan.' },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: value.text }];
      },
    },
    timeoutMs: 30_000,
    isConcurrencySafe() {
      return true;
    },
  };
}

/**
 * Crops every **burned-in subtitle** line across the whole video and stacks them vertically
 * into one tall image.
 *
 * Fills a gap none of the previous four tools covered: they all grab frames **by time**, with
 * no "crop the same region across time and stitch". The real use case is videos **without a
 * subtitle track, where ASR produces nothing either** (PVs / songs / stylized multilingual
 * text): 92 seconds yielded only 35 characters; the rest had to be read off the frames.
 * Once cropped into subtitle strips, one image covers every line — far better than hunting
 * for 144-pixel-tall subtitles inside a 9-cell grid.
 */
export function subtitlesToolSpec() {
  return {
    name: 'video_subtitles',
    description: [
      'Clip the burned-in subtitle band out of a video and stack all strips into ONE tall image in',
      'time order — read every on-screen line without a dozen zoom calls.',
      '',
      'Use it when the video has **hard-coded** subtitles but no subtitle track and no usable',
      'transcript (PV / lyrics / bilingual titles). If ASR works on the file, video_locate is',
      'cheaper — try that first.',
      '',
      'Each strip is one moment ~stepSec apart, top to bottom; a blank strip means "no subtitle',
      'here", which is also information. The returned text lists every strip\'s timestamp. Cost: one',
      'image.',
    ].join('\n'),
    parameters: {
      input: {
        type: 'string',
        required: true,
        description: 'Path or http(s) link. Required.',
      },
      from: {
        type: 'number',
        description: 'Start seconds (default 0).',
      },
      to: {
        type: 'number',
        description: 'End seconds — or give `segment` with `from`.',
      },
      maxStrips: {
        type: 'integer',
        description: 'How many strips (default 24). Each strip is one row — more strips, taller image.',
      },
      stepSec: {
        type: 'number',
        description: 'Seconds between strips (default 3).',
      },
      /**
       * Exact timestamps. The handler has always read it (`tools/subtitles.js:41` → `times` in
       * `times`), the validator has always checked it too, but the schema never declared it —
       * the host filters by schema, so whatever the model sent never reached the handler. This is
       * the hole `test/schema-audit` couldn't cover for subtitles; the three side-channel tools are now audited together.
       */
      times: {
        type: 'array',
        items: { type: 'number' },
        description: 'Exact strip timestamps in seconds — one strip per entry, wins over from/to/stepSec.',
      },
      band: {
        type: 'array',
        items: { type: 'number' },
        description: 'Subtitle band [y0,y1] as frame fractions (default 0.82-0.98).',
      },
      cookies: {
        type: 'string',
        description: 'cookies.txt for links (or DSH_VIDEO_COOKIES).',
      },
      allowAnonymous: {
        type: 'boolean',
        description: 'Allow links without cookies (default false).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: {
            type: 'string',
            required: true,
            description: 'Strip count, spacing, band source, and the timestamp of every strip.',
          },
          images: { type: 'array', required: true, items: { type: 'json' } },
        },
      },
      render(args, value) {
        return [
          ...value.images.map((attachment) => ({ type: 'image', attachment })),
          { type: 'text', text: value.text },
        ];
      },
    },
    timeoutMs: 180_000,
    isConcurrencySafe() {
      return true;
    },
  };
}

/** Fallback validation inside execute (the schema subset has no minimum/maximum, so it is checked here) */
export function validateToolArgs(args) {
  const problems = [];
  if (!args?.input || typeof args.input !== 'string') problems.push('input is required');
  if (args.maxFrames !== undefined
    && (!Number.isInteger(args.maxFrames) || args.maxFrames < 0 || args.maxFrames > 10_000)) {
    problems.push('maxFrames must be an integer 0..10000 (0 = no cap)');
  }
  if (args.strategy !== undefined
    && !['auto', 'full', 'standard', 'compact', 'native', 'skim', 'brief',
      'quality', 'balanced', 'saver', 'frugal', 'thrifty', 'ultra'].includes(args.strategy)) {
    problems.push("strategy must be 'auto' | 'compact' | 'standard' | 'native' | 'skim' | 'full' | 'brief'"
      + ' (old names quality/balanced/saver/frugal/thrifty/ultra are still accepted)');
  }
  if (args.dryRun !== undefined && typeof args.dryRun !== 'boolean') {
    problems.push('dryRun must be a boolean');
  }
  if (args.scanGap !== undefined
    && (typeof args.scanGap !== 'number' || !(args.scanGap >= 0) || args.scanGap > 30)) {
    problems.push('scanGap must be a number 0..30 seconds (0 = do not merge cuts)');
  }
  if (args.integral !== undefined && typeof args.integral !== 'boolean') {
    problems.push('integral must be a boolean');
  }
  if (args.integralSeconds !== undefined
    && (typeof args.integralSeconds !== 'number'
      || !(args.integralSeconds >= 1) || args.integralSeconds > 30)) {
    problems.push('integralSeconds must be a number 1..30');
  }
  if (args.budget !== undefined
    && (!Number.isInteger(args.budget) || args.budget < 64_000 || args.budget > 1_690_000)) {
    problems.push('budget must be an integer 64000..1690000 (pixels per image; 1.69M = 1300x1300 cap)');
  }
  if (args.maxSheets !== undefined
    && (!Number.isInteger(args.maxSheets) || args.maxSheets < 0 || args.maxSheets > 64)) {
    problems.push('maxSheets must be an integer 0..64 (0 = no cap)');
  }
  if (args.tierMap !== undefined) {
    const m = args.tierMap;
    if (typeof m !== 'object' || m === null || Array.isArray(m)) {
      problems.push('tierMap must be an object like {"1":3,"5":4}');
    } else {
      for (const [k, v] of Object.entries(m)) {
        const key = Number(k);
        if (!Number.isInteger(key) || key < 1 || key > 8) {
          problems.push(`tierMap keys must be tiers 1..8 (got "${k}")`);
        } else if (!Number.isInteger(v) || v < 1 || v > 8) {
          problems.push(`tierMap["${k}"] must be a tier 1..8`);
        }
      }
    }
  }
  if (args.segment !== undefined
    && (!Number.isInteger(args.segment) || args.segment < 30 || args.segment > 3600)) {
    problems.push('segment must be an integer 30..3600 (seconds)');
  }
  if (args.from !== undefined && args.from < 0) problems.push('from must be >= 0');
  if (args.maxStrips !== undefined && (!Number.isInteger(args.maxStrips) || args.maxStrips < 1 || args.maxStrips > 40)) {
    problems.push('maxStrips must be an integer 1..40');
  }
  if (args.times !== undefined
    && (!Array.isArray(args.times) || !args.times.every((v) => Number.isFinite(v) && v >= 0))) {
    problems.push('times must be an array of non-negative seconds');
  }
  if (args.band !== undefined
    && (!Array.isArray(args.band) || args.band.length !== 2
      || !args.band.every((v) => Number.isFinite(v) && v >= 0 && v <= 1))) {
    problems.push('band must be [y0, y1] as fractions 0..1');
  }
  if (args.to !== undefined && args.from !== undefined && args.to <= args.from) {
    problems.push('to must be greater than from');
  }
  if (args.transcript !== undefined && !['auto', 'off'].includes(args.transcript)) {
    problems.push("transcript must be 'auto' or 'off'");
  }
  if (args.cellRange !== undefined) {
    const r = args.cellRange;
    if (!Array.isArray(r) || r.length !== 2 || r.some((v) => !Number.isInteger(v))) {
      problems.push('cellRange must be two integers: [first, last]');
    } else if (r[0] < 1 || r[1] < r[0]) {
      problems.push('cellRange must satisfy 1 <= first <= last');
    }
  }
  if (args.textOnly !== undefined && typeof args.textOnly !== 'boolean') {
    problems.push('textOnly must be a boolean');
  }
  if (args.sourceHash !== undefined && typeof args.sourceHash !== 'boolean') {
    problems.push('sourceHash must be a boolean');
  }
  if (args.detail !== undefined && !['low', 'med', 'high'].includes(args.detail)) {
    problems.push("detail must be 'low', 'med' or 'high'");
  }
  if (args.transcriptFile !== undefined
    && (typeof args.transcriptFile !== 'string' || args.transcriptFile.trim() === '')) {
    problems.push('transcriptFile must be a non-empty path');
  }
  if (args.scanHeight !== undefined
    && (!Number.isInteger(args.scanHeight) || args.scanHeight < 120 || args.scanHeight > 2160)) {
    problems.push('scanHeight must be an integer 120..2160');
  }
  if (args.quality !== undefined && !['low', 'medium', 'high'].includes(args.quality)) {
    problems.push('quality must be one of low / medium / high');
  }
  if (args.cookies !== undefined && (typeof args.cookies !== 'string' || args.cookies.trim() === '')) {
    problems.push('cookies must be a non-empty path');
  }
  if (args.allowAnonymous !== undefined && typeof args.allowAnonymous !== 'boolean') {
    problems.push('allowAnonymous must be a boolean');
  }
  if (args.ocr !== undefined && typeof args.ocr !== 'boolean') {
    problems.push('ocr must be a boolean');
  }
  return problems;
}

/** Fallback validation for video_index (the host lacks annotation constraints; ranges are judged here) */
export function validateIndexArgs(args) {
  const problems = [];
  if (!args?.input || typeof args.input !== 'string') problems.push('input is required');
  if (args?.page !== undefined && (!Number.isInteger(args.page) || args.page < 1)) {
    problems.push('page must be a positive integer (omit it for part 1)');
  }
  if (args?.allParts !== undefined && typeof args.allParts !== 'boolean') {
    problems.push('allParts must be a boolean');
  }
  if (args?.maxGapSec !== undefined
    && !(Number.isFinite(Number(args.maxGapSec)) && Number(args.maxGapSec) > 0)) {
    problems.push('maxGapSec must be a positive number of seconds');
  }
  return problems;
}

/** Fallback validation for video_danmaku */
export function validateDanmakuArgs(args) {
  const problems = [];
  if (!args?.input || typeof args.input !== 'string') problems.push('input is required');
  if (args?.page !== undefined && (!Number.isInteger(args.page) || args.page < 1)) {
    problems.push('page must be a positive integer (omit it for part 1)');
  }
  if (args?.topShort !== undefined
    && (!Number.isInteger(args.topShort) || args.topShort < 0 || args.topShort > 200)) {
    problems.push('topShort must be an integer 0..200 (0 = do not list frequent groups)');
  }
  if (args?.minChars !== undefined
    && (!Number.isInteger(args.minChars) || args.minChars < 0 || args.minChars > 200)) {
    problems.push('minChars must be an integer 0..200');
  }
  if (args?.maxLong !== undefined
    && (!Number.isInteger(args.maxLong) || args.maxLong < 0 || args.maxLong > 2000)) {
    problems.push('maxLong must be an integer 0..2000 (0 = do not list long lines)');
  }
  if (args?.filterAds !== undefined && typeof args.filterAds !== 'boolean') {
    problems.push('filterAds must be a boolean');
  }
  return problems;
}

/** Fallback validation for video_zoom */
export function validateZoomArgs(args) {
  const problems = [];
  if (!args?.input || typeof args.input !== 'string') problems.push('input is required');
  const hasCell = args?.cellId !== undefined && args?.cellId !== null;
  if (!hasCell) {
    if (!(args?.from >= 0)) problems.push('from is required and must be >= 0 (or pass cellId)');
    if (!(args?.to > 0)) problems.push('to is required and must be > 0 (or pass cellId)');
  } else if (!Number.isInteger(args.cellId) || args.cellId < 1) {
    problems.push('cellId must be a positive integer');
  }
  if (args?.from !== undefined && args?.to !== undefined && args.to <= args.from) {
    problems.push('to must be greater than from');
  }
  if (args.maxFrames !== undefined
    && (!Number.isInteger(args.maxFrames) || args.maxFrames < 0 || args.maxFrames > 200)) {
    problems.push('maxFrames must be an integer 0..200 (0 = no cap)');
  }
  if (args.strategy !== undefined
    && !['full', 'standard', 'compact', 'native', 'skim', 'brief',
      'quality', 'balanced', 'saver', 'frugal', 'thrifty', 'ultra'].includes(args.strategy)) {
    problems.push("strategy must be 'full' | 'standard' | 'compact' | 'native' | 'skim' | 'brief'");
  }
  if (args.zoomHeight !== undefined
    && (!Number.isInteger(args.zoomHeight) || args.zoomHeight < 120 || args.zoomHeight > 2160)) {
    problems.push('zoomHeight must be an integer 120..2160');
  }
  if (args.cookies !== undefined && (typeof args.cookies !== 'string' || args.cookies.trim() === '')) {
    problems.push('cookies must be a non-empty path');
  }
  if (args.allowAnonymous !== undefined && typeof args.allowAnonymous !== 'boolean') {
    problems.push('allowAnonymous must be a boolean');
  }
  if (args.transcript !== undefined && !['auto', 'off'].includes(args.transcript)) {
    problems.push("transcript must be 'auto' or 'off'");
  }
  if (args.transcriptFile !== undefined
    && (typeof args.transcriptFile !== 'string' || args.transcriptFile.trim() === '')) {
    problems.push('transcriptFile must be a non-empty path');
  }
  if (args.detail !== undefined && !['low', 'med', 'high'].includes(args.detail)) {
    problems.push("detail must be 'low', 'med' or 'high'");
  }
  if (args.ocr !== undefined && typeof args.ocr !== 'boolean') {
    problems.push('ocr must be a boolean');
  }
  if (args.scanHeight !== undefined
    && (!Number.isInteger(args.scanHeight) || args.scanHeight < 120 || args.scanHeight > 2160)) {
    problems.push('scanHeight must be an integer 120..2160');
  }
  if (args.sourceHash !== undefined && typeof args.sourceHash !== 'boolean') {
    problems.push('sourceHash must be a boolean');
  }
  return problems;
}

/**
 * video_locate — plain-text "which minute does that line appear in".
 *
 * Deliberately reads no frames and returns no image: locating runs on the transcript text,
 * which is already in hand. After getting the time window, the model calls video_zoom itself,
 * saving a full re-scan of the segment.
 */
export function locateToolSpec() {
  return {
    name: LOCATE_TOOL_NAME,
    description: [
      'Find where a phrase is spoken: timestamped transcript lines that match, best first. Text',
      'only — no frame decode, no image tokens.',
      '',
      'Use it when you know roughly what was said but not when. Then pass the returned from/to to',
      'video_zoom to see that moment.',
      '',
      'Needs a transcript. If video_storyboard already ran on this file, its transcript is reused;',
      'otherwise ASR runs for the window (slow if long).',
    ].join('\n'),
    parameters: {
      input: {
        type: 'string',
        required: true,
        description: 'Path or http(s) link. Required.',
      },
      query: {
        type: 'string',
        required: true,
        description: 'Phrase to find (fuzzy).',
      },
      from: { type: 'number', description: 'Only search after this second. Default: start of file.' },
      to: { type: 'number', description: 'Only search before this second. Default: end of file.' },
      max: { type: 'number', description: 'How many matches to return, 1-20. Default 5.' },
      transcriptFile: {
        type: 'string',
        description: 'Existing SRT/JSON transcript → skips ASR.',
      },
      cookies: { type: 'string', description: 'cookies.txt path for login-gated sources.' },
      allowAnonymous: { type: 'boolean', description: 'Allow anonymous fetches for links.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true, description: 'Timestamped matching lines, best first.' },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: value.text }];
      },
    },
    timeoutMs: 120_000,
    isConcurrencySafe() {
      return true;
    },
  };
}
