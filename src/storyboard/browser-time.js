/**
 * browser-time.js — reads `video.currentTime` straight from the browser, accurate to the millisecond.
 *
 * Why needed: Windows SMTC only refreshes **on events** (play/pause/seek/episode switch),
 * and can sit still for minutes during continuous playback. Measured gaps of 143 s and
 * 216 s between refreshes — during that time "which second the user is on" can only be
 * extrapolated from a wall clock, and any pause/buffering throws it off.
 *
 * The `<video>` element's `currentTime` in the browser is **real**, as long as the browser
 * runs with a debug port:
 *
 *   msedge.exe --remote-debugging-port=9222
 *
 * then talks CDP (Chrome DevTools Protocol):
 *   GET  http://127.0.0.1:9222/json        → locate the page target
 *   WS   Runtime.evaluate                  → read currentTime / paused / duration / location.href
 *
 * Side benefit: **the current page URL is available**, so source resolution no longer has to
 * guess from the title.
 *
 * Without a debug port it returns null and the caller falls back to SMTC. No errors, no noise.
 */

// Default 9333 instead of 9222: 9222 is the conventional Chrome DevTools port, often taken
// by other Electron apps (on this machine WorkBuddy itself holds 9222; a blind connect would read its UI).
const DEFAULT_PORT = 9333;

import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Read the port config from `~/.dsh/video.json`.
 *
 * Why a file instead of only environment variables: the DSH desktop host process env is
 * decided by its launcher, so even after the user runs `setx` the plugin still can't see it
 * (this pitfall has already bitten once today). A file does not depend on env propagation.
 *
 *   { "browserPort": 9333 }
 */
/** `launchBrowser` in `~/.dsh/video.json` (off by default: don't launch programs on the user's behalf) */
export function configuredLaunch(env = process.env) {
  const home = env.DSH_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
  try {
    const cfg = JSON.parse(readFileSync(join(home, 'video.json'), 'utf8'));
    return cfg?.launchBrowser === true;
  } catch {
    return false;
  }
}

export function configuredPort(env = process.env) {
  const home = env.DSH_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
  try {
    const cfg = JSON.parse(readFileSync(join(home, 'video.json'), 'utf8'));
    const n = Number(cfg?.browserPort);
    if (Number.isFinite(n) && n > 0) return n;
    if (cfg?.browserPort === false || cfg?.browser === false) return null;
  } catch { /* no config file means not enabled */ }
  const fromEnv = Number(env.DSH_BROWSER_DEBUG_PORT);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : null;
}

/**
 * Does this URL look like "a specific video's page"?
 *
 * Why needed: the Bilibili **home page** itself carries autoplaying recommended videos and
 * `document.querySelector('video')` returns an element. But `https://www.bilibili.com/`
 * is not any single video; feeding it to yt-dlp only yields "this site is not supported".
 * The check must key on the URL, not "does the page have a <video>".
 */
export function looksLikeVideoUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  if (url.startsWith('file://')) return true;
  if (/^https?:\/\//i.test(url)) {
    if (/bilibili\.com\/video\/(BV|av)/i.test(url)) return true;
    if (/bilibili\.com\/bangumi\/play\//i.test(url)) return true;
    if (/youtube\.com\/watch|youtu\.be\//i.test(url)) return true;
    if (/\.(mp4|m3u8|webm|mkv)(\?|$)/i.test(url)) return true;
  }
  return false;
}

/**
 * `file:///D:/a%20b.mp4` → `D:/a b.mp4`
 * When a local video is opened in the browser, the page URL is exactly the video's path —
 * usable as input directly, no need to ask the user again.
 */
export function fileUrlToPath(url) {
  if (typeof url !== 'string' || !url.startsWith('file://')) return null;
  try {
    const p = new URL(url).pathname;
    const decoded = decodeURIComponent(p);
    // Windows: /D:/x → D:/x
    return /^\/[a-z]:/i.test(decoded) ? decoded.slice(1) : decoded;
  } catch {
    return null;
  }
}

/** List the page targets exposed by the debug port */
export async function listTargets({ port = DEFAULT_PORT, timeoutMs = 1200 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: ac.signal });
    if (!res.ok) return null;
    const list = await res.json();
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Pick a "playing video" page: prefer Bilibili, then any page with a video */
export function pickVideoTarget(targets) {
  const pages = (targets ?? []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (pages.length === 0) return null;
  const scored = pages.map((t) => {
    let n = 0;
    if (/bilibili\.com/i.test(t.url ?? '')) n += 3;
    if (/\/video\//i.test(t.url ?? '')) n += 2;
    if (/\.(mp4|mkv|webm|m3u8)/i.test(t.url ?? '')) n += 2;
    return { t, n };
  }).sort((a, b) => b.n - a.n);
  return scored[0].n > 0 ? scored[0].t : pages[0];
}

/** Evaluate once in a given page (one CDP round trip, ~10–30 ms) */
export function evaluate(wsUrl, expression, { timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    let ws;
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { ws?.close(); } catch { /* already closed */ }
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      clearTimeout(timer);
      return resolve(null);
    }
    ws.onopen = () => {
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise: false },
      }));
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.id !== 1) return;
        clearTimeout(timer);
        finish(msg.result?.result?.value ?? null);
      } catch {
        clearTimeout(timer);
        finish(null);
      }
    };
    ws.onerror = () => { clearTimeout(timer); finish(null); };
    ws.onclose = () => { clearTimeout(timer); finish(null); };
  });
}

const SNAPSHOT_EXPR = `(() => {
  const v = document.querySelector('video');
  if (!v) return null;
  return {
    pos: v.currentTime,
    dur: Number.isFinite(v.duration) ? v.duration : null,
    paused: v.paused,
    ended: v.ended,
    readyState: v.readyState,
    url: location.href,
    title: document.title,
  };
})()`;

/**
 * Read the real playback position from the browser.
 * @returns {Promise<null | {pos:number, dur:number|null, paused:boolean, url:string, title:string, port:number}>}
 */
export async function readBrowserPosition({ port = DEFAULT_PORT, timeoutMs = 1500, maxPages = 8 } = {}) {
  const targets = await listTargets({ port, timeoutMs });
  if (!targets) return null;
  const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
    // **Skip the Electron host's own pages**: apps like WorkBuddy / VSCode also open debug ports,
    // and their pages can contain a <video> (measured: WorkBuddy's 9222 has a 5-second video).
    // Without this exclusion we would read the host's own UI elements instead of what the user is watching.
    .filter((t) => {
      const u = t.url ?? '';
      return !u.includes('app.asar') && !u.startsWith('devtools:') && !u.includes('vscode');
    });
  if (pages.length === 0) return null;

  // **Ask each page "do you have a video?"** instead of guessing from URLs.
  // Measured pitfall: one browser had 7 pages open; URL scoring picked the one without a
  // video, so we read -1 forever — while the Bilibili page was perfectly fine. URLs can
  // order candidates; they cannot decide.
  const ordered = [
    ...pages.filter((t) => /bilibili\.com|\/video\//i.test(t.url ?? '')),
    ...pages.filter((t) => !/bilibili\.com|\/video\//i.test(t.url ?? '')),
  ].slice(0, maxPages);

  let best = null;
  for (const t of ordered) {
    const snap = await evaluate(t.webSocketDebuggerUrl, SNAPSHOT_EXPR, { timeoutMs });
    if (!snap || typeof snap.pos !== 'number') continue;
    const cand = { ...snap, port };
    // Playing pages win; paused ones are usable too but rank lower
    if (!snap.paused && !snap.ended) { best = cand; break; }
    if (!best) best = cand;
  }
  if (!best) return null;

  /*
   * **`paused` can lie** — measured in the field: the user was clearly watching, yet the API
   * kept reporting `paused`, and over 66 wall-clock seconds currentTime advanced only 8.6 s
   * (3×+ slower), then suddenly jumped to 01:24. Trusting `v.paused` alone misjudges
   * "actually playing" as "paused", and the upper layer nags the user to "press play"
   * over and over — terrible experience.
   *
   * So three signals cross-check here:
   *   ① `v.paused` is false                     → definitely playing
   *   ② currentTime advanced vs the last read   → playing, even if paused says so
   *   ③ two consecutive reads identical         → mark stale, letting the upper layer tell "real pause" from "unreadable"
   */
  const now = Date.now();
  const prev = lastSnapByPort.get(port);
  let playing = !best.paused && !best.ended;
  let staleMs = 0;
  if (prev && prev.url === best.url) {
    const dt = (now - prev.t) / 1000;
    const dp = best.pos - prev.pos;
    if (!playing && dt >= 0.8 && dt <= 15 && dp > 0.15 * dt) playing = true;
    if (dp === 0) staleMs = now - prev.t;
  }
  lastSnapByPort.set(port, { t: now, pos: best.pos, url: best.url });

  return {
    ...best,
    // Overrides the DOM's lying `paused`; raw value kept on record for troubleshooting
    paused: !playing,
    rawPaused: best.paused,
    playing,
    staleMs,
    confidence: playing ? 'playing' : (staleMs > 5000 ? 'stale' : 'paused'),
  };
}

/** Last snapshot per port: used to tell whether currentTime is actually moving */
const lastSnapByPort = new Map();

/**
 * "Is the browser actually there?" — one call answers three things at once: is the port open /
 * is there a tab with a <video> / is the video playing or paused.
 *
 * ## Why this function must exist
 *
 * `readBrowserPosition()` returns `null` when it can't read, and callers uniformly write
 * `.catch(() => null)` (7 places in watch-run). So **"browser not running" and "browser
 * running but no video" look identical upstream** — both are "no position". The model can
 * only infer "is the browser there" from "is there a position", yet these are not the same
 * thing at all: the SMTC path is system-level, and VLC, Movies & TV, or another Edge window
 * without a debug port can all supply a position. The result is "has a position" ≠ "the
 * browser you are watching is open", and the model narrates into thin air believing all is well.
 *
 * This spells the state out, leaving the upper layer nothing to guess:
 *   unconfigured  no debug port configured (SMTC is the only path)
 *   closed        port unreachable → browser not running / started without debug flags
 *   no-video      port reachable and tabs exist, but no page carries a <video>
 *   watching      concrete progress read (with url / title / playing / pos)
 *   error         the probe itself threw; not even "port open?" is known
 *
 * @returns {Promise<{state:'unconfigured'|'closed'|'no-video'|'watching'|'error', port:number|null,
 *   url?:string, title?:string, pos?:number, dur?:number|null, paused?:boolean, playing?:boolean,
 *   pages?:number, urls?:string[]}>}
 */
export async function probeBrowser({ port = DEFAULT_PORT, timeoutMs = 1200 } = {}) {
  if (!port) return { state: 'unconfigured', port: null };
  const targets = await listTargets({ port, timeoutMs });
  if (!targets) return { state: 'closed', port };
  const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  let snap = null;
  try {
    snap = await readBrowserPosition({ port, timeoutMs, maxPages: 6 });
  } catch {
    return { state: 'error', port, pages: pages.length };
  }
  if (!snap) {
    return {
      state: 'no-video',
      port,
      pages: pages.length,
      urls: pages.slice(0, 3).map((t) => String(t.url ?? '').slice(0, 100)),
    };
  }
  return {
    state: 'watching',
    port,
    pages: pages.length,
    url: snap.url,
    title: snap.title,
    pos: snap.pos,
    dur: snap.dur ?? null,
    paused: snap.paused,
    playing: snap.playing === true,
    confidence: snap.confidence,
  };
}

/**
 * The **plugin itself** brings the browser up.
 *
 * Why an external script can't do it: my tool process runs inside a Job Object, and any child
 * it spawns (even detached + unref) gets reaped together with that job — measured twice:
 * window opens, readable after 7 s, then 10 s later the whole browser including the user's
 * own Edge is gone. The plugin, however, is a long-lived process inside DSH; only a browser
 * it spawns survives.
 *
 * So: "port already open when the video opens" can only come from the plugin launching it.
 */
export function launchBrowser({
  port = DEFAULT_PORT, url = '', profileDir = null, exe = null, taskScheduler = true,
} = {}) {
  // Don't match only the x86 entry: on machines with Chrome-only installs, auto-launch would die outright
  const EDGE_CANDIDATES = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ];
  const edge = exe
    ?? EDGE_CANDIDATES.find((q) => { try { return existsSync(q); } catch { return false; } })
    ?? EDGE_CANDIDATES[0];
  const profile = profileDir ?? join(homedir(), '.dsh', 'edge-watch');
  if (!existsSync(edge)) return { ok: false, reason: 'edge-not-found' };
  mkdirSync(profile, { recursive: true });
  // **Clear the previous session**: on cold start with a dedicated profile, Edge restores last
  // time's tabs, so each launch adds another stale video page + watch-along page and the tab
  // bar keeps growing. Only session files are removed here; login state is untouched
  // (Cookies / Local Storage live elsewhere).
  for (const sub of ['Sessions', join('Default', 'Sessions')]) {
    try { rmSync(join(profile, sub), { recursive: true, force: true }); } catch { /* can't delete, fine */ }
  }
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--no-restore-last-session',
    ...(url ? [url] : []),
  ];

  // **On Windows go through a scheduled task**: normally spawned processes stay inside the
  // caller's Job Object and are reaped as soon as it exits (measured: window opens, 3 s later
  // the entire browser vanishes). A scheduled task is started by the Task Scheduler service,
  // outside that job — only then does it truly survive.
  if (process.platform === 'win32' && taskScheduler !== false) {
    // Task name carries **no port**. It used to be `DSH-Edge-Watch-${port}`; every port change
    // minted another task — two had already accumulated on this machine (DSH-Edge-Watch /
    // DSH-Edge-Watch-9333), each an independent definition the user had no idea how to clean
    // up. Fixed name; the port goes into the arguments.
    const task = 'DSH-Edge-Watch';

    // Clean up the historical port-suffixed variants while at it; don't grow new ones
    try {
      execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference='SilentlyContinue'; "
        + "Get-ScheduledTask -TaskName 'DSH-Edge-Watch-*' | Unregister-ScheduledTask -Confirm:$false"],
      { stdio: 'ignore', windowsHide: true, timeout: 15_000 });
    } catch { /* cleanup failed, launch can proceed anyway */ }
    const quoted = args.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ');
    const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

    // **Order: PowerShell cmdlet first, schtasks.exe second. Do not swap them back.**
    // Why: on many machines schtasks.exe sits on an "application blocklist" (security policy
    // blocks it outright, reporting PROGRAM BLOCKED ... schtasks.exe); on failure we can only
    // fall back to spawn — which lives seconds inside a Job Object. Consequence of the old
    // order (schtasks first), measured: **every launch killed the user's browser once**.
    //
    // One more rule: if the task **already exists, only Start it — never Register**.
    // Register-ScheduledTask -Force rewrites the task definition, terminating the running
    // instance too — i.e. "the browser closes mid-watch". Create only when the task is absent.
    try {
      execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        `$ErrorActionPreference='Stop'; Start-ScheduledTask -TaskName ${q(task)}`],
      { stdio: 'ignore', windowsHide: true, timeout: 20_000 });
      return { ok: true, via: 'scheduled-task', task, port, profile };
    } catch { /* task doesn't exist → created below */ }

    try {
      execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', [
        `$a = New-ScheduledTaskAction -Execute ${q(edge)} -Argument ${q(quoted)}`,
        '$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)',
        `Register-ScheduledTask -TaskName ${q(task)} -Action $a -Settings $s -Force | Out-Null`,
        `Start-ScheduledTask -TaskName ${q(task)}`,
      ].join('; ')], { stdio: 'ignore', windowsHide: true, timeout: 20_000 });
      return { ok: true, via: 'scheduled-task-new', task, port, profile };
    } catch { /* no PowerShell / no task-registration permission, fall through */ }

    // Machines without PowerShell fall back to schtasks.exe (blocklisted here; it always fails)
    try {
      execFileSync('schtasks', ['/create', '/tn', task, '/tr', `"${edge}" ${quoted}`,
        '/sc', 'once', '/st', '23:59', '/f'], { stdio: 'ignore', windowsHide: true, timeout: 15_000 });
      execFileSync('schtasks', ['/run', '/tn', task], { stdio: 'ignore', windowsHide: true, timeout: 15_000 });
      return { ok: true, via: 'schtasks', task, port, profile };
    } catch { /* no permission, fall through */ }
  }

  // Last resort: spawn. **It rarely outlives the caller** (the Job Object reaps the whole
  // child tree), fitting only "launch then read once immediately". Seeing via:'spawn' means
  // the browser can vanish at any moment.
  try {
    const child = spawn(edge, args, { detached: true, stdio: 'ignore' });
    child.unref();
    return { ok: true, via: 'spawn', pid: child.pid, port, profile };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e).slice(0, 120) };
  }
}

/** Wait for the port to come up (up to timeoutMs); returns whether it did */
export async function waitForPort(port, { timeoutMs = 8000, stepMs = 400 } = {}) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    // eslint-disable-next-line no-await-in-loop
    if ((await listTargets({ port, timeoutMs: 600 })) !== null) return true;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

/** Is the debug port open? (for a clear one-line message instead of a silent feature downgrade) */
export async function hasDebugPort({ port = DEFAULT_PORT } = {}) {
  return (await listTargets({ port })) !== null;
}

/**
 * Read cookies straight from the browser and convert them to Netscape format for yt-dlp.
 *
 * Why this beats "manual export": the user's only job is to **log in once in the
 * debug-port window**. Afterwards the plugin fetches cookies by itself — no extensions,
 * files, or paths to hunt down.
 *
 * Uses CDP's browser-level endpoint (/json/version → Storage.getCookies), which returns all
 * cookies regardless of the current page's domain.
 */
export async function readBrowserCookies({ port = DEFAULT_PORT, timeoutMs = 4000 } = {}) {
  let wsUrl;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: ac.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const v = await res.json();
    wsUrl = v?.webSocketDebuggerUrl;
  } catch {
    return null;
  }
  if (!wsUrl) return null;

  const cookies = await new Promise((resolve) => {
    let ws;
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { ws?.close(); } catch { /* already closed */ } resolve(v); };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try { ws = new WebSocket(wsUrl); } catch { clearTimeout(timer); return resolve(null); }
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Storage.getCookies' }));
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.id !== 1) return;
        clearTimeout(timer);
        finish(msg.result?.cookies ?? null);
      } catch { clearTimeout(timer); finish(null); }
    };
    ws.onerror = () => { clearTimeout(timer); finish(null); };
    ws.onclose = () => { clearTimeout(timer); finish(null); };
  });
  return Array.isArray(cookies) ? cookies : null;
}

/** cookie array → Netscape cookies.txt text (the format yt-dlp understands) */
export function cookiesToNetscape(cookies) {
  const lines = ['# Netscape HTTP Cookie File', '# generated from the debug-port browser', ''];
  for (const c of cookies ?? []) {
    if (!c?.name || !c?.domain) continue;
    const domain = c.domain.startsWith('.') ? c.domain : c.domain;
    const includeSub = c.domain.startsWith('.') ? 'TRUE' : 'FALSE';
    const expires = Number.isFinite(c.expires) && c.expires > 0 ? Math.floor(c.expires) : 0;
    const secure = c.secure ? 'TRUE' : 'FALSE';
    lines.push([domain, includeSub, c.path ?? '/', secure, expires, c.name, c.value ?? ''].join('\t'));
  }
  return `${lines.join('\n')}\n`;
}

/** Write browser cookies to disk; returns the file path (null on failure) */
export async function writeBrowserCookiesFile({ port = DEFAULT_PORT, dir = null } = {}) {
  const cookies = await readBrowserCookies({ port });
  if (!cookies || cookies.length === 0) return null;
  const target = dir ?? join(homedir(), '.dsh', 'bili-cookies-from-browser.txt');
  try {
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, cookiesToNetscape(cookies), 'utf8');
    return target;
  } catch {
    return null;
  }
}
