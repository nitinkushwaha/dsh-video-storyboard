# dsh-video-storyboard

> Let AI actually "watch" a video: **one storyboard sheet + one time-coded text index** the model can use to answer "what happens at minute 3?" or "which cell does that line belong to?"
>
> 中文文档：[README.zh.md](README.zh.md)
>
> Listed in [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin).
>
> **0.6.0 overhaul (2026-11-01)**: everything downstream of cut detection was rewritten — **one frame = one shot**, and the cell size now equals the
> **cut-point density** at that position (eight tiers, 1/1 … 1/8), packed row-by-row with a DP, and finally **the canvas is cropped to its content**.
> `cells` / `sheets` / `need` / `maxPerSheet` / `adaptive` / `tileFirst` are gone,
> replaced by `maxFrames` / `strategy` / `maxSheets` / `tierMap`. See the [CHANGELOG](CHANGELOG.md) for migration notes and the full diff.

> **License change (v0.5.0)**: this project switched from MIT to **Apache-2.0**. The goal is better copyright protection
> (attribution must be preserved) while still allowing free use, modification and commercial use. Versions previously released under MIT remain MIT,
> and existing derivatives are unaffected. Thanks to all users and contributors.
>
> **Boundaries**: this project does not host or distribute any video content; the cache is local-only and auto-evicts. It provides no paid-content access,
> DRM circumvention, region-lock bypassing, or bulk-scraping capability. **Whether you may download a given link depends on your own authorization** —
> verify it yourself and respect the target site's terms and local law. Full statement in [NOTICE](NOTICE).

---

## What problem it solves

> **Installed but not running? Run `node bin/doctor.mjs` first** — it checks ffmpeg / yt-dlp / ASR / cache directories
> and prints one "what's missing, how to fix it" line per item. Over half of user reports are not bugs — they're a missing ASR config or an ffmpeg install that happened without restarting DSH.
> Beginner steps: [docs/getting-started-5min.zh.md](docs/getting-started-5min.zh.md) (Chinese) · Error look-up table: [docs/FAQ.zh.md](docs/FAQ.zh.md) (Chinese)
>
> **No transcript configured = it can only describe what it sees.** It can say "a girl is running in the frame", but not what she said.
> Local ASR is free, offline, and takes about ten minutes to set up once — this is the single highest-value configuration step of this plugin.
> Don't wait until "what did she say?" goes unanswered. See [FAQ Q1](docs/FAQ.zh.md).

Multimodal models have two clumsy ways to watch video:

- **Extract frames one by one** — a 10-minute clip at 1 fps is 600 images; token cost explodes.
- **Feed only subtitles** — everything visual (composition, motion, scene changes) is lost.

This plugin takes a third path: **compress the visuals into one grid image** (by default ≈222 tokens per sheet, regardless of how many frames it holds), next to a **time-aligned text index** (per-cell start/end times + the dialogue in that cell + how many cuts it contains).

What the model gets is "what happened in these 90 seconds, roughly at which second"; when it needs detail it calls `video_zoom` to magnify a segment.

**From 0.6, one cell = one shot, and cell sizes differ**: a 20-second long take fills the whole sheet, a 0.3-second flash frame is only 1/8 of the side length.
So one image simultaneously says "here is a long take" and "24 shots rapid-fire here" — you can read the pacing from cell sizes alone, without reading any text.

## The seven tools

| Tool | What it does | When to use |
|---|---|---|
| `video_probe` | Read-only container header: duration, resolution, fps, audio/subtitle tracks, previously analyzed or not | **Call it first for any new video** — costs no image tokens |
| `video_storyboard` | Produce the grid sheet(s) + text index | The main feature |
| `video_zoom` | Look at one segment only: **one image, n frames, uniform `ceil(√n)` grid** (9 frames → full 3×3) | After reading the index, magnify a segment that matters |
| `video_locate` | **Text-only**: one sentence → timecode | You know what was said, not when |
| `video_subtitles` | Crop the **hard-burned subtitles** in the frame into one tall strip + per-line seconds | **No subtitle track and ASR can't help** (PVs / songs / stylized bilingual text) — when you can only look |
| `video_index` | **Bilibili-only**: use the site's pre-built sprite sheet as a whole-video index (2 images cover 18 minutes), with a "cell k = second s" table | Content lives in the frames (rankings / tutorials / slide decks): spend two images to locate, then `video_zoom` the key pages |
| `video_danmaku` | **Bilibili-only**: merge thousands of danmaku comments into one table (counts + time ranges + type classification + ad filtering) | When you want to know what the audience is saying, not what the video says |
| `video_help` | Print a manual: how tokens are computed, what each of the strategies does, tiers/`tierMap`, `cutFloor`, index budget | When parameter meaning or pricing is unclear; when the user says "6 cells / 12 cells" |

> `video_index` / `video_danmaku` are the **only two that never decode video**: they use Bilibili's public API. The trade-off is
> Bilibili-only coverage, and **they locate but can't be read closely** (each cell is 480×270, and 160×90 in the older layout).
> A ranking spotted in an index image only becomes readable at full size via `video_zoom`.

> Why `video_help` exists: tool descriptions and every parameter description are **resent with every request**
> — the longer they are, the more the model pays each turn. So the contract keeps only "when to call it and what the defaults are",
> while the "why / how many tokens / measured numbers" moved into `video_help`, fetched on demand (zero image tokens).

> The `quality` option (`low`/`medium`/`high`) of `video_storyboard` only affects download resolution **when pasting a link**;
> local files are always read at original quality. Default `medium` (720p); pass `high` if too soft, `low` if too slow.
> The price/clarity trade-off is covered in the [FAQ, "About money and clarity"](docs/FAQ.zh.md) (Chinese).

## Tiers: why cell sizes differ

Images are billed by **pixels** (42px per grid step: `rows×(cols+1)+2`, floor 544², cap 994 @1300×1300) — smaller cells mean more frames per sheet.
So "how large this frame appears" is itself an allocation of information, and it directly decides cost.

**Frame = one shot** (hard cuts split segments; integral sampling points fill the gaps), **tier = the cut-point density at that position**:

| Tier | Cell side | Actual pixels on an 800-wide canvas | Typical scene |
|---|---|---|---|
| 1 | 1/1 | 800×450 | a 20-second long take |
| 2 | 1/2 | 400×225 | an ordinary 3–5 s shot |
| 4 | 1/4 | 200×113 | ~1-second rapid cuts |
| 8 | 1/8 | 100×56 | a 0.3 s flash |

Tiers are computed (convolution window → per-frame cut probability → smoothing window → 7 thresholds + 5% hysteresis).

> **Window widths scale with fps** (`storyboard.timeNormalize`, on by default): the convolution window is a constant 100 frames,
> but cut moments are in seconds — at 60 fps those 100 frames span only 1.67 s (3.33 s at 30 fps),
> halving both the cut count and the density inside the window, so **the same footage gets scored 2 tiers lower (4 tiers at 30 fps; cell area differs by 4×)**.
> Therefore the window width, smoothing window and thresholds all scale by `fps / 30` — exactly 1 at 30 fps (bit-identical behavior).
> Measured on 24 / 30 / 60 / 120 fps footage: normalized average tiers are identical. To reproduce the old behavior, set `"timeNormalize": false`.

Frames carved out by **integral pseudo-cuts** get an extra **+3 tiers** (the picture is changing continuously there; one frame can't represent much).
Two knobs can override it — one preset, one exact mapping:

```js
video_storyboard({ input, strategy: 'saver' })                    // preset: drop every frame one tier
video_storyboard({ input, tierMap: { 5: 4, 6: 4, 7: 4, 8: 4 } })   // exact: tiers 5–8 all at 1/4
```

### The six strategies (first one is the default)

| `strategy` | Per-frame size | Measured on a 90 s PV | When to use |
|---|---|---|---|
| **`auto` (default)** | Sheet count set by duration (≈4 min per sheet), then the cheapest tier whose smallest cell is still readable | **1–3 sheets** | When you pass nothing, this is what runs |
| `full` | Bump one tier up (tier 1 stays) | 18 sheets / 3996 tokens | Reading on-screen text, recognizing faces |
| `standard` | Tier-1 frames squeezed to 1/2 | 5 sheets / 1110 | Seeing every shot clearly |
| `compact` | Drop one tier | 3 sheets / 666 | Everyday use: readable and cheap |
| `skim` | All tier 8, no pseudo-cuts, cuts merged at 0.35 s | 1 sheet / 222 | One PV, one image |
| `brief` | All tier 8, cut gaps **stretched adaptively** until the whole segment fits one sheet | 1 sheet / 222 | A 5-minute video in a single image |

**`auto` became the default in 0.6.1**, triggered by a real bill: a fresh session saw `full` first in the enum,
picked it — and one 90-second PV cost 3996 tokens, 6× `compact`. The model can't see "what one more sheet costs",
so tier selection moves back into the tool:

- **Sheet count derives from duration only** (`autoSheetCap`, default 240 s/sheet, tunable via `DSH_STORYBOARD_SECONDS_PER_IMAGE`):
  5 minutes → 1–2 sheets, 30 minutes → 8, 2.5 hours → 39. Same duration, predictable cost.
- **Pick the cheapest tier within budget**: for equal sheet counts compact fits more frames. Only when the smallest cell can no longer be read
  (< `shot`) does it back off to standard / full; if compression turns frames into color blobs it doubles the sheet count and retries (up to three rounds) — readability outranks budget.
- The result reports `size policy: auto chose …` plus "how many sheets the same frames would need at other tiers", so the next call has grounds to override.
- Don't want auto: `DSH_STORYBOARD_AUTO=0`, or `{"storyboard": {"auto": false}}` in `~/.dsh/video.json`,
  which falls back to `compact` (the 0.6.0 default).

When you don't know how many cuts a video has, ask once with `dryRun: true` (the scan is cached; the second run is nearly free):

```js
video_storyboard({ input, dryRun: true })
// → cuts="46 (avg 2.0s)" · frames=21 · compact 1 image / standard 1 / full 2 / skim ≤1
//   recommended: compact
video_storyboard({ input, strategy: 'compact' })   // then render for real
```

> Before 0.6.0 these were `quality` / `balanced` / `saver` / `frugal` / `thrifty` / `ultra` (with nicknames like
> "pauper" and "the luck tier"). Old names still resolve — they are remapped to the new ones, no error.

`tierMap` is the exact override and applies after `strategy`: unlisted tiers keep their values, mapping several tiers onto one merges their sizes,
filler frames (free-sized) don't participate in the mapping, and out-of-range keys/values are ignored. The index echoes `tierMap=1->1,2->1,…`.

## Why not a fixed grid

The old version (≤0.5.x) was "you ask for N cells, I cut a k×k grid". The problem isn't the implementation, it's the **premise**: that all shots matter equally.

In a 90-second PV the first 20 seconds may hold 6 long takes and the last 20 seconds 24 quarter-second flashes. A fixed 16-cell split means
**long takes waste 12 cells' worth of area while the flashes are crushed into 100×56 color blobs** — both ends lose.

Here is how the current sheet is laid out:

1. **Frame = shot**. Hard cuts split segments; one segment, one frame. A long take is one frame, a flash is one frame — the timeline stays continuous.
2. **Cell size = cut-point density at that position** (8 tiers, side 1/k). Fast regions get small cells, slow regions big ones —
   **both rhythms are visible in the same image**. You can see where rapid cutting starts just from cell sizes, without reading numbers.
3. **Row packing + crop to content**. A new sheet opens only when the current one can't fit more; after packing, bottom/right whitespace is cropped — sheets differ in height but never lose content.
4. **Filler**. When a sheet ends up with 2 frames (end-title + credits), those segments get extra sub-cuts to reach a fillable count.

Measured on the same 90-second PV:

| Version | Sheets | Tokens | Rapid-cut cells | Long-take cell |
|---|---|---|---|---|
| 0.5.x fixed 16-cell | 2 | 444 | 100×56 (blurry) | 200×113 (wasteful) |
| **0.6.0 tiered layout** | **3** (`compact`) | **666** | 114×54, **allocated by density** | **400×225** |

222 extra tokens buy 4× sharper long takes and no more crushed flash frames. That's the only thing this algorithm tries to do.

## Install

**Full from-zero steps (dependencies, self-checks, troubleshooting) in [docs/INSTALL.zh.md](docs/INSTALL.zh.md) (Chinese).**

The three-line version:

```bash
winget install Gyan.FFmpeg                    # required: ffmpeg + ffprobe
pip install --user -U yt-dlp                  # only needed when pasting Bilibili/YouTube links
dsh plugin --profile web add dsh-video-storyboard       # install the plugin, then restart DSH
```

`dsh plugin` only manages ordinary profiles like `web`; **the desktop (Electron) `desktop` profile is rejected** —
install from source instead: after `git clone`, run `node scripts/install-dev.mjs` (copies the directory; re-run after edits).

| Dependency | Required? | Without it |
|---|---|---|
| ffmpeg + ffprobe | **Required** | Fails at step one |
| yt-dlp | Optional | Local files work fine; pasted links don't |
| ASR service | Optional | Images render, but the index has no dialogue |

The plugin does **not bundle** ffmpeg or yt-dlp — it calls the copy you installed. When missing it prints install guidance instead of failing silently.

## Usage

### Paste a link

```
https://example.com/some-video
```

**Any yt-dlp-supported site** works (YouTube, Vimeo, self-hosted pages… full list in the yt-dlp docs).
The plugin downloads and caches it itself, then runs the same local-file pipeline. Portrait video, DASH, multi-part videos — all handled.

> ⚠️ **Whether you may download is on you**: confirm you hold download/usage rights for the target content and respect that site's terms
> and local law. This project provides no bypass for paywalls, memberships, DRM or region locks, and makes no judgment about your authorization.

### Local files

```bash
node bin/storyboard.mjs film.mp4 --out film.png                    # default: balanced; a 90 s PV → 5 sheets
node bin/storyboard.mjs film.mp4 --strategy thrifty --out cheap.png # all tier 8, one sheet = 222 tokens
node bin/storyboard.mjs film.mp4 --strategy ultra --out one.png     # adaptive spacing until it fits one sheet
node bin/storyboard.mjs film.mp4 --tier-map '{"5":4,"6":4,"7":4,"8":4}'   # rapid cuts all at 1/4
node bin/storyboard.mjs film.mp4 --max-sheets 4 --out film.png      # hard cap on sheet count
node bin/storyboard.mjs film.mp4 --batch 300 --out film.png         # long films scanned in 5-minute windows
node bin/asr-check.mjs film.mp4 --from 100 --seconds 12             # test ASR only
```

## Options

| Option | Default | Meaning |
|---|---|---|
| `input` | — | Local path or http(s) link |
| `from` / `to` | whole video | Only this segment |
| `maxFrames` | **0 (unlimited)** | Max frames to take (one segment = one shot). 0 = no cap: thousands of cuts → thousands of frames; a positive value shrinks by "merging the shortest segments" |
| `strategy` | `auto` | **`auto` (default): first set a sheet budget from duration (≈4 min per sheet), then pick among compact/standard/full the tier that keeps the smallest cell readable with the fewest sheets**, writing all three tiers' costs into the index. Explicit values: `full` bumps every frame one tier / `standard` squeezes only tier-1 frames to 1/2 / `compact` drops one tier / `skim` all tier 8 + no pseudo-cuts + cuts merged at 0.35 s / `brief` stretches cut gaps adaptively until **the whole segment fits one sheet** (legacy names quality/balanced/saver/frugal/thrifty/ultra still resolve) |
| `dryRun` | `false` | **Scan + layout only — no images, no frame extraction, no transcript**: reports cut count, frame count, and sheets needed per tier. Use it to pick a tier before spending the first image |
| `scanGap` | `0` | Minimum seconds between two cuts (0 = no merging). Raising it merges rapid-fire shots into one boundary |
| `integral` | `true` | Whether to add frames inside long takes by "integrated picture change". Off = hard cuts only |
| `integralSeconds` | `6` | How much accumulated change one sampled frame represents (1–30). The threshold compares against a **fixed reference intensity**, not "one frame every N seconds": fast motion → denser sampling, slow → sparser, a perfectly static shot gets none |
| `tierMap` | — | Tier mapping `{5:4,6:4}`: applies after `strategy`; unlisted tiers keep their values; several tiers → one = merged sizes |
| `maxSheets` | **0 (unlimited)** | Max sheets. 0 = whatever the packer decides; a positive value re-packs by merging segments beyond the cap (time coverage unchanged) |
| `budget` | 360000 | Pixels per sheet, default 360k = 800×450 (≈233 tokens). **Cap 1.69M = 1300×1300 (≈994 tokens)**: billed linearly by pixels — raising it buys clarity, it's never free; below ~296k nothing gets cheaper either (billing upscales to 544², 192 tokens) — so a smaller budget is **raised to the floor** and noted in the index |
| `pick` | `mid` | Frame pick: `mid` segment midpoint / `sharp` sharpest of 3 candidates (3× decode) / `thumb` most typical within the segment |
| `burn` | `index` | Burn cell numbers; `none` disables |
| `transcript` | `auto` | `auto` / `off` |
| `transcriptFile` | — | Feed an existing SRT/JSON directly, skipping ASR |
| `detail` | `med` | Dialogue budget per cell: `low` 60 / `med` 120 / `high` 400 chars |
| `cellRange` | — | Paginate the text index |

## What the output looks like

One image + one text block:

```
<storyboard path="film.mp4" duration="18.40" window="0.00-18.40" image="800x469"
            grid="30 frames on 1 image(s)" burn="index" cell>=93x47
            tokens="233" cuts="29 (avg 0.6s)">
plan: strategy=standard (Squeeze tier-1 frames to 1/2 size) · 30 frames on 1 image(s) ·
      tiers 1/2×5 1/4×1 1/6×2 1/7×2 1/8×20 · canvas=800x450 · fill=99.4% · maxFrames=96
cost: 1 image(s) ≈ ~233 vision tokens (233/img avg; 42px token grid, floor 544², cap 994)

cell 1 = 00:00.00-00:02.00  k=2 (1/2)
cell 7 = 00:12.00-00:12.27  cuts 1  k=6 (1/6)
    "this line of dialogue"
```

One line per shot; `k=` is that frame's tier (side 1/k). Long takes get big cells, rapid cuts small ones —
so one image shows both "here is a 20-second long take" and "24 quarter-second flashes here".

A few design rules:

- **The index only provides raw material, never conclusions.** It won't say "this is the climax" or "this is character A" — only times, cut counts and dialogue. Judgment is the model's job.
- **Every added line must name a misjudgment it prevents.** If it can't, it doesn't get added.
- **When numbers are untrustworthy, say so.** E.g. when a continuous camera move gets chopped into frame-by-frame pieces the index writes `cut count unreliable here`, rather than letting the model treat `cuts=N` as a rhythm signal.

## Algorithm notes

1. **Picture difference**: downscale to 64×36, compare HSV per frame, hue distance measured **circularly** and weighted down by saturation (hue is meaningless for grays), yielding a 0–255 change score.
2. **Cut points**: a score above threshold is a cut. The threshold isn't fixed — it's derived from this video's own score distribution and duration.
3. **Flash re-scan**: every 2-second window is re-scanned using **single-frame** intervals. The coarse scan can't see cuts below 0.35 s — and that's exactly where the flashes live.
4. **Frame = shot**: hard cuts split segments; integral sampling points fill between them (once accumulated picture change crosses a threshold, log a pseudo-cut and reset — repeat). One segment, one frame; the timeline is always fully covered.
5. **Tier = cut density**: treat cuts as a 0/1 function, convolve with a 100-frame window to get "per-frame cut probability", then smooth;
   7 thresholds + 5% hysteresis split it into 8 tiers. Tier k's cell side is **1/k**.
   Frames carved by **integral pseudo-cuts** get an extra **+3 tiers** — the picture changes continuously there; one frame represents little.
6. **Layout = row packing**: the tier sequence feeds a DP that fills a square canvas exactly and optimally, row by row; a new sheet opens only when the current one can't fit more.
   Afterwards **the canvas is cropped to its content** (no gray strips at bottom/right) — sheets differ in height, content is never lost.
7. **Filler**: if a sheet's fill rate ends below 68% (end-title + credits), the longest segments in that sheet get extra sub-cuts and frames
   until the count is a **perfect square** (6 cells can only tile 2/3 of the canvas; 9 fill it),
   then it re-packs to a full fit. The timeline never breaks, **and no extra sheet is opened for this** (a sheet is 222 tokens — sheet count is the cost).

## Measured numbers

**How tiers affect cost** (same cut list; 90-second concept PV, 1080p24, 59 cuts / 13 integral points):

| `strategy` | Frames | Sheets | Vision tokens | Smallest cell |
|---|---|---|---|---|
| `full` | 73 | 18 | 3996 | — |
| `standard` | 73 | 5 | 1110 | 95×62 |
| **`compact`** | 74 | **3** | **666** | 114×54 |
| `skim` | 53 | 1 | **222** | 114×54 |
| `brief` | 56 | 1 | **222** | 100×56 |

**Long videos cost visibly more** (5 minutes / 299 s / 150 cuts):

| `strategy` | Frames | Sheets | Tokens |
|---|---|---|---|
| `standard` | 195 | 19 | 4218 |
| **`compact`** | 201 | **10** | **2220** |
| `skim` | 149 | 3 | 666 |
| `brief` | 51 (cut gaps adaptively stretched to 3.6 s) | 1 | **222** |

Other measurements:

| Item | Number |
|---|---|
| Tokens per sheet | ≈233 (800×450, 42px grid) — cell count doesn't matter; pixels do |
| End-to-end | ~8 s for 90 seconds; ~40 s for 5 minutes (decode + scan + extraction + packing) |
| Flash re-scan | zero extra decoding (reuses per-frame scores) |
| Cut recall | 59 cuts on the concept PV / 67 on the official PV / 150 on a 5-minute talking-head |

## Login-required videos (Bilibili 1080P+ / HTTP 567)

**Bottom line**: anonymous access covers 360p on ordinary videos; **you need cookies only for HD, memberships, or when you hit 567**.

### When they're needed

| Symptom | Cookies needed |
|---|---|
| `HTTP Error 567` | ✅ That's Bilibili risk control — usually "this video requires login" |
| `Sign in to confirm` / login required | ✅ |
| Want 1080P or higher | ✅ (many sites gate HD behind login) |
| Ordinary video, 360p, anonymous | ❌ Not needed |

### Three-step export (Chrome / Edge)

1. Install the **Cookie-Editor** extension (by cgagnier)
2. Log in on the target site → click the extension → **Export** → choose **Netscape** format → save as `cookies.txt`
3. Tell the plugin where it is:

```json
// ~/.dsh/video.json
{ "cookies": "D:/cookies/cookies.txt" }
```

or pass it per call:

```js
video_storyboard({ input: "https://example.com/some-video", cookies: "D:/cookies/cookies.txt" })
```

You can also set the `DSH_VIDEO_COOKIES` env var (the desktop build can't read `setx` variables — prefer the config file).

> **Why not `--cookies-from-browser`**: Chromium 127+ App-Bound Encryption means `SESSDATA` can only be decrypted by the browser process itself;
> other processes read `v20` ciphertext. So you must **export a file** — it's a mechanism, not a misconfiguration on your side.

### Don't want to configure cookies?

**Just download the video and feed a local path** — the plugin treats local files identically, and it's faster:

```js
video_storyboard({ input: "D:/video/xxx.mp4" })
```

### Privacy note

The `SESSDATA` inside `cookies.txt` **is your login credential**. Don't commit it to a repo, don't post it to groups or issues.
Logging out afterwards invalidates it.

> Full steps (format examples, verification order, troubleshooting) in **[docs/SETUP.zh.md §3](docs/SETUP.zh.md)** (Chinese).

## Subtitles & ASR (making it "listen")

> For the **complete working configuration** (directory layout, full asr.json / video.json, measured numbers, troubleshooting):
> **[docs/CONFIG.zh.md](docs/CONFIG.zh.md)** (Chinese).

The transcript is **optional**: without it you still get images — the index just carries no dialogue.

### Priority (first usable one wins)

1. **Embedded subtitle track** → read directly, no ASR
2. **`transcriptFile`** → feed an existing SRT/JSON, ASR never runs
3. **ASR service** → only when neither of the above exists

### Which model we use

| Backend | Model | Cold start | Size | Punctuation | Hotwords |
|---|---|---|---|---|---|
| **sherpa (default)** | `paraformer-zh-2024-03-09` (int8) + `ct-transformer` punctuation + `silero-vad` | **~5 s** | 500 MB | separate onnx model | ❌ no interface |
| **funasr (optional)** | `seaco_paraformer_large` + `fsmn-vad` + `ct-punc` | ~30 s | 2.1 GB | built-in | ✅ |
| Cloud | `FunAudioLLM/SenseVoiceSmall` / `whisper-1` … | 0 (online) | — | depends on service | depends on service |

**Why sherpa is the default**: the 2024 paraformer is more accurate than the old one (in our tests 「像差」 comes out right even without hotwords), and cold start dropped 30 s → 5 s,
memory 6.8 GB → under 1 GB. The cost: sherpa's runtime has **no hotword interface**, so homophone errors can only be fixed by post-processing with a `terms` table.

**When to switch back to funasr**: when your video is full of proper nouns and the hotword list is long (lots of names), hotwords outweigh the 30-second startup cost.

```json
// one line in ~/.dsh/asr.json switches the backend (restart the service to apply)
{ "model": "paraformer-zh-2024-03-09" }   // setting ASR_BACKEND=funasr in start-asr.cmd selects the other stack
```

### Setup A: local service (free, offline)

`~/.dsh/asr.json`:

```json
{
  "baseUrl": "http://127.0.0.1:8000/v1",
  "model": "paraformer-zh-2024-03-09",
  "language": "zh",
  "hotwords": "像差 焦段 光圈",
  "manage": {
    "start": ["D:/asr-local/.venv/Scripts/python.exe", "D:/asr-local/server-sherpa.py"],
    "idleMs": 5000,
    "waitMs": 60000
  }
}
```

> `start` may also be a bare `.py` path — the plugin auto-fills the interpreter from a sibling `.venv`.
> But the **array** form is clearest (`[exe, ...args]`). The string form (`.cmd`) works too, but on Windows it flashes a console window,
> and batch files are extremely sensitive to line endings — **a .cmd with LF endings gets executed command-by-fragment by cmd.exe**,
> throwing a screenful of `'wo' is not recognized as an internal or external command`. Learned the hard way.

- **Local addresses need no `key`** (`127.0.0.1` / `localhost` / `[::1]`). A self-run service usually doesn't check Authorization, so the plugin won't force a fake key on you.
- `manage` is lifecycle hosting: if the endpoint is unreachable when called, it starts the service; **once the last run finishes and `idleMs` passes with no new run**, it asks the service to exit (via its `POST /shutdown`).

**Set `idleMs` per backend — they differ by 100×**:

| Backend | Suggested `idleMs` | Why |
|---|---|---|
| sherpa | **5000** (5 s) | 5-second cold start; shut down freely, memory returns immediately |
| funasr | **600000** (10 min) | 30-second cold start; shutting too early re-pays it every time, too late holds 6.8 GB |

  `hotwords` only work on the funasr backend — sherpa's paraformer has no hotword interface; put homophones in `terms` instead.

The service side must honor two conventions:

```
GET  /health        → 200 is enough (if unreachable, /v1/models is tried)
POST /shutdown      → exit after responding (optional; the plugin falls back to killing the process)
POST /v1/audio/transcriptions   → OpenAI-compatible, returns verbose_json
```

### Setup B: cloud service (any OpenAI-compatible endpoint with a key)

```json
{
  "baseUrl": "https://api.siliconflow.cn/v1",
  "key": "sk-...",
  "model": "FunAudioLLM/SenseVoiceSmall",
  "language": "zh"
}
```

For OpenAI:

```json
{ "baseUrl": "https://api.openai.com/v1", "key": "sk-...", "model": "whisper-1" }
```

Cheaper options (adjust to your needs):

| Service | baseUrl | Example model |
|---|---|---|
| SiliconFlow | `https://api.siliconflow.cn/v1` | `FunAudioLLM/SenseVoiceSmall` |
| OpenAI | `https://api.openai.com/v1` | `whisper-1` |
| Alibaba Cloud Bailian | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `paraformer-v2` |
| Groq | `https://api.groq.com/openai/v1` | `whisper-large-v3-turbo` |

**A cloud config without a key skips ASR entirely** (no error; the index writes `transcript: none`).

### Setup C: use existing subtitles directly

```js
video_storyboard({ input: "film.mp4", transcriptFile: "film.srt" })
```

Supports SRT / VTT / JSON (`[{ "start": 1.2, "end": 3.4, "text": "..." }]`). This path has **zero ASR cost** and is the most accurate —
platform-provided subtitles beat any recognition.

### Environment variables (override the files)

```
DSH_ASR_BASE_URL   DSH_ASR_MODEL   DSH_ASR_LANG
DSH_ASR_KEY        DSH_ASR_KEY_ENV
```

> The desktop DSH process environment is decided by its launcher; variables set with `setx` are invisible to it — **prefer `asr.json`**.

### Hard-subtitle correction (auto-enabled at `detail: high`)

Subtitles burned into the picture are **known-correct text** that ASR can mishear. With `detail: high` the plugin will:

1. Extract 2–3 full-resolution frames and locate the subtitle band (≈3 s, done once)
2. For selected lines, crop just that strip and OCR it (≈0.26 s/line, **no detection**)
3. If the OCR text covers the ASR line (≥60% of characters matching in order), replace it; otherwise keep ASR

```
The index notes: on-screen subtitles used to correct 1 of 3 checked lines:
             4.4s "他也忘记。" → "也要忘记吗"
```

**Measured** (same PV): ASR heard 「所以。他也忘记。」 while the frame shows 「你连，也要忘记吗」 — OCR rescued the whole line.

**This is spot-checking, not full-dub proofreading.** By default only 16 lines are sampled; the index says
`spot-checked N lines, corrected M` — read it exactly that way, not as "the whole transcript has been verified".

**In URL mode** the pipeline runs on the downloaded 360p scan copy; `scale=1280` upscaling recovers no detail and burned-in subtitles are soft to begin with;
the index marks `[from the 360p scan copy]`. For accuracy, use a local HD file.

**Entirely local and free of tokens. But you install the engine yourself — the plugin doesn't bundle it.**

Same story as ffmpeg: the model is ~300 MB and drags a Python environment along; stuffing it into the npm package would make everyone download a blob.
The plugin only **calls** whatever you installed.

```bash
# 1) create a separate environment (don't reuse the ASR venv — the two models' dependencies will fight)
python -m venv D:/ocr-local/.venv

# 2) install the engine: model package + inference backend, both
D:/ocr-local/.venv/Scripts/python.exe -m pip install rapidocr onnxruntime
```

> **Don't follow old tutorials that install `rapidocr-onnxruntime`** — that package hard-pins `requires-python` to `<3.13`,
> and on Python 3.13 it fails outright with `No matching distribution`. The new package is named `rapidocr`; both the import name and
> return structure changed. The plugin accepts either (new one first).

```bash
# 3) tell the plugin which Python to use (the desktop host can't read setx env vars, so write the file)
#    ~/.dsh/video.json
{ "ocr": { "python": "D:/ocr-local/.venv/Scripts/python.exe" } }
```

It works without that line too: the plugin tries `DSH_OCR_PYTHON` → the Python from `asr.json` →
common install locations (macOS `/opt/homebrew/bin`, `/usr/local/bin`, pyenv / asdf / conda;
Windows `%LOCALAPPDATA%\Programs\Python\Python3xx`) → `python3` / `python` on PATH.

> DSH launched from Finder / the Dock doesn't inherit a login shell's PATH (on macOS only `/usr/bin:/bin:/usr/sbin:/sbin`) —
> a Homebrew `python3` therefore isn't on PATH, and relying on PATH alone concludes "Python not installed" incorrectly.

**How to confirm it's configured**: run once with `detail: high`; if the index shows `on-screen subs: spot-checked N lines`
you're set; `skipped (no-python-with-rapidocr)` means it wasn't found. `DSH_OCR_DEBUG=1` prints
which interpreters were tried, plus the raw OCR text and the decision rationale for each major line.

If not installed it **skips silently** — images are unaffected; there's just no subtitle correction.

**No restart needed after installing.** "Interpreter not found" results are cached only 60 seconds — install it and within a minute it's picked up automatically
(previously the cache lived for the process lifetime, forcing a full DSH restart, with an error that gave no hint of the cause).

When correction fails the index now states the **specific reason** instead of a blanket `detect-failed`:

| Index text | Meaning |
|---|---|
| `bridge-missing` | Bridge script not found (broken install; shouldn't happen on a normal one) |
| `bridge-timeout` | One OCR call exceeded 120 s |
| `bridge-crashed` | Python exited non-zero (stack in `DSH_OCR_DEBUG` stderr) |
| `bridge-error` | Python raised its own error, printed verbatim (usually missing `rapidocr` / `onnxruntime`) |
| `no-band` | Detection ran, but nothing subtitle-like was found in the frame |

### Hotwords (more effective than switching models)

**Pass hotwords per video; don't hardcode them globally.** The global list is a default — for the wrong subject it's a **negative bias**
(using photography vocabulary to transcribe a materials-science lecture only hurts).

```js
video_storyboard({ input: "materials.mp4", hotwords: "位错 滑移 柏氏矢量 晶界 层错 固溶体" })
```

If omitted, the `hotwords` from `asr.json` apply; if neither exists there's no bias (safest).

When recognition gets homophones wrong, **don't reach for a different model first** — a general-purpose model has no idea what your video is about.

```json
"hotwords": "像差 焦段 光圈 沧野 玄学"
```

Space-separated; passed to paraformer as a decoding bias. Measured (a lens-review video):

```
Before: 也就是所谓的相差。
After: 也就是所谓的像差。
```

One word added, everything else untouched. Proper nouns, names and domain terms all belong here.

> Requires server support: `seaco_paraformer` supports it natively; for a self-built service, accept the `hotword` form field
> (services that don't know it simply ignore it — no error).

### Term correction

Fixed misrecognitions can be replaced deterministically (outside the model):

```json
"terms": { "绘插": "彗差", "星尘边境": "Stardust Frontier" }
```

The replacement count is reported in the index (`termsFixed N`) — never silent.

## Compared with similar plugins (the honest version)

Three approaches exist in the ecosystem; we take exactly one of them:

| Plugin | Approach | Cost for one 90-second video | Where it's stronger |
|---|---|---|---|
| **dsh-video-see** | Frames handed back as **real images**, each timestamped | 20 frames ≈ **7,680** tokens | Every frame is ~1000px — small text and expressions are legible |
| **dsh-video-lens** | Keyframes → **external VLM** → returns evidence JSON | frames × 222 **+ VLM call cost** | Has `video_ask`, time-anchored Q&A; structured conclusions |
| **watch-skill** | Frames + transcript + OCR **indexed into a store**, queried on demand | Indexing is expensive, **follow-ups nearly free** | Answers carry receipts that something else can re-check |
| **This one** | One grid sheet + text index; the model looks itself | **~1,900** tokens | Longest time coverage per token (one image = 90 seconds) |

**Across the same 90-second video, the various "keyframe per shot" schemes land at 3,900–8,500 tokens**
(8 / 16 / 20 frames + subtitle summaries) — **we're at 1/2 to 1/4.5 of that**. Not 1/8 or 1/16 — such numbers compete against "one frame per second", which is dishonest.

### Where we openly lose

| Loses to | Why | Our remedy |
|---|---|---|
| dsh-video-see / lens | Per-frame sharpness (~1000px per frame vs our 331×184 cells) | `video_zoom` again — **but that's second-round cost** |
| watch-skill | Marginal cost of follow-ups (it indexes once, queries forever) | The index says plainly "the image is already in context" — follow-ups don't re-render |
| watch-skill | Verifiability (answers can be third-party-checked) | Every sheet ships a `.evidence.json` — timecodes you can replay against |
| lens | Structured evidence, time-anchored Q&A | `video_locate` for time anchoring; `evidence.json` for structure |

**For whom**: anyone who first wants to know "what is this video about".
**Not for**: reading text frame-by-frame, re-checking conclusions, or asking twenty questions about the same video — for those, use one of the three above.

## What we deliberately don't do

- **No burned-in timecodes** — they cost pixels and blur under compression; the text index already carries 0.01 s precision.
- **No speaker diarization** — measured: cam++ split a single-speaker clip into 6 people on 1.9-second lines.
- **No bundled ffmpeg / yt-dlp** — versions and security stay in the user's hands.
- **No "conclusions" written into the index** — that's the model's job.

## Known limitations

- Picture changes under ~1% (one extra line on a slide) are invisible at 64×36; no threshold cleverness recovers them.
- With dense continuous camera moves, `cuts=N` distorts (the index flags it).
- Frame-sharpness picking is unstable on very dark footage.
- Tier-8 cells are **100×56** — enough to tell "the shot changed", not to read subtitles or faces.
- **In mixed-tier sheets there is necessarily a gap above shorter cells in the same row** (row height = the tallest cell) — an inherent loss of the row-packing model,
  which is why fill rates land at 79–95%. Pushing higher requires `tierMap` to make tiers uniform, or `thrifty` / `ultra`.
- A long black lead-in occupies a whole cell (black is also a "shot"; with no cut points it can't be split).

## Evidence & audit

Every `saveStoryboards` also writes a `<name>.evidence.json`: per-cell start/end times, frame pick moments, cut counts, char counts, raw text.
The index is prose written for the model; this file exists so humans and scripts can re-check — to confirm "cell 5 really is 3:29", replay the video against the timecodes.

## Docs

| Doc | Contents |
|---|---|
| [docs/INSTALL.zh.md](docs/INSTALL.zh.md) (Chinese) | From-zero install: dependencies, self-checks, troubleshooting table |
| [docs/USAGE.zh.md](docs/USAGE.zh.md) (Chinese) | Full manual: three install paths, six workflows, every option |
| [docs/HISTORY.zh.md](docs/HISTORY.zh.md) (Chinese) | v0.1 to now, organized by "what reality corrected" |
| [docs/how-it-works.zh.md](docs/how-it-works.zh.md) (Chinese) | One MV dissected into 7 steps, with diagrams |
| [CHANGELOG.md](CHANGELOG.md) | Version-by-version changes |
| [CREDITS.md](CREDITS.md) | Third-party acknowledgments, community contributors, test-footage authors |
| [README.zh.md](README.zh.md) | 中文版本 |

## Sponsor

This plugin is free, and it isn't going to be paid software. If it saved you API costs or editing time,
you're welcome to buy me a milk tea — entirely voluntary, and it unlocks nothing.

<img src="docs/assets/wechat-reward.png" alt="WeChat reward QR" width="220">

> The **Sponsor** button in the repo's top-right points to the same place (`.github/FUNDING.yml`).

## License

**Apache-2.0**. See [LICENSE](LICENSE) and [NOTICE](NOTICE); third-party acknowledgments in [CREDITS.md](CREDITS.md).