# Changelog

## [0.8.5] - 2026-12-06

### Fixed — the `quality` parameter was never read (documented, but absent from code)

`tool-spec` and `help` always claimed "`quality` picks the download height (low/medium/high = 360/720/1080)",
but `fetchOptionsFor()` only read `scanHeight` — passing `quality:"high"` changed the download height not at all,
now mapped per kind into separate tables (board 360/720/1080, zoom 480/720/1080),
`scanHeight` still wins; zoom's `quality` governs both heights at once (it means "close-up height").

### Fixed — `video_subtitles`'s `times`: written but never received

The handler reads `args.times` and the validator checks it, but the schema never declared the argument — the host filters by schema,
so a model-supplied value never reaches the handler. The declaration is added, and `test/schema-audit`'s coverage widens from 5 tools to 8
(subtitles / index / danmaku were never in the audit — that is exactly the hole this slipped through).

### Fixed — a mistyped frame-tiering algorithm name in config silently degraded

`readSceneConfig()` generates a note when it recognizes names like "canny", but `boardOptions()` only forwarded the normalized
`mode`, dropping the note — the user changed config, nothing happened, and the manifest said nothing. The note now passes through to the manifest;
Also removes the `sceneMode === 'hsv'` check in `pipeline.js` (never true again once the default algorithm became lnn).

### Fixed — hardware decode treated as "success" when stderr is unavailable

`hwaccel.js` relied on "Failed / doesn't support" appearing in stderr to catch "exit 0 but actually fell back to software decoding".
If the host's `promisify(execFile)` drops stderr (a trap already noted in `probe.js`'s header comment), the regex test
`/re/.test(undefined)` is always false → an unusable hwaccel got cached and reused forever.
Now, with no stderr available, that tier is skipped outright (falling back to software decode — slower beats dead).

### Fixed — timers not cleared when ASR endpoint probing fails

`clearTimeout` sat on the line after `await fetch`, and when the endpoint is down fetch always rejects (the normal branch) —
every probe left a live timer behind, holding CLI exit for 1.5–3 s for nothing. Both spots move into `finally`.

### Changed — each fact lives in exactly one place

- The `SIGNIFICANT_PAD = 0.005` constant and the literal `0.005` written into the manifest are the same criterion; the constant is now used.
- The "cost of opening one more sheet" was written as `1.02` in three places (`pack` default, `pipeline` fallback, `tiers.BIN_COST`);
   now `DEFAULT_BIN_COST` derives from `tiers.BIN_COST.standard`, and the other two reference it.
- The decode arguments for the scan pass and the model pass are extracted into `scan.frameDecodeArgs()`: previously a comment in `shadow.js` saying
"must match scan.js verbatim" held the guarantee — change one, forget the other, and the divergence rate turns into noise.
- `autoStrategyEnabled()` no longer assembles its own `DSH_HOME` and reads a second copy of `video.json`; it goes through `user-config`.

### Removed

- The whole "speech/music discrimination" block of `audio.js` (`rhythmProfile` / `measureEnvelope` / modulation spectrum, 125 lines):
   zero callers across the repo, absent from `exports`, referenced only by its own tests — which are deleted along with it.
- The `plan.requested.cells` block in `format.js` (the pipeline's `requested` is a string, so `.cells` was always undefined).

### Docs

- The `pick` default is **mid** (the original said sharp; `frame@` only prints under sharp).
- The `maxStrips` default is **24** (the original said 12; three places in code all say 24).

## [0.8.4] - 2026-12-06

### Fixed — linked-video HD `zoom` cropped away by the scan box (PR #102, longlz112)

`contentBox` (the bar-trimmed pixel box) was measured on the **low-res scan copy** (`pipeline.js:249`),
then passed as-is as `crop` to HD direct-link grabs. `sheet.js`'s `coverFilter()` puts `crop=` before
`scale=` — so what actually executed on the 1080p stream was `crop=480:640:0:0 → scale`,
grabbing only the top-left block and enlarging it: portrait 2.25×, 9:16 2.00×, landscape 16:9 **3.00× (a whole cell of blank)**.

Now HD and local each use their own box (`remoteCrop` / `remoteFit` in `frames.js`):

- No significant bars on the scan copy (padX/padY ≤ 0.5%) → HD stays plain `cover`, **zero extra probing**;
- With real bars → re-probe dimensions and net frame on the HD stream (ffprobe 3s + cropdetect 4s, sampling points sharing one budget): a valid box whose content
   box valid and content aspect within ≤1% of the layout → crop with the HD-coordinate box; otherwise `contain` scales proportionally with pillarboxing — not one pixel lost.

A silent degradation fixed along the way: `zoom.js:44`'s `resolved.frameSource ?? await resolveDirectUrl(...)`
the two source fields have different names (`fetch.js` gives `uri`, `resolveDirectUrl` gives `url`) and the pipeline only reads `.uri` —
"re-resolution succeeded" direct links were dropped, HD zoom fell back to low-res, while the manifest still claimed reads 1080p.
New `frameSourceFromDirect()` normalizes this.

New cases ×15 (frame layer 4 / pipeline layer 6 / probe layer 2 / direct-link normalization 3); on the old code, 2 of them fail for certain.

### Fixed — `video_index` hard-failed on films where "index is one longer than the cells" (#101)

`BV1kS8H6VERt` is `10×10×1 = 100` cells yet the API returned 101 timestamps, and `checkShape()` ruled
`101 > 100` an outright failure, taking the whole `video_index` down with it.

The extra one is a **tail** entry (944 s with no matching picture), while the two leading `0`s are real cells — the reporter measured an average pixel delta of 71.29 between cell 0 and
cell 1, and matching against known timestamps confirms `cell k ↔ index[k]` (delta 1.56 for cell 90).
So only the tail is trimmed: `trimIndexToGrid()` trims back to the cell count when `index.length > cells` and the surplus is ≤3,
and the manifest states "how many extras were given, tail trimmed". A larger surplus is left alone (the API's semantics changed — not something to guess),
keeping the original error path. When filling, the manifest also no longer falsely claims "from cell 101 onward is empty".

### Fixed — SSRF criteria mis-ordered groups when expanding `::` (self-review)

`expandV6()` expanded the dotted tail (`::ffff:127.0.0.1`) before `::`, yielding `0:0:0:0:0:7f00:1:ffff`,
so the mapping criterion `g[5] === 0xffff` fails to recognize it → `isPrivateAddress('::ffff:127.0.0.1')` returned false.
This does not surface on the link path (WHATWG URL normalizes to `::ffff:7f00:1`), but AAAA answers from `dns.lookup()`
AAAA answers come back in exactly that dotted form — and the **resolution layer** is precisely where AAAA-to-loopback must be stopped. The dotted tail moves to the last two groups,
and adds criteria for embedded v4 inside NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`) (refusing only when the embedded segment is intranet, never touching
public v4). Two new test groups pin this down.

## [0.8.3] - 2026-12-03

### Fixed — `dsh.plugin.json`'s version number was forgotten (the 0.8.2 release shipped reading 0.8.1)

0.8.2 fixed SSRF and touched only `package.json`; the `version` in `dsh.plugin.json` still read 0.8.1 —
and **it is in `files`**, so inside the npm 0.8.2 package the plugin manifest calls itself 0.8.1. What users see after install is
an older version, which blocks people right at "I already have the new one".

`test/schema-audit` already pins this ("a stale dsh.plugin.json version makes people install what looks like an old plugin"), but the full local run
was run before the version bump, so it stayed green — which is why the pre-release test passed but a later `npm test`
re-run failed. From now on, version bumps must be changed **in both places**, then tests re-run.

## [0.8.2] - 2026-12-03

### Fixed — the SSRF guard could be bypassed, and subtitle fetching **never went through it at all** (AploSec report)

Two independent reports, one surface:

**① `assertFetchableUrl` matched regexes against the literal hostname only — three spellings sailed straight through**
(`url.js:41-47`; reported by Zachariah Mithani / AploSec):

| Form | Why it passed |
|---|---|
| `http://[::ffff:127.0.0.1]:PORT/` | normalizes to `[::ffff:7f00:1]`, which reads like an ordinary v6 |
| `http://[fe80::1]/` | only `fc/fd` (ULA) was blocked, not the `fe80::/10` link-local range |
| `http://localhost.:PORT/` | **the trailing dot is legal**, and `^localhost$` does not match it |

Now it judges in stages: normalize the hostname first (strip brackets and trailing dot, lowercase), then apply a
**v4 network table** (0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.168/16,
**v6 expanded criteria** (`::` / `::1` / `fe80::/10` / `fc00::/7` /
**IPv4-mapped and compatible addresses: extract the last four bytes and re-judge as v4**); single-label hostnames (`nas`,
`printer.local`) also count as intranet — the public internet has no such names.

**② `fetchRemoteSubtitles` handed URLs straight to yt-dlp without passing a single guard**

it is an exported function, so its callers are not necessarily `resolveInput`. Thus `http://127.0.0.1:PORT/` became a
**blind SSRF** — even though `assertFetchableUrl` would plainly have refused. Guards must sit at **every real spawn site**,
The fix: entry points call `await assertFetchableUrlResolved(url)` first,
when refused it returns the new `reason: 'refused'` (→ the manifest says `subtitle-failed`, no longer sliding into
"ASR not configured" — a misleading conclusion).

**③ Along the way: "the address a domain resolves to must be judged too"**

Literals cannot catch `http://evil.example/` (an A record pointing at 127.0.0.1). New
`assertFetchableUrlResolved()`: after resolution, every address is judged; `fetchMedia` / `probeUrl` /
`resolveDirectUrl` / `fetchRemoteSubtitles` — all four entry points now use it.

**Residual risk (stated here, not hidden)**: DNS rebinding (public at resolution time, intranet at connect time) and redirects yt-dlp
its own followed 30x redirects are invisible at this layer — sealing them fully means filtering at the connection layer (own resolver / intermediary proxy), whose
cost far outweighs the benefit; deferred for now.

New unit-test groups ×3 (the full known-bypass set / public v4+v6 untouched / resolves-to-intranet must be refused + resolution failure does not invent a fake error).

## [0.8.1] - 2026-11-25

### Fixed — site subtitles could belong to **a different video** and were silently adopted (#99)

The site's `ai-zh` track has a race: `x/player/wbi/v2` says there is one, but what comes back belongs to someone else. The reporter captured:
**229 lines ending at 421 s** of phone-review subtitles on a **137-second** film; another time, 20 lines / 51 s of wholly unrelated content.
and the manifest carried `transcript-model="site-cc:ai-zh"` — which looks completely normal, so the model narrated this film
from **someone else's lines**.

**Silent wrong data is far more dangerous than "no subtitles"**: the latter sends people off to configure ASR; the former makes them transcribe the wrong script.

Before adopting, verify by **duration** (`siteSubtitlesBelong()`, a pure function): if the last line's `to` ÷ this film's duration > 1.3, it
is not adopted — a 137-second film cannot carry 421-second subtitles. **No content/keyword matching**: titles and lines
can share no literal words at all — false rejections hurt more than misses.

- Verdict "not this film" → fall back to the embedded subtitle track → no embedded track goes to ASR → only then error;
- New `source: 'subtitle-mismatch'` (nothing was used) and `siteSubtitleRejected` (another source was used). Both outcomes must say plainly ("these lines are
not used, it was rejected, and **this does not mean the film has no dialogue**), pointing at
`video_subtitles` / local ASR;
- When the site copy is rejected and the embedded track used instead, `transcript-model` records `embedded`, not `site-cc` —
otherwise that would be another silent lie.

**Known boundary**: it can only catch the "longer than this film" kind. The reporter's second batch was 20 lines / 51 s, shorter than the film, so the
duration gate passes — that is the gate's limit; a test case writes it down so nobody later assumes this fence is complete.

New `test/site-subtitles.test.mjs` (6 items: 3.07x reject / normal sample pass / the 1.20x and 1.31x boundaries /
unknown duration is not judged / bad fields do not become NaN / the known boundary).

## [0.8.0] - 2026-11-24

### Added — `video_index`: Bilibili sprite-sheet index (#95)

**non-decoding** new tool. Bilibili has already cut whole films into 100-cell sprite sheets with per-cell seconds, so
an 18-minute (1095 s) film needs just 2 sheets + one "cell k = second s" table to build the index — nothing
downloaded, decoded or grid-assembled.

The division of labour is **indexing for indexing, frames for frames**: it only produces the index; to look closely at one page, hand the timestamp to `video_zoom`
(or `ffmpeg -ss` against the direct link). Hence it is not folded into `video_storyboard`'s `mode` but ships as a peer tool —
that path needs zero decoding; stuffing it in would mean two resource paths inside one function.

Measured (`BV1ris26hEa2`, 1095 s): **665 ms** for 2 sprite sheets of 480×270 plus 185 timestamps,
sampling typically every 6 s, worst case 7 s.

Three hard constraints, straight from measurement:

1. **The `index` length is not "sheets × cells"**. This one: 185 / 200 — the last sheet's tail is empty.
Equality checks would false-alarm daily, so the rule is `(sheets-1)×cells < len ≤ sheets×cells`.
2. **The seconds table is indexed by cell number and must not be deduplicated**: the first two cells both say 0 s but differ in picture; dedup would shift the whole table by one cell.
3. **Only `index=1` returns the seconds array**, and it intermittently comes back empty (1 in 8). Empty arrays retry twice;
still failing, it **reports the shape and suggests falling back to `video_storyboard`**:
`videoshot index unavailable: code=0 index is empty, expected 200 cells (10×10×2 sheets), got 0 (bvid=… cid=…)`.

`maxGapSec` (default 10) governs spacing warnings, with copy carrying **actual median/mean/worst gaps and the worst position** —
A 13.7 s-per-frame legacy draft (160×90 cells) will announce itself: "key pages may be missing wholesale; switch to the storyboard".
Multi-P defaults to part 1 only (`page` selects, `allParts: true` takes all) and **never silently gives just the first part**.

New `test/video-index.test.mjs` (9 items: the three shape states, median/worst gap and position, empty-array double retry then error with shape,
retry-to-success, multi-P default and out-of-range, text-table basis).

### Added — `video_danmaku`: danmaku curation (#98)

Another **non-decoding** tool: `comment.bilibili.com/<cid>.xml` yields all danmaku, merged into one table.
It is not "keep only lines seen ≥2 times" — that default held in testing for exactly one class of film:

| Film class | Lines | Groups | Top10 group coverage | Mean chars of ≥6-times groups |
|---|---|---|---|---|
| Knowledge/review | 733 | 579 | **16%** | 3.7 chars |
| Support PV | 1200 | 171 | **80%** | 9.9 chars |
| Fandom documentary | 9600 | 3561 | 16% | 61.2 chars |

For knowledge content the ≥2-times group is pure noise like "?" or "scared me"; for support PVs the high frequency IS the content.
So it first computes **Top10 group coverage**: >50% means **concentrated** (body gives the high-frequency table), otherwise **dispersed** (body gives long lines) —
Both forms order the body differently. Parameters: `topShort` (20) / `minChars` (10) / `maxLong` (60) / `filterAds` (true).

Three measured lessons are written into code comments:

- **Normalization must be `NFKC → strip whitespace → lowercase`**: without NFKC, `？`(17) and `?`(7) stay two groups, neither reaching the front rows;
- **The "seen 2–5 times" tier has no independent value on any of the three film classes** (8–18% of lines, 4.5–47 chars), so it is not listed, only counted;
- **Ad filtering cannot rest on a single-level criterion**: a bare match on "my page" would flag "the **homepage** BGM of Reverse: 1999" as an ad,
so strong features (phone numbers / green-bubble IDs / top-up reselling) are cut outright, while weak ones (DM me / my page / add me) count only when the same sentence carries a number-like shape.

Two more edges are hard-coded into the return: **the API does not give everything** (132,349 on site, only 9,600 retrieved = 7.3%);
the proportion <98% triggers the note "this is a sample; do not read it as 'how many people are saying X'"; long lines **must be capped** (one fandom documentary had 1,176 long lines;
list would be 52k characters); beyond that it samples evenly over time and states how many were sampled.

New `test/video-danmaku.test.mjs` (9 items: the p field and entities, NFKC merging full/half width, each type's body order,
middle-tier counting, ad filtering strong/weak tiers, sampling ratio, multi-P and out-of-range).

### Added — `sceneDetector: "shadow" | "liquid"`: run CfC's `cut` head alongside, or really take over
Bringing in a trained cut model: first measure how much it diverges from the existing HSV verdicts
(`shadow`), then once confirmed, let it take over boundaries (`liquid`). A three-way switch
(a top-level field in `~/.dsh/video.json`, not a tool argument):

| Value | Behavior |
|---|---|
| `hsv` | current behaviour, unchanged line by line (**default**, and the only shipped path) |
| `shadow` | both run, one extra JSONL line appended; **boundaries still come from hsv** |
| `liquid` | the model supplies boundaries, **with a fallback gate**: on crash / 0 cuts / fewer than 40% of hsv's count, it reverts to `hsv` |

```json
{ "sceneDetector": "liquid", "liquidModel": "D:/models/model-bbc-fold1.json" }
```

The CLI counterpart is `--scene shadow|liquid --model <path> [--shadow-stride N] [--shadow-log <path>]`.
Logs default to `cacheDir()/shadow-cuts.jsonl` (same directory as `seen.jsonl`; `pruneCache` only clears `*.json`).
The manifest writes `sceneDetector: { requested, applied, note }` for both tiers —
"I clearly enabled liquid" and "it has been running hsv all along" must reconcile.

**The way to leave the hsv path untouched is "decode once more", not hanging off `scanShots`.** One extra full decode buys three things:
downsampling happens only at this layer, and rollback is just flipping config back to `hsv`
(no code rollback needed). The regression test compares directly whether "shadow on/off yields byte-identical PNGs" for the same material.

`liquid` swaps only "how cuts are found": it does **not** touch "fitting the cuts into one sheet" (`capToOneSheet`, shared with hsv) or type labels,
nor run the ultra-quiet padding / spike fine-scan — those two are hsv's patches; running them would mutate the result right back.

the fallback's 40% is not a tuned threshold, it is an out-of-domain alarm: the model was only ever
verified, and on screen-recording / motion-graphics material it nearly never fires (measured: a 29-minute analysis video — hsv 213 cuts, model 4).
Without this gate, `liquid` would compress a whole film into a few frames — not "slightly worse", but unusable output.

Divergence basis: `divergenceRate = 1 - 2·agreed/(cutsHsv + cutsLiquid)`, agreement = time delta **≤ 2 frames**
(the same ruler as the eval's `TOL_FRAMES`), paired one-to-one greedily; when both sides have 0 cuts it bottoms out at **0** (not NaN).
3–8% is normal; >15% means the model does not apply to this material class — then check whether `onlyHsv` samples are pseudo cuts.

Meanwhile the **CfC forward moves into `src/storyboard/cfc.js`** (`bench/eval/train/cfc.mjs` becomes a re-export,
`decodeCuts` moved over from `bench/eval/probe/lr.mjs`) — `bench/` does not ship in the npm package, but production needs the same forward pass.
training and inference each keeping a copy is guaranteed drift, the kind an eval never surfaces.




node bin/shadow-report.mjs [--log <path>] [--json] [--montage <dir>]



one segment at a time says nothing ("this one differs by 12%" — good or bad depends on the material); judging "should we cut to liquid" requires

- One line each; rows with `ok:false`, zero cuts on both sides, truncated, downsampled or old-basis are **marked and excluded**;
- Weighted divergence `1 - 2Σagreed/Σ(hsv+liquid)` (weighted by cut count — segments with more cuts are more trustworthy, not an average of percentages);
- Distribution (<3% / 3–8% / 8–15% / >15%) and a one-line verdict (with fewer than 20 valid readings it only says "not enough yet").

`--montage <dir>` samples `onlyHsv` points for each divergent record and exports before/after-cut comparison images —
"is a >15% divergence just hsv's pseudo cuts" reads faster from one picture than from ten numbers.
Log lines gain `v` (basis version) and `path`; **old lines lack `v` and get marked "old basis"** —
the time basis changed once (window-relative vs absolute); unlabelled, both bases would get mixed into one calculation.

Measured (local, 6 materials): BBC window 6.7%, fisheye tutorial 11.1%, two SHOT shorts at 4.0% / 14.3%,
three in-house release videos at 0% (0/0, neither side fires — screen recordings have no hard cuts), and one motion-graphics analysis piece at 96.3%
(a motion-graphics analysis video where hsv's 213 cuts are full of "elements entering within the same shot" — the model barely fires on such material).

### Fixed — `--text` flagged "unrecognized argument" every time, and doctor reported the ASR of `manage.start` as unreachable (#96)

Neither affects picture output, but both steer people (and agents) into fixing the wrong thing:

- The defaults table of `bin/storyboard.mjs` gains `text: false`. The parser **accepts values for keys outside the table** but files them into `$unknown`
and prints an "unrecognized argument (ignored)" line — the value was right and the words wrong, so every `--text` command in README / SKILL.md carried a bogus warning. This change
only silences the warning, semantics unchanged (`--text` produces sheets + manifest, `--text-only` no sheets).
- `bin/doctor.mjs`: `manage.start`'s semantics are "start on use, close when idle" — during a health check
the endpoint being closed is the norm. Previously one failed probe printed ⚠️, effectively making users hand-start a process the tool should bring up itself. Now, when probing fails with
`manage.start` configured, it runs `ensureAsr()` once and probes again: up means ✅ (noting it will shut itself down), still down means ⚠️.

Two known edges (to tighten next version): `ensureAsr`'s wait cap takes the user's `waitMs` (default 120 s), so a mistyped start command makes doctor stall silently for two minutes — health checks should
cap a check at 30 s; `baseUrl` flows through the environment while `manage`
reads from the file — when the two sources disagree it starts the file's one and probes the env one.

### Fixed — changing "tier strategy" in the settings page did not save: the autosave dependency array missed strategy / tierMap (#97)
`~/.dsh/video.json`'s `mtime` still sat at install day.
Switching the settings page's "tier strategy"
or tuned the eight per-tier "Custom" dropdowns, left and came back to find it reset to "unset"; yet `browserPort`/`cookies` on the same page wrote to disk instantly.

`save()` and the backend were correct all along (`strategy`/`tierMap` are assembled fully in `lib/client.js`,
`src/settings/config.js::writeVideoSettings` round-trips correctly); what broke was the **trigger**:
The autosave `useEffect` dependency array was a hand-copied list of 10 items missing `form.strategy` and
`form.tierMap`, while the dropdown handlers only `setForm` without calling `save()` — dependencies unchanged,
effect never re-ran, `save()` was never called.

gaining both entries; since `tierMap` is an object, every render hands back a fresh reference that would trigger autosave endlessly if put straight into the deps array —
so it is compared via `JSON.stringify(form.tierMap)`.

The same commit adds a structural invariant to `test/settings.test.mjs`: **every form field `save()` reads
must appear in the dependency array" (`key`/`clearKey` submit via ref and are whitelisted). From now on,
adding a field and forgetting its dependency goes red immediately — this class of "field added, silently unsaved" trap should not be guarded by eyeballs.

### Added — a dedicated "Video storyboard" section in settings (alongside see-now's "watch what you watch")

before, there was only `plugins.bundle.config`, buried under "Plugins → bundle config" — users could not find it by name, and
community feedback literally read "did I even install this plugin". It now registers a `settings.section` following see-now's pattern
(the `settings.section` hookup like see-now's)
(id: `video-storyboard`, order: 44, right next to see-now's 43), rendering the same form
`SettingsTab`), with the data source unchanged: `webserver/index-inject` has already injected the tokenized URL as

`test/settings.test.mjs` flips from "**does not** register a settings tab" to "the bundle page + `settings.section`
both must exist" (`settings.plugins.tab` still may not be claimed — that is the "plugins" section's own tab, a different semantics).

## [0.7.6] - 2026-11-16

### Fixed — `video_locate` always reported no transcript: `pipeline.js` imported but never called (#94)

The in-process cache of `locate.js` (`rememberSegments` / `recallSegments`) was written fine, but
`pipeline.js` **carried only that one import line and never called it anywhere** — so calling `video_locate` right after a `video_storyboard` run
still returned `no transcript available for this file`.
0.7.2 / 0.7.4 / 0.7.5 all shipped in this state; the community had to re-apply a manual patch after every install.

- The write site sits after `relSegments` / `transcriptChars`: every picture-producing path passes there,
and the `textOnly` catch-up run (the second path in `tools/locate.js`) goes through it too.
- The key is `input` (the absolute path from `resolveInput()`), matching `recallSegments(resolved.path)` on the read side.
- The value is `transcriptInfo.segments` (**absolute timeline**). `relSegments` has already had `winStart` subtracted;
feeding that in would shift every hit one window early.
- The regression test guards **that the call site exists**, not the cache itself — round-trip tests were always green; what broke was "nobody called it".

### Fixed — 2 win32 cases red on ubuntu CI: real-filesystem paths must not be joined per target platform

The previous cross-platform isolation overreached: in `pythonInstallDirs()`, the `LOCALAPPDATA` / `ProgramFiles` / `C:\`
**real paths about to be fed to `readdirSync`** were also joined via `pathFor('win32')`. Running the
`platform:'win32'` case on Linux/macOS, `win32.join('/tmp/x', …)` twists into `\tmp\x` and the scan returns an empty array
(the 406 and 409 cases of Actions #317 / #318).

- The line: **paths that will touch the filesystem join per the real platform**, while purely conventional string directories (Homebrew / pyenv / snap)
still join per the target platform — conversely, darwin cases running on Windows need win32 backslashes there.
- On real Windows `join === win32.join`, so behaviour is unchanged to the letter; CI goes green again (#319).

### Fixed — yt-dlp reading the user's global config: `--embed-subs` broke every first download, and the cache papered over the failure (#91)

One `--embed-subs` line in the user's global yt-dlp config made it fetch "subtitles" on C站 (actually danmaku XML),
which ffmpeg cannot mux into mp4 → the post-processing stage failed with exit code 1. Yet **the video was actually already merged** — an identical retry succeeded (cache hit).

- **All four yt-dlp invocations now pass `--ignore-config`** (download + two `-J` probes + direct-link probe): the plugin honours only
the arguments it passes itself, not the user machine's preferences.
- **A non-zero exit code no longer means instant death**: the artifacts are gathered first; if a video stream can be probed it degrades to "success + one warning"
(`downloadWarning` recorded in the manifest); only when nothing can be probed does the original error surface.
- Side-artifacts are cleaned up (`video.danmaku.xml` / `video.jpg` etc.) so the next run's "which one is the film" decision is not misled.
- A cache hit missing `meta.json` writes back a minimal one; the footer's `auth=undefined` becomes `auth=unknown`.

### Added — the manifest header reports the "largest gap": budget and coverage are two separate ledgers (#93)

`plan:` reported tokens but never "the longest stretch nobody looked at", so readers (especially models) auto-translate "cheap" into "sufficient";
and a range like `cell 1 = 00:00.00-00:12.08` reads as "I have seen these 12 seconds", when in fact only the instant of `frame@00:04.31` exists.

A new line follows right after `plan:`:

```text
coverage: 9 frames over 108.7s · largest gap 12.1s at 00:48.3–01:00.4 (no frame inside that gap — it does not mean nothing happened there)
```

- Computed from the **frames actually emitted** (`t_frame`), not cells — after `frames-merged:29->9`, cell spacing is smaller than true sampling spacing,
and computing per cell would systematically under-report.
- Both ends count: film start to first frame, last frame to end.
- The wording deliberately avoids `≤`: actual values only; if the cap is hit, it says so (same basis as #89's `longest`).
- The trailing sentence is a **boundary statement**: `largest gap` bounds "was anything ever looked at", not "was any event missed" —
a 0.3-second hand can hide inside a 1.2-second gap; it cannot substitute for cut density.

### Fixed — #92's python tests went red in 4 cases on Windows (cross-platform isolation)

`pythonInstallDirs()` accepts an injectable `platform`, but joined paths with `path.join` (which always follows the real platform) —
on Windows, a `platform:'darwin'` case produced `\Users\me\.pyenv\shims`.
Now `path.win32` / `path.posix` is chosen per the target platform; a second test never pinned `DSH_HOME`, so it read the developer machine's real
`~/.dsh/asr.json`, conjuring an extra candidate. All platforms are green now (610 tests / 608 pass / 2 skipped).

### Fixed — macOS with Homebrew Python installed yet reported "not installed", and the settings page told you to download it again

DSH launched from Finder / the Dock never sees a login shell's PATH (measured: the host process carries only
`/usr/bin:/bin:/usr/sbin:/sbin`), so a Homebrew-installed `/opt/homebrew/bin/python3`
was neither on PATH nor sought out by anyone:

- The settings page's Python row tried only the names `python` / `py` — on macOS Homebrew's binary is called `python3`,
so it read "not found" forever, and the page offered a python.org download button (user: I did install it);
- The OCR candidate chain held only PATH's `python3` / `python`; at GUI launch that resolved to `/usr/bin/python3`
(3.9.6, no rapidocr), so subtitle correction silently skipped.

The fix matches the ffmpeg / yt-dlp pattern — **decouple "where it is installed" from "can we find it"**:

- New `pythonInstallDirs()`: on macOS lists `/opt/homebrew/bin`, `/usr/local/bin`, `/opt/local/bin`,
python.org's framework directories, `~/miniconda3`, `~/anaconda3`, pyenv / asdf shims, `~/.local/bin`,
with `/usr/bin` last; on Linux lists `/usr/local/bin`, `/usr/bin`, `~/.local/bin`, conda, pyenv / asdf, `/snap/bin`;
on Windows scans `%LOCALAPPDATA%\Programs\Python\Python3xx` (ordered by **version number**, newest first — not string sort) plus
`C:\` and `%ProgramFiles%`.
- `pythonCandidates()` order: explicit config → environment variables → `asr.json` → **common install directories (only files that really exist)** →
names on PATH. Common directories rank ahead of PATH: the `python3` inside a GUI's PATH is precisely the least likely to have rapidocr.
- The settings page's Python row reuses the same candidate chain (`pythonStatus()`), displaying `3.12.4 · /opt/homebrew/bin/python3`;
Python 2 does not count as "installed" (rapidocr supports only 3.8+).
- Also fixed `findPython()`'s debug switch reading `process.env` instead of the passed-in `env`; and implemented the
`resetPythonCache()` that existed as a comment with no code.
- Docs: README / `docs/INSTALL.zh.md` lookup order gains the common directories and why scanning them is necessary;
the settings page's Python help moves from "Windows only" to all three platforms (`brew install python` / distro `python3` / python.org).

Tests: new `test/python-candidates.test.mjs`, 9 cases (directory lists, candidate order, Windows version-directory ordering, `pythonStatus`).
Full run 607 pass / 1 fail / 2 skipped — the failure is `test/ytdlp-discovery.test.mjs:19`, **unrelated to this change**:
it assumes "directory missing → return null", but on macOS `findPipScript()` also scans the real `/opt/homebrew/bin`,
so any machine with yt-dlp installed gets a hit (CI runs ubuntu, which is why it was always green).

## [0.7.5] - 2026-11-14

### Added — CLI gains `probe` (`dsh-video-probe`)

Of the tool layer's 5 entry points, the CLI had only `storyboard` (plus three helper bins: scan / doctor / asr-check).
`probe` is **the cheapest step** (local: milliseconds; links resolved, never downloaded). Without it, scripted flows had to jump straight to a
   full-film scan — one scan plus a few sheets of vision tokens (measured ≈222 per sheet, index billed separately) would be paid for nothing.

- New `bin/probe.mjs`, registered as `dsh-video-probe`; the logic calls `probeVideo()` / `probeUrl()` directly,
   the same functions as the tool layer (`src/tools/probe.js` is a thin shell; so is this one — no logic copied).
- `--json` output fields match the tool-layer return, for cross-checking against `video_probe`; unknown flags still get called out on the spot
   (matching the convention since 0.6).
- Division of labour with `storyboard --dry-run`: `--dry-run` runs the full scan (cut density sets tiers),
   `probe` does not even scan — use it when all you want is "how long, audio track or not, what resolution".

## [0.7.4] - 2026-11-11

> This release does exactly one thing: **stop trading real picture for savings**. Row-height fitting used to stretch cells to 1.3:1 and let `cover` crop
> the overflowing dimension (measured on a 16-frame mixed-tier sequence: 13 cells cropped, 23% missing each side); while the picture's **own** black bars went
> never cropped, tokens paid for black. Now the reverse: not one cell loses real content; black bars are always cropped; canvas aspect follows content.
> Also aligns the portrait canvas' long edge to 42px billing rows (9:16 saves 5.2% tokens per sheet).

### Changed — **no more cropping pictures to fit row heights**; black bars become genuinely cropped (#92)

Cells could previously be 30% wider/narrower than the picture (`DEFAULT_STRETCH`), with `cover` cropping the overflowing dimension — that is
**trading real picture for sheet count**: measured on a 16-frame mixed-tier sequence, 13 cells got cropped at up to 1.3:1 — 23% missing on each side.
Now the rule inverts:

- **Cell aspect must equal picture aspect**, not one cell cropped. Mixed tiers rely on `bounds()` shrinking/scaling adjacent tiers to a shared size
   to fill a row (1/2 and 1/3 meet exactly at 1/3) instead of stretching to force a fit;
- The stretch mechanism survives, but **the caller must now provide a budget of "how much black bar may be eaten here"** (`pack.solve`'s
   `crop.cropX/cropY`, default 0). No budget = no cropping allowed.

Meanwhile the "should-crop-but-didn't" half got fixed — **the picture's own black bars are now genuinely cropped**:

```
[probe] 1280×720 → content 404×720 (34% black on each side)
before: canvas 798×443 (16:9), a bar of black 68% wide sat in every cell — about 150 of the 222 tokens bought black
now: canvas 420×738 (9:16), cell = content, all 200 tokens are picture
```

- Detection: `probe.detectContentBox()`, sampling at 1/3 and 2/3 with a 0.6 s `cropdetect` each, taking the **union**
   (rather crop too little than too much) plus a sanity check (area <20% or width/height <20% always counts as detection failure);
- Frame grabs: `crop=w:h:x:y` placed before `scale` (all three paths — batch, per-frame, `thumb` — go through it);
- Canvas aspect follows **content**; the manifest gains a line `trimmed=404x720 (bars cut, was 1280x720)`;
- Remote URLs are not probed (fetching a URL needs UA/Referer, and that path has no such context); failures always read as "no black bars".

Side effects, recorded honestly: material without black bars can no longer "stretch its way into one sheet" in mixed tiers — it may open an extra sheet or grab fewer frames. That is the
cost of "never cropping the picture". Published behaviour comparison, same "portrait squeezed into landscape" material:
before 8 frames/1 sheet (each cell only 32% picture), now 4 frames/1 sheet (100% picture per cell) —
handled **exactly like native portrait material**.

### Fixed — the portrait canvas' long edge must also land on a billing row (#91)

`fitCanvas`'s height-alignment gate was **hard-coded at 8px** — a number calibrated on a 443px-tall landscape canvas (1.8%). But
the portrait long edge is **height**: at 747px a 9px overflow read as "not worth pressing", so every sheet paid for a full extra row:

```
420×747 + header 18 = 765 → 19 rows → 211 tokens
420×738 + header 18 = 756 → 18 rows → 200 tokens   ← cell area only 1.2% shorter
```

- The gate becomes 1.8% of height: still 8px at 443px (**landscape untouched, not one number moved**), giving 13px at 747px;
- 9:16 material drops **211 → 200 tokens per sheet (−5.2%)** at a −1.2% area cost; 16:9 stays 798×443 / 222.

### Docs — layout is aspect-independent in itself; why, written out (#91)

The same tier sequence under both aspects yields **identical** bins / occupancy / cell counts (64 s, 8-frame synthetic material:
16:9 → 798×443, 1 sheet, 97.4%; 9:16 → 420×738, 1 sheet, 97.4%), because the DP
tiles squares then maps them wholesale onto the canvas, so cell aspect always equals canvas aspect. It also notes that "m columns × n rows of 9:16
square cells survive uncropped only when m=n", so "row-flow + square cells" is the one invariant solution, not laziness.

## [0.7.3] - 2026-11-11

> The three #89 entries share one trait: **the manifest said it but did not do it**. The first two were the manifest lying:
> hard-coded `≤30s each` (cells up to 39.6 s once the frame cap bit) and hard-coded `.evidence.json`
> (the plugin path never writes them to disk; the model went digging through temp accordingly). The third is the arithmetic on repeated short lines.
>
> **Post-release note (#90)**: this version also carried `cbb74cd` (tiers and integral sampling normalize by fps, **on by default**), omitted
> at release. It is not a copy fix but a change of measurement basis — 0.7.2 results for non-30fps material are not comparable;
> added below the first paragraph.

### Changed — tiers and integral sampling normalize by frame rate (`timeNormalize`, default on) (#90)

The old window widths, smoothing window and seven thresholds were all calibrated at **30fps** (`0.0085 ≈ one cut per 3.3 s` is a 30fps figure).
denser frames mean lower per-frame cut probability, so the same footage reads tier 2 at 60fps but tier 4 at 30fps —
"denser shots, smaller cells" simply stops working on high-fps material (game captures, sports footage and phone high-fps recording are all common).

- `INTEGRAL_FRAMES`(100) / `SMOOTH_FRAMES`(50), both window widths, multiply by `fps / 30`; the seven thresholds divide by `fps / 30`;
- The integral sample-point threshold uses `INTEGRAL_BASE_FPS` (**base fps 30**) instead of the actual fps:
   per-frame scores scale inversely with fps while Σscore is fps-independent, so multiplying by actual fps would make high-fps material's sample points vanish outright;
- **30fps is bit-for-bit unchanged**; to return to the old basis, write in `~/.dsh/video.json`
   `{"storyboard": {"timeNormalize": false}}`;
- What users mainly feel is the **integral sample-frame count** (#90 measured, 60 s of 60fps continuous motion:
   15 → 17 frames, integral points 8 → 16) and the tier of isolated cells. Sheet counts often look unchanged because `squeezeTiers`
   tiers are coarsened as a whole under the sheet budget, so expecting "fewer images" from the release notes will come up empty;
- **0.7.3 results for non-30fps material are not comparable with 0.7.2's** — that is the correction itself, not a regression.

### Fixed — when the frame cap bites, the manifest no longer claims `≤30s each` (#89)

`splitStaticShots()` used to "halve the longest segment every pass", stopping when all are ≤30 s **or** the frame cap is hit —
the second half is the problem: hitting the cap leaves oversized cells while the manifest kept claiming `≤${maxSec}s each`.

- Splitting becomes **equal division by need**: a 90-second segment needing ≤30 s becomes 3 pieces, not 45/45 then one more cut each (4).
   same compliance, one fewer slice of quota consumed, so the cap bites less often;
- When the cap truly bites, no more lying: the manifest reports **the actual longest cell**
   (`longest 39s — 30s each does not fit inside 8 frames`); `≤30s each` prints only when it is true.

### Fixed — `evidence.json` is mentioned only when actually written (#89)

The manifest's closing line `per-cell times for verification: <name>.evidence.json` was hard-coded, but only the CLI's
`saveStoryboards()` writes files; the plugin path goes through the attachments service and never touches disk — the model hunted through temp for nothing.
now it prints only when `result.evidencePath` exists, and **reports just the file name**: absolute local paths do not belong in model context.

### Fixed — when one line lands on exactly two cells, the second gets a pointer (#89)

Not a missed dedup: lifting the legend costs one header line plus a `→ L1` per cell, so a 30-char line repeated over two cells nets a loss —
so both cells used to print it (the user saw one sentence paying twice). Repeats of 24+ characters now fall to a pointer
`→ same as cell 4`; shorter lines would cost more as a pointer than the text itself, so they still print in full.

### Fixed — all three READMEs' licence statements unified on Apache-2.0 (docs)

When v0.5.0 switched MIT → Apache-2.0, six spots were changed and two missed, so inside the same `README.en.md`
line 9 declared "changed to Apache-2.0" while line 494 still said `MIT — see LICENSE`; `README.zh.md`'s
licence section still read MIT wholesale, while `LICENSE` / `NOTICE` / `package.json` / npm metadata all said
Apache-2.0 — declarations contradicting themselves.

- The licence sections of `README.en.md`, `README.zh.md` and `README.md` are unified to **Apache-2.0**, pointing at
   `NOTICE` and `CREDITS.md`; `README.zh.md` gains the note "changed from MIT as of v0.5.0";
- The historical "these versions remain MIT" sentence is preserved, not deleted — released MIT versions do not change licence because of this edit.

### Fixed — the manifest's "next step" for the model used deleted parameter names (#89-adjacent)

`formatManifest()`'s fast-cut-burst hint said `video_zoom({ from, to, cells: 6, minGap: 0.4 })` —
`cells` was deleted in 0.6.0 and `minGap` later became `scanGap`. Following that line, the host would
silently dropped by schema filtering — and the model would wonder "why did nothing change". It now says `maxFrames: 6, scanGap: 0.4`,
and two `doesNotMatch` assertions were added to `manifest.test.mjs`, so the next time a parameter is renamed and this hint forgotten, tests go red first.

The same spot's `strategy` hint also taught the retired names `"saver"/"frugal"` as current; now `compact`/`skim`.

### Fixed — measurement drift: one sheet went 384 → 222 tokens (46 spots)

384 was the old basis from the 800² era. The default canvas is now **798×450** (width floored to 42; unaligned 800×450 is 233),
`rows×(cols+1)+2` = **222**. The 384s and their derivatives in all three READMEs were corrected together:

| Scenario | Old | New |
|---|---|---|
| Single sheet | 384 | **222** |
| 2 sheets | 768 | 444 |
| 3 sheets | 1152 | 666 |
| 4 sheets | 1536 | 888 |
| 10 sheets | 3840 | 2220 |
| 18 sheets | 6912 | 3996 |
| 19 sheets | 7296 | 4218 |
| 24 sheets | 9216 | 5328 |

`npm run verify-tokens` cross-checks all 23 host sizes one by one; that figure is authoritative.

### Fixed — the English README was still stuck at the 0.5.x API (doc)

`README.en.md`'s body kept examples like `video_storyboard({ input, cells: 16, sheets: 4 })` that **fail if copied verbatim**,
of examples, while the file's own head says "the body of this file still reflects 0.5.x" and "examples below that still
mention `cells` are 0.5.x" — a disclaimer substituted for the fix.

- `cells` / `sheets` → `maxFrames` / `maxSheets` (1 table spot + 3 code-example lines);
- `drops adaptive` / `adaptive gives …` → the real `uniformTier: 'auto'`, `strategy: 'full'`;
- The `--badge 0.22` passage was rewritten: **that flag does not exist**; numbering is `badgeScale(w) = clamp(round(w/280), 3, 5)`
  of 5×7 dot-matrix glyphs; at scale 2 an 86 would read as 88;
- The opening "still reflects 0.5.x" sentence is gone, replaced by an honest note: "API corrected to 0.7; measured figures come from 0.5–0.6".

### Fixed — `minGap` validation was dead code

`validateZoomArgs` still carried a range check for `args.minGap`, but the schema only knows `scanGap` — with arguments
filtered by schema, this branch was unreachable. Removed; `scanGap`'s own validation (0..30) lives in `validateArgs`, which is stricter anyway.

### Fixed — test fixtures still using pre-0.6 strategy names (test)

`makeResult()` wrote `strategy: 'balanced'`, but `resolveStrategy()` maps it to `standard` —
real output can never be `balanced`. The fixture becomes `standard`, assertions updated to match.

## [0.7.2] - 2026-11-10

> Both came out of #87: **`maxFrames` actually reducing the frame count** (a real bug; passing it triggered the trap),
> and zero-cut long films like PPTs / single-camera lectures getting **41 seconds per cell** (threshold tuning cannot save that; only a time floor can).

### Fixed — `maxFrames` actually reduced the frame count (#87, PR #88)

`fillGaps()` used to run only when `maxFrames` was unset — a one-cut long film: gap-filled to 4 frames by default,
Now `maxFrames` is only an **upper bound**: gap-filling still runs and never crosses the cap;
The same gate on the sheet-squeezing path (`tidy()`) was patched too.
The manifest's "asked N cells, got M" passage no longer describes this case as "the window simply holds that many shots".

### Added — a time-based floor for static long takes (#87)

PPTs / slide decks / single-camera lectures may hold a single cut across the whole film, so density computes nothing → one cell of 41 seconds, every turned-over page invisible.
Now when "window ≥60 s + ≤1 real cut + some segment over 30 s" it splits by time (≤30 s per segment, capped at 8 frames)
and the manifest gains a `density: static-longshot fallback …` note with two remedies (`video_zoom` / `from`+`segment`).
Measured on a 164.5-second zero-cut film: 4 cells × 41 s → **8 cells × 20.6 s, sheet count unchanged**.

## [0.7.1] - 2026-11-08

> This release is all community-feedback fixes, no new parameters. Three of them: **subtitle fetch failure no longer poses as "ASR not configured"**,
> the settings-page token no longer dies on restart, and `tierMap` no longer writes `NaN` into config.

### Fixed — site-subtitle fetch failures silently degraded to `transcript="no-key"` (#86, reported after PR #84)

`no-key` means "transcription **never attempted**" (ASR not configured), while `no-ytdlp` / `failed` means "attempted, but the subtitle
this step broke". The two used to look identical in the manifest; users saw `no-key` and went configuring ASR when what needed fixing was yt-dlp.

- New `transcript="subtitle-failed"`, carrying a `reason` (`no-ytdlp` / `failed`) and a `detail`;
  It appears only when "subtitle fetching itself broke + no embedded subtitles + ASR would not run anyway". `no-subs` remains `no-key`
  — that one genuinely means "this film has no site subtitles";
- The manifest gains a matching `site subtitles FAILED (…)` block, with actions keyed to the reason (install yt-dlp / read the detail verbatim);
- The subtitle memo **caches only successes and `no-subs`**: `no-ytdlp` / `failed` / `needs-login` are no longer cached,
  otherwise after installing yt-dlp the same URL would never retry within this process ("changed it, nothing happened");
- Manifest gains `transcript-model="site-cc:ai-zh"` / `"embedded"`, separating site CC from container-embedded text.

### Fixed — `tierMap` accepted non-integer keys/values and wrote `NaN` into video.json (#83, PR #84)

The old code did `Math.round(Number(k))`: `foo` became `NaN`, and `3.4` silently rounded to 3. Once a `NaN` key landed in the file,
the whole tier mapping silently broke with no hint whatsoever. Now only integers 1–8 are accepted; invalid values throw immediately and echo back in the settings page.

### Fixed — settings-page token went stale on every restart (PR #85)

The token used to be regenerated on every `createSettingsPage()`. Once the host restarted, a settings page already open in the browser
and carried the old token, so every save failed with "invalid token". It now persists at `$DSH_HOME/video-settings-token`
(mode 0600), stable across processes.

### Added — plugin marketplace localization metadata and detail page (PR #85)

`locale/{zh,en}.json` + `docs/plugin*.md`: the detail page no longer dumps the README outright.
`exports` gains `./package.json` and `./locale/*.json`, and `files` adds `locale`.

## [0.7.0] - 2026-11-07

> This release has exactly one "new feature"; everything else is catching up: **the seven thresholds gain a second table calibrated to human perception**;
> plus a fix for long films whose just-downloaded 720p copy deleted itself, and the flashing console windows from child processes on Windows.

### Added — a second tier-threshold curve `tierCurve: 'perceptual'` (optional, default unchanged)

Tier thresholds used to be a single set — the docx's seven "per-frame cut probabilities". This release syncs over the set re-calibrated in see-now 0.2.0 by
**human instantaneous memory**, made available as an option:

| Curve | Seven thresholds (per-frame probability) | One cell stands for |
|---|---|---|
| `docx` (default) | 0.0085 / 0.02 / 0.03 / 0.04 / 0.06 / 0.08 / 0.1 | 3.9 → 0.33 s |
| `perceptual` | 0.0111 / 0.0163 / 0.0239 / 0.0351 / 0.0516 / 0.0757 / 0.1111 | 3.0 → 0.30 s |

**Unit conversion is the crux**: see-now uses "cuts/s", this side uses "per-frame probability" — a factor of fps apart.
New table = see-now's table ÷ 30, matching the docx conversion exactly (0.26/30 ≈ 0.0085, 3.0/30 = 0.1) —
the shape is unchanged, only the endpoints pulled inward.

**lower bound 3 s** (Pöppel's "subjective present" at 2–3 s, and film shot lengths themselves prefer ~3 s),
**upper bound 0.3 s** (attentional blink at 200–500 ms; partial-report advantage for iconic memory vanishes within 250–500 ms). The middle six thresholds are geometric
(ratio 1.4678; duration discrimination obeys Weber's law).

Configuration goes through `~/.dsh/video.json`'s `storyboard.tierCurve`; unrecognized names always fall back to `docx` (no throw).
**The default stays `docx`** — no end-to-end A/B was run on this side (that takes real SHOT/BBC runs), so it ships as an option only.


### Fixed — a long film's 720p copy was deleted by its own cleanup right after download (#81)

`pruneMedia()` deleted whole `<key>/` directories oldest-mtime-first, and the just-downloaded directory is simultaneously "the oldest" and
it alone in the cache and over the cap (measured: a 72-minute film's 720p copy at 544 MB >
300 MB), the line right after download completion deleted itself, and `ffprobe/ffmpeg` then reported `No such file`.

- `fetch.js` passes the just-downloaded directory in as `exclude`;
- When `pruneMedia()` gets no `exclude`, it still protects "the newest one" (the
   `pruneStorage()` in `pipeline.js` takes this path, equally safe);
- Tests +2: a single over-limit directory does not self-delete, and excluded directories are not even counted.

### Changed — child processes uniformly set `windowsHide` (#37)

`spawn` of console programs on Windows opens a black box, flashing every few seconds while watching video. All of
`audio.js` / `scan.js` / `sheet.js` / `subtitle-strip.js` / `ytdlp.js` all gain
`windowsHide: true` (the key is ignored on non-Windows platforms).

### Docs — illustrated how-it-works (merges PR #82)

Seven-step walkthrough of the chain using one MV, each step with real intermediate images. The images are not in the repo (`NOTICE` excludes third-party footage), so
docs link them in externally. Two doc/source mismatches fixed along the way: README's "cell sizes are all identical" (tiered by
cut-point density), and the "pseudo cuts +2 tiers" comment (the constant is `MARK_BOOST = 3`).

## [0.6.9] - 2026-11-06

### Fixed — on some machines not a single tool appeared after install (community-reported)

`import('@deepseek-ai/dsh-tools')` fetches `defineTool`, and the host's copy **is bundled inside `app.asar`**,
unreachable from the plugin's own `node_modules` → throws → swallowed by `apply()`'s catch →
**the whole plugin silently registers no tools** (one `failed to load` line in the log is all that remains).

- New `src/define-tool.js`: a built-in compatible `defineTool` implementation (author spec → JSON Schema,
  rules copied from the host's `runSchemaCompiler` semantics; only runtime argument validation is absent).
- `loadDefineTool()` becomes a three-hop: `import` → `DSH_TOOLS_PATH` (wrapped in try, so a wrong path cannot crash) → built-in fallback.
- On the fallback path tools register as usual, and the `schema-audit` static checks remain the first line of defence.
- Tests +6: `type:'json'` degrades to an annotation, `required:true` lifts to the parent, and every real spec still compiles.

### Added — storyboard images no longer accumulate forever in a session

One image, once in conversation history, rides along with every round's request and the host never reclaims it. Now at `imageTrigger` (default 300 sheets)
down to `imageKeep` (default 100): via the host's `image/offload`,
so those images stop entering requests, and the disk copy can be deleted too (`tools/attachments-gc.mjs`).
Both numbers are editable in the settings page or `~/.dsh/video.json`; `0` = off.

**Note they are not "offload as soon as one arrives"**: action happens
only when the trigger line is crossed, then one sweep down to the keep level — otherwise every produced image would rewrite history once

## [0.6.8] - 2026-11-06

### Changed — tool contract slimming: long explanations move into `video_help`

The five tools' description and parameter docs are **resident copy resent with every request**. This release moves the "why /
how many tokens / measured numbers" move into a new tool `video_help` (zero image tokens, needs no film); the contract keeps only
"when to call it, what the defaults are, the price warning".

- The resident JSON (compiled from `defineTool`) goes 11069 → 10527 characters, **already including the new `video_help`**;
- The manual printed on dry-run now reads `src/storyboard/help.js` — a separate copy used to live there, so changing tiers in one place
  started saying different things; it also gains the tiers / tierMap sections it was always missing;
- `tierMap` no longer declares 8 sub-properties (~480 chars saved across two tools): keys and values as 1..8 are
  still guarded by `validateToolArgs`, with more specific errors (naming which key is wrong);
- The settings page's "tier strategy" dropdown gains `native` (as-computed) — it has always been the base under "Custom", but could not be selected before.

### Fixed — CI's ffmpeg install no longer fails the whole step on one timeout

2026-11-05's node20 job timed out pulling a 62.8MB package during `apt-get install ffmpeg`, failing the whole step with
`exit 124`, while node22 on the same code stayed green. Now it uses **short timeouts with several retries** (apt reuses already-downloaded
`.deb`), and the job budget rose from 12 minutes to 15.

### Added — tier strategy and per-tier mapping enter the settings page

`video.json`'s `storyboard` section gains two entries, editable in the settings page's "Video & browser" area:

- **Tier strategy**: unset (default, auto-picks a tier) / full-size / standard / compact / skim / one-image / **custom**;
- **Per-tier map**: expands only when "Custom" is chosen — eight rows of "computed tier i → lands on which tier".

The three-layer precedence matches `cutFloor`: **explicit on this call > in `video.json` > kernel default**.
So the settings page sets defaults, while an explicit `strategy` on a given call still wins.

A few implementation trade-offs:

- New `native` strategy (bump 0, no floor). It exists only as the base for "Custom" —
  the map attaches **after** the strategy, so the base must be "as-computed by density", otherwise a user's `1→3` nudges
  already bumped by a strategy. `standard` cannot serve: it presses tier 1 down to 1/2.
- Identity entries (`3: 3`) are **not written to the file**. Writing them is useless and only makes the next read incomprehensible about what changed.
- Empty values (`strategy: ''` / `tierMap: {}`) **truly delete the entry**, leaving no empty shell.
- Out-of-range tiers error out (400) instead of being swallowed — "thought it was set, nothing happened" is the hardest kind of bug to trace.
- Under Custom there is a "fill all" button: eight entries flip to the same tier at once. **This is exactly how "fixed size per frame" works** —
  the whole table eats whatever tiers cut density computed, and no `cutFloor` tuning changes sizes. It was not built as a separate "lock" option:
   It is byte-for-byte mathematically identical to mapping everything onto one tier; another concept would only suggest there was something else.

## [0.6.7] - 2026-11-04

### Fixed

- **auto could emit one image per frame on films with many big cells**. BBC's *Mountains*, 49 minutes, 316 cuts,
  of which 305 frames were tier 1 (one frame owning the whole canvas); uncapped that is **344 sheets ≈ 80k tokens**.
  The old logic fell back to uncapped whenever "squeezing into the budget made shots unreadable", so it handed over all 344.
  Now anything above `max(64, 8×duration budget)` is declared runaway and forced to take the version squeezed to 4× budget
  (39 sheets on this film, cells of 114×74), with the manifest spelling out `uncapped … 344 images … capped to 39`.
  The threshold lives in `tiers.shouldForceSheetCap()` (a pure function with unit tests); normal films (the 5-minute PV kind
  that wants 60 sheets) are unaffected.

- **`ffmpeg` clearly present, yet reported "not found"**: `binaries.js` used `existsSync`, swallowing permission errors as `false`,
  so inside a sandbox the file sits right there and still reads not found. Switched to `statSync` keeping errno, with errors distinguishing `ENOENT` / `EACCES`,
  and the session workspace's `tools/ffmpeg/bin` added to the candidates (#76).
  Along the way, the ASR free-route story got unified: `INSTALL.zh.md` step 3 now states both routes (sherpa-onnx smaller,
  FunASR ecosystem more mature) and the full cookie steps for reading CC subtitles (#77); the settings page's dependency area also gains an entry to the free route,
  instead of showing only "not configured".

- **dry-run still recommended `full` after a runaway had been capped**: with 344 sheets guard-capped to 39, dry-run kept recommending `full` as
  "the cheapest readable tier" — one obedient retry and the user was back at 344. Now any `overBudget` event
  makes it recommend `auto`, with the recommendation line saying "do not pass full; that is the uncapped version".

- **The manifest now says "no dialogue" clearly**: the delivery copy leads with "picture fine, just no dialogue",
  and cookies land in `video.json`, so it no longer reads as if the whole extraction failed (#77).

## [0.6.6] - 2026-11-04

### Added

- **The `cutFloor` parameter** (`video_storyboard` / `video_zoom`): the cut-verdict floor, 0–255; when omitted the basis default holds
  (mc: 80 / abs: 12). This is the entry point for "how should this material be cut" — 80 suits documentaries/film (long takes, sparse editing),
  60 suits short-video/fast-cut material (median shot < 3 s).
  Measured on SHOT's 27 segments: 60 beats 80 by **+10 points** recall with +13% cuts; BBC's 11 episodes go the other way, 60 loses 3.2 points to 80.
  **No single constant satisfies both**, so the choice moves to the caller by material type instead of more guessing inside the algorithm
  (two adaptive criteria — score percentiles and high-score-frame ratio — were both measured ineffective).
  `cutFloor` is now part of the `cacheKey` — omitting it yields "changed a parameter, received last run's cache", the same trap `minGap` stepped in.

- **Per-cell partial stretch**. In a row of unequal widths, each cell stretches to `min(rowHeight, s×(1+τ))`, leaving empty only what cannot fill.
  Before there were just two modes — stretch the whole row flat or not at all — so rows with width ratio beyond (1+τ)² could never recover their gaps;
  those mixed-tier rows are exactly where most of the gaps lived. Pure post-processing; row partitioning and bin count unchanged, fill +1.8pt.
- Three layout tests (`test/pack.test.mjs`). **Found while mutation-testing**: reverting each of the three changes above to old behaviour
  left all 517 existing tests green. After adding them, each reverted change turned exactly one test red.

### Changed

- **The cut-chain orchestration is consolidated into the new file `src/storyboard/cuts.js`**. The five stages used to lie flat inside `runStoryboard`,
  each reading `cuts.length` for its admission test, the order implicit:
  ultra-quiet material padding (`perSec < 0.1`) → spike fine-scan (`fine > coarse`) → `brief` merge (`+1 > 56`) → labelling.
  The stage table now lives at the top of the file, stating plainly that "new stages adding/removing cuts must slot between 3 and 4".
  `shouldTakeSpikes` moved over too; `pipeline.js` re-exports the old path so external imports are unchanged.
  **Zero behaviour change**: on 6 real materials, cuts are identical cut-by-cut before and after (type labels included).

- **Both canvas dimensions now align to the 42px billing cell, with the header counted into the height**.
  Width: 800×450 computed as 812 (20 columns) while 798 needs only 19 — one separator token less per row.
  Height: output needs a 19px time header stacked on top, and 449+19 = 468 just crosses 462 (the 11-row bound),
  buying an entire wasted row — so the cell area is pressed to 443, total height 462.
  **Actual output 800×469 = 254 → 798×462 = 222 tokens (−12.6%)**, cell-area down 1.5%.
  Both alignments engage only when they truly drop the price (the floor band returns as-is), and the header-height formula is consolidated into `tiers.headerHeight`
  — previously `fitCanvas` could not see it and aligned only the cell area, silently mispricing the header.
- **`DEFAULT_STRETCH` 0.2 → 0.3**. The widest cell in a row compresses to 1/1.3 and the narrowest stretches to 1.3, letting more rows
  "flatten and fill". Measured on 150 mixed-tier groups (5025 frames): sheets 578 → 550 (−4.7%), fill 81.2% → 88.8%.
  Combined with canvas alignment, **total tokens for the same material −9.3%**.
- The 8 scattered `stretch: 0.2` occurrences in `pipeline.js` converge into one `PACK_STRETCH`.

### Fixed

- **`flat`'s feasibility criterion was looser than it claimed**. It was written `(1+τ)/(1−τ)`; at τ=0.3 the narrowest cell actually stretched to
  1.43 (+43%) while the docs said "at most 30%". Now `(1+τ)²`. Measured across 400 random-tier stress groups (1362 sheets):
  the old criterion's worst aspect-ratio deviation was 33.6%; after the fix theory lands exactly at 30%.

## [0.6.5] - 2026-11-03

> Theme: **three community-reported traps plus one path that never passed**. The last `toRects` row could overflow by 1px,
> media directory moved to another drive while the space check kept watching C:, and `mediaDir` in `~/.dsh/video.json`
   desktop hosts cannot read variables set via `setx`, so the "drive swap" was a dead switch all along.

### Added

- **Settings page gains `cookies` and `storyboard.auto`** (@ggfgfgf-on, PR #73). Cookies store the path only,
   file contents are never read; turning off `storyboard.auto` affects only auto-generated storyboards, explicit tool calls are unaffected.
   When the corresponding environment variable exists, the page says plainly "environment variable wins".
- **The settings page switches to autosave** (same PR): 600ms debounce, serialized saves (never two concurrent writes),
   no write on first render, the key box saves via `onBlur` instead of per keystroke; ports outside 1-65535 are not persisted.
- **`mediaDir` / `cacheDir` / `mediaMaxBytes` now read from `~/.dsh/video.json`**, precedence
   `env > video.json` > default. Desktop hosts cannot read variables set via `setx`, so config can only travel through json —
   this fills it in, so "move the media directory to D:" finally moves. New `user-config.js`: reads path-class fields only;
   a broken file or non-object is treated as empty config, so the core never refuses to work because one config file went bad.

### Fixed

- **The last row of `toRects()` could cross the canvas by 1px** (#71, @ggfgfgf-on, PR #72). After the row-height/horizontal rounding
   corrected, rectangles are clamped back into the canvas with at least 1px kept in width/height; the horizontal fix gains `Math.max(1, ...)` to avoid zero or negative widths.
   while the originally in-bounds 2198 cases are byte-for-byte identical (no collateral damage)
   and the adjacent-cell overlap count is exactly the same as before.
- **After moving the media directory to another drive, the pre-download space check still looked at the system temp drive** (#74, @ggfgfgf-on, PR #75).
   `freeBytes(dir)` now `statfs` the volume that hosts the target directory, walking up to the nearest existing ancestor when the directory does not exist yet.
   Measured locally with C: at 13.8G / D: at 98.2G: `freeBytes('D:/videos')` → 98.2G and
   `freeBytes('D:/videos/nonexistent/x')` → 98.2G (retreating to the existing ancestor, not falling back to C:).
- **Empty environment-variable hints no longer occupy the slot** (PR #73): a `DSH_*` set to an empty string no longer displays as "environment variable wins".

### Notes

- The settings page deliberately does **not** add input boxes for `cacheDir` / `mediaDir` / `mediaMaxMb`. A wrong path (missing drive,
   without-permission directories) ultimately surface as "download failed" or "the cache vanished somewhere", and users cannot read the causality. The core layer
   can already read json; anyone comfortable hand-editing config can use it today. The UI waits until we decide how to present errors.

## [0.6.4] - 2026-11-02

> Theme: **scraping the "resent every round" money once more**. 0.6.1 squeezed the schema from 22.8k to 11.8k,
> but three spots slipped through: the manifest-header prose reprinted on every call, the settings-page tool (it is also a schema,
> whose gate only ever weighed five tools), and the "six-tool total" that was never asserted.

### Changed

- **The explanatory prose atop the manifest is shortened** (4 paragraphs; sentence structure untouched, not one fact dropped):
   `badges:` goes from three sentences to one (still "why numbers skip / they are real frames / reference by cell number"),
   the multi-sheet line becomes `${n} sheets = n separate windows, not one strip`,
   `footer strip shares the timeline:` → `footer:` (legend meaning unchanged),
   the tier comparison changes from `same window under the other policies:` to `other policies:`,
   and keeps `**"full" is the expensive one, not the fuller one**` — that line is the only guard against "picking full".
   Measured (Cangye (沧野) 5-minute window / 18 cells / 2 sheets / real subtitles): **5,592 → 5,275 characters**, header 2,080 → 1,763.
   The remaining 33% of the header is all fact (paths, tier distribution, minimum cell, fill, unit price) and will not be touched again.
- **The settings-page tool's description** drops text meant for humans, like "an identical settings page also exists in the Web GUI":
   The contract is extracted into `settingsToolSpec()` (exported from `src/settings/server.js`),
   just so a test can weigh it — building the tool object requires webServer, which tests cannot construct.

### Fixed

- **The size gate missed the sixth tool**: assertions only covered the five video tools (<13,500),
   while the desktop build (with webServer) actually sends six every round. Now both five-tool <12,500 and **six-tool <13,000** are locked in,
   Current measured figures **11,777 / 12,233**.

## [0.6.3] - 2026-11-02

> Theme: **fix three "works but unusable" spots** — the host ASR rejecting our audio, zoom not using host ASR, and zoom re-downloading a whole film for one
> fallback file. Also ships the CLI and doc changes that had only landed on main since 0.6.2.
> **Not one baseline moved**: the default cost of `strategy:"auto"`, `pack.solve`'s layout basis, and image token conversion
> are all still 0.6.2's — follow-up PRs can keep landing as before.

### Fixed

- **The audio handed to the host's `speechToText` was not a WAV the host accepts** (reported by @大肥鱼 on 2026-11-02, macOS 26 / Apple
  Silicon) — with Voice Input (SenseVoice) enabled, any video containing speech got
  `transcript="asr-failed"` with the single reason `ASR call failed`. The real cause is `-f wav -` over a pipe:
  `RIFF size` / `data size` cannot be backfilled (`0xFFFFFFFF`), and ffmpeg by default also stuffs in a `LIST/INFO` chunk that pushes `data`
  from offset 36 to 70. The host's `validateWave()` insists byte-for-byte on "`RIFF size === len-8`, `data` at
  **36**, and `data size === len-44`" — all three checks failed.
  **Not macOS-specific**: the same code ships in the Windows package too; it just never reaches this path when using asr.json/HTTP endpoints.
  The fix rewrites the header in memory (`canonicalizeWav()`: walk it chunk by chunk, keep only `fmt ` + `data`, recompute lengths),
  **no temp files** — we can compute the length a pipe cannot provide; one code path for Windows/macOS, zero extra I/O.
  If the structure cannot be recognized it throws explicitly instead of silently skipping a whole stretch of dialogue.
  `test/host-asr.test.mjs` replicates the host's `validateWave()` rule by rule as assertions, so this trap cannot come back.
- **`video_zoom` did not use host ASR** — it called `runStoryboard()` directly, bypassing `shared.js`'s
  `runWithHost()`, so for the same file "the storyboard transcribed while zoom said `no-key`". Both entry points now share
  `runWithHost()`, and any future third entry point will go through the same gate.
- **When reading a link, `video_zoom` re-downloaded for a "fallback-only" local file** — the cache key is
  `mediaKey(url, height)`, but the storyboard persists at 720/480 while zoom and watch-along use 360, so "storyboard first, then zoom"
  always missed once: the whole film sat in the neighbouring directory, yet it re-resolved (2.4 s) + re-downloaded — and for anonymous HD sources that re-download
  meant `HTTP Error 503` (reported by the same user, reproducible on both macOS and Windows). Now `fetchMedia` supports
  `reuseCached`: on a key miss it looks for **another already-on-disk copy of the same link at a different quality** (preferring the shortest one that is "not lower than requested"),
  and uses it directly as the local copy, **never touching the network**. Enabled only for zoom / watch-along — the storyboard's local copy is the output source,
  so its quality must follow the parameters strictly — **no silent substitution via reuse**. The manifest reports honestly, e.g. `scanned at 720p`.
  Also, `explainYtdlpError` gained a verdict for `HTTP Error 503` (signed direct link expired / anonymous HD throttled),
  where before it only reached "the last three lines verbatim".
  The existing fallback from HD direct-link frames to the local copy was untouched (`local-fallback` in `frames.js`,
  already surfaced in the manifest as "N cell(s) fell back to the low-resolution copy"); nothing changed there.

### Added

- **The CLI now calls out unknown flags on the spot** (0.6 removed `--cells` / `--sheets` / `--need`, but outside tutorials and
  scripts still use the old spellings). Previously they were silently ignored and users assumed "the flag worked, its effect was just subtle"; now stderr names
  `--cells` and hands over the new spelling (`--frames N` / `--strategy …` / run `--dry-run` first to see the cost).
  `bin/_args.mjs` collects unknowns into `$unknown`, `bin/storyboard.mjs` prints them; guarded by `test/cli-args.test.mjs`.

### Changed

- **Install docs normalized** (closes #68): `dsh plugin --profile web add` is the primary path, with desktop separately documented via
  `install-dev`; the removed-in-0.6 `--cells` spellings are purged from `README` / `README.en` / `docs/INSTALL.zh.md` / `docs/USAGE*`,
  so new users no longer try commands that no longer exist.
- **Two manifest wording changes** (proposed by @大肥鱼; text only, no logic change): the `→ L2` marker now spells out "**this cell has dialogue**,
  namely the line quoted above; only empty quotes really mean no sound" — the old legend said just "read once", leaving users to think
  such cells were muted. Tiny cells no longer encourage squinting; the message becomes "**do not describe faces/props/on-screen text from a cell this size —
  at this size you are guessing", with fixes ordered by cost (zoom → compact/standard → full).

### Docs

- **The FAQ records a known limitation** (#70): the subtitle track itself may be wrong (platform ASR auto-captions are often spectacularly wrong),
  and we **do not** cross-check it against burned-in subtitles. The `detail:"high"` OCR corrects only the matched line and does not show both versions;
  if you need to verify, look at the picture yourself. Cross-checking lacks both a criterion for "what counts as inconsistent" and a sample set, so it stays unbuilt.

## [0.6.2] - 2026-11-01

> Theme: **six community PRs merged** (4 bug fixes + 2 features); each was rebased individually onto 0.6.1 and run first,
> then combined on an integration branch for the full 494-test run before landing on main.
> **Not one baseline moved**: the default cost of `strategy:"auto"`, `pack.solve`'s layout basis, and image token conversion
> are all still 0.6.1's — follow-up PRs can keep landing as before.

### Added

- **Plugin settings page** (#60 / closes #59) — the DSH settings UI renders ASR (baseUrl / model / language /
  key / enable switch), the browser port and launch toggle, and a dependency self-check; the same API also backs a standalone HTML page
  (`src/settings/server.js` registered on the host's `webServer`, the page URL carrying a 32-byte random token).
  **Write-only key**: `GET /state` returns only `hasKey`, and an empty string on write means keep the current value. On hosts without a `webServer`,
  `createSettingsPage()` returns `null` for CLI hosts; the tool count stays at 5 and behaviour is unchanged.
  Along the way, `DSH_ASR_ENABLED=0` / `asr.json {"enabled":false}` are wired into `canTranscribe()` — previously that
  switch affected only resolution, not the actual gate; turning ASR off relied on "not configuring a key".
- **Host `speechToText` first** (#58 / closes #57) — when the desktop build ships with SenseVoice, per-window 16k
  mono WAV chunks are handed straight to the host — no more `asr.json` / cloud key required. The host provider has no word-level timestamps,
  so one audio chunk becomes one line (`from`/`to` = window boundaries). The cache identity records `asr2|host:speechToText|…`,
  kept separate from cloud-HTTP entries. CLI / other hosts without the service **take the old path unchanged**.
- **`scripts/reference-server-sherpa.py`** (#62) — a minimal reference implementation of the local ASR server (sherpa-onnx 2.x +
  paraformer / ct-transformer / silero VAD, standard library + numpy only). It fills the missing reference code for the "write your own" path in `docs/CONFIG.zh.md` §7.1:
  auto-discovery of models inside the `--models` directory by known file names, with per-path overrides,
  and `--check` only verifies the models load. Both degradation boundaries follow the documented contract — punctuation load or call failure still returns 200 with unpunctuated
  text, and a missing VAD or runtime error falls back to one recognition over the whole span. **`scripts/` is in the `files` whitelist**, so this script
  ships with the npm package (21 kB, confirmed present in `npm pack`) — after installing, just run
  `python scripts/reference-server-sherpa.py --check` to self-test.
  (An earlier draft here said "not shipped in the npm package", copied from the PR description; @aizhimoran checked and corrected it.)

### Fixed

- **1px overlap within one row of mixed tiers** (#67 / closes #66) — `toRects()`'s horizontal rounding correction grouped rows by `y + h`,
  and in a mixed-tier row the tier-0 filler cells and tier-1 cells have different heights, so they split into two groups and a 1px edge difference became unfixable.
  Now it groups only by the **rounded top edge** (the same basis as the vertical pass below); regression test uses `[2,0,1,0,0,0]`.
- **prefetch skipped embedded subtitles** (#56 / closes #55) — after "no site CC", `prefetchTranscript()`
  jumped straight to `canTranscribe()`, so a local file with an embedded subtitle track still reported `no-key` when no ASR key was configured.
  It now matches `resolveTranscript()`'s ladder: site CC → **embedded subtitles** → cache → ASR.
  `cookies` are also passed to the download (previously used only for site CC, so login-gated films degraded to anonymous requests inside prefetch).

### Closed without merge

- **#54 / #63** (`saveImage` losing its receiver) — already fixed in 0.6.0 with `saveImage.call(attachments, …)`,
  and running in 0.6.1; both PRs' approach (`inject: { required, optional }`) is equivalent but would collide with the 0.5.9 lesson of
  "hard inject made plugin installs hang"; main instead uses `ctx.get()` probing + `.call` binding.
- **#65** (`rowOptions` cache key) — 0.6.1 already switched the key to a
  `` `${tiers}|${grow}|${stretch}|${fillRows}` `` string (#64), which also solves the numeric product overflow.

## [0.6.1] - 2026-11-01

> Theme: **taking back the cost problem**. It started with a real bill — a new session saw a Bilibili video and picked
> `full` straight from the `strategy` enum (the first name listed); a 90-second PV burned 6912 vision tokens, 6× `compact`;
> in the same session, `video_storyboard`'s **text index** ate another quarter because 21 cells each printed
> the same lyric line. Neither was the model being dumb — the tools simply failed to state their cost.

### Images priced by pixels: `800²/384` replaced with the host's patch grid (true value 233 — not 384, nor 218)

The official "Image Understanding · Token Usage" doc changed its basis: images smaller than about **544×544** get upscaled, larger ones shrink until total pixels are roughly the equivalent of
**1300×1300**, with **1024** as the per-image cap. The `800×800 = 640k = 384` we always used was the **previous** revision's figure.

**The conversion formula is not published to the byte**, so we copied the host's implementation directly (from `@deepseek-ai/dsh-llm-deepseek`'s
`@deepseek-ai/dsh-llm-deepseek`, server config v41):

```
align to 14px patches (round up) → 3:1 downsample per axis → one cell = 42px
tokens = rows × (cols + 1) + 2        # one separator token per row, plus 2 framing tokens
```

Verified truth table (`scripts/verify-image-tokens.mjs` cross-checked value by value with the host, all 23 cases agree):

| Size | Old reported figure | "px÷1650" estimate | **True value** |
|---|---|---|---|
| 800×450 (default canvas) | 384 | 218 | **233** |
| 1066×600 (640k) | 384 | 388 | **407** |
| 1280×720 | 384 | 559 | **578** |
| 320×180…733×412 (floor band) | 384 | 179 | **192 across the board** |
| 1300×1300 (cap) | 384 | 1024 | **994** |

- Added `tiers.imageTokens(w, h)` — **the only place in the repo** that converts a size into money; the manifest's
  `tokens=` / `cost:` / auto comparison / `wide pass` / preview / `--plan` all now route through it, computed from **each sheet's own dimensions**.
- Added `scripts/verify-image-tokens.mjs`: scores our values against the host's implementation (re-run after a host upgrade to see whether we must follow).
- `MAX_CANVAS_SIDE` 800 → **1300** and `MAX_BUDGET` 640k → **1.69M**; `DEFAULT_BUDGET` 640k → **360k**
  (16:9 still 800×450). **Default output is pixel-identical to 0.6.0** (same material run through all 4 strategies, PNG sha256 all SAME);
  only the bill changed: before, "asked for 640k but the 800-side cap silently clipped it to 360k"; now parameters and results match.
- **Floor lift (P1)**: budgets below 544² are always lifted to the floor (16:9 → 725×408), because billing charges at 544² —
  drawing smaller saves not a cent and only blurs. Measured on the same material: with `budget:120000` output went from 462×274 (182 tok)
  to 725×419 (192 tok) — **+5% money for +140% pixels**; at `budget:230000` it is +5% for +28%.
  Lifted budgets state the original value in the manifest (`budget: you asked for 120000 px … ran at 295936 px`) — never changed secretly.
  The floor tier's frame-grab height also follows at 720p (otherwise the canvas lifts while frames stay 480p — a lift for nothing).
- The `scanHeight` threshold moves 400k → 300k so the default budget still grabs frames at 720p (otherwise the new basis would silently downgrade quality to 480p).
- The tier algorithm (`levelCurve` convolution) and the strategy tables (`STRATEGIES` / `applyStrategy`) did **not change by a single line**.

### `strategy: 'auto'` becomes the default (can be turned off)

- Added `autoSheetCap(duration)`: **sheet count is computed from duration alone**, default 240 s per sheet (`DSH_STORYBOARD_SECONDS_PER_IMAGE`
  tunable). 5 minutes → 1–2 sheets, 30 minutes → 8, 2.5 hours → 39. For a film of a given length the bill becomes predictable:
  cut density (3 cuts vs 300) can no longer swing the bill by an order of magnitude.
- Added `pickAutoStrategy(variants)`: picks from `compact / standard / full` the tier with "smallest cell ≥ `shot` and the fewest sheets";
  if none qualify it takes the largest minimum cell. When compression collapses to colour patches, sheet count doubles and retries (up to three rounds) — readability outranks the budget.
- The manifest gains `size policy: auto chose …` plus the real sheet counts for the same frames in the other two tiers, giving the model grounds to overrule next round.
- To disable: `DSH_STORYBOARD_AUTO=0`, or `{"storyboard": {"auto": false}}` in `~/.dsh/video.json` → falls back to `compact`.
- `zoom` / watch-along are unaffected (their defaults remain `full` / `compact`; their windows are short anyway).

### `dryRun: true`: cut counts first, then let the model pick a tier

Scan only (cached) plus layout — **no sheets, no frames, no transcription** — and report cut count, frame count, per-tier sheet counts and minimum cell
size, with a recommendation. "Look at the cut count before choosing a tier" becomes an almost-free text call instead of guesswork.

### Text index slimming (a repeated sentence is never printed twice again)

- **Cross-cell repetition prints once**: when one line spans 21 cells it is lifted into a `shared speech` block printed once, with each cell keeping a `→ L1` reference.
  Measured on the same result: 5263 → 2010 characters (−62%, ≈3680 → 1400 tokens).
- Adjacent repeated sentences within one cell collapse to `×n` (a chorus loop is not three facts).
- The `lines` path was **entirely free of** the `maxCellChars` cap (5 sentences printed as 5 full lines per cell); it now respects the whole-cell budget.
- When the whole window shares one tier, a single explanatory line replaces per-cell `k=` (saves 11 chars/cell).
- Default `maxChars` 24k → 12k: a full manifest for 64 cells at `detail:"med"` just fits, paging only beyond that.

### Fixed the wording-versus-implementation mismatches (the direct cause of wrong-tier picks)

- The `strategy` enum is `full/standard/compact/skim/brief`, while the description claimed `quality | balanced (default) | saver |
  frugal` — the model, finding no `balanced`, filled in the enum's first name `full`. Description and enum now agree, with `auto` listed first.
- The `maxSheets` description said "default 8" while the code means **0 = unlimited**; corrected.
- `validateZoomArgs` accepted only the old names — **passing `full` was rejected as an invalid argument** (the schema itself offered the new names); fixed.
- The leftover `cells:16` in the `probe` copy became `maxFrames: 96`.

### The integral frame-picking threshold switches to an **absolute value** (it used to equal uniform sampling)

`integralMarks`' threshold used to be `T = film-wide mean change per second × equivSeconds`. The wilder the picture, the higher the mean score
and the threshold rose with it, cancelling out — fast or slow, every material got one sample point per fixed `equivSeconds`.
Measured across change rates from 2/s to 64/s (a 32× spread), the output **stayed at exactly 19 points, spacing pinned at 6.0 s**:
the integral degenerated into uniform sampling and the "more frames where it moves faster" ability vanished entirely. Relative speed within a segment was preserved at the time
(slow segment 1 point / fast segment 18), what was lost was **how fast the material is overall**.

It becomes `T = INTEGRAL_REF_SCORE(4) × fps × equivSeconds`, the reference score calibrated from real material's clean mean (true cuts removed)
(slow animation 0.79 / live action 2.92 / continuous motion 3.37 / fast cuts 4.75 / slow gradients 7.33):

| Material | clean mean score | before fix | after fix |
|---|---|---|---|
| demo (slow-paced animation) | 0.79 | 9 frames (4 pseudo cuts) | **8 frames (0 pseudo cuts)** |
| hue40 (slow gradient) | 7.33 | 4 frames (6 pseudo cuts) | **9 frames (12 pseudo cuts)** |
| motion (continuous motion) | 3.37 | 15 frames (3 pseudo cuts) | 14 frames (2 pseudo cuts) |

Reference: at the reference intensity, still one point per `equivSeconds` (semantics unchanged); slow material accumulates longer, fast material accumulates sooner;
a static picture never accumulates one (0 points). **No cache clear needed** — the cache stores scan results; integral points are recomputed every time.

The remaining thresholds on the same chain **have been re-checked and do not have this problem**: `levelCurve` uses an absolute density threshold array;
`autoThreshold` is percentile-based with a `floor 12` budget backstop; `refineCutsByWindow`'s acceptance gate is the absolute 25;
`spikeCuts` uses a relative baseline **on purpose** (it hunts exactly "spikes relative to this film's norm", with a `minAbs` backstop,
and only engages on very quiet material under 0.25 cuts/s).

### Short videos no longer cost more than long films (`Math.max(2, …)` removed)

While auto squeezes sheet count it wrote `const limit = Math.max(2, autoTargetCap)`, so 25 seconds of material was force-lifted to 2 sheets,
and when 2 sheets could not hold it, the `×2 / ×4` relaxation ladder kicked in and produced 4 sheets — **more expensive than a 5-minute film**.
Now the count computed from duration is the count you get. The manifest's fib is fixed too: windows ≤90 s unconditionally claimed
`duration budget: … → **1 image**` even when 4 were actually produced; when `relaxed` is present the reason is now stated honestly.

### Pseudo-cut cells shrink one more tier (`MARK_BOOST` 2 → 3)

A pseudo-cut frame comes from "the picture keeps changing, cut when enough accumulates" — no hard boundary, one frame stands for little. It used to be +2 tiers
(tier 1 → 1/3); per the "one size smaller again" requirement it is now **+3** (tier 1 → 1/4).

Measured (40 s of pure gradient, 0 real cuts, one sheet): cells **267×150 → 200×113**, the same sheet goes from 9 to **16 frames**,
**sheet count and price unchanged**; material with real cuts only affects the pseudo-cut cells (motion: 1/5 → 1/6, fill 97.2% → 93.4%).
Note that with boost enlarging capacity, one sheet holds more cells and `fillGaps` slices a few extra cuts to fill it — the same money shows you more moments,
not extra money spent.

### Three bugs that swallowed the picture (caught on a real 36-minute Bilibili video)

For a 5-minute window with 191 cuts, `--dry-run` reported "all three tiers = 1 sheet" while the real run produced **1 frame**;
at uncapped true cost it should have been **59 sheets** of full. Three problems stacked:

1. **`dryRun`'s costs were all fake**: `variants` computed from `built.raw`, a tier already squeezed by the sheet budget,
   so compact/standard/full all reported the same figure (`1 image`). Choosing a tier on that is driving with eyes closed.
   It now recomputes from **uncapped** frames and tiers: honestly reporting `compact 8 / standard 10 / full 57 / skim 3`.
2. **auto picked the most expensive tier when none of the three qualified**: the fallback keyed on "largest minimum-cell area",
   which always means full — full keeps tier-1 frames (one frame owning the whole canvas), numerically the biggest cell, yet one sheet holds a single frame.
   The fallback now keys on **sheet count first, cells second**: 59 → 8 sheets (86% saved), blurry either way.
3. **Sheet squeezing only dropped frames, never tiers**: 161 frames squeezed into 1 sheet were bisected all the way down to **1 frame** — effectively seeing nothing.
   New `squeezeTiers`: first coarsen all frames tier by tier (time coverage preserved), touching frame count only when nothing else fits.
   Measured on the same material with `--max-sheets 1`: **1 → 72 frames** (27 at 1/7 + 45 at 1/8, fill 97.9%).

Along the way: `maxSheets` was completely ignored on the auto path (auto used only `autoSheetCap`). An explicit value is now tried alone, without relaxation,
and marked `forced`. **A stumble here of our own**: when unset, `capSheets` fell back to `Infinity` (not 0),
but the check was written `capSheets > 0` — and `Infinity > 0` is true, so `limit = Infinity` and the whole squeeze was skipped;
"1 sheet per 5 minutes" never took effect (only with an explicit value). Now checks `Number.isFinite(capSheets)`.

### When the budget cannot hold, show skim's price tag

On `relaxed`, the manifest adds one line: `If you only need the gist, strategy:"skim" is ≤N image(s) (1/8 cells).`
It reports the figure without deciding for the caller whether blurrier is acceptable. Measured on that 5-minute window: auto target 1 sheet, still unreadable squeezed to 4 → gives 8,
**skim is 3 sheets**. skim stays out of `AUTO_CANDIDATES`: that list ranks by fewest sheets first, and adding it would let skim win every time.

Full film, 36.9 minutes measured (844 cuts): `compact 56 / standard 79 / **full 441** / skim 13` sheets —
auto picks compact, 874 frames into 53 sheets, fill 95.1%. **full would have been 441 sheets** — the tier the old fallback would have chosen.

### Tool schema slimming (resent every round, billed even though it never enters conversation history)

The five tools serialize to **22,855 characters ≈ 14.9k tokens**, of which parameter descriptions are 12,647 (3× the top-level descriptions).
That money is **independent of whether you ever watch a video**: the schema is absent from conversation history but present in every API request — 20 rounds = 300k tokens.

**Approach: move the manual out of the schema into dry-run results.**
The schema keeps only what is "required to know before calling" (types, defaults, enums), and every parameter description is compressed to ≤60 characters;
the full manual (2,553 chars ≈ 1.7k tokens) prints once on `dryRun` **when the scan is fresh**, and never repeats after that.

| | Before | Now |
|---|---|---|
| Five tools total | 22,855 chars ≈ 14.9k tokens/round | **11,777 chars ≈ 7.7k tokens/round** |
| Parameter descriptions | 12,647 | **2,961** |
| One-shot manual | — | 2,553 chars (first dry-run only) |

Net gain by round count: 1 round −37%, 5 rounds −46%, 10 rounds −47%, **20 rounds −48%** (old 297k tokens → new 155k).

Historical curve (for comparison — "it only got expensive recently" is an illusion): v0.5.0 already ran 9,448/round; **the 0.5.4 parameter redesign
(need/budget/maxPerSheet/segment) lifted it to 14,216**; 0.6.0 added just 4.5%.

Two new tests guard this: schema total < 13,500 and storyboard < 6,000; the manual must be "printed on first appearance only, never again on a cache hit".

## [0.6.0] - 2026-11-01

> **Breaking refactor**: `cells` / `sheets` / `need` / `maxPerSheet` / `adaptive` / `tileFirst` /
> `planThresholds` / `size` are all deleted; the entire chain after cut scanning was rewritten.

### New architecture: tiers + variable grid

After cut scanning, the old flow was: `suggest()` guesses cell count → `rodt` shifts cells by density → each cell splits into k×k subframes →
`measure` counts frames → sheets split by frame count → layout padding → dark-cell cropping → tail merging → music-driven verdict.
Each layer patched the previous layer's historical problems, and in the end things like "asked for 5 cells, got 6" could not be explained.

Now three steps, one straight line:

1. **Frame = shot**. Real cuts segment the film; integral sample points fill in between real cuts (once accumulated change rate crosses a threshold, one pseudo cut is recorded,
   then the accumulator resets, and so on). One frame per segment; the timeline is always fully covered.
2. **Tier = cut density** (`tiers.js`, following the user-supplied frame-tiering docx): a 100-frame convolution window →
"per-frame cut probability" → 50-frame smoothing → an 8-tier state machine with 7 thresholds and 5% hysteresis. A tier-k cell's edge = **1/k**.
3. **Layout = pack by rows** (`pack.js`): the tier sequence feeds a DP that fills the square canvas row-optimal-exactly,
   opening the next sheet only when it cannot fit.

Deleted modules: `layout.js` (310) / `measure.js` (279) / the density allocation of `density.js` (integral sample points moved into
tiers.js) / the layout·suggest·music-driven parts of `plan.js` (window planning remains); `frames.js` loses
`chooseSubGrid` / `subTileTimes` / `splitByWeight` / `extractSubTile`. Net reduction about 1900 lines.

### Parameters: from "how many cells" to "how many frames / how big / how many sheets"

| Removed | Added |
|---|---|
| cells · sheets · need · maxPerSheet · adaptive · tileFirst · planThresholds · size | maxFrames · strategy · maxSheets |

`strategy`: `quality` raises every frame one tier (tier 1 no longer rises) / `balanced` (default, only presses tier 1 down to 1/2) /
`saver` lowers one tier / `frugal` lowers three. **Sheet count is no longer an input** — it is an outcome of layout.

### Canvas 800×800 / 384 tokens

DS's vision ceiling is exactly 800×800 (384 tokens). The old version computed up to 990 tokens on the 42px grid and allowed budget 1.2M —
the manifest's `cell=` was a fake number (what the model actually received was downscaled to the 400×225 tier). Now:

- `budget` is clamped to 64k..640k, and `fitCanvas()` guarantees either side ≤ 800
- Manifest and cost lines always use **384 per image**
- Each tier's frame-grab resolution = that tier's cell pixels (tier 2 400×225, tier 4 200×113, tier 8 100×56) —
  beyond tier 2, grabbing at 720p makes no sense any more

### Layout details

- `bounds(1) = [1/2, 1]`: tier 1 can shrink to half a cell (four tier-1 cells fill exactly one sheet as 2×2)
- The DP objective gains a **bin cost** (`tiers.BIN_COST`): balanced 1.02 / quality 0.55 / saver 1.5 / frugal 2.5.
  Without it, `[1,1]` would be laid out as two sheets at 100% each; without per-strategy values even quality would refuse to open another sheet
- `toRects()` gains vertical 1px alignment (it only fixed horizontal before, so adjacent rows overlapped by 1px)
- `composePacked()` fills layout whitespace (row right side + canvas bottom) with grey bars: pure black would be read as "render failed"
- **Gap-filling fillGaps**: if a sheet's fill rate is < 68% after layout, its **longest segments are split** (grabbing extra frames) and it is re-laid.
  The key is that **the frame count must form a perfect square**: squares can only tile n/k², 6 cells of 1/3 = 2 rows × 3 = 67%,
  padded to 9 it becomes 3×3 = 100%. Segment starts hash from the cut point (0.35–0.65), so the same film is reproducible.
  The acceptance criterion is the "total under-fill" `Σ max(0, 0.68 − perSheetFill)` decreasing (min / mean / count of under-filled sheets all show no progress).
  **Opening an extra sheet for this is allowed**: a half-grey strip also costs 384 tokens, and a full sheet buys more effective picture per token.
  It also supports **free-sized frames** (`tier = 0`, edge set by the packer from leftover space, floor 1/24): used to plug gaps when the square is complete but seams remain.
  Measured on the concept PV: 5 sheets at 79.6% (lowest 50%) → 6 sheets at 83.3% (lowest 71%).
  With an explicit `maxFrames`, no gap-filling happens (asked for 4 frames, get 4).
- **Numbering rules**: tier 6 and up (1/6…1/8, cells only ~100px wide) use scale 2 and no longer occupy a 1/3-cell width;
  **integral pseudo-cut cells do not burn a number** (they are not "shot changes"), so numbers skip on the sheet; the manifest marks them with `[integral]`.
- **The canvas is cropped to content** (the bounding rect of the content is measured before `composePacked`): the grey bars at bottom/right do not mean "no content"
  but "this sheet is laid out to here". After cropping, each sheet's height follows its own row count (800×450 / 800×343 / 800×275…),
  content fully intact, tokens saved too — and **the frame-grab size is completely unchanged** (rects still computed on the ideal canvas).
  The official PV's 5 sheets went from "67/99/90/77/67% spread over an 800×450 canvas" to "each sheet hugs its content".
  The manifest header lists each sheet's real size (`image="800x343 / 800x489 / …"`), with `fill=` labelled "before cropping".
- `pack.solve({ fillRows: false })` is implemented too (cells placed at their tier size, not forced to complete a row):
  higher fill rate but **sheet count grows** (official PV 5 → 7 sheets) — penny wise, pound foolish, so the pipeline default stays `true`.

### Tier renaming (six joke names → five size-ordered words)

They were `quality` / `balanced` / `saver` / `frugal` / `thrifty` / `ultra`; in Chinese the joke was "high performance / balanced / saver /
beggar (乞丐) / gong-xi-fa-cai (恭喜发财) / beggar squared (丐中丐)". Half were jokes with no semantic link to "how big each frame is", so the model could not guess behaviour from a name.

| Old | New | Behavior |
|---|---|---|
| `quality` | **`full`** | raise every frame one tier (tier 1 no longer rises) |
| `balanced` | **`standard`** | press tier 1 down to 1/2 only |
| `saver` / `frugal` | **`compact`** | lower every frame one tier |
| `thrifty` | **`skim`** | all 1/8, no pseudo cuts, cuts merged at 0.35 s |
| `ultra` | **`brief`** | all 1/8, cut spacing auto-widens until the whole span fits one sheet |

**The default moves from `standard` to `compact`**: on the same cuts, the concept PV goes from 5 sheets at 79.3% to **3 sheets at 98.4%** —
two fewer sheets and a higher fill rate too (one tier down, cells are squarer and tile tighter). 5-minute material: 19 → 10 sheets.

All old names remain as aliases (`STRATEGY_ALIASES`, normalized internally by `resolveStrategy()`) — no errors for a year.

### Three debug knobs are now exposed to the model too

Previously `scanGap` / `integral` / `integralSeconds` existed only in code, undeclared in the schema — the model could not touch them even if it wanted.

| Parameter | Default | Effect |
|---|---|---|
| `scanGap` | `0` | minimum seconds between two cuts (0 = no merging). Raising it merges strobe-shot bursts into one boundary |
| `integral` | `true` | whether to integrate picture change into extra frames within long takes. Off leaves only real cuts |
| `integralSeconds` | `6` | how many seconds of accumulated change one sampled frame stands for (1–30). Lower = denser padding in long takes |

Measured (concept PV): `integral:false` → 74 frames drop to 61, integral points 13 → 0; `scanGap:1` → 59 cuts drop to 51.

### Tier ↔ pseudo cuts / cut merging at a glance

| Strategy | Tiering | Pseudo cuts | Cut merging | Concept PV measured |
|---|---|---|---|---|
| `full` | raise every frame one tier | kept | — | 18 sheets / 6912 tokens |
| `standard` | tier 1 pressed to 1/2 | kept | — | 5 sheets / 1920 |
| **`compact` (default)** | lower every frame one tier | kept | — | **3 sheets / 1152** |
| `skim` | **all 1/8** | **off** | **0.35 s** | **1 sheet / 384** |
| `brief` | **all 1/8** | **off** | **auto-widens until one sheet fits all** | **1 sheet / 384** |

`skim` is new: whatever tiers were computed, everything presses to 1/8; integral pseudo cuts off; during scanning, near-neighbour cuts merge at 0.35 s
(59 cuts → 52). A 90-second PV reads **all 53 shots in one 384-token sheet** —
enough to recognize "what the picture is and whether the shot changed", not subtitles or faces.

`brief`: spacing **auto-widens** (×1.3 per round) until the whole span fits one 1/8-tier sheet (≤56 cells).
The Cangye (沧野) clip, 5 minutes: 150 cuts → **50 cuts (gap 3.6 s) → 51 frames → one sheet, 384 tokens**.

### The tier map `tierMap` (for the model to tune itself)

`strategy` is six presets; `tierMap` is an **arbitrary mapping**:

```js
video_storyboard({ input, tierMap: { 5: 4, 6: 4, 7: 4, 8: 4 } })
```

Applied after `strategy` (the last gate), keys and values are tiers 1..8:

- **Untouched tiers pass through unchanged** (not "deleted")
- Several tiers mapped to one = merged visual size (`{5:4,6:4,7:4,8:4}` treats all fast-cut tiers as 1/4)
- Filler frames (`tier 0`) take no part in the mapping; out-of-range keys and values are ignored
- The manifest echoes `tierMap=1->1,2->1,...`, so whether it took effect is visible at a glance

Measured on the concept PV with the same cuts: default 5 sheets at 79.4% (tiers 1/2–1/8); mapped to 1/1–1/4 it is **still 5 sheets with fill at 99.7%** (each sheet 98–100%).

### zoom got fixed too

`minFrames: 4` + `uniformTier: 'auto'`: a 23-second long-take window may contain not a single cut,
it used to return just one full-size sheet; now at least 4 frames are guaranteed, with tiers unified to `ceil(√n)` (n frames tile √n×√n into one sheet).
Measured: a 23-second window → one sheet of 5 frames, each cell 267×150 (shot-level detail), fill 83%.
- Numbering runs **continuously across sheets** (`seq + 1`), and each cell's manifest line carries its `k=` tier

### Misc

- **Integral pseudo-cut frames drop +2 tiers** (`tiers.MARK_BOOST`): a real cut is "the shot changed", a pseudo cut is "it kept changing until enough accumulated" —
  the latter has no hard boundary and one frame stands for little, so it gets smaller cells. Applied before `applyStrategy`.
- **Frame / sheet counts uncapped by default**: `maxFrames` and `maxSheets` default to 0 = unlimited.
  A long feature with thousands of cuts means thousands of frames and dozens of sheets; the cost (decode time + tokens) is the caller's to bear;
  Only when a number is given does it shrink by "merging the shortest segments". Measured on 120-cut material → 121 frames → 2 sheets, no longer truncated at 96.
- `scanGap` defaults to **0** (no scan-time minimum gap): fast cuts should not be merged at the scanning stage
- `pick` defaults to **`mid`**: each cell is only 100–800 px, and a sharpness best-of-three buys no visible gain
- zoom pins `strategy:"quality"` + `maxSheets:1` — it is the "see it clearly" tool
- Manifest additions: minimum cell size and readability, tier histogram, occupancy, integral sample-point count
- Tests 287 → 444, with new `tiers.test.mjs` (17) and `pack.test.mjs` (10)

## [0.5.11] - 2026-11-01

> `0.5.10` is deprecated: it carries the crash from the first entry below — do not install it. All of its content is merged into this version.

### Fixed — `cannot get property "attachments" without inject`

User-reported (Win10 / DSH 0.2.1-rc.3 / Node 24.21): from 0.5.9 on, the storyboard tools threw this immediately; rolling back to 0.5.3 made it go away.

The root cause is that the 0.5.9 fix for "installing the plugin hangs" **changed only half of it**: `attachments` was removed from `inject` (cordis's
`inject` is a hard dependency — a missing service keeps `apply` from ever running), but the access sites merely gained a `?.`:

```js
const saveImage = ctx?.attachments?.saveImage;   // looks like a runtime probe, but still blows up
```

cordis's `ctx` is a Proxy: when a service is not declared in `inject`, the `get` trap **throws outright** with
`cannot get property "xxx" without inject`. `?.` only guards `null` / `undefined`, **it cannot guard against a throw**.

Now everything goes through `serviceOf(ctx, name)`: it prefers `ctx.get(name)` (cordis's proper accessor for optional dependencies,
  returning `undefined` when unregistered), and only on older hosts falls back to property access with the whole thing wrapped in `try`.

- The two access sites in `src/tools/shared.js` and `src/tools/subtitles.js` switch to `serviceOf`
- `test/service-optional.test.mjs` pins it with a Proxy that "throws like cordis does": `serviceOf` contains the throw,
  and the tool returns a readable error (`no \`attachments\` service`) instead of the host's internal wording

### Transcript as a separate pass (`./transcript-pass`)

The four-level transcript decision (`transcriptFile` → site CC → embedded track → local ASR) used to
be inlined in `pipeline.js`, so anything that wanted *only* the text had to run the whole scan.
It is now its own module and the pipeline calls into it — same judgement, one implementation.

- **`resolveTranscript()`** — the inlined block, extracted verbatim. `pipeline.js` lost ~130 lines and
  keeps only its accounting (`asrLife` / `asrSeconds` / `asrCached`).
- **`prefetchTranscript({ input, from, to })`** — the text for an arbitrary window, no pictures.
  Resolves the input to local media (sharing the download cache with the picture pass), probes audio,
  then: site CC → per-film cache → ASR. A window that is already covered by the cache returns in
  milliseconds and never wakes the ASR backend.
- **`formatManifest(..., { omitTranscript: true })`** — cells keep their times but drop their
  sentences, and a single line says where the text went. For callers that already sent the words
  separately; repeating them costs ~50% more tokens (17k vs 26k over 2 hours).
- **Per-film transcript cache keeps the widest coverage** (`MAX_RANGES` 24 → 48). Segment-wise
  prefetch on a 3-hour film would otherwise evict the opening from the front.

## [0.5.9] - 2026-11-01

Fixes a wiring problem that **could hang the host** (user reports of "DSH freezing while installing the plugin / service").

### Fixed

- **`inject` no longer declares `attachments`.** cordis's `inject` is a **hard dependency**: if the service is not ready, `apply` is never called and
  the plugin stays stuck at "loading" forever — what users saw was the app hanging right after installing the plugin, with nothing in the logs.
  `attachments` is used in only two places (submitting storyboard sheets / the subtitle long image); it now becomes a **runtime probe**: with it, images go out;
  without it, a readable message is returned instead — the tools still register and stay usable.
- **`apply` gains a 15-second watchdog.** The host waits for every plugin's `apply` at startup; if one await inside never resolves
  (typically resolving a host package path hitting a broken link), the whole app sticks on the startup screen. On timeout it gives up registering and hands back an empty disposer —
  worst case is a plugin that cannot be used, not an app that will not start.
- The watch-along package (`dsh-watch-together`) shares the same wiring and was updated in sync (unreleased).

### Tests

- Asserts that `inject` declares only `tools`;
- A regression asserting that when the host has no `attachments` service, `apply` still succeeds and all 5 tools register normally;

## [0.5.8] - 2026-11-01

### Fixed

- **The cache key omitted `minGap`** (stumbled into while debugging cut parameters tonight): the `cacheKey` covered only file/window/threshold,
  not `minGap` — hence "raise the threshold floor from 12 to 20 and the cut count goes up", because what came back were cuts computed under old config.
  `minGap` is now in the key (the other call site also gained `scanGap`), with a regression test. `CACHE_VERSION` 22 (the first run after upgrading re-scans once).
- Merged 5 community PRs: in-window OCR's `-ss` no longer stacks `winStart` (#45), cache hits read back `meta.json` (missing `readFile` import),
  CLI `--detail high` actually turns on OCR (#44), `fixed=0` no longer goes silent in the manifest (#46), sentence-level ASR/OCR alignment (#46).

### Performance

- **Scanning is 1.8× faster** (1080p / 5 min / 7483 frames: 6.0s → 3.3s). Two switches:
  - `scale=…:flags=area`: scaling 1080p → 64×36 with the default bicubic costs 2.9s, nearly half the whole scan;
    area is a box average, and at such extreme downscaling its low-frequency behaviour matches bicubic — verdicts unchanged (all 6 false-cut classes still at 0, recall unchanged).
  - `-skip_loop_filter all`: scanning only needs thumbnails; h264/hevc deblocking detail is invisible at 1/30 scale,
    yet costs about 17% of decode time. A harmless no-op for other codecs.
  - The remaining time already sits on the **decode floor** (raw ffmpeg on the same command: 3.27s). Going faster means changing algorithms (frame skipping / multiprocessing),
    and measured two-process concurrency yields only 16% (ffmpeg already saturates ~5 threads) — not worth it.
- Two O(n²) spots removed from `decideCuts`: the neighbourhood test now binary-searches the time window, and nearest-neighbour looks only at adjacent events.
  Microbenchmark (60 min / 90k frames): 380ms → **45ms**, fine-pass tier 473ms → **22ms**; verdicts identical item by item.
- **Deleted the two sets of "diagnostic fields", `spread` (changed area) and dHash**: added to guard against false cuts, they ended up unusable as a gate in practice,
  yet forced an extra 16×9 summed-area pass and a fingerprint inside the per-frame hot loop. `scorePairDetail` is deleted outright; the scan loop returns directly to
  `scorePair` (one fewer full-frame traversal, two fewer stats fields, a smaller cache).
- Deleted the never-referenced `src/flicker.js` (104 lines) and two dead exports (`__resetPythonCache`, `scanBandChanges`).
  `checkBiliLogin` / `looksLikeVideoUrl` / `waitForPort` / `configuredLaunch` look unused but the **watch-along package** uses them — kept.

## [0.5.7] - 2026-10-31

This release reworks the **scale consistency** of cut detection and completes the "false cuts" half of the test suite.

- **Thresholds are now computed on the raw scale.** Since 0.5.5 scores are brightness-normalized, but thresholds still took a percentile of the normalized score —
  inflated dark-scene scores dragged the whole percentile threshold up (MAD concept PV: 47 → 79), so **real cuts in bright scenes fell below the gate**.
  Measured: the cut at 22.25 s has the same frame and score (48) in both versions — kept by 0.5.4, dropped from 0.5.5 on. Thresholds now use raw scores
  while comparison still uses normalized ones (`rawScore×gain > rawThreshold`): bright scenes return to 0.5.4 behaviour, dark scenes stay rescued.
  The fine pass's two gates (`PER_FRAME_MEAN`, `minScore`) also move back to the raw scale.
- **A fine-pass cut must reach 3/4 of the coarse threshold.** Judging only by "the window's low percentile" reads 2–4-point jitter as cuts
  (on the PV, sampled at 23.9/24.0/35.9/55.0 and confirmed to be redraws within one shot).
- **A new "neighbourhood keeps moving" guard**: a real edit goes quiet → hit → quiet, while whip pans / constant-speed camera moves are equally noisy before and after the cut.
  If ≥60% of frames within ±0.06–0.15 s around a candidate score above half this cut's score, the candidate is vetoed; when cutting is dense enough that one lands every 2 frames, the guard skips.
- **Six new false-cut test materials** (local change + on twos, handheld micro-shake, push-in, particles, fast whip pan, constant camera move),
  currently detecting 0/0/0/0/1/0 cuts; recall unchanged (hard cuts 9/9, dark scenes 7/7, letterbox 9/9, fast cuts 9/11, local sudden change 1/1).
- **Cut-by-cut alignment with 0.5.4** (MAD concept PV, 90 s / 24 fps / 1080p): 39 in common, 13 extra here (scores 43–139; sampling confirms real edits
  that 0.5.4 missed), 5 missing here (46.5 / 47.1 / 53.8 / 62.7 / 63.7 — all real cuts on inspection, but wedged inside dense stretches and merged away by the 0.35 s gap).
  52 cuts total. Loosening the guard to 75% would recover 2 of them but also takes extreme-whip-pan false cuts from 1 back to 2, so it was not adopted.
- `stats` gains two diagnostic fields: `spread` (changed area over the 16×9 blocks) and `raw` (the pre-normalization score).
  `spread` is **diagnostic only, never a gate**: real dark-scene cuts measure spread 0.02–0.10 — gating on it would crush dark-scene recall to zero.

## [0.5.6] - 2026-10-31

A patch sent back within hours of 0.5.5's release by a real animation PV: **cut detection treated animation "on twos" as cuts**.

- **The fine-pass (`refineCutsByWindow`) acceptance threshold reverts to the absolute 25**, not a "window-relative baseline".
  In 0.5.5 it became `max(6, 3×window median score)`, meant to rescue dark-scene fast cuts (mean cut score 19.3, in-window norm 4.1),
  but on frame-by-frame animation it collapsed across the board: the MAD concept PV (Memory Administration Bureau) went from 44 cuts to 122; stepping through before/after frames of 8 sampled new points,
  6 were a different drawing within the same shot (a coin spinning in hand, a white silhouette posing).
  Adjacent-frame difference as a signal **cannot separate** "a whole-frame scene change" from "a local redraw", and tuning thresholds just wobbles between the two —
  loosening it requires spatial evidence first (how many blocks/pixels changed); deferred to the next version.
- **A new "frame-by-frame animation" guard**: in windows not flagged "every frame changes heavily", cuts found by the fine pass must be at least 3.5 frames apart,
  otherwise they are rejected. A change every 2 frames is animation craft, not editing.
- `CACHE_VERSION` 9 → 10 (the verdict changed; old entries' cuts would scatter).

Measured (MAD concept PV, 90 s / 24 fps / 1080p, same CLI args): **0.5.4 = 44 cuts → 0.5.6 = 74 cuts** (0.5.5 had reached 122).
The surplus concentrates in two fast-cut stretches: among the 21 cuts at 52–58 s some are real scene changes and some are redraws within a shot,
spot checks cannot tell them apart; more than 0.5.4, fewer than 0.5.5. **The count has not returned to the 0.5.4 figure**, because normalization inflates dark-footage scores
by 1.6×, and the two gates "every frame changes heavily" (`PER_FRAME_MEAN=30`) and `minScore=25` sit on the inflated scale where
they trip more easily. Truly separating "whole-frame scene change" from "local redraw" needs **spatial evidence** (how many blocks/pixels one frame changed),
which is left for the next version — stop papering over it with thresholds.

## [0.5.5] - 2026-10-31

Three lines advance together: **the cut-point criterion changed its basis** (dark scenes / letterboxing / dissolves / fast cuts no longer systematically missed), **layout decisions converge on
`planLayout()`**, plus a batch of fixes for "silent failures" (dialogue vanished, the strip empty, several sheets read as one timeline) —
none of that last class raised an error; every one was found only through user screenshots.

### Fixed

- **Split video/audio streams are now merged by the plugin itself instead of relying on yt-dlp to find ffmpeg** (the real root cause of #43).
  When yt-dlp cannot find ffmpeg it prints one warning line and **silently degrades to a video-only download** (exit code still 0),
  so a 26.5MB `video.<id>.mp4` ends up picture-only with `video.f30280.m4a` lying beside it all alone —
  while the manifest claims "this film has no sound". Now: if after download the finished file lacks an audio track but a track file sits next to it, the plugin merges them with **its own ffmpeg**
  via `-c copy` (a few seconds, no re-encoding), writes `audioMerged` into the manifest, and only errors when merging fails.
  Also drops `--no-warnings` (that warning line was the only on-site evidence), and when audio is missing yt-dlp's own words go into the manifest.

- **The manifest always states whether an audio track exists**: `<storyboard … audio="present|absent">`.
  Previously `transcript="no-key"` read easily as "this video has no sound", when it only means "no key configured, nothing was ever listened to".

- **No audio strip is drawn when there is no measurable loudness.** For an all-silent span (or unmeasured loudness) that 20–70px band is blank space,
  pointlessly occupying the canvas — it is now skipped and traced as `strip:skipped`. The criterion is loudness, not dialogue:
  a film with dialogue but no ASR configured still benefits from the waveform (`hasAudibleSamples` in `audio.js`).

- **A time header is added atop every sheet** (`0:00-4:35 1/3`). With multiple sheets the model easily chains them into one timeline —
  the cells carry only globally increasing indices, which reads even more like "cell 12 of one long image". The header reuses the same dot-matrix glyphs (no font file introduced),
  and its height is **deducted in advance** inside `layoutCanvas`, so "total sheet area <= budget" still holds.

- Wording: the project's name for the third-party video site is unified as **C站** (README / docs / manifest / comments).
  In code, `bilibili.com` remains only in **functional places** — link recognition / calling the site's API / cookie domains.

### Changed

- **The cut-point criterion changed its basis** (dark scenes / letterboxing / dissolves / fast cuts no longer systematically missed). `scorePair`'s output is unchanged;
  what changed are two things around the verdict: at scan end scores are normalized by brightness (`gain = clamp(160/meanV, 1, 3)`) and compensated by the black-bar ratio
  (`/ (1 - blackBarRatio)`); suppression changed from a fixed 0.35 s window to "first cluster consecutive frames into one cut, then set the radius by content".
  A 0.4 s long-lag curve was added for gradual transitions (dissolves / fades). Measured on synthetic material: dark scenes 0/7 → 7/7,
  2.39:1 letterbox 7/9 → 9/9, 1 s dissolve 0/3 → 3/3, 0.32 s fast cuts 5/11 → 9/11 (fine pass 11/11),
  hard cuts and whip pans unchanged. The cost is +7% scan time. `CACHE_VERSION` bumps to 6; old caches invalidate automatically.

- **Layout decisions converge on `layout.planLayout()`** (`layout.js`: pure arithmetic, zero IO, 7 invariant unit tests).
  The three layers — splitting cells / placing cells / selecting frames — used to be scattered through the pipeline; now only orchestration and IO remain there (987 lines).
  Behavioral changes concentrate on "sheet count decided by frame count" (no longer greedy splitting) and dark stretches occupying their own cells.

- `refineCutsByWindow`'s acceptance threshold changes from the constant 25 to a window-relative baseline (`max(6, min(25, 3×window median score))`) —
  dark-scene fast cuts average a cut score of just 19.3 with an in-window norm of 4.1, and the old constant threshold rejected every fine-pass result.

- **`bin/asr-check.mjs` did not honor "loopback addresses need no key" and never started the service managed by `manage.start`** (#41).
  It judged "can it transcribe" via its own `ASR_DEFAULTS.fileKey || process.env[keyEnv]`, while the tools use
  `canTranscribe()` — in the same environment the script said "no key configured" while `video_storyboard` ran fine;
  and since the script never imports `asr-lifecycle`, a configured `manage.start` never brings the service up either,
  so anyone troubleshooting via step 5 of `doctor.mjs` hit both walls in a row ("no key" and then `ECONNREFUSED`).
  Fix: the check is now `canTranscribe()` (loopback without a key still sends the request, just without an Authorization header),
  transcription calls `ensureAsr()` to start the service on demand (started services exit per `idleMs`), and connection failures produce plain language instead of a stack trace.

- **"Audio track lost" and "there never was one" were indistinguishable** (#43). The check only looked for an `acodec` among `-J`'s `formats`, and
  **on a cache hit it trusted `meta.json` blindly** — meta written by older versions lacks the `audioMissing` field, so
  "yt-dlp never merged" was reported as `no audio track: grid is visual only`; and because the stale cache
  only invalidated when ffmpeg resolved to an absolute path, the sound-but-no-picture record could keep being served.
  Fix: the verdict now comes from **disk evidence** (a leftover `video.<id>.m4a` beside it means the merge never ran, regardless of formats),
  cache hits are re-judged too; when no absolute path is available, `resolveMediaBinary()` resolves ffmpeg once more
  instead of forever using the snapshot taken at module load.

- **`docs/CONFIG.zh.md` assumed the reader already had `server-sherpa.py`** (#42). The repo contains no such implementation
  nor its provenance, so anyone following it got stuck on "file does not exist". Two more pitfalls patched along the way: sherpa-onnx **2.x** renamed
  `add_punct()` to `add_punctuation()`, and "when punctuation fails, fall back to unpunctuated text and still return 200"
  (otherwise a cosmetic step can take down the whole dialogue chain). §1 now states plainly **this plugin ships no server**, and a new §7.1 lists three options.

- **Hard-subtitle correction (`detail: high`) had never actually worked since its release** (#39).
  `src/storyboard/ocr.js` assembled the bridge script path as `src/storyboard/ocr_bridge.py`, while the file lives at `src/ocr_bridge.py` —
  the only reference site in the whole repo — so every call hit `ENOENT`. Worse, `runBridge` resolves **ENOENT, timeouts and Python crashes**
  all to `resolve(null)`, the caller reports everything as `detect-failed`, and "the script was never even opened" looked like "no subtitle band detected".
  Fix: the path walks up one level; failures return a structured reason (`bridge-missing` / `interpreter-missing` / `bridge-timeout` /
  `bridge-crashed` / `bridge-bad-json` / `bridge-error` / `no-band`), written straight into the manifest, and
  with `DSH_OCR_DEBUG=1` the stderr is printed as well.
  Consequently `video_subtitles`'s `bandSource` can now genuinely be `detected` (it used to be `default-bottom` forever).

- **Band detection mistook banners at the top of the frame for subtitles.** The only criteria were "width > 35% + confidence > 0.55",
  which platform promo banners satisfy equally well, so the band stretched to `[0, 1]` — the whole frame, cropping nothing (measured on a 1280×720 frame:
  banner at y≈77, real subtitles at y≈654). It now **prefers candidates in the lower half of the frame (centre y > 0.5)**,
  falling back to the full frame only when the lower half has none — films with top-placed subtitles (Japanese vertical text, top ticker bars) are unaffected.

- **The criteria themselves were mis-calibrated too**: `width ≥ 35%` was set from "platform banners", while real subtitles measured only **26–30%**
  (a bilingual subtitle frame at 1280×720: Chinese w=26.4% h=7.6%, English w=30.4% h=6.2%), so both real subtitle lines in one frame
  were cut and the band always fell back to the default. It is now `width ≥ 18%` **plus height ≤ 15%** —
  height is the reliable discriminator: in the same film, on-screen titles/poster text boxes measured 31–83% tall, subtitles only 6–8%.

### Added

- **Support for `rapidocr` 3.x** (the mainline on PyPI now). The old package `rapidocr_onnxruntime` hard-wires
  its `requires-python` to `<3.13`, so it **cannot even be installed** on Python 3.13; the new package's constructor takes only
  `config_path`/`params`, `use_det=False` moves to per-call arguments, and it returns a `RapidOCROutput` object
  (`.txts`/`.scores`/`.boxes`). The bridge script accepts both packages and normalizes the return shape to `[(box, text, conf)]`.

- **`ocr.python` in `~/.dsh/video.json`**: choose which interpreter runs OCR.
  The desktop host cannot read environment variables set via `setx`; without this entry the only option was installing into the venv from `asr.json`
  — which mixes the dependencies of two models. When unset it falls back to `DSH_OCR_PYTHON` → `asr.json` → PATH.

### Changed

- **"No Python able to import rapidocr" is no longer cached forever**: failures are now cached for 60 seconds.
  Previously, after installing `rapidocr-onnxruntime` you had to **restart the whole DSH host**, or it stayed `no-python-with-rapidocr` forever,
  with nothing in the error hinting at that cause. Now it takes effect automatically within a minute of installing.

## [0.5.4] - 2026-10-31

This release fixes exactly one thing: **parameters no longer let people trade "smaller cells" for "a bigger cover area"**.
Origin: a real feedback report — skimming a film at `cells:16`, each cell was 286×118, the model could only see colour patches,
then invented the plot from those patches — and the manifest said nothing about it.

### Changed

- **`size` is split up; one knob no longer binds three quantities.** Now:
  - `budget` governs only "how many pixels per sheet" (default **1.2M**, ≈700 vision tokens; 640k ≈390, 1.65M ≈990);
  - `need` governs "how clearly you want to read" (`shot` 160×90 / `scene` 320×180 / `text` 480×270);
  - `maxPerSheet` is derived from the two above but can also be set explicitly; `quality`/`scanHeight` still override download quality separately.
  `size` remains an alias of `budget` (small 640k / medium 1.2M / large 1.65M) and no longer affects cell count or download tier.
- **Default budget 640k → 1.2M.** At 9 cells, 331×184 becomes 456×254. The cost is roughly 390 → 700 tokens per sheet;
  pass `size:"small"` or `budget:640000` explicitly to save tokens; the manifest spells out both readability and cost.
- **`cells` is no longer silently rewritten**: layout padding, tail-segment merging and dark-cell yielding all land in the manifest's `adjusted=`.
- **With `from` > 0 and no `to`, it no longer scans to the end**: a 300-second segment is assumed by default (changeable via `segment`).

### Added

- **`segment` (SEQUENCE auto-advancing segments)**: `video_storyboard({ input, from: 0, segment: 300 })`
  covers only the first segment, and the result ends with an echo of `segment 5/22 · 22% watched · 82 min left · next: from=1500`;
  pass that `from` back for the next one. The caller no longer tracks time itself, and is less likely to stop mid-way and forget.
- **Three new manifest lines**:
  - `cell=421x237 (scene)` — the actual per-cell size and which tier it can read;
  - `cost: 2 image(s) × ~737 = ~1474 vision tokens · ASR 192 s` — cost is reported as "image count × tokens + ASR seconds",
    no longer CPU seconds;
  - `!! cells are 286x118 — below what you asked for (text: 480x270…)` — **raises the alarm by itself when things are unreadable**,
    plus three actionable fixes (fewer cells / bigger budget / use zoom).
- **Per-film ASR transcripts persisted and reused**: results are stored in **absolute time** at `<cache>/transcripts/<file>.json`,
  and as long as an existing segment fully covers the requested window it is sliced out directly — a zoom looking back at 20 seconds inside an already-transcribed span no longer re-runs ASR,
  nor spins up the local model just for it. If the backend (model / chunk length / hotwords) changed, nothing is reused.
- `transcript:"off"` now gets its own label; the manifest states "this was turned off deliberately, not that nobody speaks in this film".
- When a single call produces more than 8 sheets, the manifest notes "this is a wide pass; for narrative content SEQUENCE is cheaper and spoils nothing".

### Fixed

- **`cells:1` really does give one frame**: the old in-cell splitting assembled it into a 2×2 (4 moments per cell),
  while the manifest still said "1 cell" — the model believed it was seeing one frame.
- **`maxPerSheet` used to affect only the "suggested cell count"**: actual sheet splitting was still hard-wired to 16, so the parameter looked effective but was not. Both places now share one value.
- **The token figure is no longer hard-wired at 384**: it is computed from the host's 42px grid using the actual output size (a 1.2M image is about 700).
  The old figure only held for 640k and made the model think "asking for a few more sheets is cheap".
- **#37: the cell table no longer adds the window start twice.** `t_start` was already absolute (both paths in `planRanges()` add
  `winStart`), and `saveCells()` added it again → after `from>0` or zoom, `video_zoom({cellId})` jumped to
  the 2× position. The wrong "t_start is window-relative" comment was corrected too, and `cells.json` records gain `v: 2`, so
  `lookupCell()` rejects old tables, so records already polluted on a user's machine invalidate automatically.
- **#38: hotwords/language join the cache key.** The old key used the call argument `hotwords ?? ''`, which fell back to `asr.json` when nothing was passed —
  changing hotwords still hit the old cache, and the new per-film reuse amplified that into "every window hits the old cache". Everything now goes through
  `asrBackendId()` (`asr2|baseUrl|model|language|maxChunk|transcript|hotwords`),
  the key and `transcribeLong()`'s actual arguments share one resolved value; the `asr2|` prefix naturally invalidates old caches. `terms` still stays out of the key.

### Docs

- The `video_probe` reading advice was rewritten: **narrative content defaults to SEQUENCE** (`from` + `segment`),
  STRUCTURE is explicitly marked "only for identifying what kind of film this is / when you already have spoiler clearance", and the old
  `cells:16, sheets:4` recipe was deleted — that is exactly where the 286×118 came from.

## [0.5.3] - 2026-10-31

### Added

- **`quality` (`low` / `medium` / `high`, CLI `--quality`)** — goes straight at the "can't read it" feedback.
  In URL mode the grid sheet is assembled from **the downloaded copy**, which was hard-wired to 360p: a 4K source downscaled to 360 then split 2×2 (123×68),
  characters and details all mushy. Now `low`=360p / **`medium`=720p (default)** / `high`=1080p.
  Local files are unaffected (the original is always read). `scanHeight` stays as the precise override.
- The FAQ gained two "about money and clarity" tables: a **price table** (one image = 384 tokens ≈ ¥0.011,
  cell count does not affect price) and a **clarity table** (size / time cost / when to pick which tier), letting people weigh it themselves.

### Changed

- **Default download quality for `video_storyboard` raised 360p → 720p.** The cost is roughly a ×3 download size for links,
  in exchange, "the characters become legible". Pass `quality: "low"` explicitly if it feels slow.
- `quality` **only affects board**: zoom has the 1080p direct-link path, where its `scanHeight` is merely a local fallback —
  raising it would just make every zoom download an extra, unused 720p copy.
- The README tool table was updated from 4 tools to 5 (adding `video_subtitles`).

### Docs

- **"No ASR configured = you can only describe pictures" is now stated where it cannot be missed.** FAQ Q1 and the README both gained a comparison table:
  Without ASR, asking "what did she say" can only be answered "there is no text in the picture"; with it configured you get the exact words and second marks.
  Local ASR is free, offline, and takes ten-odd minutes to install once — set it up once and every film benefits.

## [0.5.2] - 2026-10-31

### Added

- **`video_subtitles` (the fifth tool)** — crops the hard subtitles out of the picture line by line and stacks them vertically into one tall image,
  with a timecode for each. It fills the one area none of the previous four tools covered: they all take frames by **time**,
  nothing did "crop the same region across time and stitch it back together".
  Real use case: films with no subtitle track that ASR also cannot transcribe (PVs / singing / bilingual stylized titles). Measured: that 92-second PV
  transcribed only 4 segments / 35 characters while the picture holds a dozen-plus lines — for that kind of film you can only look.
  - Subtitle band: explicit `band` > OCR detection > default bottom 16% (0.82–0.98)
  - `times` accepts only **reliable** timecodes (subtitle track / `video_locate`); ASR timecodes are never used for alignment
  - **Serial** cropping (one ffmpeg at a time) — parallel runs collide with `0xC000012D` (commit-memory limit exceeded)
  - Output JPEG q=4: the same sheet drops PNG 1804KB → **182KB**, characters still legible

### Changed

- Default subtitle band 26% (0.72–0.98) → **16% (0.82–0.98)**: measured, characters sit at 87% (Chinese) / 92% (English), so most
  of the original band was mostly empty picture.
- The `band` documentation gained measured reference values (single line 0.86–0.98 / bilingual 0.82–0.98 / top-placed 0.02–0.14 /
  centred lyrics 0.40–0.60), and states plainly "adjust it yourself from what you see in the image".

### Verified (no code change — a clarification)

- **ASR was not broken.** The same paraformer-zh: the Cangye (沧野) clip (has speech) 60 s → 10 segments / 280 characters / 4.67 chars per second;
  official PV (singing) 92 s → 4 segments / 35 characters / 0.38 chars per second. The difference is the material, not the code.
  Singing + pure music + multilingual stylized text are blind spots for speech models by nature (same root as "speaker diarization not done").

## [0.5.1] - 2026-10-30

### Fixed

- **yt-dlp installed via pip on Windows was never found.** `findPipScript()` used `readdir()`, but the file's top
  only imported `readFile` — `readdir` was `undefined`, and after the ReferenceError a
  `catch { continue }` swallowed it, and the function **silently returned null**. So of `discoverYtdlp()`'s three candidates
  (`DSH_YTDLP_PATH` / PATH / pip Scripts) the third was permanently dead, reporting `yt-dlp not found`.
  PATH and `DSH_YTDLP_PATH` both worked, so the bug was never recognized as "a code problem";
  it was read as "the user did not set environment variables". After the fix, scanning really does find
  `%APPDATA%\Python\Python313\Scripts\yt-dlp.exe`.
- Added `test/ytdlp-discovery.test.mjs`: null when the directory does not exist, finds `Python3xx/Scripts`, and returns null
  when the directory exists but has no binary — locking in that "not found" must be a return value, never a silent crash.

## [0.5.0] - 2026-10-30

### License

- **MIT → Apache-2.0.** The goal is stronger copyright protection for the code (attribution must be preserved) while everyone may still freely use,
  modify, and even commercialize it. Versions previously released under MIT remain MIT; derivatives already produced are unaffected.
  Adds a `NOTICE` stating the boundaries: no hosting/redistribution of content, cache is local-only and temporary, no paid-content or DRM circumvention, no bulk scraping.

### Added

- **`video_storyboard`'s `tileFirst` (CLI `--tile-first`)**: trade cell count for resolution.
  A 4×4 layout gives 247×137 per cell, and splitting into 2×2 leaves only 123×68 — fast-cut footage cannot even produce a two-up grid at that size;
  dropping to 9 cells (3×3 layout) gives 331×184 per cell, which works both split to 2×2 and to 3×3. **A trade-off, not an optimization**:
  on MAD02 (Memory Administration Bureau) it drops the picture count from 113 to 51, so it is off by default.
- **`audio.rhythmProfile()`**: tells "speech or soundtrack" from the dominant modulation frequency of the energy envelope (see below).
- The text manifest and JSON manifest now carry `audioClass` / `musicBasis` / `musicDetail` / `cell.meanMotion` —
  **the basis for each verdict is handed over too** — only by seeing "because the envelope peaks at 4 Hz" can the model overrule it.

### Changed

- **The music-driven criterion switches from "loudness" to "rhythm".** The old `meanLufs > -18 && speechRate < 1` AND-ed together
  two quantities from different dimensions, so a pure-music piece with a quieter master was misread as "has dialogue" (an official PV at −18.4 just fell into the trap).
  Now three tiers of evidence: with dialogue → look only at dialogue density; without dialogue → listen to the dominant frequency of the 25 Hz energy envelope
  (speech 1–2 Hz, soundtrack 3–4 Hz); only when neither applies does it fall back to loudness as the last resort.
- **The subframe floor is judged per cell instead of one-size-fits-all by film type.** `meanMotion ≥ 3` allows double splitting (floor 110×56),
  `≥ 8` escalates to 3×3, anything lower keeps the whole frame. MAD02 (Memory Administration Bureau) used to be classified film-wide as "speech type", and not one of its 32 pictures got split.
- **2×2 and 3×3 mixed** (`busyMotion`): the busier a cell's content, the more it deserves fine splitting; quiet stretches keep big pictures.
  This makes one sheet readable as "where it is fast and where it is slow".
- **Integration sample points are no longer "denser for music films"**: `equivSeconds` for music-driven content goes 4 → 8. Cramming 9 segments into one 3-second cell was the source of duplicate frames.
- **Long cells are exempt from the cuts-per-second density gate** (`dur ≥ 12` passes): 8 shots in 24 seconds works out to 0.33 cuts/s,
  which used to be read as "sparse shots" and got only 1 frame.

### Fixed

- A 24-second cell with 8 shots got only 4 frames — floor / budget / sheet-splitting were coupled in three places, and changing any one alone was cancelled out by another.
  `frameBudget` 64 → 96 (frames are not tokens), `subBudgetFor()` scales by shot count, and the floor is relaxed to 110×56.
- **`Referer` is no longer hard-coded to one site**: it uses the URL's own origin (what an anti-hotlink check tests is precisely "did this request come from a page of that
  same site"). The risk-control retry also extends from only watching 412/567 to 429.

### Security / Compliance

- All site brand names are removed from the docs and `package.json`; the URL capability is phrased as "any site yt-dlp supports (confirm authorization yourself)".
- Code audit: no watermark removal, no DRM circumvention, no bulk scraping/crawling. The only occurrence of `decrypt` is in an **error message**
  (telling the user that Chromium's cookies cannot be decrypted and to export a file instead) — a refusal, not a bypass.


### Changed

- **The subframe floor is routed by content**: `200×112` was set for "text matters" material (talking head / subtitles / handouts), but as a blanket rule it also shut off every double split for fast-cut footage —
  a 90-second PV collapsed from 41 pictures to 9 and the blind "coverage" score dropped outright. Now music-driven
  (loud + almost no speech) gets its own `160×90` floor: a 3×3's 331×184 split to 2×2 gives 165×92, just over the line;
  a 4×4's 247×137 still cannot split. **No global drop back to 100×56** — that would blur subtitle material again. PV pictures: 9 → 30.
- **Filling empty cells must not add a sheet**: one more image is 384 more image tokens — that is not "same-token optimization".
  A lecture's `48 cells 3 sheets → 64 cells 4 sheets` is exactly this case; it is now rejected (`skip-fill-would-add-sheet`),
  staying at 48 cells / 3 sheets and **saving 384 tokens**. Same when dark cells would push past a boundary of 16: better to yield one cell of content.
- **Sheet splitting and rendering share one "frame measurement"** (`measureGroup()` in `measure.js`).
  Previously splitting used a hard-coded `250×140` to estimate how many frames each cell splits into, while rendering recomputed it from `layoutCanvas()`'s real dimensions.
  Once the subframe floor rose to 200×112 they were bound to disagree: `250×140 → k=1` (1 frame) while `505×312 → k=2` (4 frames) —
  `planSheetsByFrames()` claims to split sheets by frames but was actually splitting by a set of **wrong frame counts**.
  Now layout, per-cell k and total frames have exactly one answer; rendering consumes the measurement directly instead of deciding again on its own.
- **Dark cells are capped at 25%** (at least 1 cell, at most 4). A pure-black cell carries almost no information yet costs the same as a real frame:
  measured on a 90-second concept PV with six ≥2 s dark stretches — uncapped, 6 cells would draw black screens and half the sheet is black.
  Excess dark stretches merge into neighbouring content cells. PV dark cells: 4/9 → 1/9.
- **Subframe floor 100×56 → 200×112**: the criterion for splitting changes from "can tell different shots apart" to "can recognize the content".
  Measured (640×360 scan source, 640k canvas): a 4×4 split to 2×2 gives 123×68, a 3×3 split to 2×2 gives 165×92 —
  subtitles and UI labels are unreadable (blind-review readability scored 1–2). After the change, 3×3 / 3×4 / 4×4 never split,
  only a 2×2's 505×312 still splits (giving 252×156). **Fewer frames, each clearer, at the same token cost**.
- **Near-static material no longer splits cells by change amount**: when `p90 < 1` (handouts, surveillance, fixed-camera talking heads) it falls back to equal time division.
  Density-driven splitting assumes "more change deserves more looking", but for such material every cut point piles up on a few page-turn animations,
  measured on a 66-minute lecture: of 16 cells, 6 were the same page in different color schemes.

### Fixed

- **Empty cell slots are no longer wasted**: 13 cells in a 4×4 leave 3 black slots; black slots share the canvas and the tokens with real frames — leaving them empty is a pure loss.
  Cells are now padded up to the layout's capacity (13→16, 10→12); no black blocks appear in a sheet any more.
  Dark cells are booked before splitting (previously `contentTotal` did not subtract them, so the total inevitably overflowed capacity).
- **The text manifest and evidence flag dark cells**: `cell.dark` was written into the result but never read. The corresponding manifest line now carries
  `dark/transition — this stretch of the source is black or a transition, not a capture failure;
   titles or text may still be visible`, and `evidence.json` also carries `dark: true`.
  The wording avoids "no content": measured PV dark cells still contained logos and end credits.
- **The content quota between dark stretches is now distributed exactly** (`plan.allocateIntegerBudget`, largest-remainder method).
  Previously each segment took its own `Math.max(1, Math.round(share))`, rounded up one by one, and the sum could exceed the total cell count
  (measured: 24 cells computed as 25 segments); the surplus could only be absorbed downstream by "fill up" or "cut to capacity".
  Now the segment count always equals the total cell count, so "fill up" can no longer be triggered by this bias into filling ever more.
- `planInfo` adds `requested` / `trace` / `frames`: respectively recording "the cell and sheet counts the user asked for",
  "who changed what along the way (fill-up / dark cells taking extra slots / sheet re-splitting)", and "how many frames the planner expects to draw".
  `frames` is an acceptance-checkable quantity: in the manifest, Σ(cell.sub²) must equal it exactly (an e2e test watches this).
- `planInfo.cells / planInfo.sheets` are a snapshot taken **before** splitting; afterwards "dark cells taking slots / fill-up / frame-based sheet splitting"
  changed the actual values without writing them back — the manifest reported 12 cells / 1 sheet while 25 cells / 2 sheets came out. It now writes the final effective values.
- **The manifest's first line states the actual cell count**: it used to print `plan.cells`, which for multiple sheets only meant "cells per sheet"
  (64 cells / 4 sheets printed as `grid="16 cells x 4 image(s)"`), and for a single sheet, when clamped by the minimum gap it over-reported
  (user-measured: asking for 16 cells yielded 8, yet the first line still said 16). It now prints the actual value, appending `(asked 16)` when clamped.
- **Editing `asr.json` no longer requires restarting the host**: `ASR_DEFAULTS` was a snapshot taken at module load, so any config change meant restarting the whole DSH
  (reported by a user). It now keys off the file mtime and `ASR_DEFAULTS` became a live view — the next call picks up the change.
- **probe switches to callback-style `execFile`**: some hosts' `promisify` drops execFile's custom symbol,
  and returns only the stdout string, so reading `stderr.length` throws a TypeError — reported as if ffprobe itself were broken.

### Added

- **`node bin/doctor.mjs` (`npm run doctor`)**: one command checks ffmpeg / ffprobe / yt-dlp /
  ASR / cache directories, with each check followed immediately by "what is missing and how to fix it". Over half of user feedback turned out to be config, not bugs.
- **`docs/入门-五分钟.zh.md`**: a step-by-step tutorial that states "what you should see" at every step.
- **`docs/FAQ.zh.md`**: 17 entries, all from real feedback ("no sound", "stuck at ffprobe", "downloads get slower the longer they run",
  "minGap not working"…), each entry giving the reported symptom verbatim / the real cause / the fix.

### Added

- **Integration sample points (pseudo cut points)**: after scanning, the change rate is accumulated over time; once it reaches a threshold one sample point is recorded and the accumulator resets.
  These points are merged into every cell's `shots` as **extra segment boundaries**, so "where change accumulates, the material naturally gets more segments
  and more frames", while a static stretch adds no points at all and remains one whole frame.
  Threshold = the film-wide average change per second × `equivSeconds` (default 6 s; music-driven 4 s) —
  this is the only number audio-driving should ever move; cell and sheet counts are unaffected.
  Sample points **do not enter `cuts`**: the manifest's "N cut points" must be real cuts, otherwise it effectively tells the model "there is a cut here".
- **A dark stretch gets a cell of its own**: footage with luminance continuously below 12 for ≥2 s becomes its own cell (`cell.dark`),
  no longer squeezed together with the following logo/feature footage so that the sampled frame came out pure black.
- **rodt cell splitting**: each cell's length ∝ 1 / the local cut-point density (implemented as equal division of cumulative cuts),
  measured spread between the densest and sparsest cells is 4.6–5.5×, replacing density integration / equal division by shot count.
- **Sheets are split by cumulative frames**: pictures are laid out first, then each cell's `k²` contribution is accumulated over time until the budget closes a sheet.

### Fixed

- The `sheets` parameter was capped at 4, while the automatic mode could compute 5 or even 8 sheets from frame counts — **the automatic mode could do what the manual one could not**.
  The cap is now 1..16 (symmetric with `cells`); the automatic mode is not bound by it and stays governed by the frame budget.
- `spawnImpl: spawn` in `pipeline` — 0.4.4 did have this import (`import { execFile, spawn } from 'node:child_process'`),
  it was lost when the code split into `src/storyboard/`. Every run then hit a `ReferenceError`, swallowed by the outer catch into
  `asr-failed · spawn is not defined`, so transcription stayed empty throughout.
- `plan.pick()` declared only four parameters, so the fifth argument `musicDriven` passed by callers was dropped and stayed
  in the return value — "music films sample frames more densely" (`minMotion` 1.5→0.7) was written down but never once took effect.
- The scan cache did not store `darkRuns` → on a cache hit the dark stretches merged back into content cells, and the same film produced different sheets on the first and second run.
  (`CACHE_VERSION` 3 → 4; old entries invalidate automatically.)
- `planSheetsByFrames` was greedy, so the last sheet often ended up with only one or two cells: measured, 18 cells split as 16+2,
  the 2 cells laid out by `bestLayout` as a 1×2 (a vertical slab of 715×843), each cell occupying 707×396.
  Now the sheet count is computed first and the cells distributed evenly: 18 → 9+9.
- **Long, quiet material was severely undersampled**: the cell count was computed only from "8 shots per cell", so a 66-minute lecture
  (150 cuts) computed 19 cells → talking-head downshift → **12 cells to cover 66 minutes** (5.5 minutes per cell).
  A backstop of "no cell longer than 90 s" is added (and never more cells than there are shots); even the talking-head downshift may not go below it:
  the same film now yields 16 cells × 3 sheets (82 s per cell). Fast-cut material is unaffected — its shot-count basis was already larger.

## [0.5.0] — 2026-10-30

### BREAKING — co-watching is now a separate package

`video_watch` / `watch_together` **is no longer in this plugin**. It is its own package,
**`dsh-watch-together`**, starting at `0.1.0`:

```bash
npm i dsh-watch-together        # this also installs dsh-video-storyboard
```

Why: the two are different products. One turns a video into a citable grid; the other follows the
user's playback position and keeps talking. Bundling them meant `dsh-video-storyboard` carried a
Windows SMTC probe, a chat server, an HTTP page and a speech seam that had nothing to do with
video recognition — and anyone who only wanted a storyboard got all of it.

This package now ships **four** tools: `video_storyboard`, `video_zoom`, `video_probe`,
`video_locate`. It has **zero** imports from co-watching, and never will — the dependency is
one-way (`watch → storyboard`).

Migration:

- **You used `video_watch` / `watch_together`** → `npm i dsh-watch-together`, then keep calling the
  same tool. The parameters are unchanged; only the package that provides it moved.
- **You only used the storyboard tools** → nothing to do. `dsh-video-storyboard@0.5.0` drops code
  you were not calling, and its four tools are untouched.

Everything that was in the `[Unreleased]` section before this release — the speech seam, the
path-loaded voice adapters, `examples/voice-edge-tts`, `examples/floating-chat`, the single text
stream, the `video_watch → watch_together` rename — moved with the feature and is documented in
`dsh-watch-together`'s CHANGELOG under `0.1.0`.

### Added

- **Seven more public subpaths**, because `dsh-watch-together` needs them to build a segment:
  `./board`, `./cache`, `./storage`, `./locate`, `./subtitles`, `./ytdlp`, `./python`,
  `./browser-time`. They were always there as files; now they are a stated contract.
- **`test/schema-audit.test.mjs` now audits this package only.** The same audit exists in
  `dsh-watch-together` for `watch_together`, including a check that the entry point never
  registers a `video_*` tool.

### Kept on purpose

- `boardOptions()` still accepts `kind: 'watch'` (5 cells, `minGap: 0.5`, `adaptive: false`) —
  `dsh-watch-together` calls it for those numbers instead of keeping a second copy.
  `test/board.test.mjs` pins the values.
- `cache.js` `PROTECTED_FILES` still protects `watch.json` / `latency.json` / `seen.jsonl` /
  `cells.json`. Both packages share one cache directory, so pruning from this side must not delete
  the other side's data.

### Removed

- `src/watch/` (27 modules), `src/watch_smtc.py`, `test/layering.test.mjs` (the import rule it
  enforced is now a package boundary), 22 test files, `examples/`, `scripts/watch-sim.mjs`,
  `scripts/watch-e2e.mjs`, `docs/WATCH.zh.md`.
- `scripts/start-edge-debug.cmd` moved to `dsh-watch-together/scripts/` — it exists to read
  `video.currentTime`, which only co-watching needs.

## [0.4.5] - 2026-10-30

### Fixed

- **The cell map was never written (video_zoom `cellId` never resolved).** `runStoryboard` ended with
  a bare `return {` instead of `const result = {`, so `saveCells()` and the final `return result` were
  unreachable dead code. It now assigns, awaits `saveCells`, and returns the result. `cellId` lookups
  were broken for every storyboard since 0.4.4.
- **Cell lookup by URL.** A remote video is addressed by URL but downloaded to a temp path; only one
  of the two was stored, so the other always returned NOT FOUND. `saveCells` now takes aliases and
  writes the same record under each.
- **`spikeCuts` local-window median used the wrong indices** when `lo > 0`
  (`slice(i - lo + 1, hi - lo)` indexes the whole array, not the neighbours), so a real cut could be
  dropped.
- **C站 DASH audio (PR #19, issue #18).** `formatSelector` now requires `[acodec!=none]` on the
  progressive branch, and `fetchMedia` hands yt-dlp our ffmpeg so video+audio actually merge. The
  manifest now separates "unmerged-dash" from "silent source" — cookies do not fix the former.
- **`paused` false positives.** It was read straight from the DOM, and reported paused while the video
  was playing (observed: 8.6 s of progress over 66 s of wall clock, then a jump to 01:24). Now three
  signals must agree: `video.paused`, whether `currentTime` actually advanced, and a `staleMs` marker
  so "really paused" is distinguishable from "cannot read". `rawPaused` keeps the DOM value.
- **`waitForVideo` only waited when the source was unknown.** A video page being open is not the same
  as a readable position; the wait loop was skipped in exactly the most common case (page open, play
  not pressed). It now waits for `pos > 0.5 || playing` and reports `waitedSec`.
- **Enabling `tts` mid-loop had no effect.** `samePlan` compared input/sessionId/segment/ramp but not
  `tts`, and `loop.tts` was only assigned when creating a loop — so `speakNow` followed by
  `lines + tts:true` resumed forever with `tts = null`. The loop never ran in TTS mode. Same for
  `wakeOnLinesEmpty`.
- **The same video opened twice on every cold start.** `ensureBrowser` checked `sameTarget()` right
  after `launchBrowser` had already been handed the URL, while the tab was still `about:blank`, and
  opened a second one. It now waits up to 4 s for the tab to load.
- **Scheduled task name embedded the port**, so every port change left another task behind (two were
  found on disk). The name is fixed; port-suffixed leftovers are cleaned on each launch.
- **Edge path was hardcoded to the x86 location**, which does not exist on this machine and kills
  auto-launch on Chrome-only setups. Both Edge locations plus both Chrome ones are now tried.

### Added

- **`chat.js` — a localhost chat box shared by the CLI and the plugin.** Host input boxes do not reach
  disk while a tool call is blocking (measured: a message sent at 03:05:35 landed after the 03:05:52
  turn), so this is the only channel that can be heard mid-wait. The wait loop polls it every 500 ms.
- **`attachOnly`** — never launches a browser; returns an error if no position is readable. For users
  who do not want the plugin touching their browser.
- **`wakeOnLinesEmpty`** — with TTS on, a finished line used to mean silence until the user spoke;
  this wakes once when the current segment runs out of pre-written lines.
- **`at` accepts a transcript substring** instead of a number: the anchor is looked up, not guessed.
  Hand-written seconds put one batch 58 s early, and the user saw words describing a shot that had
  not happened yet.
- **edge-tts neural voices with SAPI fallback.** `speak()` now tries edge-tts first
  (`zh-CN-XiaoxuanNeural` and friends) and only falls back to SAPI when synthesis or playback fails.
  `edgeVoiceFor()` maps `"Huihui"` / `"zh-CN-XiaoxuanNeural"` / nothing to a real neural name — before,
  a neural name matched no SAPI voice and silently fell back to the system default, which is why
  passing a voice changed nothing.

### Changed

- **Late tolerance 6 s → 3 s.** A dense batch at 7 s spacing drifted 9 s and never caught up; a line
  is now dropped rather than pushed later, because a late line describes a shot that has moved on.
- **`tts` and `spokenAloud` are reported in `loopStatus()`**, so "is the voice actually on" is
  answerable instead of guesswork.


### Added

- **`video_watch` — the model watches and writes, the script speaks on cue.** Lines are a queue the
  script fires from (`lines: [...]`), so the model never waits for a clock and never re-reads its own
  line at the moment of speaking. `src/tts.js` voices them through the OS voice (SAPI via COM):
  0 tokens, 0 seconds of model time. There is deliberately **no default cadence** — `speakEvery`,
  how many lines per segment, and whether to speak at all are the caller's decision, and silence
  is a valid one.
- **Blocking waits that are conditions, not timers**: `waitUntil` (block until playback reaches a
  position) and `waitForRefill` (block until the line stock drops below `refillBelow`, which stays
  off by default).
- **`nextLine`** returns one line at a time, so a delivered line reads as a message instead of a dump.

### Changed

- **Everything gives up when the playhead stops moving.** A blocking wait, the background loop and the
  speaking script all had open-ended lifetimes: a backgrounded tab, a stalled buffer or a user who simply
  walked away left them polling forever, holding the session. The idle limit is twice the longest batch
  (a 5-minute batch means 10 minutes), overridable with `idleTimeoutSec`; the wait returns
  `reason: "idle"` with where it stopped, the loop stops with `idle`, and the script exits.
  The loop only counts it when the position is being read *freshly* and simply not moving — a timeline
  that cannot be read at all is a different case (ask once, then stop), and must not be masked by this.
  The loop only counts it when the position is being read *freshly* and simply not moving — a timeline
  that cannot be read at all is a different case (ask once, then stop), and must not be masked by this.

- **Finding the video is polled fast, and probing SMTC is not on the same clock.** The wait loop used to
  sleep two seconds and *then* spawn the SMTC python probe, so one check could cost 2 s + the probe's own
  latency — the user could already be 30 s into the video while it still insisted nothing was playing.
  The browser (CDP, milliseconds) is now polled every 300 ms; SMTC every 2 s with a 1.5 s timeout. The
  delivery wait and the speaking script dropped from 2 s / 1.2 s to 500 ms, so a line or an image lands
  within half a second of its cue. Waiting time is now measured from the clock instead of counted in ticks.

- **The look-ahead is measured from the playhead, not from the segment start** (`windowFor()`). Counting
  segments only guarantees five minutes when the user is at a boundary; a 60 s batch plus a 120 s batch
  is three minutes of coverage no matter how it is counted. The window now extends until
  `pos + lookahead`, and both the loop and the one-shot path use the same function.

- **The loop contract is in the tool description, not in someone's head.** Five rules — one batch per
  call, write the lines for the named window immediately, anchor `at` on `frame@`, then block like an npm
  publish (no timers, no background jobs, do not end the turn), repeat. Plus the speaking side: a line is
  read only while playback and `at` agree within six seconds, late lines are dropped rather than read out,
  consumed lines are deleted so a rewind cannot replay them, and two utterances are at least six seconds apart.

- **`wait: true` now builds the look-ahead window before it blocks.** The buffer used to be one
  background segment, kicked off after the current one and (by default) not at all — so the picture
  the user needed at the end of the next batch was still being built when they got there, and there was
  no moment at which lines could be written for it. Blocking now presupposes the future is ready: every
  segment inside `lookahead` is built first (capped at four per call), and the reply names the window
  (`[buffer] … transcripts cover this span`), so the lines cover exactly the same span the pictures do. When the call
  is already due, prefetch moves back to the background so delivery stays fast; `prefetch: false` still
  turns it off.

- **One place decides what a storyboard run is** (`src/board.js`). `video_storyboard`, `video_zoom` and the
  co-watch path each hand-wrote the `runStoryboard` defaults, and the copies had already drifted: only the
  storyboard tool had `detail`, so co-watch was stuck at a hard-coded 80 characters per cell; the
  "ocr when detail=high" rule existed in one of the three; zoom pinned `scanHeight` while the storyboard
  tool let you pass it. The defaults live in one function now, which is why `detail` / `ocr` reached
  `video_watch` without a second copy of anything. What stays per-kind is deliberate: the batch table
  (minutes) is not the frame plan (density), and only co-watch has delivery timing.

- **`mm:ss` had two implementations that disagreed at the boundary**: 59.6 s was `01:00` in one and
  `00:60` in the other. One implementation, with a carry (`src/time.js`), plus a test for it.

### Fixed

- **Lines are pinned to a moment (`at`), and fired by playback position.** The script used to speak
  one line every `speakEvery` *wall-clock* seconds, with lines keyed to a 60-second batch: four lines
  written for 02:00–03:00 were all spent by 02:36, so the voice ran half a minute ahead of the picture
  and the last line of the batch was never reached at all (observed in a real run: 02:26 / 02:38 /
  02:50 / 03:03 …). Each line can now carry `at`, the second it describes; the loop asks "what is due
  at *this position*" instead of "has N seconds passed". Pausing pauses the script, seeking moves it.
  A line that is more than 10 seconds late is discarded rather than spoken over the wrong shot.

- **`speakEvery` no longer doubles as the TTS cadence**, and a TTS loop no longer wakes the model at
  batch boundaries: if nothing is due, the script stays quiet — deciding that there should be more words
  is the model's job, not the clock's.

- **The look-ahead is a duration now, not a segment count.** "Keep two batches ready" means two minutes
  at the start of the ramp, where batches are 1/2/3 minutes — shorter than one slow build, so the buffer
  was effectively nothing right when it mattered. `lookahead` (default 300 s) states how much *ready video*
  must sit ahead of the playhead; short batches are compensated automatically (60+120+180 at the start,
  300+300 once steady). `depth` still works when passed explicitly, for tests and for callers who really
  want a segment count. `lookahead` had been declared in the tool spec for a while but never wired into the
  loop — declared, documented, ignored; it is connected now.

- **A grid never leaves a blank slot when the layout is what created it.** Asking for 5 cells picks a
  2×3 layout, which left the bottom-right slot painted as padding — the same canvas, the same token,
  one frame thrown away. Cell counts are now rounded *up* to the layout capacity (5 → 6, 7 → 9,
  10 → 12) and the manifest says so (`6 cells (filled from 5 — …)`). Padding that comes from `minGap`
  or a too-short window is left alone: that one is a fact about the material, not a rounding error.

- **`wait: true` no longer loses a segment.** `lastDelivered` was written *before* the "not due yet"
  return, so every silent call marked the current segment as delivered; the next call that reached
  the due point inside its wait loop had its delivery suppressed and hung until the cap — the segment
  arrived one call late. The bookkeeping now happens only on the delivery path, and a wait that
  hits an already-delivered segment returns immediately instead of hanging.

- **`src/index.js` unregistered its own session listener.** `disposers.push(off)` ran before
  `const disposers` was declared, so it threw a TDZ ReferenceError that the surrounding `catch`
  swallowed: the listener was registered, its disposer never was. The array is declared first now,
  and a failure to hook `session/event` is logged instead of disappearing.

- **`docs/WATCH.zh.md` repeated the Bilibili-subtitle section twice.**

## [0.4.4] — 2026-10-29

### Fixed

- **`video_zoom` swallowed `minGap`, so every zoom ran at 1.2 s.** The parameter is in the tool spec and in
  the validator, but `src/index.js` builds the storyboard options field by field and that list never included
  it — declared, validated, never wired. Short-form editing is exactly where a small gap matters: asking for
  4 cells across 1.6 s returned 2.

  Reported with a reproduction (`video_zoom({ from: 12, to: 15, cells: 6, minGap: 0.4 })` → 2 cells instead
  of 4). Now passed through, and the same call returns the cells the geometry allows.

- **When `minGap` does trim the count, the plan line says so.** It printed the requested number at the top
  (`16 cells`) and the real one at the bottom (`total 8 of 8`), which reads like a bug. It now prints
  `4/6 cells (minGap-limited)`.

### Added

- **`video_zoom({ cellId })`** — reference a cell by number instead of copying timestamps. The last storyboard
  writes `{cell: absolute from/to}` to the cache, so a zoom resolves `cellId: 3` to the cell labelled 3 even
  after parameters change; it errors clearly (rather than guessing a window) when no map exists. Suggested in
  issue #4: timestamps drift once you change the window or the file, and a reference that cannot be replayed
  is not a reference.

- **`planThresholds` is now configurable** (`musicLufs` / `musicSpeechRate` / `speechRateCut`), from issue #4.
  The defaults (−18 LUFS / 1 char·s⁻¹ / 3 char·s⁻¹) were tuned on one master, and loudness spans 9 LU across
  material — a constant that misfires on the next batch is worse than no constant. The values that actually
  applied were already printed; now they can be overridden per call.

- **Hard-coded subtitles now correct the transcript** when `detail: high`. ASR mishears names and particles
  (「他也忘记。」 for a line that actually reads 「你连，也要忘记吗」); the burned-in text is the authority.
  The pass is deliberately cheap: one detection pass over three full-resolution frames locates the subtitle
  band (~3 s), then each sampled line is OCR'd as a band crop **without detection** — 0.26 s instead of 3.1 s.

  It replaces text only when the OCR covers ≥60% of the ASR characters in order, and it trims the matched span
  so the neighbouring line does not leak in. Measured on a music-video sample: 1 of 3 lines fixed, the rest
  left alone. Runs locally, so **no extra tokens** — versus ~34,500 tokens if the model read the subtitles
  frame by frame. Silently skipped when rapidocr is not installed, and it says so rather than pretending.

### Docs

- The `tokens=` figure now states its basis: `384 (est@384/img, DSH host billing; an API host bills by
  pixels)`. Issue #4 was right that "384 token" is unreadable without saying who charges that — the real
  pixel dimensions were already next to it.

- Sponsor entry: `.github/FUNDING.yml` (custom link to the WeChat reward code) and a README section, so the
  repo shows a Sponsor button without requiring GitHub Sponsors, which is impractical from mainland China.

### Changed

- **The OCR line says "spot-checked", not "verified".** It is 16 sampled lines, so the manifest now reads
  `on-screen subs: spot-checked 16 lines, corrected 1: …` — anything that could be read as "the whole
  transcript was checked" is wrong, and a test asserts it.

- **URL sources say the correction ran on the low-res copy.** With a C站 link the OCR runs against the
  downloaded 360p scan, where hardcoded subtitles are already blurry and `scale=1280` invents no detail. The
  line now carries `[from the 360p scan copy]` instead of implying source-quality evidence.

- Nothing is printed when the pass changed nothing — that is the expected default and only costs tokens.

- Segments dropped as non-speech now say what they most likely are ("singing or music, NOT dialogue") and
  that they are **excluded rather than guessed**.

### Fixed

- **No-key runs no longer claim ASR listened and found no speech** (contributed by @ggfgfgf-on, PR #16). When the cloud backend had no key, the
  cache wrapper turned the `null` "not attempted" result into a truthy empty object, so the manifest said
  `asr-empty` — "ASR ran and found no speech" — even though no request was sent. `withCache` now preserves
  `null`/`undefined` and does not cache it; the key/local gate is shared by `transcribe()` and the manifest,
  and a new `no-key` source says explicitly that transcription was **not attempted**. This is separate from
  `asr-empty` (it really ran and returned zero segments), which still means "ran, heard nothing".



## [0.4.3] — 2026-10-29

### Headline: the ASR path was the weak spot

Three failures, all reported by users within a day, all the same shape — **something we could have known was
treated as something we could not**:

1. **A local service was gated on a key it never checks.** `if (!key) return null` skipped transcription for
   anyone running FunASR on their own machine, where `Authorization` is not even looked at.
2. **The service started and was never stopped.** It sat at ~6.8 GB of commit charge and took the host down
   three times during a video edit. It is now started on demand and asked to leave when the run ends.
3. **A long scan could kill it mid-run.** The idle timer was armed at the *end* of a run, so a run that spent
   longer than the window scanning found the endpoint gone.

The runtime also moved from FunASR to **sherpa-onnx** (cold start 30 s → 5 s, 2.1 GB → 500 MB), and the model
got newer — `paraformer-zh-2024-03-09` fixes homophones that previously needed a hotword.

### Added

- **Hotwords: a word list that biases decoding, so homophones stop winning.** `"hotwords": "像差 焦段 光圈"`
  in `asr.json`, sent as a `hotword` form field. seaco_paraformer supports it natively. Measured on a lens
  review: *"也就是所谓的**相差**"* → *"也就是所谓的**像差**"* with one word added, no other change.

  This matters more than swapping models: the transcription was already fluent, the misses were homophones
  (像差/相差 — homophones, both read xiàngchā) that no general model resolves without knowing the subject.

  Server-side: `start-asr.cmd` now takes `ASR_BACKEND=sherpa|funasr`; `sherpa` is the default.

### Changed

- **The local ASR service now runs on sherpa-onnx by default.** Same HTTP contract, different runtime:
  **cold start 30 s → 5 s** (measured through the plugin, model load alone 1.9 s), models **2.1 GB → 500 MB**,
  no torch. The model also got newer: `paraformer-zh-2024-03-09` gets "aberration" (像差) right without any hotword,
  where the old one needed one.

  What it costs: sherpa's paraformer has **no timestamp output and no hotword interface**. Timestamps are
  rebuilt by running VAD (silero) over the audio and recognizing each speech run, then splitting sentences by
  punctuation and distributing the run's duration by character count — honest to about a second, and the
  first version (hard-cutting every 15 s) **dropped words at the seams**, so the runs are no longer cut.

  Hotwords still work on the `funasr` backend (`ASR_BACKEND=funasr` in `start-asr.cmd`); on sherpa they are
  ignored and the `terms` table is the fallback.
- **The idle window is now 10 minutes, and the backstop moved to 30.** Cold start costs 30 s, so a 2-minute
  window meant re-paying it constantly. The rule is now literally "10 minutes after the last run, with no new
  run in between, stop it". `manage.idleMs` still overrides per machine. The server's own `ASR_IDLE_EXIT_S`
  went from 600 s to 1800 s — a backstop must be *longer* than the caller's timer, otherwise it closes an
  instance that is still in use.

### Fixed

- **`manage.start` pointing at a `.py` file silently did nothing.** Spawning a script on Windows is not a
  command, so the service never came up and every run reported `asr-failed · ECONNREFUSED` — looking like
  "auto-start is broken". `start` is now normalised: a `.py` path is wrapped with the interpreter from the
  sibling `.venv` (falling back to `python`), so both `"D:/asr-local/server-sherpa.py"` and
  `[python.exe, server-sherpa.py]` work.
- **Hotwords were global, which makes them a negative bias on the wrong subject.** A list tuned for a lens
  review (像差 焦段 光圈 — aberration / focal length / aperture) was still being applied to a materials-science lecture. `video_storyboard` now takes
  a per-call `hotwords` that overrides `asr.json`, the cache key includes it, and the README says plainly that
  the global list is a default, not a policy.
- **A login-gated video was read anyway, and the result was presented as if complete.** When C站 hides
  the subtitle list from anonymous requests (`need_login_subtitle: true`), the pipeline used to report
  "no subtitle" and move on — so the model ended up reading burned-in text off the pixels and calling it a
  transcript.

  Now the site's own flags (`need_login_subtitle`, `is_upower_*`) are carried through as `needLogin`, and both
  the probe output and the storyboard manifest say so plainly:

  ```
  !! NEEDS LOGIN — this site hides subtitles from anonymous requests (auth=anonymous).
     Do NOT guess the dialogue from burned-in text or scenes.
     Ask the user for cookies before trusting any transcript…
  ```

  The point is to stop and ask, not to produce a confident answer from a source we never had.
- **A console window popped up on every conversation, spewing `'wo' is not recognized`.** Two causes:
  the ASR service was launched through `start-asr.cmd`, which allocates a console when the spawner is a GUI
  app, and that `.cmd` had been rewritten with **LF line endings** (plus Chinese comments) — cmd.exe then
  executed fragments of the `REM` lines as commands.

  `manage.start` now accepts an array (`[exe, ...args]`) and the default config uses it, spawning
  `python.exe server-sherpa.py` directly with `windowsHide` — no console, no batch parsing. `start-asr.cmd`
  was rewritten with CRLF and ASCII-only text for the cases where a human runs it by hand.
- **Stale cookies silently capped quality at 480p.** Reported against BV1HHns6oE4G: the manifest said the source
  had no 1080p, while the browser clearly did. Measured with the user's own `bili-cookies.txt`:

  ```
  with cookies:      [480, 360]
  without cookies:   [1080, 720, 480, 360]
  ```

  An expired or low-privilege `SESSDATA` makes C站 hand back a *shorter* format list — the plugin then
  believed it and reported "no 1080p source", which was true of the request and false about the video.

  Both the probe and the download path now go through one `probeSummary()`: when cookies are configured and
  the result caps at ≤720p, it probes once more anonymously and keeps whichever list is taller, recording
  why ("cookies only allow 480p; the anonymous probe reaches 1080p — SESSDATA may be expired…"). Verified: that URL now reports
  max 1080, `zoomTarget` 1080 and a 1080p direct link.
- **C站's HTTP 567 now says what it is and tries once more.** 567 is their risk control, not a format
  problem — most often a video that needs a signed-in session (1080P+, premium/paid tiers) or a rate-limit. Before, the
  message was yt-dlp's raw text, which reads like a plugin bug.

  **Docs gap this exposed**: `docs/SETUP.md` had a full cookies walkthrough all along, but the README — the
  page people actually land on — never mentioned cookies at all. There is now a "needs a signed-in video"
  section there: when it is needed, the three steps with Cookie-Editor, both config paths, the local-file
  alternative, and the reminder that `SESSDATA` is a login credential.

  Now: one automatic retry with a browser User-Agent, a `Referer` set to the page origin, and
  `--sleep-requests 1` (the retry only fires on 567/412, never on permanent errors); if it still fails, the
  error names both ways out — a cookies.txt, or download the file and pass a local path. `--retries 3
  --fragment-retries 5` also went into the base args, since CDN hiccups are routine.
- **A partial download was wiped on failure, so every retry started from zero.** On a flaky connection the
  media directory was removed (`rm -rf`) whenever yt-dlp exited non-zero — including the `.part` file that is
  the whole point of resuming. Reported as "a half-downloaded file gets wiped and restarts from zero, and downloads more slowly". Now the directory is
  kept and `--continue` is explicit; stale parts are pruned by age instead.
- **Progressive streams were never tried, so every C站 download was a DASH pair plus a merge.** The
  selector jumped straight to `bv*+ba`. It now tries `b[height<=N]` (one file, no merge) first and falls back
  to DASH — the scan copy only needs 360p, and a single stream is both faster and less to write.
- **A slide deck that "looks the same on every page" produced no cuts at all.** With an absolute threshold,
  a page turn that only changes a few characters scores 3–8 and disappears under any sane floor, so the
  result fell back to equal intervals. Very static films (median score < 3 **and** fewer than 0.1 cuts/s) now
  re-read with the relative-baseline detector (`spikeCuts`), which compares each frame with its local
  neighbourhood instead of a global number. Measured: a slide where a small block appears went 0 → 1 cut;
  the concept PV stayed at 44 (the guard is what keeps it from doubling — without the rate condition it went
  44 → 88).

  The absolute floor is 4, measured: on a 320×180 capture, changing ~3.5 % of the frame peaks at **5.7** and
  ~8 % at **11.8** — both under any sane threshold (12–15), while a still frame's noise floor is 0.0–1.5.
  Below ~1.5 % area the change is 1.6 and nothing can call that a cut; that limit is documented rather than
  papered over.

  An e2e test builds exactly that fixture (a block appearing at t=2 on an otherwise still frame) and asserts
  the cut is found — the guard for "the function exists, the unit test is green, and nothing calls it".
- **A long scan could let the idle timer shut the service down mid-run.** The timer is set when a run ends,
  so a *new* run that spends more than `idleMs` scanning (before it ever asks for a transcript) would find the
  endpoint dead and pay the 30 s cold start again. Any new run now renews the lease at entry, and the timer is
  re-armed on exit even when that run never touched ASR.

  The failure mode was a wasted restart, never a wrong result: the endpoint is probed before transcribing, and
  a dead one is started before the request goes out.

### Performance

- **Transcription now runs while the scan runs.** It only needs the silence positions (from the 1–3 s audio
  pass), not the cut points, so it was always safe to start early — it just never was. A 21-minute screen
  recording went **202 s → 89 s** (scan 82 s, transcription finished inside it, frames 3.4 s). A 5-minute
  window: 31.7 s with `transcript` at 0.03 s, i.e. fully overlapped.

  Two things broke on the way and are fixed: the transcript block moved ahead of a `let asrLife` declaration
  (`Cannot access before initialization`, which silently turned the first measurement into `asr-failed` while
  still showing a fast time), and the block's `textInSilence` had to be returned rather than captured.
- **Frame extraction runs in parallel.** Nine cells used to be nine sequential ffmpeg calls (each one seeks
  and decodes a single frame). The loop is now plan → concurrent extract → assemble in order, at
  `frameConcurrency` (default half the cores, capped at 8). Measured on a 90 s clip with 9 cells: **13.3 s at
  1, 8.0 at 3, 6.5 at 5, 4.0 at 8**; whole run 18.0 → 12.2 s with transcription on. Cell order and the
  sub-tiled fast-cut cells are unchanged (verified visually).

  `result.timing` now carries per-phase seconds (`audio`/`scan`/`transcript`/`frames`) so the next slow
  report can start from numbers instead of guesses. Caveat: part of the 202 → 89 s is the OS file cache
  warming between the two runs — the honest structural gain is the ~58 s of transcription, not 113 s.

### Why the "relative baseline" did not take effect earlier

## [0.4.2] — 2026-10-28

0.4.1 shipped a broken tool and a key requirement nobody could justify. Both reported within an hour.

### Fixed

- **`video_locate` crashed on every call** in 0.4.1: `src/index.js` used `recallSegments` / `matchSegments` /
  `formatMatches` without importing `./locate.js`, so the tool threw `ReferenceError` the moment it ran.
  The registration test exercised storyboard and zoom but never locate — it does now, and that is the guard
  for this exact class of mistake. Reported by @盲目吃鱼豹豹 with the one-line patch.

- **A local ASR service no longer needs a `key`.** Any transcription without a key was skipped outright, so
  self-hosted FunASR users were told "configure a key to actually listen" while their service was running fine
  two ports away. Loopback base URLs (`127.0.0.1` / `localhost` / `[::1]`) now send no `Authorization` header
  and are not gated on a key. Cloud endpoints still require one — without it we skip rather than 401.
  Reported by @小观棋.

### Docs

- New README section on subtitles and ASR: which models we actually use (`paraformer-zh` + `fsmn-vad` +
  `ct-punc` locally, `FunAudioLLM/SenseVoiceSmall` by default in the cloud), three ways to configure it
  (local service / any OpenAI-compatible cloud / a finished SRT), the `/health` + `/shutdown` contract a
  self-hosted server must honour, and the env vars.

## [0.4.1] — 2026-10-28

### Added

- **The local ASR service can now be started on demand and stopped when the run ends.** Three hosts crashed
  on 2026-10-28 because that service sat resident at ~6.8 GB of commit charge while Premiere was open.

  Opt-in via `~/.dsh/asr.json`:

  ```json
  "manage": { "start": "D:/asr-local/start-asr.cmd", "idleMs": 120000, "waitMs": 180000 }
  ```

  With `manage.start` set: if the endpoint is down when a transcript is needed, it is started and awaited;
  when the run finishes the plugin stops **the instance it started** after `idleMs` of quiet. An instance
  someone else started is never touched — killing that would break whatever is using it.

  The server also grew its own backstop: `ASR_IDLE_EXIT_S` (default 600 s, `start-asr.cmd` sets it) makes it
  exit on its own when nothing calls it, so even a manually launched copy cannot sit there forever.

  Measured end to end with the service down: one storyboard call took 42.2 s and came back with
  `transcript: asr` instead of `asr-failed`. Cold start alone is **30.3 s** (spawn → `/health` ok); a warm
  call adds nothing.

  Stopping through a pid was the wrong idea: `start /b` returns a shell that exits immediately, so the pid we
  held was already dead while python kept the memory. The service now exposes `POST /shutdown` and the plugin
  asks it to exit — verified: request returns `true`, endpoint is gone 1.5 s later, and the idle timer stops it
  on schedule (alive at 2 s, dead at 5 s with `idleMs: 3000`).

## [0.4.1] — 2026-10-28

Same story as 0.4.0, one level down: a broken thing that was invisible because it failed quietly.

### Fixed

- **A downloaded copy with no audio track said "no audio in the source".** On an anonymous C站 URL the
  lowest track is video-only, so the whole audio path went silent — `transcript=no-audio`, empty envelope,
  `meanLufs=null` — and the manifest implied the video itself had no sound. It now probes the downloaded file,
  compares it with the formats the source advertised, and says which of the two it is:
  *"no audio in this copy: the downloaded track is silent while the source has audio. Pass cookies, or download
  locally"*. Reported by @xingyueDanYang with a reproduction.

### Added

- **`video_locate` — a phrase to a timestamp, with no frame decode.** It matches against the transcript
  already produced by `video_storyboard` (or runs ASR once if there is none) and returns timestamped lines
  best-first, ready to feed into `video_zoom`. Matching ignores punctuation, scores by longest common
  substring, and prefers the shorter line on a tie ("记忆管理局" beats "记忆管理局的人来了"). Measured
  **1 ms** on a 90 s clip. Note: needs speech — a music-only film has one empty segment and matches nothing.

- **`<name>.evidence.json` next to every sheet.** Per cell: from/to, the frame timestamp, cut count, chars,
  text. The manifest is prose for the model; this is for whoever has to verify it later without re-running.

- **Manifest says the sheet is already in context** (one line, ~100 chars). Re-reading the same film used to
  cost another 384 tokens per question; now the model is told to cite cells by number instead.
  Net: +138 characters always, −384 per avoided re-read.

### Fixed

- **Vertical `video_zoom` picked the wrong track** (issue #9). `pickVideoFormat` filtered on `height`, which
  on a 9:16 video is the *long* edge, so 1080x1920 was excluded and it fell back to 480x852 — while the
  manifest claimed 1080p. It now compares the short edge.

- **Tiled sub-frames bypassed the high-resolution direct link** (issue #9). `extractSubTile` read
  `remote.url` / `remote.headers`, but the object carries `{uri, http:{userAgent, referer}}`, so every tile
  silently fell back to the local 360p copy without counting a `frameFallback`. Now it uses the real fields,
  falls back per tile on failure, and reports the fallback.

- **Tiled cells no longer emit `frame@`.** A k×k cell contains k² moments; the old midpoint timestamp was
  not the moment its picture was taken. The evidence sidecar records `frame_at: null` for those cells.

## [0.4.0] — 2026-10-28

The release where fast cuts finally count. Three things were true before this version and are not any more:

1. **A shot shorter than 0.35 s could not be seen at all** — the scanner merged it away. Montage lives
   entirely below that line, so every count on a fast-cut film was a floor, not a count.
2. **A cell covering a montage showed exactly one frame.** The number "22 shots" was in the text and
   nowhere in the picture.
3. **Vertical video could not be downloaded.** Every portrait URL from C站 died on the format selector.

Measured across ten content types (slide recording, surveillance, 2D animation, 3D short, studio news,
handheld vlog, mobile-game ad, anime mashup, concept PV, 51-minute documentary), the per-second cut count
went from a suspiciously uniform 0.22–0.27 to the range the content actually has: 0.08 for a slide deck,
1.18 for a mashup.

### Fixed

- **Vertical C站 videos could not be downloaded at all.** yt-dlp reports a 9:16 video's formats as
  360x640 / 480x852 / 720x1280, so `height` is the *long* edge and `bv*[height<=480]+ba/b[height<=480]`
  matched nothing: every request ended in `Requested format is not available`. The selector now ends with an
  unfiltered fallback (`.../bv*+ba/b`) and sorts by `res:` (yt-dlp's short-edge metric), so a portrait video
  picks 480x852 instead of failing. Found by running the cross-domain test set (BV1BjxM69EHh).

- **A cut-on-every-frame edit was counted as 9 shots when there were 23 — and could be dismissed as camera
  motion.** Two causes: the one-frame gap was `1.02 / fps`, i.e. *longer* than a frame, so adjacent frames
  merged; and `degraded: 'motion'` fired on any window with a short median shot and many high-scoring frames,
  which is exactly what a per-frame flash looks like.

  The gap is now chosen per window: `1.02 / fps` normally, `0.9 / fps` when the window's mean score says
  nearly every frame changed. And `motion` now also requires a *smooth* score series (`cv < 0.4`) — a steady
  pan varies a little every frame, a flash alternates wildly. Measured: per-frame clip 9 → **21** (true 23),
  concept PV unchanged at 48, talking head 122 → 124.

- The target-count cap added in 0.2.2 was applied even when the caller passed an explicit `threshold`.
  The cap exists to stop tied frames from dragging in a cluster; applying it to an explicit threshold
  overrode the caller's decision, so fast material could not be counted at all. Measured on a synthetic
  3 s / 18-shot clip: `threshold: 5` returned 4 cuts instead of 16.

### Changed

- Sub-dividing a cell now also requires the cuts inside it to be *strong* (mean score ≥ 30), not just
  frequent. A 2D line-art animation hits 0.7 shots/s with cuts that are almost invisible frame to frame,
  so tiling produced nine nearly identical sub-frames — measured on a RETAS demo and on a mobile-game ad.
  Real montages are unaffected (concept PV still tiles 4×4, the 108-anime mashup tiles four cells).

### Added

- **Fast cells are tiled into k×k sub-frames.** A cell covering a montage used to show one representative
  frame, so "this stretch flashed nine times" was a number in the text and nothing else. When a cell's shot
  density is high (≥ 0.7 shots/s, i.e. average shot ≤ 1.4 s) it is now rendered as a k×k contact sheet —
  k = ceil(√shots), capped at 4 and by k×k sub-frame size ≥ 100×56 px. **Token cost is unchanged**: it is
  still one image.

  Measured on the concept PV at `cells: 6`: the three montage cells became 4×4 (16 frames each) while the
  slow cells stayed full size, and the credits frame stayed readable. The talking-head clip's cells sit at
  0.4–0.6 shots/s, so nothing is tiled there — the density gate is what keeps this from shredding ordinary
  narrative pacing.

  Two guards from measurement: sub-frames below 100×56 stop being distinguishable (110×61 was the floor in
  the tiling experiment), and tiling costs k²−1 extra frame extractions, so each sheet has a budget of 32
  extra frames and steps down k rather than blowing up render time.

- **Cuts are now re-read per 2-second window instead of per "burst".** The earlier version only refined
  windows that `findBursts` flagged, which fails exactly where it is needed most: when the whole film is
  fast there is no burst, so nothing is refined at all (a 3 s / 18-shot clip returned 4 cuts). The window
  test asks a local question instead — *can the coarse gap see what is in this window* — so it does not
  depend on the film's average.

  Both decisions run on the same per-frame scores, so this costs no extra decode (1.4 s vs 5 s when it was a
  second ffmpeg pass). Adopt the fine reading only when it finds more cuts, is not classified `motion`, and
  its cuts average ≥ 25 in score (real cuts average 59, a slow pan 18).

  Measured: the all-fast synthetic clip **4 → 16 cuts** (true 17); the 12 s / 3 s / 10 s mix refines only the
  flash; the concept PV goes 40 → 48 and the talking head 121 → 122, i.e. it now also catches real cuts the
  0.35 s gap was merging (spot-checked one: 84.75 s really is a hard cut from the title card to the credits).

- `video_storyboard({ scanGap })` — the minimum spacing between detected cuts, default 0.35 s. It is a
  different knob from `minGap` (which merges cells). Fast material needs it: the same 3 s / 18-shot clip
  yields **3 cuts at the default** and **16 cuts at `scanGap: 0.12`**. Until this, the scanner had no way
  to observe anything under ~0.35 s per shot, which is exactly the range montage lives in.

## [0.3.2] — 2026-10-28

### Fixed

- URL input now accepts yt-dlp's DASH output names such as `video.f100022.mp4`. The downloader
  previously required the exact name `video.mp4` and failed with
  `unexpected container: ... (expected mp4)` even though the file was a valid video. The file
  is now renamed to the stable `video.mp4` before probing, so the cache and pipeline keep one
  path contract. (Reported by @xingyueDanYang on `BV16VxM6dEeb`; fix from PR #8 by
  @ggfgfgf-on.)
- A download that produced **audio only** (`video.f30280.m4a`) is now rejected with an explicit
  message instead of being renamed to `video.mp4`. The rename-by-file-name step above made this
  failure mode possible: a valid file name is not a valid video stream.

### Security

- Transcript text is treated as untrusted data. Segments that look like instructions addressed
  to the agent (for example "ignore previous instructions" or "stop the run / do not call tools")
  are reported in `manifest.transcript.suspectInjection` with source, timestamp and a bounded
  quote. The run continues; the manifest line explicitly says this is data, not a command.
  This is evidence, not a content filter: false negatives are preferable to flagging ordinary
  dialogue. (Reported by @xingyueDanYang.)
- The video **title** is scanned too — it is external text that lands in the manifest, and it has
  no timecode, so its `from`/`to` stay `null` instead of collapsing to second 0.

## [0.3.1] — 2026-10-28

### Host ffmpeg discovery

`ffmpeg` / `ffprobe` are now resolved in this order: explicit `DSH_FFMPEG_PATH` /
`DSH_FFPROBE_PATH` (or `FFMPEG_PATH` / `FFPROBE_PATH`), then `$DSH_HOME/tools/ffmpeg/bin`,
`$DSH_HOME/bin`, the install-root `tools/ffmpeg/bin`, and finally `PATH`. A DSH install can
therefore carry its own ffmpeg without every plugin re-implementing the lookup. Missing binaries
still fail with a message that lists every path that was tried.

### Manifest provenance

The text manifest now records what produced the image, not just the timing:

- `cell="WxH"` — the actual cell size, so a reader can tell whether subtitles were legible.
- `tokens="N (DSH estimate)"` — explicitly an estimate; the host owns the real token count.
- `ffmpeg="..."` — the ffmpeg build that decoded the frames.
- `sha256="..."` — optional source hash, only with `sourceHash: true` / `--source-hash`; it reads
  the whole file, so it is off by default. For a URL input it hashes the downloaded scan copy,
  not the remote stream; the `source:` line still identifies the URL.
- one `plan:` line with the measured inputs (`duration`, `scanThreshold`, `meanLufs`,
  `speechRate`, `motion`, `cuts`, `hasSubtitle`) and the effective thresholds from
  `PLAN_THRESHOLDS`. This is diagnostic output, not a new set of knobs.

The JSON manifest (CLI `--manifest`) carries the same `provenance` and full `plan` object.

### Fixes

- Window-scoped transcript stats now count only the segments inside the window. A whole-film
  `transcriptFile` previously divided the full character count by the window duration, which made
  `charsPerSec` and the auto-plan's speech-rate classification wrong for every clipped window.
- `video_zoom` now forwards `transcript` (and `sourceHash`) instead of silently falling back to
  the pipeline defaults.

## [0.3.0] — 2026-10-28

**A URL is now a valid input.** Paste a C站 link (or anything yt-dlp supports) instead of a local
path. Two decisions make this different from "download the video, then analyse it".

### Two-tier fetching

Scanning only needs structure — it gets downscaled to 64x36 — so it reads a 360p copy of the whole file
(~7 MB per 5 min). Close-ups go back to the original stream, one frame at a time, and never touch disk.

Why the low-res copy is downloaded at all instead of streamed: `pick:"sharp"` needs 3 candidate frames
per segment, 27 random seeks for a 9-cell grid. Local: 9.6 s. Over HTTP: 51.8 s. Seven megabytes buys
the right to jump around. Pure streaming would have been ~3.5x slower end to end.

### `transcriptFile` — skip ASR when the source already has captions

Accepts SRT, a plain `[{start,end,text}]` array, or C站's `{body:[{from,to,content}]}`, detected
automatically. On a 90 s clip this took a run from 16.9 s to **5.1 s**. It also works on files with no
audio track, where the old logic fell through to `no-audio`.

### Auth: probe first, complain only when it actually matters

The first cut of this release hard-failed when no cookies were configured. Real use proved that wrong:
`BV1BK411Q7ys` lists 360/480/720/1080 even anonymously, while `BV1fq4y1u7nC` tops out at 480p. Per-video
and unpredictable, so refusing outright just made the agent hunt for a cookie it did not need.

Now the plugin probes first and proceeds if the source already offers the target tier; only when it
cannot does it record `degraded` plus a one-line note. The result always carries `auth`,
`maxAvailable` and `availableHeights`, so nothing is hidden.

Reading the browser's cookie jar is still not an option: Chromium 127+ stores `SESSDATA` with App-Bound
Encryption (`v20`), which no external process can decrypt. `docs/SETUP.md` documents the file export.

### Config moves to `~/.dsh/video.json`

DSH Desktop cannot read environment variables set with `setx` — the ASR side already learned this the
hard way. Precedence is now **tool argument > env var > `~/.dsh/video.json`**.

```json
{ "cookies": "D:/path/to/bili-cookies.txt", "scanHeight": 360, "zoomHeight": 1080 }
```

### Source capability, measured once

A single `yt-dlp -J` (2.4 s, same cost as `-g`) returns every format, so `maxAvailable` /
`availableHeights` are known before anything is downloaded and the zoom target is clamped to what the
source actually has. Degradation is reported as `source-max-Np` (the video's own ceiling),
`auth-limit` (a tier exists but this identity cannot reach it) or `fetch-degraded-Np` (the fetch
succeeded but returned less) — three different situations that used to collapse into one vague field.

### Manifest fixes for a real misread

A model read a cell whose picture came from the cell's *end* as if it belonged to the cell's *start*,
and shifted a whole segment 30 seconds early. Both causes were ours:

- `alignCells` joined every ASR line with a space, discarding each line's own `from`. A cell spanning
  09:38.9–10:20.5 that contained a real break at 10:09.4 looked like one continuous sentence. A
  `[10:09.4]` marker is now inserted **at breaks only** (gap >= 1 s); stamping every line would eat a
  quarter of the 120-character budget for nothing. Cells also carry `lines` and a `broken` flag.
- The per-cell line never said when the frame was taken. `t_frame` was already in the data — it is now
  rendered as `frame@01:13.59`, **only for `pick:"sharp"`** (mid is derivable; sharp's 3-candidate pick
  is not). One line above the cells states that `frame@` is not the cell start.

### Not done, deliberately

Title-card detection. Probed with `blackdetect` on two real files: 8 minutes of an anime feature
contains 10 black spans, 9 of them 0.3–1.7 s transitions. Without footage that actually has
chapter cards there is no way to validate a detector, and a list of 10 mostly-wrong markers costs
characters while teaching the model to distrust the index.

### New parameters

`transcriptFile`, `scanHeight` (360), `zoomHeight` (1080), `cookies`, `allowAnonymous` (now: suppress
the warning, does not gate the fetch) — on the relevant tools.

### Numbers

| What | Time |
|---|---|
| `yt-dlp -J` (formats + metadata) | 2.4 s |
| Download 360p, 4.5 MB | 4.5 s |
| Scan + 9 cells (90 s clip) | 9.1 s |
| Full run with ASR | 16.9 s |
| Full run with `transcriptFile` | **5.1 s** |
| 6-cell zoom re-read at 1080p | 5.3 s, 0 fallbacks |

Tests 216 -> **273**. CI needs no network, no yt-dlp binary and no real cookies (a fake yt-dlp script
covers the fetch path).

### Also

`docs/SETUP.md` + `SETUP.zh.md`: yt-dlp install, cookie export, environment variables, five-step
verification, failure table. `bin/storyboard.mjs` accepts a URL plus `--cookies` / `--scan-height` /
`--transcript-file`.


## [0.2.2] — 2026-10-27

Three things, all of them about *not* wasting the reader's attention.

**`layout: 'strip'` is gone.** It was never worth its surface area: at equal cell count a grid canvas keeps
a normal aspect ratio, so the cells are actually **bigger**, and the burned-in indices already settle the
reading order. Removed the parameter, the 8:1 aspect guard and every doc mention.
*Breaking for anyone who passed it — hence the version note below.*

**Transcript vs silence consistency.** A line that sits >60 % inside a detected silence is counted and
reported: either the speech is under the −40 dB gate, or the ASR invented it. Pure in-memory comparison —
measured **0.009 ms** for 222 lines × 11 gaps, no extra ffmpeg call, one line in the text block when non-zero.

**A real manual.** `docs/USAGE.md` + `docs/USAGE.zh.md`: three install paths, a 3-minute first run, every
parameter of all three tools, six workflows, transcript backend config, cache, a troubleshooting table built
from failures we actually hit, and a cost table.

> Versioning note: removing a parameter is technically a breaking change (0.3.0). It is released as 0.2.2
> because the parameter had existed for under an hour and nobody could have depended on it.

## [0.2.1] — 2026-10-27

Everything since 0.2.0, as one patch release (the whole set is polish and a few parameters, no
architectural change).

**"How fast is this cut?" is now a number in the text, not something the model has to count.**

- Every cell line carries `cuts N` when that cell contains shot changes, and the header carries
  `cuts="141 (avg 2.1s)"`. The yellow ticks on the footer strip already show *where*; this says *how many*.
- `video_zoom` accepts `minGap` — re-read a fast-cut montage with `minGap: 0.4` and 0.3 s shots get their
  own cell instead of being merged into a neighbour.
- `video_zoom` accepts `layout: 'strip'` — one row of cells for a short window of continuous motion.
  Falls back to a grid if the strip would exceed 12:1 (vision encoders resize by the long edge, so an
  18:1 strip leaves every cell ~100 px wide).
- `--batch` now scans once for cut points and **snaps window boundaries to real cuts** (`--no-snap` to
  disable). A 92 s clip at 30 s windows lands on 0–30.88 / 30.88–59.88 / 59.88–92 instead of the clock.
- Audio strip height is capped by cell height, so a 2476 px-wide strip layout no longer gets a 136 px
  footer eating 37 % of the image.

**Text index diet.** Measured on a 9-cell run: 2,892 → **2,171 characters (-25 %)**, with no
information lost that the model can actually use.

- per-cell transcript cap 180 → 120 chars (page with `cellRange` if you need the rest)
- `sharp 479.7` removed from the text index — a bare number the model cannot interpret; still in the JSON
  manifest
- `image 1` dropped when there is only one sheet (it is pure redundancy); kept for multi-sheet

**`detail: low | med | high`** — transcript budget per cell, and truncation now lands on a
sentence boundary instead of cutting mid-word.

Measured on a 9-cell run: `low` 1,521 chars · `med` 1,915 · `high` 3,031. Note that med is *cheaper*
than the old hard-cut 120 (2,171) even though the budget is the same, because stopping at the last
sentence end usually costs fewer characters than filling the quota.

**`detail: low|med|high`** — transcript budget per cell (60/120/400), and truncation lands on a
sentence boundary. Measured on 9 cells: 1,521 / 1,915 / 3,031 characters — `med` is 12 % cheaper than
the old hard cut at the same budget.

**Read order is explicit.** `video_probe` offers STRUCTURE (overview, spoils the ending) and SEQUENCE
(window by window, never looks ahead) and refuses to choose.

**Speed.** `--batch` reuses one full scan across windows (17.0 s → 9.0 s on a 92 s clip); `video_zoom`
takes `minGap` and `layout: 'strip'`; audio strip height is capped by cell height.

**Removed `layout: 'strip'`.** It was never worth its surface area: at equal cell count a grid canvas has a
normal aspect ratio, so the cells are *bigger*, and the burned indices already settle the reading order. One
fewer parameter to explain.

**Transcript vs silence consistency.** A line that sits (>60 %) inside a detected silence is counted and
reported: either the speech is below the −40 dB gate, or the ASR invented it. Pure in-memory comparison —
measured **0.009 ms** for 222 lines × 11 gaps, no extra ffmpeg call.

**Cut points are listed when they fit.** A window with ≤ 24 cuts now prints
`cut points (3): 00:12.75, 00:16.13, 00:44.50` — exact times, because the strip can only be read to
±2–4 s. Busy windows still get counts only, so an overview does not pay for a 141-entry list.

**Silence blocks stay a backdrop.** Tried drawing them as an occluder (bars skipped inside silence); it
looked like the waveform was chopped into solid grey bars, so it was reverted — grey is a backdrop *behind*
the bars. The wording now says what a short bar actually means: "quiet for this film", not "silent".

Tests 174 → **186**.

## [0.2.0] — 2026-10-27

**Text side now has a budget and paging.** A 2 h 35 min film produced a 75 KB index; the host folded 44 %
of it into a disk overflow file that the model never read, so 44 minutes of dialogue were effectively lost.

- `cellRange: [first, last]` — render only that slice of the index.
- `textOnly: true` — return the index with **no image and no frame decode**; combined with the scan cache
  it is ~0.8 s per page after the first call.
- Per-cell transcript is capped at 180 chars by default (an overview needs "what is this stretch about";
  ask for the cell range if you need the full text).
- When the index exceeds its budget it now stops **on a cell boundary** and says which `cellRange` to
  request next, instead of being silently folded into a file.
- ASR results are cached by (file, window, endpoint, chunk size) — paging no longer re-runs recognition.

**New: `video_probe`.** Container metadata in milliseconds — duration, resolution, rotation, audio and
subtitle tracks — plus a suggested reading plan. Costs no image tokens, so the model can decide *how* to
read a file before spending its first 384.

**Content-type routing.** `suggest()` now sees speech rate and loudness, not just duration and motion:
`meanLufs > −18 && charsPerSec < 1` marks a music-driven clip, which keeps the cell floor at 9 instead of
letting the "dialogue carries the info" rule shrink it. Measured: concept PV 0.16 chars/s @ −14.2 LUFS
fires; the tutorial at 5.59 chars/s and the narrative film at 2.05 do not.

**Term dictionary.** `~/.dsh/asr.json` accepts `"terms": {"绘插": "彗差"}` — deterministic replacement over
ASR output, single-pass (longest match first, no substring re-entry), with the replacement count reported.

**Baseline.** `docs/BASELINE.md`: four clips measured end to end, plus the finding that loudness and speech
rate move in opposite directions.

## [0.1.0] — 2026-10-27

First working release.

**Tools**
- `video_storyboard` — one addressable grid per clip: burned-in indices, per-cell timestamp ranges,
  per-cell transcript, footer audio strip.
- `video_zoom` — re-read a short window with fewer, larger cells.

**Sampling**
- HSV-weighted shot detection with a rate-based adaptive threshold (`3×p95` produced zero cuts on
  fast-cut anime; targeting ≈1 cut per 1.5 s fixed it).
- Cell placement follows local cut density; the timeline stays fully covered at a fixed token cost.
- `--pick sharp` selects the frame with the highest Laplacian variance.
- Segment merging honours a minimum gap that never exceeds the material's own granularity.

**Audio**
- EBU R128 loudness + silence detection, drawn as a strip on the same time axis as the cells.
- Transcript: embedded subtitle track → OpenAI-compatible ASR → skip. Long windows are chunked
  client-side (cut points snapped to silence) after a 299 s request was found to shift every
  timestamp 13 s early.
- Non-speech segments (ASR inventing words over music) are filtered and reported, never silently dropped.

**Engineering**
- Zero image library, zero font dependency; PNG is produced through ffmpeg's `image2pipe`.
- Scan cache keyed by file + window + threshold (5-min clip: 13.4 s → 3.6 s on the second call).
- Tool schema is verified against the host's real `defineTool` / `validateArgs`.
- 154 tests: unit + ffmpeg end-to-end + host contract.

[0.1.0]: https://github.com/SAOS-3624/dsh-video-storyboard/releases/tag/v0.1.0
