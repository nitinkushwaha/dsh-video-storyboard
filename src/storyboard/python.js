/**
 * python.js — locate a machine's Python (needed by OCR and by reading playback progress).
 *
 * Why a dedicated module: both features are "local Python capabilities" (rapidocr / winrt) and
 * each used to hardcode `D:/asr-local/.venv/Scripts/python.exe` on Windows — a path from the
 * dev machine, and **shipping it in the package made everyone else's plugin skip these two
 * features forever**.
 *
 * Order: explicit config → environment variables → the interpreter ASR already uses → common
 * install locations → python3 / python on PATH. Returns null when nothing is found; callers say
 * "skip", no error.
 *
 * **Why scan "common install locations"**: when the DSH desktop build starts from Finder / the
 * Dock it never sees a login shell's PATH (on macOS just `/usr/bin:/bin:/usr/sbin:/sbin`), so
 * Homebrew's `/opt/homebrew/bin` is missing. `brew install python` succeeds, yet both the plugin
 * and the settings page report "no Python" and ask the user to install it again. Listing the
 * default locations of Homebrew / MacPorts / python.org / pyenv / asdf / conda as candidates
 * decouples "where it is installed" from "whether we can find it" — same idea as binaries.js
 * uses for ffmpeg.
 */

import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';

const isFile = (path) => {
  try {
    return existsSync(path);
  } catch {
    return false;
  }
};

function homeDir(env) {
  return env.HOME || env.USERPROFILE || homedir();
}

/**
 * Build paths for the **target platform**, not the real one.
 *
 * `platform` is injectable (tests run macOS / Linux cases), but `path.join` always follows the
 * real platform — a `platform:'darwin'` case run on Windows would join `\Users\me\.pyenv\shims`
 * and fail its assertion on the spot. So pick the path implementation by `platform` here.
 */
const pathFor = (platform) => (platform === 'win32' ? win32 : posix);

/**
 * Scan version dirs like `<root>/Python3xx` — that is how the Windows python.org installer lays
 * them out. Sort by the digits in the dir name (`Python312` is newer than `Python38`), never by
 * string: as strings "Python38" > "Python312", which would rank 3.8 ahead of 3.12.
 */
function versionedDirs(root, pattern) {
  const versionOf = (name) => {
    const digits = /(\d+)$/.exec(name);
    return digits ? Number(digits[1]) : 0;
  };
  try {
    // `root` is always a path on the **real filesystem** (`LOCALAPPDATA` / `ProgramFiles` /
    // `C:\`; a tmp dir in tests), so join here must use the real platform, not the target's
    // win32 — in a `platform:'win32'` case on Linux/macOS, win32.join twists `/tmp/x` into
    // `\tmp\x`, the scan comes back empty, and that is exactly how CI went red. On real Windows
    // the two are identical.
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && pattern.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => versionOf(b) - versionOf(a)) // newest first
      .map((name) => join(root, name));
  } catch {
    return [];
  }
}

/**
 * Common install locations (**no PATH dependency**, existence not guaranteed).
 * Existence is filtered inside pythonCandidates(), so listing everything here is safe.
 * @returns {string[]}
 */
export function pythonInstallDirs({ env = process.env, platform = process.platform } = {}) {
  const home = homeDir(env);
  const p = pathFor(platform);
  const dirs = [];
  const add = (dir) => {
    if (typeof dir === 'string' && dir !== '' && !dirs.includes(dir)) dirs.push(dir);
  };
  if (platform === 'win32') {
    // ⚠️ Every join in this branch uses the **real platform**: each root below goes straight
    // into readdirSync against the real filesystem. Using `p.join` (win32) in this file's cases
    // on Linux/macOS twists tmp paths into backslashes and the scan returns empty (exactly how
    // two win32 cases in python-candidates.test.mjs went red).
    // On real Windows `join === win32.join`, behavior identical.
    const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    for (const dir of versionedDirs(join(local, 'Programs', 'Python'), /^Python3\d+$/i)) add(dir);
    for (const dir of versionedDirs('C:\\', /^Python3\d+$/i)) add(dir);
    if (env.ProgramFiles) for (const dir of versionedDirs(env.ProgramFiles, /^Python3\d+$/i)) add(dir);
    return dirs;
  }
  if (platform === 'darwin') {
    add('/opt/homebrew/bin');   // Homebrew on Apple Silicon
    add('/usr/local/bin');      // Intel Homebrew; python.org installers drop symlinks here too
    add('/opt/local/bin');      // MacPorts
    add('/Library/Frameworks/Python.framework/Versions/Current/bin'); // python.org installer
    add(p.join(home, 'miniconda3', 'bin'));
    add(p.join(home, 'anaconda3', 'bin'));
    add(p.join(home, '.pyenv', 'shims'));
    add(p.join(home, '.asdf', 'shims'));
    add(p.join(home, '.local', 'bin'));
    add('/usr/bin');            // system Python (Xcode CLT), final fallback
    return dirs;
  }
  add('/usr/local/bin');
  add('/usr/bin');
  add(p.join(home, '.local', 'bin'));
  add(p.join(home, 'miniconda3', 'bin'));
  add(p.join(home, 'anaconda3', 'bin'));
  add(p.join(home, '.pyenv', 'shims'));
  add(p.join(home, '.asdf', 'shims'));
  add('/snap/bin');
  return dirs;
}

/** Dig the python used by ASR out of ~/.dsh/asr.json (treated as a candidate when present) */
function asrPython(env = process.env) {
  const home = env.DSH_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
  try {
    const cfg = JSON.parse(readFileSync(join(home, 'asr.json'), 'utf8'));
    const start = Array.isArray(cfg?.manage?.start) ? cfg.manage.start[0] : cfg?.manage?.start;
    if (typeof start === 'string' && /python(\.exe)?$/i.test(start) && existsSync(start)) return start;
  } catch { /* no config, never mind */ }
  return null;
}

/**
 * @param {{config?:object, env?:NodeJS.ProcessEnv, platform?:NodeJS.Platform, probe?:(path:string)=>boolean}} [opts]
 * @returns {string[]} candidate interpreters, by priority
 */
export function pythonCandidates({ config = {}, env = process.env, platform = process.platform, probe = isFile } = {}) {
  const out = [];
  const push = (v) => {
    if (typeof v === 'string' && v.trim() && !out.includes(v.trim())) out.push(v.trim());
  };
  push(config?.ocr?.python);          // legacy config key, kept for compatibility
  push(config?.python);
  push(env.DSH_PYTHON);
  push(env.DSH_OCR_PYTHON);
  push(env.DSH_WATCH_PYTHON);
  // The user already configured a venv python for ASR — the strongest hint that this machine's
  // "local Python capabilities" live there. Reusing it spares the user another env var.
  push(asrPython(env));
  // Absolute paths under common install locations. Only accept files that really exist: every
  // nonexistent name in the candidate chain costs one more ENOENT spawn during probing and one
  // more noisy line in the error text.
  const p = pathFor(platform);
  const names = platform === 'win32' ? ['python.exe', 'python'] : ['python3', 'python'];
  // How to join depends on where the candidate dirs came from: the win32 batch was **scanned off
  // the real filesystem** (see pythonInstallDirs) and needs the real platform's join; the
  // darwin/linux batch are "conventional path" strings and must be joined for the target platform.
  const joinFor = platform === 'win32' ? join : p.join;
  for (const dir of pythonInstallDirs({ env, platform })) {
    for (const name of names) {
      const full = joinFor(dir, name);
      if (probe(full)) push(full);
    }
  }
  // On PATH: Windows names it python (plus the py launcher); Unix-likes name it python3
  if (platform === 'win32') {
    push('python');
    push('py');
  } else {
    push('python3');
    push('python');
  }
  return out;
}

/**
 * Try candidate interpreters in order; return the first that can run `-c "import <module>"`.
 *
 * **Cache successes forever, failures for 60s** (`FAIL_TTL_MS`).
 * Failures used to be cached forever too — meaning "install rapidocr, then restart the whole
 * DSH host", otherwise it kept reporting `no-python-with-rapidocr` with no reason why (the #39
 * reporter lost real time to this). A 60s window means recovery within a minute of installing
 * the package, no restart needed; machines without it re-probe at most once a minute (one
 * `python -c import` per candidate), negligible spread over the seconds a frame grab already takes.
 */
const verified = new Map();
const FAIL_TTL_MS = 60_000;

export function findPython(module, { config = {}, env = process.env, timeoutMs = 4000 } = {}) {
  const key = String(module);
  const hit = verified.get(key);
  if (hit && (hit.cmd || Date.now() - hit.at < FAIL_TTL_MS)) {
    return Promise.resolve(hit.cmd);
  }
  const candidates = pythonCandidates({ config, env });
  const debug = env.DSH_OCR_DEBUG;
  return new Promise((resolve) => {
    let i = 0;
    const tried = [];
    const tryNext = () => {
      if (i >= candidates.length) {
        verified.set(key, { cmd: null, at: Date.now() });
        if (debug) {
          console.error(`[python] no interpreter can import ${key}; tried: ${tried.join(', ') || '(none)'}`,
            `— cached as missing for ${FAIL_TTL_MS / 1000}s`);
        }
        return resolve(null);
      }
      const cmd = candidates[i++];
      execFile(cmd, ['-c', `import ${module}`], { timeout: timeoutMs, windowsHide: true }, (err) => {
        if (err) {
          tried.push(cmd);
          return tryNext();
        }
        verified.set(key, { cmd, at: Date.now() });
        return resolve(cmd);
      });
    };
    tryNext();
  });
}

/** Clear the probe cache (test helper) */
export function resetPythonCache() {
  verified.clear();
}
