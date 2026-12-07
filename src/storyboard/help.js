/**
 * help.js - the **single copy** of the manual for the video tools.
 *
 * Two readers:
 *   1. `video_help` (on-demand at `action` level) - the model calls it when unsure,
 *      **zero image tokens, video untouched**;
 *   2. the `video_storyboard` dry run (`dryRun:true`) - printed once because a fresh scan
 *      is about to be paid for.
 *
 * **Why this is not in the tool contracts**: a contract (each tool description + each
 * parameter description) is resident copy **resent with every request**, while this manual
 * gets consulted maybe twice per session.
 * (History: these numbers used to live in parameter descriptions; measured at 22,855
 * characters ~ 14.9k tokens per turn.)
 *
 * Maintenance rule: before touching a contract, ask "if I delete this sentence, will the
 * model still get it wrong?" Yes -> keep it in the contract; no -> move it here.
 * **Two copies of the manual must never exist**: a duplicated copy once lived in the dry
 * run, and a tier change updated only one of them.
 */

const TITLE = [
  'VIDEO TOOLS MANUAL - read what you need; every section is also its own `topic`.',
  'topics: cost, strategy, tiers, cuts, text, links, order, subtitles',
].join('\n');

const SECTIONS = {
  cost: [
    '## cost',
    'Images bill by PIXELS on a 42px token grid, not by frame count: 798x449 = 222 tokens, anything',
    'under 544x544 = 192 (the floor - drawing smaller saves nothing), 1300x1300 = 994 (the ceiling).',
    'A window costs ~ sum of cell pixel areas / fill, so packing MORE frames into the SAME canvas is nearly',
    'free, while opening one more image is not. Frames are what cost money, not window width.',
    'The text index is billed on top and is often the bigger bill (detail=high: 400 chars per cell).',
    '`budget` is pixels per image (64000..1690000; below ~296000 saves nothing because of the floor).',
  ].join('\n'),

  strategy: [
    '## strategy (how many cells per sheet)',
    'Cheapest first: skim (all cells 1/8, no integral frames, cuts merged), brief (skim widened until',
    'the window fits ONE image), compact (one tier smaller per frame; the factory default), standard',
    '(tier 1 shrunk to 1/2), full (one tier BIGGER = more images AND more tokens).',
    '`auto` (the default) is not a size: it plans the same frames under compact/standard/full and keeps',
    'the cheapest whose smallest cell is still readable, then prints what the others would have cost.',
    '**Never pass "full" as a safe default** - it is the most expensive setting, not the most complete:',
    'on a 191-cut 5-minute window it wants 59 images where compact wants 8.',
    'Do not pass `strategy` unless the user asked for a specific look.',
  ].join('\n'),

  tiers: [
    '## tiers / tierMap',
    'Each frame gets a tier 1..8 from cut density (7 thresholds, 5% hysteresis, 100-frame window).',
    'Tier k means the cell side is 1/k of the canvas: tier 1 = one full-width cell, tier 2 = 4 cells,',
    'tier 4 = 16 cells, tier 8 = 64 tofu blocks. Cells are numbered across images, in time order.',
    '`tierMap` overrides the result AFTER the strategy - {"1":3,"5":4} means "tier 1 becomes 3, tier 5',
    'becomes 4"; keys and values are both tiers 1..8. It is the right knob when the user says',
    '"6 cells / 12 cells" (~ tier 3 / 4 on a square canvas) or "make the cells bigger/smaller", and it',
    'backs the per-tier custom mapping in settings (`native` = use the computed tier untouched).',
  ].join('\n'),

  cuts: [
    '## cuts / frames',
    '`cutFloor` 0-255 (omit -> 80): 80 suits documentary/film (long shots, sparse cuts), 60 suits',
    'short-form and fast-cut content (median shot < 3s). Lower detects more shots: more images and',
    'tokens, but fewer torn-together scenes.',
    '`scanGap` = minimum seconds between cuts (0 = merge none).',
    '`integral` (default true) adds frames inside long takes; `integralSeconds` is the accumulated',
    'change ONE sampled frame stands for (1-30, default 6), measured against a fixed reference level:',
    'busy footage yields more frames, slow footage fewer. It is NOT "one frame every N seconds".',
    '`maxFrames` (0 = no cap) merges the shortest segments first; `maxSheets` (0 = no cap) caps the',
    'bill but merges segments into longer frames.',
    'LONG FILM / EPISODE: read in windows - `from` + `segment` (default 300 s), then follow the',
    '`next: from=...` printed at the end of each result. A one-shot overview of a 2-hour film shrinks',
    'every cell to 1/8 and still spoils the pacing.',
  ].join('\n'),

  text: [
    '## text index',
    '`detail` = transcript chars per cell (low 60 / med 120 / high 400) - the real lever on token cost.',
    'Hard-subtitle OCR only runs at detail=high unless `ocr:true` forces it on (or off). `hotwords`',
    'biases transcription; `transcriptFile` skips the subtitle track and ASR entirely.',
    '`textOnly:true` returns the index with no frames (no decode, no image tokens); `cellRange:[a,b]`',
    're-renders the index for cells that already exist - together they page a long index for free.',
    'The index never prints the same sentence twice: a line shared by many cells is listed once and',
    'referenced as "-> L1". `dryRun:true` plans only. `sourceHash` is internal (scan cache key).',
  ].join('\n'),

  links: [
    '## links',
    '`quality` picks the download height (low/medium/high = 360/720/1080p) and `scanHeight` overrides it',
    'exactly. `cookies` is a cookies.txt path (or DSH_VIDEO_COOKIES); `allowAnonymous` lets a link',
    'through without them (default false).',
  ].join('\n'),

  order: [
    '## order of use',
    'video_probe (duration/tracks, free) -> video_storyboard in windows -> video_zoom on one cell ->',
    'video_locate for "where was that said". video_locate reuses the transcript video_storyboard already',
    'produced; without it, ASR runs for the window (slow if long). video_subtitles is the fallback when',
    'the subtitles are BURNED IN and ASR cannot read them.',
    '',
    'On bilibili, two cheap side channels exist before any of that: video_index (a whole-video map for',
    'two images - use it first when the content is IN the picture: rankings, slides, tutorials) and',
    'video_danmaku (what the audience typed). Both are maps/opinions, not the video: read the numbers',
    'and the words with video_zoom / video_locate.',
  ].join('\n'),

  subtitles: [
    '## video_subtitles',
    'For hard-coded subtitles with no track and no usable transcript (PV / lyrics / bilingual titles).',
    '`maxStrips` (default 12), `stepSec` (default 3), `band` = [y0,y1] as frame fractions',
    '(default 0.82-0.98). Each strip is one moment, top to bottom; a blank strip means "no subtitle',
    'here", which is also information. Strips are cut SEQUENTIALLY - parallel cropping on a',
    'memory-tight machine dies with 0xC000012D.',
  ].join('\n'),

  index: [
    '## video_index (bilibili only, no decoding)',
    'The site already tiles 100 frames per sprite sheet and tells us the second of each cell, so an',
    '18-minute video is covered by 2 images + a table. Nothing is downloaded or decoded here.',
    '',
    'Returns: the sprite sheets as images, plus "k-th number = cell k" (row-major, from 0). **Do not',
    'deduplicate the leading zeros** - the first two cells are both "second 0" but different pictures,',
    'and dedup shifts the whole map by one.',
    '',
    'Geometry varies by upload: 480x270 per cell on new ones, 160x90 on old ones (13.7s apart, too',
    'sparse to be useful). The report states the real cell size and the worst gap; if it warns, that',
    'upload is better read with video_storyboard.',
    '',
    '`page` picks one part (default 1), `allParts: true` does every part. `maxGapSec` (default 10) only',
    'controls the warning. The endpoint can start returning an empty index - then it says so and tells',
    'you to fall back to video_storyboard, it never returns half a map.',
  ].join('\n'),

  danmaku: [
    '## video_danmaku (bilibili only, no decoding)',
    'Thousands of comments merged into one table: counts, time spans, identical lines collapsed',
    '(NFKC-normalised, so full-width and ASCII ? are the same line), link-farm spam dropped.',
    '',
    'It reports how CONCENTRATED the comments are first, because that changes what the content is:',
    'top-10 groups covering >50% means a cheer/fandom video where the repeated line IS the content;',
    'a low percentage means a review/talk video where the repeats are noise and the long one-off',
    'sentences carry the information. The body order follows that verdict.',
    '',
    '`topShort` (default 20), `minChars` (default 10), `maxLong` (default 60 - a fandom video can have',
    '1000+ long lines, they are sampled evenly across time), `filterAds` (default true).',
    '',
    '**It is the audience, not the video.** Never present it as a transcript or summary. And the',
    'endpoint only returns part of the pool (120k comments can come back as 9.6k): when the report',
    'warns about sampling, do not draw "most viewers think X" conclusions from it.',
  ].join('\n'),
};

export const VIDEO_HELP_TOPICS = Object.freeze(Object.keys(SECTIONS));

/**
 * @param {string} [topic]  name of one section; omit for the whole manual
 * @returns {string}
 */
export function videoHelp(topic) {
  const key = String(topic ?? '').trim().toLowerCase();
  const section = SECTIONS[key];
  return section ? `${TITLE}\n\n${section}` : [TITLE, '', ...Object.values(SECTIONS)].join('\n\n');
}
