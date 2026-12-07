/**
 * settings/config.js - the JSON files the settings page reads and writes.
 *
 * This deliberately avoids ASR runtime logic: asr.js already hot-reloads asr.json by
 * mtime, and browser-time.js already reads video.json. The settings page only has to
 * "write the user's values in safely".
 *
 * key is write-only: GET never returns the plaintext, and an empty string in a POST
 * means "keep the existing value".
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveAsrConfig } from '../storyboard/asr.js';
import { BUNDLED_MODEL } from '../storyboard/shadow.js';
import { FEATURE_VERSION } from '../storyboard/features.js';

const MAX_TEXT = 200;

/** $DSH_HOME or ~/.dsh (same convention as asr.js) */
export function dshHome(env = process.env) {
  return env.DSH_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
}

export function asrConfigPath(env = process.env) {
  return join(dshHome(env), 'asr.json');
}

export function videoConfigPath(env = process.env) {
  return join(dshHome(env), 'video.json');
}

/** Read a JSON object; a broken file returns {} plus a plain-language error. */
function readObject(path) {
  if (!existsSync(path)) return { data: {}, error: null, exists: false };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { data: {}, error: 'config file is not a JSON object', exists: true };
    }
    return { data: raw, error: null, exists: true };
  } catch (e) {
    return { data: {}, error: `failed to parse JSON: ${e?.message ?? e}`, exists: true };
  }
}

/** Atomic write; creates parent directories when missing. 0o600 does not guarantee ACLs
 * on Windows, but at least never sets the executable bit. */
function writeObject(path, data) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    // mode 0o600; Windows ignores some of the bits but never makes the file executable.
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
}

function text(value, field) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const v = value.trim();
  if (v.length > MAX_TEXT) throw new Error(`${field} is too long (max ${MAX_TEXT} characters)`);
  return v;
}

function bool(value, field) {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`);
  return value;
}

function validBaseUrl(value) {
  if (!value) return '';
  let u;
  try { u = new URL(value); } catch { throw new Error('baseUrl is not a valid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('baseUrl only supports http/https');
  return value.replace(/\/+$/, '');
}

/** The ASR state the settings page needs; never returns the plaintext key. */
export function readAsrSettings(env = process.env) {
  const path = asrConfigPath(env);
  const raw = readObject(path);
  const effective = resolveAsrConfig(env);
  const envKey = Boolean(env.DSH_ASR_KEY);
  return {
    path,
    exists: raw.exists,
    error: raw.error,
    enabled: effective.enabled !== false,
    baseUrl: typeof raw.data.baseUrl === 'string' ? raw.data.baseUrl : '',
    model: typeof raw.data.model === 'string' ? raw.data.model : '',
    language: typeof raw.data.language === 'string' ? raw.data.language : '',
    hasKey: Boolean(raw.data.key),
    keyFromEnv: envKey,
    effective: {
      enabled: effective.enabled !== false,
      baseUrl: effective.baseUrl,
      model: effective.model,
      language: effective.language,
      source: effective.source,
    },
    envOverrides: ['DSH_ASR_BASE_URL', 'DSH_ASR_MODEL', 'DSH_ASR_LANG', 'DSH_ASR_KEY', 'DSH_ASR_ENABLED']
      .filter((k) => env[k] !== undefined && env[k] !== ''),
  };
}

/** Writes settings-page fields; unknown fields are kept as-is. */
export function writeAsrSettings(patch = {}, env = process.env) {
  const path = asrConfigPath(env);
  const { data } = readObject(path);
  const next = { ...data };
  const enabled = bool(patch.enabled, 'enabled');
  const baseUrl = text(patch.baseUrl, 'baseUrl');
  const model = text(patch.model, 'model');
  const language = text(patch.language, 'language');
  if (enabled !== undefined) next.enabled = enabled;
  if (baseUrl !== undefined) next.baseUrl = validBaseUrl(baseUrl);
  if (model !== undefined) next.model = model;
  if (language !== undefined) next.language = language;
  if (patch.clearKey === true) delete next.key;
  else if (typeof patch.key === 'string' && patch.key.trim()) next.key = patch.key.trim();
  writeObject(path, next);
  return readAsrSettings(env);
}

let lnnCache = null;

/**
 * Whether the bundled LNN model is actually usable. **The settings page must tell the truth.**
 *
 * When the user picked `lnn` but the bundled model is missing or its version mismatches,
 * `liquid` mode silently falls back to hsv (one `ok:false` line in the log only) - the UI
 * shows "enabled" while hsv is what actually runs. That is exactly the class of silent
 * mismatch this project hates most, so we probe it here and tell the UI.
 *
 * Cached by mtime: the settings page hits `/state` again on every field change, and the
 * model is 210 KB - re-`JSON.parse`ing it each time makes autosave noticeably sluggish.
 *
 * @returns {{ready:boolean, reason:string|null, path:string}}
 */
export function lnnModelStatus() {
  const path = BUNDLED_MODEL;
  let mtime = 0;
  try {
    mtime = statSync(path).mtimeMs;
  } catch {
    return { ready: false, reason: 'bundled model missing (incomplete install)', path };
  }
  if (lnnCache && lnnCache.path === path && lnnCache.mtime === mtime) return lnnCache.value;
  let value;
  try {
    const j = JSON.parse(readFileSync(path, 'utf8'));
    if (j.featureVersion !== FEATURE_VERSION) {
      value = { ready: false, reason: `model feature version ${j.featureVersion} != current ${FEATURE_VERSION}`, path };
    } else if (!Array.isArray(j.heads) || !j.heads.includes('cut')) {
      value = { ready: false, reason: "model has no 'cut' head", path };
    } else {
      value = { ready: true, reason: null, path };
    }
  } catch (e) {
    value = { ready: false, reason: `failed to read model: ${String(e?.message ?? e).slice(0, 120)}`, path };
  }
  lnnCache = { path, mtime, value };
  return value;
}

export function readVideoSettings(env = process.env) {
  const path = videoConfigPath(env);
  const raw = readObject(path);
  const p = Number(raw.data.browserPort);
  const storyboard = raw.data.storyboard;
  return {
    path,
    exists: raw.exists,
    error: raw.error,
    browserPort: Number.isFinite(p) && p > 0 ? p : null,
    launchBrowser: raw.data.launchBrowser === true,
    cookies: typeof raw.data.cookies === 'string' ? raw.data.cookies : '',
    storyboardAuto: !(storyboard && typeof storyboard === 'object' && storyboard.auto === false),
    /**
     * **Frame-extraction algorithm** (the single dropdown on the settings page).
     *
     * User-facing values are only `hsv` / `lnn`; `shadow` is a debug tier (log-only, never
     * changes boundaries). Anyone who hand-edited the config still sees it, but the settings
     * page does not offer it - it solves nothing, it only collects evidence.
     *
     * Internally the mode is called `liquid` (see `shadow.js:SCENE_ALIASES`); here we
     * uniformly **call it lnn outward** and persist `lnn` too, so users never see two names.
     * Unset = default `lnn` (`shadow.js:DEFAULT_SCENE_DETECTOR`).
     */
    sceneDetector: (() => {
      const v = String(raw.data.sceneDetector ?? '').trim().toLowerCase();
      if (v === 'hsv') return 'hsv';
      if (v === 'shadow') return 'shadow';
      return 'lnn';
    })(),
    /** Whether the bundled model is usable; the UI uses this to decide on a warning. */
    lnnModel: lnnModelStatus(),
    // Global default cut-point threshold; null = unset, use the kernel default (mc:80)
    cutFloor: (() => {
      const n = Number(storyboard && typeof storyboard === 'object' ? storyboard.cutFloor : NaN);
      return Number.isInteger(n) && n >= 1 && n <= 255 ? n : null;
    })(),
    /** Default tier strategy; null = unset, use the kernel default (auto-pick or compact). */
    strategy: (() => {
      const v = storyboard && typeof storyboard === 'object' ? String(storyboard.strategy ?? '').trim() : '';
      return v || null;
    })(),
    /**
     * Per-tier mapping: an object like `{ 1: 3, 5: 4 }` that **stores only non-identity
     * entries**.
     *
     * Identity entries (`3: 3`) are not written to the file - writing them is pointless and
     * only leaves the user unable to read their own last edit on the next visit.
     */
    tierMap: (() => {
      const m = storyboard && typeof storyboard === 'object' ? storyboard.tierMap : null;
      if (!m || typeof m !== 'object' || Array.isArray(m)) return {};
      const out = {};
      for (const [k, v] of Object.entries(m)) {
        const from = Number(k);
        const to = Number(v);
        if (Number.isInteger(from) && from >= 1 && from <= 8
          && Number.isInteger(to) && to >= 1 && to <= 8 && from !== to) {
          out[from] = to;
        }
      }
      return out;
    })(),
    /**
     * How many images / how many MB may stay in the session (the two `image/offload`
     * ceilings). null = unset, use plugin defaults (200 images / 300 MB); 0 = unlimited on
     * that axis. This is **where eliding stops**, not "elide the moment it hits" - in
     * practice usage grows to 1.5x before anything happens (see src/index.js).
     */
    imageTrigger: (() => {
      const n = Number(raw.data.imageTrigger);
      return Number.isInteger(n) && n >= 0 && n <= 2000 ? n : null;
    })(),
    imageKeep: (() => {
      const n = Number(raw.data.imageKeep);
      return Number.isInteger(n) && n >= 0 && n <= 2000 ? n : null;
    })(),
    envOverrides: ['DSH_VIDEO_COOKIES', 'DSH_STORYBOARD_AUTO']
      .filter((k) => env[k] !== undefined && env[k] !== ''),
  };
}

export function writeVideoSettings(patch = {}, env = process.env) {
  const path = videoConfigPath(env);
  const { data } = readObject(path);
  const next = { ...data };
  if (patch.browserPort !== undefined) {
    if (patch.browserPort === false || patch.browserPort === 0 || patch.browserPort === null || patch.browserPort === '') {
      next.browserPort = false;
    } else {
      const port = Number(patch.browserPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('browserPort must be an integer between 1 and 65535');
      next.browserPort = port;
    }
  }
  const launch = bool(patch.launchBrowser, 'launchBrowser');
  if (launch !== undefined) next.launchBrowser = launch;
  const cookies = text(patch.cookies, 'cookies');
  if (cookies !== undefined) {
    if (cookies) next.cookies = cookies;
    else delete next.cookies;
  }
  const storyboardAuto = bool(patch.storyboardAuto, 'storyboardAuto');
  /**
   * **Frame-extraction algorithm**. The default is `lnn`, so writing `lnn` = **delete the
   * key** (no redundant default left in the file); only writing `hsv` persists explicitly
   * (it is the opt-out from the default, so it must stay readable). `liquid` is the old
   * internal name and gets stored as `lnn`.
   */
  if (patch.sceneDetector !== undefined) {
    const v = String(patch.sceneDetector ?? '').trim().toLowerCase();
    if (!v || v === 'lnn' || v === 'liquid') {
      delete next.sceneDetector;
    } else if (v === 'hsv') {
      next.sceneDetector = 'hsv';
    } else if (v === 'shadow') {
      next.sceneDetector = 'shadow';
    } else {
      throw new Error(`sceneDetector must be lnn or hsv (got ${v})`);
    }
  }
  const sbPrev = next.storyboard && typeof next.storyboard === 'object' && !Array.isArray(next.storyboard)
    ? next.storyboard
    : {};
  if (storyboardAuto !== undefined) next.storyboard = { ...sbPrev, ...(next.storyboard ?? {}), auto: storyboardAuto };
  if (patch.cutFloor !== undefined) {
    const base = next.storyboard && typeof next.storyboard === 'object' && !Array.isArray(next.storyboard)
      ? next.storyboard
      : {};
    // empty / 0 = clear this entry and restore the kernel default
    if (patch.cutFloor === '' || patch.cutFloor === null || Number(patch.cutFloor) === 0) {
      const { cutFloor: _drop, ...rest } = base;
      next.storyboard = rest;
    } else {
      const n = Number(patch.cutFloor);
      if (!Number.isInteger(n) || n < 1 || n > 255) throw new Error('cutFloor must be an integer between 1 and 255');
      next.storyboard = { ...base, cutFloor: n };
    }
  }

  /**
   * The two session image-elision ceilings (top-level keys, siblings of `mediaMaxMb`).
   *
   * `0` is a **meaningful value** (unlimited on that axis), so unlike cutFloor it must not
   * be treated as "clear"; an empty string / null means "restore default" (delete the key,
   * fall back to plugin defaults 200 images / 300 MB).
   */
  for (const key of ['imageTrigger', 'imageKeep']) {
    if (patch[key] === undefined) continue;
    if (patch[key] === '' || patch[key] === null) {
      delete next[key];
      continue;
    }
    const n = Number(patch[key]);
    if (!Number.isInteger(n) || n < 0 || n > 2000) throw new Error(`${key} must be an integer between 0 and 2000`);
    next[key] = n;
  }

  /**
   * The trigger must exceed the keep floor - otherwise eliding fires at the line only to
   * discover there was nothing worth eliding. Here we **reject outright** instead of
   * clamping: the settings page is mid-edit, and the user needs to know which two numbers
   * conflict. (The tuning.js path at plugin load time clamps + warns, because no user is
   * present then.)
   */
  {
    const t = next.imageTrigger === undefined ? 300 : Number(next.imageTrigger);
    const k = next.imageKeep === undefined ? 100 : Number(next.imageKeep);
    if (Number.isInteger(t) && Number.isInteger(k) && t > 0 && k >= t) {
      throw new Error(`imageKeep (${k}) must be smaller than imageTrigger (${t})`);
    }
  }
  /**
   * Default tier strategy / per-tier mapping.
   *
   * Empty values (`''` / `{}`) mean **clear this entry**: when the settings page switches
   * back to "not specified" it must actually be deleted, otherwise an empty object lingers
   * in the file and every later read has to re-handle it.
   */
  if (patch.strategy !== undefined) {
    const base = next.storyboard && typeof next.storyboard === 'object' && !Array.isArray(next.storyboard)
      ? next.storyboard : {};
    const v = String(patch.strategy ?? '').trim();
    if (!v) {
      const { strategy: _drop, ...rest } = base;
      next.storyboard = rest;
    } else {
      next.storyboard = { ...base, strategy: v };
    }
  }
  if (patch.tierMap !== undefined) {
    const base = next.storyboard && typeof next.storyboard === 'object' && !Array.isArray(next.storyboard)
      ? next.storyboard : {};
    const raw = patch.tierMap;
    const clean = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        const from = Number(k);
        const to = Number(v);
        if (!Number.isInteger(from) || from < 1 || from > 8) {
          throw new Error(`tierMap keys must be integers between 1 and 8 (got ${k})`);
        }
        if (!Number.isInteger(to) || to < 1 || to > 8) {
          throw new Error(`tierMap values must be integers between 1 and 8 (got ${v})`);
        }
        if (from !== to) clean[from] = to;
      }
    }
    if (Object.keys(clean).length === 0) {
      const { tierMap: _drop, ...rest } = base;
      next.storyboard = rest;
    } else {
      next.storyboard = { ...base, tierMap: clean };
    }
  }

  writeObject(path, next);
  return readVideoSettings(env);
}

/** The page shows file paths but never ships whole file contents to the browser. */
export function configPaths(env = process.env) {
  return { asr: asrConfigPath(env), video: videoConfigPath(env), home: dshHome(env) };
}
