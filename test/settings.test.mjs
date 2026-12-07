import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { runInNewContext } from 'node:vm';

import { canTranscribe } from '../src/storyboard/asr.js';
import {
  lnnModelStatus, readAsrSettings, readVideoSettings, writeAsrSettings, writeVideoSettings,
} from '../src/settings/config.js';
import { createSettingsPage } from '../src/settings/server.js';

const home = () => mkdtempSync(join(tmpdir(), 'storyboard-settings-'));
const envOf = (dir) => ({ DSH_HOME: dir });

test('settings: ASR write, key never echoed, canTranscribe false when disabled', () => {
  const dir = home();
  const env = envOf(dir);
  const saved = writeAsrSettings({
    enabled: false,
    baseUrl: 'http://127.0.0.1:9999/v1',
    model: 'local-model',
    language: 'ja',
    key: 'secret-key',
  }, env);
  assert.equal(saved.enabled, false);
  assert.equal(saved.baseUrl, 'http://127.0.0.1:9999/v1');
  assert.equal(saved.hasKey, true);
  assert.equal(readAsrSettings({ ...env, DSH_ASR_ENABLED: '0' }).enabled, false, 'env-var disable must be visible to the page');
  assert.equal(Object.hasOwn(saved, 'key'), false, 'API state must not carry the key');
  const raw = JSON.parse(readFileSync(join(dir, 'asr.json'), 'utf8'));
  assert.equal(raw.key, 'secret-key');
  assert.equal(canTranscribe({ enabled: false, baseUrl: 'http://127.0.0.1:9999/v1', keyEnv: 'NOPE' }), false);
  assert.equal(canTranscribe({ enabled: true, baseUrl: 'http://127.0.0.1:9999/v1', keyEnv: 'NOPE' }), true);

  const cleared = writeAsrSettings({ clearKey: true }, env);
  assert.equal(cleared.hasKey, false);
  assert.equal(JSON.parse(readFileSync(join(dir, 'asr.json'), 'utf8')).key, undefined);
});

test('settings: blank baseUrl clears back to default, invalid URL rejected', () => {
  const dir = home();
  const env = envOf(dir);
  writeAsrSettings({ baseUrl: 'https://example.com/v1' }, env);
  const blank = writeAsrSettings({ baseUrl: '' }, env);
  assert.equal(blank.baseUrl, '');
  assert.throws(() => writeAsrSettings({ baseUrl: 'ftp://example.com' }, env), /http\/https/);
  assert.throws(() => writeAsrSettings({ baseUrl: 'not a url' }, env), /valid URL/);
});

test('settings: video.json port and launchBrowser merged write', () => {
  const dir = home();
  const env = envOf(dir);
  writeFileSync(join(dir, 'video.json'), JSON.stringify({ custom: true }));
  const saved = writeVideoSettings({ browserPort: 9333, launchBrowser: true }, env);
  assert.equal(saved.browserPort, 9333);
  assert.equal(saved.launchBrowser, true);
  const raw = JSON.parse(readFileSync(join(dir, 'video.json'), 'utf8'));
  assert.equal(raw.custom, true, 'unknown fields must be preserved');
  assert.equal(raw.browserPort, 9333);
  const off = writeVideoSettings({ browserPort: false }, env);
  assert.equal(off.browserPort, null);
  assert.throws(() => writeVideoSettings({ browserPort: 70000 }, env), /65535/);

  const full = writeVideoSettings({
    cookies: '  C:\\Users\\me\\.dsh\\cookies.txt  ',
    storyboardAuto: false,
  }, env);
  assert.equal(full.cookies, 'C:\\Users\\me\\.dsh\\cookies.txt');
  assert.equal(full.storyboardAuto, false);
  const raw2 = JSON.parse(readFileSync(join(dir, 'video.json'), 'utf8'));
  assert.equal(raw2.custom, true);
  assert.equal(raw2.storyboard.auto, false);
  assert.equal(writeVideoSettings({ storyboardAuto: true }, env).storyboardAuto, true);
  assert.throws(() => writeVideoSettings({ cookies: 42 }, env), /cookies must be a string/);

  // cutFloor: shares one storyboard object with storyboardAuto, **never clobbering each
  // other** (the easiest place to get this wrong)
  assert.equal(writeVideoSettings({ cutFloor: 60 }, env).cutFloor, 60);
  const withBoth = JSON.parse(readFileSync(join(dir, 'video.json'), 'utf8'));
  assert.equal(withBoth.storyboard.cutFloor, 60);
  assert.equal(withBoth.storyboard.auto, true, 'setting cutFloor must not wipe auto');
  assert.equal(writeVideoSettings({ storyboardAuto: false }, env).cutFloor, 60,
    'setting auto must not wipe cutFloor');
  assert.equal(readVideoSettings(env).cutFloor, 60);
  // out-of-range throws; 0 / empty string mean "clear and restore the kernel default"
  assert.throws(() => writeVideoSettings({ cutFloor: 256 }, env), /between 1 and 255/);
  assert.throws(() => writeVideoSettings({ cutFloor: 12.5 }, env), /between 1 and 255/);
  assert.equal(writeVideoSettings({ cutFloor: 0 }, env).cutFloor, null);
  assert.equal(readVideoSettings(env).storyboardAuto, false, 'clearing cutFloor must not reset auto');

  // tierMap: non-integer keys/values must be rejected outright, never write NaN to the
  // file (issue #83)
  assert.throws(() => writeVideoSettings({ tierMap: { foo: 1 } }, env), /tierMap keys must be integers between 1 and 8/);
  assert.throws(() => writeVideoSettings({ tierMap: { 1: 'bar' } }, env), /tierMap values must be integers between 1 and 8/);
  assert.deepEqual(writeVideoSettings({ tierMap: { 1: 3, 5: 4 } }, env).tierMap, { 1: 3, 5: 4 });

  const overridden = readVideoSettings({
    ...env,
    DSH_VIDEO_COOKIES: 'D:/env/cookies.txt',
    DSH_STORYBOARD_AUTO: '0',
  });
  assert.deepEqual(overridden.envOverrides, ['DSH_VIDEO_COOKIES', 'DSH_STORYBOARD_AUTO']);
});

function fakeWeb() {
  let handler = null;
  let inject = null;
  const webServer = {
    port: 3080,
    register(route) { handler = route.handler; return () => { handler = null; }; },
    getOrigin() { return 'http://127.0.0.1:3080'; },
  };
  const ctx = {
    get: () => webServer,
    on(event, callback) {
      if (event === 'webserver/index-inject') inject = callback;
      return () => { inject = null; };
    },
  };
  return {
    webServer,
    ctx,
    handler: () => handler,
    injections() { const table = []; inject?.(table); return table; },
  };
}

function response() {
  const out = { status: 0, headers: {}, body: '' };
  return {
    out,
    headersSent: false,
    writeHead(status, headers) { out.status = status; out.headers = headers || {}; this.headersSent = true; },
    end(body = '') { out.body = String(body); },
  };
}

async function invoke(handler, { method = 'GET', url = '/', headers = {}, body } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body)]);
  req.method = method;
  req.url = url;
  req.headers = headers;
  const res = response();
  await handler(req, res);
  return res.out;
}

test('settings server: page token, API token, key not echoed after save', async () => {
  const dir = home();
  const env = envOf(dir);
  const web = fakeWeb();
  const page = createSettingsPage({ ctx: web.ctx, env });
  assert.ok(page, 'a webServer should register the page');
  const token = new URL(page.url).searchParams.get('token');
  assert.match(page.url, /^http:\/\/127\.0\.0\.1:3080\/dsh-video-storyboard\/settings\?token=/);
  const table = web.injections();
  assert.equal(table[0].name, '__DSH_VIDEO_STORYBOARD_SETTINGS__');
  assert.equal(table[0].value.url, page.url, 'the settings tab must receive the same tokenized URL');

  const forbidden = await invoke(web.handler(), { url: '/dsh-video-storyboard/settings?token=wrong' });
  assert.equal(forbidden.status, 403);
  const html = await invoke(web.handler(), { url: '/dsh-video-storyboard/settings?token=' + token });
  assert.equal(html.status, 200);
  assert.match(html.body, /Video Storyboard - Settings/);

  const api = (action, options = {}) => invoke(web.handler(), {
    ...options,
    url: '/dsh-video-storyboard/settings/api' + action,
    headers: { 'x-settings-token': token, ...(options.headers || {}) },
  });
  const unauth = await api('/state', { headers: { 'x-settings-token': 'nope' } });
  assert.equal(unauth.status, 401);

  const saved = await api('/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      asr: { enabled: true, baseUrl: 'http://127.0.0.1:9999/v1', key: 'secret' },
      video: { browserPort: 9333, cookies: 'C:\\tmp\\cookies.txt', storyboardAuto: false },
    }),
  });
  assert.equal(saved.status, 200);
  const state = JSON.parse(saved.body);
  assert.equal(state.asr.hasKey, true);
  assert.equal(JSON.stringify(state).includes('secret'), false, 'the response must not contain the plaintext key');
  assert.equal(readFileSync(join(dir, 'asr.json'), 'utf8').includes('secret'), true);
  assert.equal(existsSync(join(dir, 'video.json')), true);
  assert.equal(state.video.cookies, 'C:\\tmp\\cookies.txt');
  assert.equal(state.video.storyboardAuto, false);
  const checked = await api('/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(checked.status, 200);
  const checks = JSON.parse(checked.body).checks;
  for (const id of ['ffmpeg', 'ytdlp', 'python']) {
    const row = checks.find((c) => c.id === id);
    assert.match(row.downloadUrl, /^https:\/\//, id + ' needs an official download URL');
  }
  assert.equal(page.tool.name, 'video_storyboard_settings');
  const result = await page.tool.execute();
  assert.equal(result.available, true);
  assert.equal(result.url, page.url);
});

test('settings: client bundle registers the bundle page + one settings sidebar entry (no plugin tab)', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.exports['./client'], './lib/client.js');
  let handoff = null;
  const clientSource = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.equal(clientSource.includes('iframe'), false, 'the settings page must be a native form, never an iframe');
  const sandbox = { window: { __ModuleLoader__: { load: (h) => { handoff = h; } } }, globalThis: {}, console };
  runInNewContext(clientSource, sandbox);
  const mod = handoff.factory(() => ({ createElement: () => ({}) }));
  const registered = [];
  mod.apply({ slots: { inject(_name, callback) { callback(); }, register(options, component) { registered.push({ options, component }); } } });
  assert.equal(registered.some((entry) => entry.options.name === 'settings.plugins.tab'), false);
  const bundle = registered.find((entry) => entry.options.name === 'plugins.bundle.config');
  assert.equal(bundle.options.key, 'dsh-video-storyboard');
  assert.equal(bundle.component({ view: 'summary' }), null);
  /**
   * The settings sidebar entry: when users search for the settings page by name, they never
   * find it under "Plugins -> bundle config" (community reports of "did I even install this
   * plugin?"). So it registers a `settings.section` just like see-now does.
   */
  const section = registered.find((entry) => entry.options.name === 'settings.section');
  assert.ok(section, 'settings.section must be registered, otherwise the settings list has no Video Storyboard entry');
  assert.equal(section.options.id, 'video-storyboard');
  assert.equal(section.options.order, 44, 'after see-now (43)');
  assert.equal(section.options.label(), 'Video Storyboard');
  assert.equal(typeof section.component, 'function');
});

test('settings server: returns null without a webServer', () => {
  assert.equal(createSettingsPage({ ctx: { get: () => undefined }, env: { DSH_HOME: home() } }), null);
});

// ---------------------------------------------------------------- frame-extraction algorithm (hsv / lnn)

/**
 * The single dropdown on the settings page. Three invariants must hold:
 *   1. default `lnn`, and writing `lnn` **deletes the key** (no redundant default left in
 *      the file); only writing `hsv` persists;
 *   2. outward-facing name is always `lnn`; the legacy `liquid` alias is treated as lnn
 *      (key deleted);
 *   3. whether the bundled model is usable must be reportable - otherwise a user who picked
 *      lnn silently runs hsv while the UI shows "enabled".
 */
test('scene detector: lnn is the default, writing lnn deletes the key; only hsv persists', () => {
  const dir = home();
  const env = envOf(dir);
  assert.equal(readVideoSettings(env).sceneDetector, 'lnn', 'unset means lnn');
  // writing the default -> key disappears (not an "lnn" written into the file)
  assert.equal(writeVideoSettings({ sceneDetector: 'lnn' }, env).sceneDetector, 'lnn');
  assert.equal('sceneDetector' in JSON.parse(readFileSync(join(dir, 'video.json'), 'utf8')), false);
  // writing hsv -> must persist (it is the opt-out from the default; unreadable would mean
  // it never took effect)
  assert.equal(writeVideoSettings({ sceneDetector: 'hsv' }, env).sceneDetector, 'hsv');
  assert.equal(JSON.parse(readFileSync(join(dir, 'video.json'), 'utf8')).sceneDetector, 'hsv');
});

test('scene detector: legacy liquid name treated as lnn; unknown values throw', () => {
  const dir = home();
  const env = envOf(dir);
  assert.equal(writeVideoSettings({ sceneDetector: 'hsv' }, env).sceneDetector, 'hsv');
  assert.equal(writeVideoSettings({ sceneDetector: 'liquid' }, env).sceneDetector, 'lnn');
  assert.equal('sceneDetector' in JSON.parse(readFileSync(join(dir, 'video.json'), 'utf8')), false,
    'liquid equals lnn, equals the default, so the key is deleted');
  assert.throws(() => writeVideoSettings({ sceneDetector: 'canny' }, env), /must be lnn or hsv/);
});

test('scene detector: bundled LNN model must be usable (matching version, cut head)', () => {
  const s = lnnModelStatus();
  assert.equal(s.ready, true, `bundled model unusable: ${s.reason}`);
  assert.ok(s.path.endsWith('lnn-model.json'), s.path);
  // the settings page must be able to read this state
  assert.equal(readVideoSettings(envOf(home())).lnnModel.ready, true);
});

// ---------------------------------------------------------------- autosave dependency array

/**
 * issue #97: tier strategy / custom mapping changes never saved - editing only touched
 * local state, the autosave `useEffect` dependency array lacked these two fields -> effect
 * did not re-run -> `save()` was never called -> `video.json` was never written to disk.
 *
 * Structural invariant pinned here: **every form field `save()` reads must appear in the
 * dependency array**. It used to be a hand-copied list; add a field, forget the dependency,
 * and that field's save silently vanished.
 */
test('settings page: autosave dependency array covers every field save() submits (#97)', () => {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  const saveAt = src.indexOf('async function save()');
  assert.ok(saveAt > 0, 'save() not found');
  const saveBody = src.slice(saveAt, src.indexOf('useEffect(', saveAt));
  const submitted = new Set(
    [...saveBody.matchAll(/\bcurrent\.([A-Za-z0-9_]+)/g)].map((m) => m[1]),
  );
  // key / clearKey are submitted via refs (not in form), excluded from autosave
  const viaRef = new Set(['key', 'clearKey']);
  const want = [...submitted].filter((f) => !viaRef.has(f));
  assert.ok(want.includes('strategy') && want.includes('tierMap'), 'save() should submit strategy / tierMap');

  const effectAt = src.indexOf('void save(); }, 600);');
  assert.ok(effectAt > 0, 'autosave useEffect not found');
  const depsText = src.slice(effectAt, src.indexOf(']);', effectAt));
  const deps = new Set(
    [...depsText.matchAll(/form\s*&&\s*form\.([A-Za-z0-9_]+)/g)].map((m) => m[1]),
  );
  for (const field of want) {
    assert.ok(deps.has(field), `save() submits ${field}, but the dependency array lacks form.${field} - changing it would not trigger a save`);
  }
  // tierMap is an object and must be compared by serialized value, otherwise every render
  // yields a fresh reference -> infinite autosave loop
  assert.match(depsText, /JSON\.stringify\(form\.tierMap\)/, 'tierMap needs JSON.stringify as a dependency');
});
