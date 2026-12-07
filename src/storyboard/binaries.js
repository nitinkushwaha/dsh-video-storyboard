/**
 * binaries.js — resolve the ffmpeg / ffprobe executables.
 *
 * Priority:
 *  1. Explicit env vars (DSH_FFMPEG_PATH / FFMPEG_PATH, or DSH_FFMPEG_DIR)
 *  2. DSH's own install dir: $DSH_HOME/tools/ffmpeg/bin, $DSH_HOME/bin
 *  3. tools/ffmpeg/bin and bin under the DSH install root (one level above $DSH_HOME)
 *  4. tools/ffmpeg/bin under the session workspace (the landing spot when a sandbox only
 *     allows the workspace)
 *  5. ffmpeg / ffprobe on PATH
 *
 * The DSH desktop build usually keeps media tools inside its install dir instead of PATH; this
 * resolver spares users from editing their system PATH. When nothing is found the bare command
 * name is kept so the underlying error surfaces as-is.
 *
 * **Why distinguish "missing" from "unreadable"**: `existsSync()` swallows every error into
 * `false`, so inside a workspace-write sandbox (the process only sees the workspace and its own
 * node_modules) `$HOME/.dsh/tools/ffmpeg/bin/ffprobe.exe` exists and runs fine by hand, yet the
 * plugin reports "not found" — users keep reinstalling ffmpeg when what actually helps is moving
 * the binaries into the workspace or setting DSH_FFPROBE_PATH (issue #76). So this module uses
 * statSync and keeps the errno.
 */
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const exeSuffix = (platform) => (platform === 'win32' ? '.exe' : '');

/** Probe one candidate: distinguish "missing" from "present but unreadable by this process". */
export function probeBinary(path) {
  try {
    return statSync(path).isFile() ? { ok: true, code: 'OK' } : { ok: false, code: 'EISDIR' };
  } catch (err) {
    return { ok: false, code: err?.code || 'UNKNOWN' };
  }
}

const DENIED = new Set(['EACCES', 'EPERM']);

/**
 * @param {'ffmpeg'|'ffprobe'} name
 * @param {{env?:NodeJS.ProcessEnv, platform?:NodeJS.Platform, cwd?:string}} [opts]
 * @returns {Array<{path:string, source:string, explicit:boolean}>}
 */
export function mediaCandidates(name, { env = process.env, platform = process.platform, cwd } = {}) {
  const upper = name.toUpperCase();
  const suffix = exeSuffix(platform);
  const fileName = name + suffix;
  const home = env.DSH_HOME
    || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
  const roots = [home, dirname(home)];
  const seen = new Set();
  const out = [];

  const add = (path, source, explicit = false) => {
    if (typeof path !== 'string' || path === '' || seen.has(path)) return;
    seen.add(path);
    out.push({ path, source, explicit });
  };

  // Explicit overrides: honor the caller even when the file is momentarily missing, so error
  // text can show their own misconfigured path.
  add(env[`DSH_${upper}_PATH`], `env DSH_${upper}_PATH`, true);
  add(env[`${upper}_PATH`], `env ${upper}_PATH`, true);
  const dir = env[`DSH_${upper}_DIR`];
  if (typeof dir === 'string' && dir !== '') add(join(dir, fileName), `env DSH_${upper}_DIR`);

  for (const root of roots) {
    add(join(root, 'tools', 'ffmpeg', 'bin', fileName), `${root}/tools/ffmpeg/bin`);
    add(join(root, 'bin', fileName), `${root}/bin`);
  }

  // Inside a sandbox the only reliably readable place is the session workspace. After copying
  // ffmpeg into it, users are found without setting any env var (the issue #76 workaround,
  // made permanent).
  const workspace = env.DSH_WORKSPACE || cwd || process.cwd();
  add(join(workspace, 'tools', 'ffmpeg', 'bin', fileName), `workspace ${join(workspace, 'tools', 'ffmpeg', 'bin')}`);
  add(join(workspace, '.tools', 'ffmpeg', 'bin', fileName), `workspace ${join(workspace, '.tools', 'ffmpeg', 'bin')}`);

  return out;
}

/** Return the first candidate that actually exists; null when none does. */
export function resolveMediaBinary(name, opts = {}) {
  const probe = opts.probe || probeBinary;
  for (const candidate of mediaCandidates(name, opts)) {
    if (candidate.explicit || probe(candidate.path).ok) return candidate.path;
  }
  return null;
}

/**
 * "Which paths did I try", for error messages; contains no secrets.
 * Unreadable candidates are annotated with the reason — the only place "file missing" and
 * "sandbox blocked it" are told apart.
 */
export function describeMediaSearch(name, opts = {}) {
  const probe = opts.probe || probeBinary;
  const candidates = mediaCandidates(name, opts);
  if (candidates.length === 0) return `no search paths for ${name}`;
  let denied = false;
  const parts = candidates.map((c) => {
    const result = c.explicit ? { ok: true, code: 'OK' } : probe(c.path);
    if (result.ok) return `${c.path} [${c.source}]`;
    if (DENIED.has(result.code)) {
      denied = true;
      return `${c.path} [${c.source}] (exists but this process cannot read it: ${result.code})`;
    }
    return `${c.path} [${c.source}]`;
  });
  let text = `${name} not found; tried: ${parts.join(', ')}; then PATH`;
  if (denied) {
    text += '. A file is there but unreadable — if DSH runs in a sandbox, copy the binaries '
      + `into the session workspace and set DSH_${name.toUpperCase()}_PATH to the full path `
      + '(tools/ffmpeg/bin inside the workspace is also searched).';
  }
  return text;
}

export const DEFAULT_FFMPEG = resolveMediaBinary('ffmpeg') || 'ffmpeg';
export const DEFAULT_FFPROBE = resolveMediaBinary('ffprobe') || 'ffprobe';
