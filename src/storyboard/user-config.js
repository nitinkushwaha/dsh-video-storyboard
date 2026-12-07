/**
 * user-config.js - the core's lightweight entry for reading ~/.dsh/video.json.
 *
 * The settings page has its own read/write layer (settings/config.js); core modules must
 * not depend back on the settings page or the settings -> asr -> core cycle closes. This
 * module is read-only and cares only about path-ish fields.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function dshHome(env = process.env) {
  return env.DSH_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
}

export function videoConfigPath(env = process.env) {
  return join(dshHome(env), 'video.json');
}

/** A broken file / non-object is treated as empty config; the core must never refuse to
 * work because a settings file is damaged. */
export function readVideoFile(env = process.env) {
  const path = videoConfigPath(env);
  if (!existsSync(path)) return {};
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

export function configuredText(data, key) {
  const value = data && data[key];
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

/**
 * Read a number via an `"a.b.c"` path; missing / non-numeric / out-of-range all yield null.
 * Nested paths exist for grouped fields like `storyboard.cutFloor` (a sibling of
 * `storyboard.auto`).
 */
export function configuredNumber(data, path, { min = -Infinity, max = Infinity } = {}) {
  const raw = String(path).split('.')
    .reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), data);
  const n = Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}
