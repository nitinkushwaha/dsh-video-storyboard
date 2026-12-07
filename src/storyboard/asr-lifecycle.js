/**
 * asr-lifecycle.js — a run-and-quit lifecycle for the local ASR service.
 *
 * Background (2026-10-28, three hard freezes): a resident local ASR service eats about 6.8 GB
 * of commit charge. On this 16 GB machine, coexisting with Premiere / large projects blows
 * through the commit limit — dwm crashes 0xc00001ad, the desktop goes black, the whole machine
 * seizes up.
 *
 * The plugin **does not** launch other people's services on its own — unless the user explicitly
 * wrote `manage.start` in `~/.dsh/asr.json`. Once they did, honor this contract:
 *
 *   1. Before transcribing: endpoint alive → do nothing (owned=false, leave the foreign process alone)
 *   2. Endpoint dead → run manage.start and wait for it to become ready (at most waitMs)
 *   3. This run finishes → schedule a stop only for "the instance we launched"; cancel the stop
 *      if another request arrives before the deadline
 *
 * Key design: **kill only the one we launched ourselves**. Instances started by others (another
 * plugin, a window you opened yourself) are not ours to kill — killing them would interrupt
 * whatever task is using them.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const SHELL_EXE = 'cmd.exe';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Attach an interpreter when `start` is written as a `.py` script.
 *
 * Real incident: `"start": "D:/asr-local/server-sherpa.py"` — on Windows, spawning a .py directly
 * does nothing at all, so every transcription failed with ECONNREFUSED and looked like "autostart
 * never worked". Look for an interpreter under <script dir>/.venv; fall back to PATH.
 */
function resolveScriptStart(start) {
  if (typeof start !== 'string' || !/\.py$/i.test(start)) return start;
  const dir = dirname(start);
  const candidates = process.platform === 'win32'
    ? [join(dir, '.venv', 'Scripts', 'python.exe')]
    : [join(dir, '.venv', 'bin', 'python')];
  for (const py of candidates) {
    if (existsSync(py)) return [py, start];
  }
  return [process.platform === 'win32' ? 'python' : 'python3', start];
}

/** Pull the lifecycle settings out of the asr.json config (null when absent, meaning unmanaged) */
export function lifecycleConfig(config = {}) {
  const m = config?.manage;
  if (!m || typeof m !== 'object' || !m.start) return null;
  // start can be a string (.cmd/.exe) or an array ([exe, ...args]).
  // **Arrays are cleaner**: launching a .cmd on Windows flashes a console window, and batch
  // files are sensitive to line endings/encoding (LF endings make cmd.exe execute comment
  // fragments as commands — verified: a console full of "'wo' is not recognized" errors).
  const raw = Array.isArray(m.start) ? m.start.map(String) : String(m.start);
  const start = resolveScriptStart(raw);
  return {
    start,
    stop: m.stop ? String(m.stop) : null,
    waitMs: Number.isFinite(m.waitMs) ? m.waitMs : 120_000,
    // Default 10 minutes: a cold start takes 30s; shutting down after only 2 means paying those
    // 30 seconds again on every run. Semantics: "shut down when no new run happens for 10
    // minutes after the last one".
    idleMs: Number.isFinite(m.idleMs) ? m.idleMs : 600_000,
    healthPath: typeof m.healthPath === 'string' ? m.healthPath : '/health',
  };
}

/** Whether the endpoint is already answering (falls back to /v1/models when /health fails, for services without /health) */
export async function probeEndpoint(baseUrl, { fetchImpl = fetch, timeoutMs = 1500, healthPath = '/health' } = {}) {
  const root = String(baseUrl ?? '').replace(/\/v1\/?$/, '').replace(/\/$/, '');
  if (!root) return false;
  for (const path of [healthPath, '/v1/models']) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${root}${path}`, { signal: ctrl.signal });
      if (res.ok) return true;
    } catch {
      /* try the next probe point */
    } finally {
      // **Must be cleared in finally**: when the endpoint is not up yet, fetch always rejects
      // (that is the normal branch); clearTimeout used to sit on the line after await and never
      // ran → every probe leaked one live timer, two per URL pair, stalling CLI exit by 1.5–3s
      // for nothing.
      clearTimeout(timer);
    }
  }
  return false;
}

/**
 * Ask the service to exit itself (POST /shutdown). Far more reliable than killing by pid —
 * on Windows, the shell process started via `start` exits immediately and nobody can get the
 * real pid. If the service does not support this endpoint (404), callers fall back to killing
 * by port.
 */
export async function stopViaHttp(baseUrl, { fetchImpl = fetch, timeoutMs = 3000 } = {}) {
  const root = String(baseUrl ?? '').replace(/\/v1\/?$/, '').replace(/\/$/, '');
  if (!root) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${root}/shutdown`, { method: 'POST', signal: ctrl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Extract the port from baseUrl (protocol defaults 80/443) */
export function portOf(baseUrl) {
  try {
    const u = new URL(String(baseUrl).replace(/\/v1\/?$/, ''));
    return Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  } catch {
    return 8000;
  }
}

/**
 * Find the pid listening on this port.
 *
 * Why: on Windows, `start /b script.cmd` exits **immediately**; the pid we hold belongs to that
 * shell, and once it exits the handle is gone — while the memory-hungry python underneath is
 * still alive. The only way back is a reverse lookup by port.
 */
export async function findPidByPort(port, { execImpl } = {}) {
  const run = execImpl ?? (await import('node:child_process')).execFile;
  const cmdline = process.platform === 'win32'
    ? ['netstat', ['-ano', '-p', 'tcp']]
    : ['lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']];
  return await new Promise((resolve) => {
    run(cmdline[0], cmdline[1], { timeout: 4000 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      if (process.platform === 'win32') {
        const line = stdout.split(/\r?\n/).find((l) => new RegExp(`[:.]${port}\\s.*LISTENING`, 'i').test(l));
        const m = line && line.trim().match(/(\d+)\s*$/);
        resolve(m ? Number(m[1]) : null);
      } else {
        resolve(Number(stdout.trim().split(/\s+/)[0]) || null);
      }
    });
  });
}

/* Keep a single "pending stop" timer: back-to-back calls share one instance instead of starting and killing it repeatedly */
let pendingStop = null;
let ownedChild = null;

/** Cancel an upcoming stop (back-to-back calls in one session must not kill and restart the service) */
export function keepAlive() {
  if (pendingStop) {
    clearTimeout(pendingStop);
    pendingStop = null;
  }
}

/**
 * Make sure ASR is available. Returns { owned, started }:
 *  - owned=true means **this process was launched by us** and may be stopped when the run ends
 *  - owned=false means it was already running; leave it alone
 */
export async function ensureAsr({
  // spawnImpl used to have no default: any call omitting it threw "spawnImpl is not a function"
  // at startup, and that error only surfaced when the local service was down and needed a launch —
  // normally untestable.
  baseUrl, config, env = process.env, spawnImpl = spawn, fetchImpl = fetch, log = () => {},
} = {}) {
  const life = lifecycleConfig(config);
  const alive = await probeEndpoint(baseUrl, { fetchImpl, healthPath: life?.healthPath });
  if (alive) {
    keepAlive();
    return { owned: false, started: false };
  }
  if (!life) return { owned: false, started: false, reason: 'no manage.start configured' };

  log(`starting local ASR: ${Array.isArray(life.start) ? life.start.join(' ') : life.start}`);
  let child;
  if (Array.isArray(life.start)) {
    // Launch the exe directly: windowsHide really prevents the console window and avoids batch
    // encoding quirks. **Never detached**: on Windows `detached: true` creates a new console
    // window even with windowsHide set — in practice "every ASR launch popped a black box over
    // the screen". Without detached, the child hangs under the DSH process and still survives
    // across tool calls (the service is long-running anyway); stopping still goes through
    // /shutdown or taskkill /T.
    child = spawnImpl(life.start[0], life.start.slice(1), {
      detached: false, stdio: 'ignore', windowsHide: true, env,
    });
  } else {
    const isBatch = /\.(cmd|bat)$/i.test(life.start);
    child = process.platform === 'win32' && isBatch
      ? spawnImpl(SHELL_EXE, ['/c', 'start', '', '/b', life.start], {
        detached: false, stdio: 'ignore', windowsHide: true, env,
      })
      : spawnImpl(life.start, [], {
        shell: true, detached: false, stdio: 'ignore', windowsHide: true, env,
      });
  }
  child.unref?.();
  ownedChild = child;

  const deadline = Date.now() + life.waitMs;
  while (Date.now() < deadline) {
    await sleep(1000);
    if (await probeEndpoint(baseUrl, { fetchImpl, healthPath: life.healthPath })) {
      log('local ASR is ready');
      keepAlive();
      // The shell process may already have exited; find the one actually listening, by port
      const real = await findPidByPort(portOf(baseUrl ?? ''));
      if (real) ownedChild = { pid: real };
      return { owned: true, started: true, pid: real ?? child.pid };
    }
  }
  return { owned: true, started: true, pid: child.pid, timedOut: true };
}

/**
 * Schedule a stop after the run finishes. Only owned instances get stopped.
 * If another request arrives before the deadline (keepAlive), this stop is cancelled.
 */
export function scheduleStop({ owned, config, killImpl, baseUrl, minIdleMs } = {}) {
  if (!owned) return false;
  const life = lifecycleConfig(config);
  if (!life) return false;
  // Continuous-call scenarios such as watch-along need a temporarily wider idle window:
  // otherwise the service shuts down between segments and every next one pays a cold start
  // (verified: 5s, felt by users as "waiting every single time").
  if (Number.isFinite(minIdleMs) && minIdleMs > life.idleMs) life.idleMs = minIdleMs;
  keepAlive();
  const pid = ownedChild?.pid;
  pendingStop = setTimeout(() => {
    pendingStop = null;
    try {
      if (killImpl) killImpl(pid, life);
      else if (baseUrl && life.quietShutdown !== false) {
        // Preferred: ask the service to exit itself (server-side /shutdown); fall back to
        // killing by port when unsupported
        stopViaHttp(baseUrl).then((ok) => {
          if (ok || !pid) return;
          if (process.platform === 'win32') {
            import('node:child_process')
              .then(({ execFile }) => execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {}))
              .catch(() => {});
          } else { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } }
        }).catch(() => {});
      } else if (pid) {
        if (process.platform === 'win32') {
          // Kill the whole subtree; a python started via start /b is not in our handle list,
          // so /T is the only way
          import('node:child_process')
            .then(({ execFile }) => execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {}))
            .catch(() => {});
        } else {
          try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
        }
      }
    } catch {
      /* already gone anyway */
    }
    ownedChild = null;
  }, life.idleMs);
  pendingStop.unref?.();
  return true;
}

/** Test helper: clear internal state */
export function __resetLifecycle() {
  keepAlive();
  ownedChild = null;
}

/** Whether an instance "we launched" is still alive (decides whether to extend its life at run start) */
export function isOwned() {
  return Boolean(ownedChild?.pid);
}
