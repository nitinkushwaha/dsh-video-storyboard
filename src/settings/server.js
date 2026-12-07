/**
 * settings/server.js - the plugin's own local settings page and API.
 *
 * The page itself remains standalone HTML, opened directly via the URL a tool returns; the
 * in-DSH settings page is rendered by lib/client.js as a native React form calling the same
 * API, with no iframe wrapper.
 *
 * Security boundaries:
 *  - registered only when a local webServer exists;
 *  - the page URL carries a 32-byte random token, and the API validates the header too;
 *  - the API accepts JSON only, caps body size, and never returns the key;
 *  - no "one-click install", keeping arbitrary command execution out of browser reach.
 */

import { checkEnvironment } from './deps.js';
import { configPaths, readAsrSettings, readVideoSettings, writeAsrSettings, writeVideoSettings } from './config.js';
import { settingsPage } from './page.js';
import { settingsToken } from './token.js';

const PAGE_PATH = '/dsh-video-storyboard/settings';
const API_PREFIX = PAGE_PATH + '/api';
const MAX_BODY = 64 * 1024;
const INDEX_GLOBAL = '__DSH_VIDEO_STORYBOARD_SETTINGS__';

export const SETTINGS_TOOL_NAME = 'video_storyboard_settings';

/**
 * The **contract part** of the settings-page tool (name / description / parameters / output).
 *
 * Split out for one reason: this is the **sixth** tool and its schema rides along with every
 * turn too. `test/manifest.test.mjs`'s size gate must be able to weigh it - building the
 * live tool object needs a webServer, which tests cannot construct; the contract alone can
 * be `JSON.stringify`ed right here.
 */
export function settingsToolSpec() {
  return {
    name: SETTINGS_TOOL_NAME,
    // The description states only "what it does, what comes back". **Do not mention the
    // duplicate settings page inside the GUI** - that is for humans, and the model would
    // pay for those words every single turn.
    description: 'Open the local settings page (ASR on/off, API key, endpoint/model/language, '
      + 'browser port, read-only dependency check). Returns a tokenized local URL; '
      + 'secrets are never returned.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          available: { type: 'boolean', required: true },
          text: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: value.text }];
      },
    },
  };
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sameToken(actual, expected) {
  if (typeof actual !== 'string' || actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(new Error('request body is not valid JSON')); }
    });
    req.on('error', reject);
  });
}

function statePayload(ctx, env) {
  return {
    asr: readAsrSettings(env),
    video: readVideoSettings(env),
    paths: configPaths(env),
  };
}

/**
 * @param {{ ctx: object, env?: NodeJS.ProcessEnv, log?: Function }} options
 * @returns {null | { url: string, tool: object, dispose: () => void }}
 */
export function createSettingsPage({ ctx, env = process.env, log = () => {} } = {}) {
  const webServer = ctx?.get?.('webServer');
  if (!webServer || typeof webServer.register !== 'function') return null;
  const token = settingsToken(env);
  let disposed = false;

  const handle = async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === PAGE_PATH) {
        if (!sameToken(url.searchParams.get('token'), token)) return json(res, 403, { error: 'invalid token' });
        const html = settingsPage();
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
        });
        res.end(html);
        return;
      }
      if (!url.pathname.startsWith(API_PREFIX + '/')) return json(res, 404, { error: 'not found' });
      if (!sameToken(req.headers['x-settings-token'], token)) return json(res, 401, { error: 'invalid token' });

      const action = url.pathname.slice(API_PREFIX.length);
      if (req.method === 'GET' && action === '/state') {
        return json(res, 200, statePayload(ctx, env));
      }
      if (req.method === 'POST' && action === '/save') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object') throw new Error('request body must be an object');
        if (body.asr !== undefined) writeAsrSettings(body.asr, env);
        if (body.video !== undefined) writeVideoSettings(body.video, env);
        return json(res, 200, statePayload(ctx, env));
      }
      if (req.method === 'POST' && action === '/check') {
        return json(res, 200, { checks: await checkEnvironment(ctx, env) });
      }
      return json(res, 404, { error: 'not found' });
    } catch (e) {
      const message = String(e?.message ?? e).slice(0, 300);
      if (!res.headersSent) json(res, 400, { error: message });
      else res.end();
    }
  };

  let routeDispose = null;
  try {
    routeDispose = webServer.register({ kind: 'prefix', path: PAGE_PATH, handler: handle });
  } catch (e) {
    // Do not drag the plugin down when the route is taken or webServer is shutting
    // down; the tool will report null instead.
    log('[dsh-video-storyboard] settings page unavailable: ' + String(e?.message ?? e));
    return null;
  }

  const origin = webServer.getOrigin?.() || ('http://127.0.0.1:' + webServer.port);
  const url = origin + PAGE_PATH + '?token=' + token;

  // The DSH settings tab runs in the same browser origin; hand it the tokenized
  // URL through the boot injection table instead of adding a second API.
  let offIndex = null;
  if (typeof ctx.on === 'function') {
    try {
      offIndex = ctx.on('webserver/index-inject', (table) => {
        table.push({ kind: 'global', name: INDEX_GLOBAL, value: { url } });
      });
    } catch (e) {
      log('[dsh-video-storyboard] settings index injection unavailable: ' + String(e?.message ?? e));
    }
  }

  const tool = {
    ...settingsToolSpec(),
    timeoutMs: 10_000,
    isConcurrencySafe() { return true; },
    async execute() {
      if (disposed) throw new Error('settings page is no longer available');
      return {
        url,
        available: true,
        text: [
          'Video Storyboard settings page:',
          url,
          'Open it in a browser; the page API validates with this URL\'s token - do not share it.',
          'Settings persist to asr.json / video.json and take effect on the next tool call.',
        ].join('\n'),
      };
    },
  };

  return {
    url,
    tool,
    dispose() {
      if (disposed) return;
      disposed = true;
      try { offIndex?.(); } catch { /* ignore */ }
      try { routeDispose?.(); } catch { /* ignore */ }
    },
  };
}
