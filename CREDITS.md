# CREDITS.md (zero-code-copy edition)

> The full list of academic citations and "whose shoulders we stand on" is in [docs/REFERENCES.md](docs/REFERENCES.md). This file only handles compliance statements.

This repository **contains no source code from any third party**. The projects below serve only as design references or are invoked at runtime; none of their code has been copied, modified, or redistributed into this repository in any form.

> If upstream code was accidentally pasted into your implementation, use the template in section 5 below to add a declaration; until then this file is the complete compliance record.

---

## 1. Design inspiration (interface shapes and strategies only, no code copied)

| Project | License | What we took from it |
|---|---|---|
| [dsh-video-see](https://github.com/HongtaoWang75/dsh-video-see) | MIT | The shape of tool registration and the host contract; the "check model modality before decoding" ordering; the **problem list** around rotation/portrait/end-of-file boundaries (implemented independently). It in turn argues "don't sacrifice clarity to save frames"; the README's comparison section directly quotes its own 20 frames ≈ 7,680 token figure |
| [dsh-video-lens](https://github.com/dundunhan/dsh-video-lens) | MIT | The "ASR failure must not block the main flow" degradation strategy; the **time-anchored Q&A** idea behind `video_ask` (we landed it as a pure-text `video_locate`, without calling an external VLM) |
| [watch-skill / DeepWatch](https://github.com/oxbshw/watch-skill) | MIT | The "**index once, follow-up questions for free**" product shape; the principle that "an answer must be re-checkable by something else" (we landed an early form of it as `.evidence.json`) |
| [PySceneDetect](https://github.com/Breakthrough/PySceneDetect) | BSD-3-Clause | ContentDetector's **weighted-scoring idea** (HSV per-channel deltas); `scan.js` is an independent implementation and did not consult its code |
| [TransNet V2](https://github.com/soCzech/TransNetV2) | MIT | The selection rationale for an optional backend; this repository distributes neither its code nor its weights |
| [cortico-world-image](https://github.com/Lostdegree/cortico-world-image) | MIT | The **World contract shape** for the desktop-pet edition (`cortico/`): `tools()`'s `{name,description,parameters,tags,handler}` and `handler`'s `{text, blobs?, failed?}` receipt. Only methods and fields were aligned; no implementation copied. Where the contract details came from is recorded in [docs/cortico-world-notes.md](docs/cortico-world-notes.md) |

> For all of the above we took **judgments, not code** (MIT would permit copying; this project chose not to). The README has an item-by-item comparison with them, including where we clearly lose.

Thanks to all of the authors above. These acknowledgments constitute no endorsement in any form and do not imply the original authors' approval of this project.

---

## 2. External runtime dependencies (**not distributed with this repository**)

| Component | License | Distribution |
|---|---|---|
| FFmpeg / ffprobe | LGPL-2.1-or-later (user picks the build; may be GPL) | Installed by the user; this repository invokes it via `PATH` as a separate process (argv, no shell) — **not bundled, not linked** |
| yt-dlp (optional adapter) | Unlicense | Installed by the user; this repository ships no download capability |
| faster-whisper / whisper.cpp (optional) | MIT | Installed by the user |

---

## 3. Model weights (**not distributed with this repository**)

| Model | License | Notes |
|---|---|---|
| SenseVoiceSmall | **FunASR Model Open Source License Agreement v1.1** (© 2023-2028 Alibaba Group) | Obtained by the user at runtime from ModelScope `iic/SenseVoiceSmall` or HuggingFace `FunAudioLLM/SenseVoiceSmall`. Per §2.2 of the agreement, users must **attribute the source and author and keep the model name** — see below for how this project does that. |

**How this project fulfills §2.2** (in both the README and the manifest):

- The README acknowledgment section:
  > Speech recognition powered by **SenseVoiceSmall**, developed by the **FunAudioLLM team at Alibaba**, used under the FunASR Model License v1.1. This project does not redistribute the model weights.
- The `manifest.audio.model` field keeps the original model name, unmodified and unabridged.

Side note: §4.2 of that agreement forbids unwarranted disparagement or malicious smearing of upstream, with violation terminating all grants automatically. So this project's comparison docs only describe **trade-offs and applicable scenarios**, never derogatory judgments.

---

## 4. Community reports and fixes (chronological)

| Contributor | What they brought | Where it landed |
|---|---|---|
| [@dugu951](https://github.com/dugu951) | Pointed out that "without an ASR backend configured, long videos still claim `transcript=\"asr\"`", and supplied a fix | PR #3, merged at `22546db`; after merging we added the single-window branch and the "didn't run" vs "ran with no results" distinction |
| [@ggfgfgf-on](https://github.com/ggfgfgf-on) | 10 diagnoses for [issue #1](https://github.com/SAOS-3624/dsh-video-storyboard/issues/1) (non-cyclic hue, low-saturation false cuts, <0.4 s crash, unimplemented `index+time`, VFR/SAR, etc.); from [PR #7](https://github.com/SAOS-3624/dsh-video-storyboard/pull/7), ffmpeg/ffprobe host-directory discovery, manifest provenance (`cell`/`tokens`/`ffmpeg`/optional `sha256`), and a fix for the chars-window accounting with `transcriptFile` + `from/to`; from [PR #8](https://github.com/SAOS-3624/dsh-video-storyboard/pull/8), DASH filename normalization and `suspectInjection` scanning; from [PR #60](https://github.com/SAOS-3624/dsh-video-storyboard/pull/60), the plugin settings page (native React form rendered on the plugin detail page, ASR / browser port / dependency self-checks, key write-only, official download links for missing dependencies; the same API later also powered the standalone HTML page and a companion-viewing plugin's settings page) | 4 items from issue #1 landed as rewrites (`819b8d2`, `04d318a`, `018b7ea`, `38df7a0`); PR #7 was **merged in full** (`0a0e96f`), code written by them; PR #8 **merged in full** (0.3.2), adding an audio-track-only rejection and title scanning; PR #60 **landed in full** (0.6.2): apart from a version-number drift in `package.json`, the other 9 files were byte-identical, but it was squashed into `8695540` with authorship recorded as the repo owner, so GitHub shows closed rather than merged |
| [@canyueY](https://github.com/canyueY) | Proposed the structural direction (splitting analyze/plan/render), an optional enrichment sidecar (speaker diarization, remote-shot detection), `video_zoom.mode`, sampled scanning (`scan-sampled`), and perceptual hashing (`fingerprints`) | `fast cuts` (peaks and shot counts) and `seen before` (`src/memory.js`) were adopted. [PR #6](https://github.com/SAOS-3624/dsh-video-storyboard/pull/6) was not merged wholesale — in practice the three-module split made the manifest +49% and the hot path 2.3× slower; the gain was prettier structure, with no help for "can the model actually read it". Its `extras/dsh-video-enrichment/` is a standalone Python sidecar that doesn't pollute the main package — separate PRs for it are welcome |
| [@xingyueDanYang](https://github.com/xingyueDanYang) | 5 integration suggestions in [issue #4](https://github.com/SAOS-3624/dsh-video-storyboard/issues/4) (transcript layer accepting existing JSON/SRT, ffmpeg host discovery, configurable threshold, explicit cost accounting, the cell-reference contract); later in the same thread, a **prompt-injection** warning (external text masquerading as commands, with a four-step handling procedure) and a complete reproduction of the **Bilibili URL direct-read failure** (`unexpected container: video.f100022.mp4`) | Item 1, `transcriptFile`, was implemented independently in 0.3.0; the "record the threshold that took effect" part of items 2 and 3 landed in 0.3.1 via PR #7; item 4's `cell=\"WxH\"` + `tokens=\"… (DSH estimate)\"` has landed; item 5's `ffmpeg` version and optional `sha256` have landed, with `cellId` deferred; the injection warning became `manifest.transcript.suspectInjection` (0.3.2), and the Bilibili failure was fixed by PR #8 with a real-link regression test |
| [@aizhimoran](https://github.com/aizhimoran) | [issue #41](https://github.com/SAOS-3624/dsh-video-storyboard/issues/41) pointed out `bin/asr-check.mjs` neither honored "localhost needs no key" nor triggered the `manage.start` auto-launch; [issue #42](https://github.com/SAOS-3624/dsh-video-storyboard/issues/42) pointed out the docs treated a `server-sherpa.py` that doesn't exist in the repo as if the reader already had it. [PR #62](https://github.com/SAOS-3624/dsh-video-storyboard/pull/62) added a runnable local ASR reference implementation; [PR #63](https://github.com/SAOS-3624/dsh-video-storyboard/pull/63) fixed `attachments.saveImage` dropping the receiver, which crashed every image output | #41 and #42 landed as rewrites (the liveness probe and auto-launch went into `asr-check`, and the docs now say "run `scripts/reference-server-sherpa.py`"); #63 shares a root cause with issue #78 and was covered by that later fix. Neither PR itself was merged — the reference implementation was judged at the time to not belong in the main package |
| [@MULINXF](https://github.com/MULINXF) | [PR #15](https://github.com/SAOS-3624/dsh-video-storyboard/pull/15) used Range-resume to survive CDN-truncated downloads, with CI contract tests and a bench | Not merged. The trade-off at the time was to first fix "the downloader picking the wrong track" (#18) and defer resume until a real reproduction; the idea is still recorded here |
| [@viwe-monai](https://github.com/viwe-monai) | [PR #40](https://github.com/SAOS-3624/dsh-video-storyboard/pull/40) pointed out `ocr_bridge.py`'s lookup path was missing one level of upward traversal | The same problem was located and fixed via [issue #39](https://github.com/SAOS-3624/dsh-video-storyboard/issues/39); the PR was not merged |

> This table records only "what was proposed and pushed forward", not whether code was adopted line-by-line — diagnoses, reproductions, and counterexamples count equally.

## 4.5 Authors of the test material

Cross-genre tuning used ten public videos, all published works by Bilibili creators. **Used for viewing only, never redistributed** — but the material is their labor,
so they get named:

| Use | Creator | Video |
|---|---|---|
| PPT screencast | 诺贝尔可爱讲 | [BV1y7411p7Ho](https://www.bilibili.com/video/BV1y7411p7Ho) |
| Security-cam compilation | 人类爆笑行为图鉴 | [BV1zAx36cEdU](https://www.bilibili.com/video/BV1zAx36cEdU) |
| 2D animation | 大锐吉吉吉 | [BV1W5no6QEe2](https://www.bilibili.com/video/BV1W5no6QEe2) |
| 3D animation | 搬运的贝塔 (Blender "Spring") | [BV1Yb411g7VV](https://www.bilibili.com/video/BV1Yb411g7VV) |
| Studio talking-head | 视听科技新视角 | [BV1R44y1G7eZ](https://www.bilibili.com/video/BV1R44y1G7eZ) |
| Handheld vlog | 风光喵 | [BV11L4y1a7QB](https://www.bilibili.com/video/BV11L4y1a7QB) |
| Portrait short video | ding-hiro | [BV1BjxM69EHh](https://www.bilibili.com/video/BV1BjxM69EHh) |
| Game screencast | 你搜搜导航Dios | [BV1SmqpBuEzG](https://www.bilibili.com/video/BV1SmqpBuEzG) |
| Animation mashup | 崩铁代肝原神代肝糖糖 | [BV1nV411a7jr](https://www.bilibili.com/video/BV1nV411a7jr) |
| 41-minute documentary | 不会飞章鱼 | [BV1yJ411m7GP](https://www.bilibili.com/video/BV1yJ411m7GP) |

> These names are not endorsements — only "whose work we validated ourselves against". If any author prefers not to be listed here, say the word and it goes.

## 4.6 Users

Most of this project's changes were not thought up — they were **used into existence**:

- The people who filed issues saying "this is wrong" — you are more useful than any benchmark.
- The people who tried their own footage and said "this part is still mush" — that usually means an entire class of content was uncovered.
- The people who installed the plugin in weird environments (no ffmpeg, audio-only streams, portrait video, hours-long files) and reported the errors — those edges we'd never have found ourselves.

**Special thanks to everyone willing to say "no".** Feedback that only says "nice" changes nothing.

## 5. If code ever really needs to be copied

Copying MIT / BSD code is perfectly legal, but it must **carry the original copyright notice and full license text with any distribution**. Procedure:

1. Keep the original copyright line in the header of every copied file;
2. Add a new section to this file, in the format below;
3. Paste that component's LICENSE text in full at the end of the section (MIT requires it "shall be included in all copies").

```md
## N. <Project name>

- Source: <repo URL>
- License: MIT License
- Copyright: Copyright (c) <year> <author>            ← must match the upstream LICENSE verbatim
- Usage: which files, what was copied, what was changed
- Full license text: <paste verbatim>
```

---

> This file is not legal advice; it just turns "the things that must be done" into a checklist.