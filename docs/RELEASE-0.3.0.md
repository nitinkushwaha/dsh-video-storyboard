# 0.3.0 · Paste a link directly

> Release date: 2026-10-28 | Tests: 273 all green | New dependencies: none (yt-dlp is installed by the user, not bundled)

---

## 1. What changed

Previously only local files could be fed in. Now you can hand over a Bilibili (or any yt-dlp-supported site) link directly:

```js
video_storyboard({ input: "https://example.com/video/BV1fq4y1u7nC" })
```

Three new capabilities:

| Capability | What it solves |
|---|---|
| **Two-tier fetching** | the scan runs off a low-res copy of the whole file, while close-ups go back to the original stream for hi-res — no wasted disk or time |
| **`transcriptFile`** | when the site already has subtitles, the entire ASR layer is skipped |
| **Source capability probe** | you know before downloading "how high this source can go"; degradation is no longer silent |

---

## 2. How to set it up (three steps)

### 1. Install yt-dlp

```powershell
pip install --user -U yt-dlp     # Windows
# brew install yt-dlp            # macOS
# pipx install yt-dlp            # Linux
```

The script usually lands in `%APPDATA%\Python\Python3xx\Scripts`, and **it's fine if it isn't on PATH** — the plugin will look there automatically,
or you can point at it with `DSH_YTDLP_PATH`.

### 2. Export cookies.txt (optional, but recommended)

```powershell
pip install --user yt-dlp
```

1. Install the **Cookie-Editor** extension in your browser
2. Log into the site → click the extension → Export → choose **Netscape**
3. Save it as `bili-cookies.txt`, outside the repo (e.g. `~/.secrets/`)

> **Why not read the browser directly**: Chromium 127+ encrypts `SESSDATA` with App-Bound Encryption (`v20`);
> the key is bound to the browser process identity and no external program can decrypt it. `yt-dlp --cookies-from-browser` fails with
> `Failed to decrypt with DPAPI`. This isn't a configuration problem — the mechanism changed.

### 3. Write the config file

**The desktop build must use a file, not `setx`** — DSH Desktop doesn't read user environment variables (the ASR side already hit the same pitfall).

```json
// ~/.dsh/video.json
{
  "cookies": "D:/path/to/bili-cookies.txt",
  "scanHeight": 360,
  "zoomHeight": 1080
}
```

Precedence: **tool arguments > environment variables > config file**.

**It runs even with no cookies configured at all**: the plugin probes anonymously first and carries on as usual if that's good enough.

---

## 3. How it works

### Why "download low-res + fetch hi-res frames" instead of "download everything, then analyze"

Because the optimal solutions for those two jobs are opposites.

**Scanning wants structure, not pixels.** Its first step shrinks every frame to 64×36 before computing HSV — of the
2.07 million pixels in 1920×1080, only 2304 are actually used. A 360P copy (~7 MB for 5 minutes) and the
1080P one (108 MB) give nearly identical scan results; measured, pure scan is 1.36 s vs 3.43 s.

**But frame fetching must be able to jump anywhere.** `pick:"sharp"` wants 3 candidate frames per cell, so
9 cells means 27 random seeks. Local file: 9.6 s. Over HTTP: 51.8 s. That 7 MB is the entry fee for
"jump around freely afterwards" — so the low-res copy must live on disk.

**Hi-res only happens in zoom.** 2–6 frames at a time, pulled straight from the original stream with `-ss`,
**never written to disk**. On a 90-second clip, a 6-cell zoom measured 5.3 s with 0 fallbacks.

```
URL
 ├─ 360P whole file on disk (7 MB) → probe / scan / ASR / frame fetching   ← existing pipeline, zero changes
 └─ 1080P direct link (in memory only, expires after 2 hours) → zoom fetches frames from it and discards them
```

### One resolve returns every piece of information needed

`yt-dlp -J` is as fast as `-g` (2.4 s) but returns the **complete format table** instead of a single URL. So:

- you know `availableHeights` / `maxAvailable` before downloading, so "is this source hi-res enough" can be judged up front;
- the direct link zoom will need is picked out along the way and kept in process memory, so `video_zoom` doesn't have to resolve a second time;
- the target tier is `min(zoomHeight, maxAvailable)`, so it never requests a quality the source simply doesn't have.

### Degradation comes in three classes, not one `degraded`

| Flag | Meaning | What to do |
|---|---|---|
| `source-max-720p` | the source itself tops out at 720P | nothing to do |
| `auth-limit` | a higher tier exists, but the current identity can't get it | check cookies |
| `fetch-degraded-360p` | the request succeeded but the actual height doesn't match | retry; if it persists, that's a bug |

### Two manifest defects fixed along the way

In real use the model took "the cell's start" as "the moment of the frame", shifting whole-segment judgments 30 s early. Both were our fault:

- `alignCells` joined all lines in a cell with spaces, **losing each line's own timestamp**. Now `[10:09.4]` is inserted
  only at genuine break points (adjacent sentences ≥ 1 s apart), not after every sentence — stamping every line
  would eat a quarter of the 120-char budget. The cell also carries `lines` (each line's own from/to).
- Each cell wrote only `= start-end time`, **never saying which moment the frame came from**. `t_frame` was in
  the data all along, just not rendered. It now outputs `frame@01:13.59`, **only for `pick:"sharp"`**
  (mid's frame position can be derived; which of sharp's 3 candidates was picked cannot).

---

## 4. Measured (90-second clip, logged in)

| Step | Time |
|---|---|
| `yt-dlp -J` resolve | 2.4 s |
| download 360P, 4.5 MB | 4.5 s |
| scan + 9 cells | 9.1 s |
| full pipeline (incl. ASR) | 16.9 s |
| full pipeline + `transcriptFile` | **5.1 s** |
| 6-cell zoom @ 1080P | 5.3 s, 0 fallbacks |

After caching (second view of the same clip): **4.4 s**.

A 299-second clip: 10.8 s cold cache, 4.85 s warm — almost the same as the 90-second clip,
because 27 ffmpeg process launches are a constant.

---

## 5. Known limitations

1. **Anonymous quality varies per video and cannot be predicted.** Tested the same day: `BV1BK411Q7ys`
   anonymously gets 1080P, while `BV1fq4y1u7nC` anonymously only reaches 480P. So no tier is assumed — it's just reported honestly.
2. **Direct links expire after about 2 hours.** If expired before zoom, it re-resolves once; if that still fails,
   it falls back to low-res and marks `frameFallbacks`.
3. **Remote zoom fetches only 1 candidate frame** (3 locally). A single HTTP seek is 1.92 s; 3 candidates is too heavy.
   Transitions may show ghosting — to be addressed in the next version (batched fetching).
4. **No title-card / chapter detection yet.** In testing, an 8-minute animation had 10 black segments, 9 of them
   0.3–1.7 s transitions. Building a detector with no positive samples would only create noise — revisit when material exists.
5. **`--batch` in URL mode loses source metadata** (batch works off local paths to reuse scan results).

---

## 6. Upgrade notes

- **No need to re-export cookies**, the format didn't change.
- **The first run creates a new media cache directory**: `tmpdir/dsh-video-storyboard/media`, capped at 300 MB,
  oldest-first by mtime once full. Use `DSH_VIDEO_MEDIA_DIR` to move it.
- **Old caches remain valid**: the scan/ASR cache keys didn't change, so local files run before still hit.
  The media cache simply doesn't exist for the old version (there was no URL mode).
- **`allowAnonymous` semantics changed**: it used to mean "allow anonymous access"; now it means
  "I know it's anonymous, stop reminding me". Anonymous was always allowed — the early hard block
  was overturned by real-world use.

---

## 7. Tests

273 tests all green (0.2.2 had 216). Of the 57 new ones, 29 are in `test/fetch.test.mjs`,
covering the whole fetch pipeline with a **fake yt-dlp script** — CI needs no network, no yt-dlp install, and no real cookies.