/**
 * index.js - DSH plugin entry point. **Registration only**, four tools:
 *
 *   video_storyboard  overview sheet grid for the whole video (or a span)
 *   video_zoom        close-up re-read of one span (few cells, each large)
 *   video_probe       reads container headers only; spends no image tokens
 *   video_locate      pure text lookup: which minute says that line
 *
 * Watch-together (`watch_together`) is not part of this bundle - it is **`dsh-watch-together`**,
 * a separate plugin with a one-way dependency on this one. This bundle does not import a
 * single line of it, so its tools are not registered here either.
 *
 * Each tool's execute lives in `src/tools/<name>.js` - the split is deliberate:
 * the host gates args through the schema, and **args not declared in the schema are dropped
 * outright**. So "which args each handler reads" must be statically scannable and match
 * "what the schema declares"; five handlers in one file would blur those boundaries
 * (see test/schema-audit.test.mjs).
 *
 * Contract essentials (each verified against the @deepseek-ai/dsh-tools type definitions):
 *  - `apply` returns a disposer (chaining every `ctx.tools.register()` return value)
 *  - `execute` returns the **canonical value** (must pass output.schema)
 *  - `output.render(args, value)` turns the canonical value into ContentBlock[]; an image
 *    block is `{ type: 'image', attachment: ImageAttachmentRef }`, and the ref can only be
 *    obtained after `ctx.attachments.saveImage()` submits it (never fabricated)
 *  - saveImage wants **really encoded bytes** (PNG/JPEG), not raw RGB - it decodes to verify
 */

// Registration entry points of the four video-recognition tools: contracts, handlers and
// registration all live in src/storyboard/.
import { storyboardTools } from './storyboard/register.js';
import { serviceOf } from './tools/shared.js';
import { readVideoFile } from './storyboard/user-config.js';
import { setDeliveryHook, planOffloadWithTrigger, applyOffload } from './storyboard/offload.js';
import { defineToolCompat } from './define-tool.js';
import { createSettingsPage } from './settings/server.js';

export const name = 'dsh-video-storyboard';
/**
 * **Declare `tools` only, never `attachments`** - a lesson learned from "DSH hangs while
 * the user installs this plugin".
 *
 * cordis's `inject` is a **hard prefix**: while the service is not ready, apply is never
 * called at all and the plugin stays stuck on "loading". `attachments` is used in only two
 * places (submitting sheet images and the subtitle strip) and both can **degrade** to plain
 * text results; yet if any machine lacks that service registration (older host, or bundle
 * not enabled), the whole plugin would hang there - install/startup freezes with nothing in
 * the logs.
 *
 * Hence: image capability became a runtime probe (see `attachSheetImages` in
 * `src/tools/shared.js`). Without host attachments the tools still register and merely
 * return text saying the image cannot be shown.
 * test/pipeline.test.mjs has assertions guarding both: inject contains only tools, apply
 * never throws.
 */
export const inject = ['tools'];

/**
 * Resolve the host's dsh-tools. A normal install resolves the bare package name; local
 * development/tests point DSH_TOOLS_PATH at lib/index.js inside the install.
 */
async function loadDefineTool() {
  try {
    const mod = await import('@deepseek-ai/dsh-tools');
    if (mod?.defineTool) return mod.defineTool;
  } catch {
    /* fall through to the env override */
  }
  /**
   * Second hop: `DSH_TOOLS_PATH` pointing at the on-disk copy (for local development).
   * **Wrap in try**: a wrong path must not cripple the whole plugin.
   */
  const override = process.env.DSH_TOOLS_PATH;
  if (override) {
    try {
      const { pathToFileURL } = await import('node:url');
      const mod = await import(pathToFileURL(override).href);
      if (mod?.defineTool) return mod.defineTool;
    } catch { /* wrong path, keep falling to the fallback */ }
  }
  /**
   * Last hop: the built-in compatibility implementation. **Must not throw again** - the
   * host's package lives inside `app.asar` where plugins often fail to resolve it
   * (community reports). A throw here gets swallowed by apply's catch, leaving **the whole
   * plugin silently registering zero tools**. The built-in version only lacks runtime args
   * validation; the tools still work (see define-tool.js).
   */
  return defineToolCompat;
}

/**
 * Registration watchdog: during startup the host waits synchronously for every plugin's
 * apply. One await here that never resolves (say, importing the host package hits a broken
 * resolution path) and all of DSH hangs on its splash screen - to the user, "installing this
 * plugin bricked the app". Past `APPLY_TIMEOUT_MS` we give up on registering and hand back
 * an empty disposer: the plugin is unusable, but the app survives.
 */
const APPLY_TIMEOUT_MS = 15_000;

export async function apply(ctx) {
  try {
    return await withTimeout(registerAll(ctx), APPLY_TIMEOUT_MS, 'registerAll');
  } catch (e) {
    // **The worst case is an unusable plugin, not an app that cannot start.**
    // Real incident: a ctx probe inside apply made `Object.keys(ctx)` throw on the cordis
    // context, crashing all of DSH during startup ("The application could not start").
    // Since then every apply exception is swallowed and logged, returning an empty disposer.
    try {
      ctx?.logger?.error?.(`[dsh-video-storyboard] failed to load: ${e?.stack ?? e}`);
    } catch { /* if even logging fails, let it go */ }
    // With DSH_VIDEO_DEBUG=1 rethrow - otherwise "plugin silently does nothing" is hard to trace
    if (process.env.DSH_VIDEO_DEBUG) throw e;
    return () => {};
  }
}

async function registerAll(ctx) {
  const defineTool = await loadDefineTool();

  const tools = storyboardTools(defineTool, ctx);

  // **disposers must be declared first**: it was once declared after other hooks, so
  // `disposers.push(off)` hit the const temporal dead zone, threw a ReferenceError, and was
  // silently eaten by the catch below - tools registered fine yet their unbind functions
  // were never recorded (no unregistration on plugin unload, and nobody knew anything failed).
  const disposers = [];
  disposers.push(...tools.map((tool) => ctx.tools.register(tool)));

  // Session image elision (see src/storyboard/offload.js): runs automatically after images
  // are produced, per the video.json limits
  wireImageOffload(ctx, disposers);

  // The settings page is optional: CLI hosts without a local webServer simply register the
  // five tools as usual.
  const attachSettings = (settingsCtx) => {
    try {
      const settings = createSettingsPage({ ctx: settingsCtx, env: process.env, log: (message) => settingsCtx?.logger?.warn?.(message) });
      if (settings) {
        disposers.push(settings.dispose);
        disposers.push(settingsCtx.tools.register(defineTool(settings.tool)));
      }
    } catch (e) {
      try { settingsCtx?.logger?.warn?.('[dsh-video-storyboard] settings page failed: ' + String(e?.message ?? e)); } catch { /* ignore */ }
    }
  };
  // webServer may become ready after the plugin; dynamic inject beats a hard probe at
  // apply time.
  if (typeof ctx.inject === 'function') {
    try {
      const off = ctx.inject(['webServer'], (webCtx) => attachSettings(webCtx));
      if (typeof off === 'function') disposers.push(off);
    } catch (e) {
      try { ctx?.logger?.warn?.('[dsh-video-storyboard] settings injection failed: ' + String(e?.message ?? e)); } catch { /* ignore */ }
    }
  } else {
    attachSettings(ctx);
  }

  return () => {
    for (const dispose of disposers.reverse()) dispose?.();
  };
}

/** Promise timeout wrapper: rejects on expiry (the caller swallows it and returns an empty disposer). */
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    // keep this timer from holding the process open
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ------------------------------------------------------------------ session image elision

/** Factory defaults: act at 300 images, elide down to 100 (~22k tokens). */
const IMAGE_TRIGGER_DEFAULT = 300;
const IMAGE_KEEP_DEFAULT = 100;

/**
 * Images in a session ride along with every turn's request; the host never reclaims them,
 * and deleting the session does not delete the images. Using `imageKeep` / `imageKeepMB`
 * from `~/.dsh/video.json`, **older** ones are elided automatically: an `image/offload`
 * entry is appended to the session log, and host projections swap them for placeholder
 * text - afterwards they are neither sent nor kept on disk (`tools/attachments-gc.mjs`).
 *
 * Three things that must be stated plainly:
 * 1. **Do not shrink these to save tokens**: the elided ones would have been cache hits
 *    (about 1/10 price), while every elision forces a **full one-shot recompute**. What it
 *    saves is bandwidth and disk.
 * 2. **Throttled to 30 seconds**: replaying the whole session log takes tens to hundreds of
 *    milliseconds; it must not run per image.
 * 3. **Skip silently when no session is reachable**: better to skip this turn than to
 *    interfere with image delivery.
 *
 * @param {object} ctx - plugin context
 * @param {Array} disposers - cleanup functions to run on plugin unload
 */
function wireImageOffload(ctx, disposers) {
  let lastSessionId = null;
  try {
    if (typeof ctx.on === 'function') {
      const off = ctx.on('session/event', (session) => {
        const id = session?.header?.id ?? session?.id;
        if (id) lastSessionId = id;
      });
      if (typeof off === 'function') disposers.push(off);
    }
  } catch (e) {
    // If unavailable, degrade to "no elision this turn" - and always say so; silent
    // failure is a breeding ground for exactly this class of bug
    try { ctx?.logger?.warn?.(`[dsh-video-storyboard] session/event hook failed: ${e?.message ?? e}`); } catch { /* ignore */ }
  }

  const readLimits = () => {
    const cfg = readVideoFile();
    const trigger = Number(cfg?.imageTrigger);
    const keep = Number(cfg?.imageKeep);
    return {
      trigger: Number.isFinite(trigger) && trigger >= 0 ? Math.floor(trigger) : IMAGE_TRIGGER_DEFAULT,
      keep: Number.isFinite(keep) && keep >= 0 ? Math.floor(keep) : IMAGE_KEEP_DEFAULT,
    };
  };

  /** @returns {Promise<{ok:boolean, reason?:string, plan?:object}>} */
  async function runOffload({ trigger, keep }) {
    const sc = serviceOf(ctx, 'sessionController');
    if (!sc?.resolveAgent) return { ok: false, reason: 'no-session-controller' };
    if (!lastSessionId) return { ok: false, reason: 'no-session' };

    let resolved;
    try {
      resolved = await sc.resolveAgent(lastSessionId);
    } catch (e) {
      resolved = { error: e };
    }
    const session = resolved?.agent?.session;
    if (!session) return { ok: false, reason: String(resolved?.error?.message ?? resolved?.error ?? 'resolve-failed').slice(0, 160) };

    // snapshotEvents() is marked deprecated in the host, but it remains the only public way
    // to read the current log synchronously
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : null;
    if (!Array.isArray(events)) return { ok: false, reason: 'no-events' };

    if (trigger === 0) return { ok: true, plan: null, disabled: true };
    // Act only once the trigger line is crossed, eliding down to `keep` images (otherwise
    // history would change per image and the cache would be invalidated every turn)
    const { triggered, plan } = planOffloadWithTrigger(events, { trigger, keep });
    if (!triggered || plan.offloading === 0) return { ok: true, plan, belowTrigger: true };

    const r = await applyOffload(session, plan.targets, serviceOf(ctx, 'sessions'));
    if (!r.ok) return { ok: false, reason: r.reason, plan };
    return { ok: true, plan };
  }

  let lastCheck = 0;
  setDeliveryHook(() => {
    const limits = readLimits();
    if (!limits.trigger) return;
    const now = Date.now();
    if (now - lastCheck < 30_000) return;
    lastCheck = now;
    setTimeout(() => {
      void runOffload(limits).then((r) => {
        if (!r.ok) {
          try { ctx?.logger?.warn?.(`[dsh-video-storyboard] auto-elision skipped: ${r.reason}`); } catch { /* ignore */ }
        } else if (r.plan?.offloading) {
          try {
            ctx?.logger?.info?.(`[dsh-video-storyboard] elided ${r.plan.offloading} images (kept ${r.plan.kept})`);
          } catch { /* ignore */ }
        }
      });
    }, 0);
  });
}
