/**
 * settings/deps.js - the settings page's "environment self-check". Read-only; installs
 * nothing, downloads nothing.
 *
 * The plugin never installs ffmpeg/yt-dlp for the user: that is software on the host
 * machine, and silent downloads are both slow and unauditable. We only answer "is it there
 * and which version", leaving install commands and official links to the page.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { pythonCandidates } from '../storyboard/python.js';
import { DEFAULT_FFMPEG, DEFAULT_FFPROBE } from '../storyboard/probe.js';
import { discoverYtdlp } from '../storyboard/ytdlp.js';
import { dshHome, readVideoSettings } from './config.js';

const run = promisify(execFile);
const TIMEOUT = 2500;

async function version(command, args) {
  try {
    const { stdout, stderr } = await run(command, args, { timeout: TIMEOUT, windowsHide: true, maxBuffer: 64 * 1024 });
    const text = String(stdout || stderr).trim().split(/\r?\n/)[0].slice(0, 120);
    return { ok: true, detail: text || 'installed' };
  } catch (e) {
    return { ok: false, detail: e?.code === 'ENOENT' ? 'not found' : String(e?.message ?? e).slice(0, 120) };
  }
}

function portOpen(port, timeoutMs = 450) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const done = (value) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function downloadFor(id, platform = process.platform) {
  const win = platform === 'win32';
  switch (id) {
    case 'ffmpeg':
    case 'ffprobe':
      return {
        downloadUrl: win
          ? 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip'
          : 'https://ffmpeg.org/download.html',
        downloadLabel: win ? 'Download FFmpeg zip' : 'Download FFmpeg',
      };
    case 'ytdlp':
      return {
        downloadUrl: win
          ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
          : 'https://github.com/yt-dlp/yt-dlp/releases/latest',
        downloadLabel: win ? 'Download yt-dlp.exe' : 'Download yt-dlp',
      };
    case 'python':
      return {
        downloadUrl: win ? 'https://www.python.org/downloads/windows/' : 'https://www.python.org/downloads/',
        downloadLabel: 'Download Python',
      };
    case 'speech':
      return {
        downloadUrl: 'https://huggingface.co/FunAudioLLM/SenseVoiceSmall',
        downloadLabel: 'Model page',
      };
    default:
      return {};
  }
}

function hostSpeech(ctx, env) {
  const service = ctx?.get?.('speechToText');
  if (!service) return { ok: false, detail: 'host provides no speechToText (HTTP ASR still works)' };
  const snap = service.snapshot?.();
  const id = snap?.selection?.providerId;
  const provider = snap?.providers?.find((p) => p.id === id);
  if (!provider) return { ok: false, detail: 'no local speech provider selected' };
  const phase = provider.preparation?.phase;
  const model = join(dshHome(env), 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx', 'model.int8.onnx');
  return {
    ok: phase === 'ready' || phase === 'standby',
    detail: `${provider.id} - ${phase ?? 'not prepared'} - model ${existsSync(model) ? 'downloaded' : 'not downloaded'}`,
  };
}

/**
 * Where is yt-dlp - **must use the exact discovery logic of a real run**, otherwise the
 * settings page lies.
 *
 * This used to spawn the bare `yt-dlp` command, while at runtime `discoverYtdlp()` also
 * scans pip's Scripts directory (`%APPDATA%\\Python\\Python3XX\\Scripts`) beyond PATH.
 * Result: "installed via pip, actually works, yet the UI says not found" - users assumed
 * they had never installed it (community report).
 */
async function ytdlpStatus(env) {
  try {
    const found = await discoverYtdlp({ env });
    return { ok: true, detail: found.version ? `${found.version} - ${found.bin}` : String(found.bin) };
  } catch (e) {
    const tried = Array.isArray(e?.tried) && e.tried.length ? `, tried ${e.tried.length} locations` : '';
    return { ok: false, detail: `not found (neither PATH nor pip's Scripts directories${tried})` };
  }
}

/** Major version from the output; some `python --version` builds print to stdout, others
 * to stderr - version() collects both */
function pythonMajor(detail) {
  const m = /Python\s+(\d+)/i.exec(String(detail || ''));
  return m ? Number(m[1]) : null;
}

/**
 * Where is Python - **must use the same candidate chain as a real OCR run**
 * (`pythonCandidates`).
 *
 * This used to try only `python` / `py`: on macOS the Homebrew-installed command is named
 * `python3`, and DSH launched from Finder / the Dock never sees a login shell's PATH
 * (`/opt/homebrew/bin` is absent), so "Python clearly installed, yet the settings page asks
 * you to download it again" - the same trap as the yt-dlp row above.
 *
 * @returns {Promise<{ok:boolean, detail:string, command?:string}>}
 */
export async function pythonStatus(env = process.env, { candidates = pythonCandidates({ env }) } = {}) {
  const tried = [];
  for (const command of candidates) {
    const probe = await version(command, ['--version']);
    // Python 2 also exits 0, but the plugin needs 3 (rapidocr supports only 3.8+): do not
    // count it as "installed".
    if (probe.ok && (pythonMajor(probe.detail) ?? 3) >= 3) {
      return { ok: true, detail: `${probe.detail} - ${command}`, command };
    }
    tried.push(command);
  }
  return { ok: false, detail: tried.length ? `not found (tried ${tried.length} interpreters)` : 'not found' };
}

/** @returns {Promise<Array<{id:string,label:string,ok:boolean,detail:string}>>} */
export async function checkEnvironment(ctx, env = process.env) {
  const python = await pythonStatus(env);
  const ytdlp = await ytdlpStatus(env);
  const ffmpeg = await version(DEFAULT_FFMPEG, ['-version']);
  const ffprobe = await version(DEFAULT_FFPROBE, ['-version']);
  const speech = hostSpeech(ctx, env);
  const video = readVideoSettings(env);
  const port = video.browserPort;
  const browser = port ? await portOpen(port) : { ok: false, detail: 'browserPort not configured' };
  const rows = [
    { id: 'ffmpeg', label: 'ffmpeg', ...ffmpeg },
    { id: 'ffprobe', label: 'ffprobe', ...ffprobe },
    { id: 'ytdlp', label: 'yt-dlp', ...ytdlp },
    { id: 'python', label: 'Python', ...python },
    { id: 'speech', label: 'Local ASR (SenseVoice)', ...speech },
    {
      id: 'browser',
      label: `Browser debug port :${port ?? 'not configured'}`,
      ok: Boolean(browser.ok),
      detail: browser.ok ? 'reachable' : browser.detail,
    },
  ];
  return rows.map((row) => ({ ...row, ...downloadFor(row.id) }));
}
