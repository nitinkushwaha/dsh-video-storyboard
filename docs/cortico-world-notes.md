# Notes on integrating with Coopanion (Cortico World)

A complete adapter layer was written for this on 2026-10-28 and **deleted** after local verification passed. What remains here is the contract and the conclusions —
if it ever needs to be redone, half an hour with these notes is enough to write it back, without re-reading anyone else's source.

## Why it was deleted

1. **Someone already did it**: [`cortico-world-video-storyboard`](https://www.npmjs.com/package/cortico-world-video-storyboard)
   (by huahuahuaze, with an approach derived from this project), and it does more: automatic ffmpeg / yt-dlp download on Windows,
   a settings page, multi-image chunking for long films, and optional local speech recognition.
2. **It sits outside every automated check**: `scripts/check-syntax.mjs`'s `DIRS = ['src','bin','scripts']` doesn't include it,
   `node --test` only scans `test/`, and it **has no tests**.
3. **It isn't published** (not in `files`), so nobody uses it; the moment a main-package API changes it silently breaks, and no one would notice.

Conclusion: keeping it means dead code plus a hidden cost. Keeping the knowledge is enough; the code isn't.

## The Cortico World contract (api: 6)

In `package.json`:

```json
"cortico": {
  "kind": "world",
  "api": 6,
  "displayName": "Video Storyboard",
  "describe": "describe.json",
  "webUiClient": "dist/webui.js"
}
```

- `webUiClient` is optional (only needed if you have a console page)
- **`keywords` must contain `cortico-world`** — Coopanion's Extensions page scans npm by exactly this keyword
- Install path: find it on the Extensions page → install → **restart the process** → enable it in World Overview

The entry point's default export:

```js
export default { id, label, defaults, describe: { tools, events }, preflight, create }
```

- `create(ctx)` receives `cfg / dataDir / botDir / packageDir / secret / storeSecret`
- **`create()` is run by the assembly layer against every available definition, so it must be pure**: no directory creation, no requests, no secret reads
- The instance implements `tools()`, returning `[{ name, description, parameters, tags, handler }]`
- A handler returns `{ text, blobs?, failed? }`:
  ```js
  { text: 'text readable by humans and models alike',
    blobs: [{ bytes: Buffer, mime: 'image/png', name: 'x.png', fallbackText: '[image x.png]' }] }
  ```
  `blobs` is the channel for "images entering model context" — the reference implementation's comment says verbatim: "blobs are handed to Core for context and logging".
- `describe.json` shape: `{ tools: [...], events: [], prompts: [{ key, title, role: 'envPrompt', content }] }`,
  where `tools[].parameters` uses **standard JSON Schema**.

## Locally verified (without going through Coopanion)

Directly `import`ing the definition and calling the handler:

```
id: video-storyboard | preflight: ok | tools(): ['video_storyboard[read]']
empty args → failed (never silently produces a black image)
real 90-second video → 1.8 s
blobs → mime=image/png, 701496 bytes, Buffer=true, PNG magic check passed
```

In other words the business layer works end to end: argument cleaning → calling `runStoryboard` → assembling the manifest → putting a real PNG into `blobs`.

## What was NOT verified (the reason for not publishing and not keeping it)

1. Whether the **handler signature** is really `(args)` or includes `(args, ctx)`
2. The **field requirements of `blobs`**: does `bytes` need to be a Uint8Array, the exact `mime` spelling
3. Whether **`prompts[].key` naming** matches against `worlds.<id>.envPrompt` (our id contains hyphens)
4. The **version differences of `api: 6`** (older Coopanion builds may not recognize it)

If items 1 or 2 are guessed wrong, the symptom is **the tool runs but no image appears**.

## How it depends on the main package (key point: no code copying)

`dsh-video-storyboard`'s `exports` already exposes subpaths, so the adapter can directly do:

```js
import { runStoryboard, formatManifest, DETAIL_CHARS } from 'dsh-video-storyboard/pipeline';
import { DEFAULT_FFMPEG } from 'dsh-video-storyboard/probe';
```

The main package needs **zero changes**, and there's no "fork on copy" problem — whatever the main package fixes, this side picks up.
That is the only reason to build one's own "shell"; if you just want it working fast, install the existing package.

## Reference implementation

[`Lostdegree/cortico-world-image`](https://github.com/Lostdegree/cortico-world-image)
(npm package `cortico-world-image`) — every contract detail above was read out of its source; it is currently the most complete example.

## If publishing someday

1. Pick an unused package name (`cortico-world-*` prefix) and add `cortico-world` to `keywords`
2. Have at least one person **actually run it end-to-end inside Coopanion** before publishing
3. Put the adapter layer under some automated check first, or it will once again become code that's "in the repo but owned by no one"