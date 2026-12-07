import test from 'node:test';
import assert from 'node:assert/strict';

import { __resetLifecycle, ensureAsr, isOwned, keepAlive, lifecycleConfig, portOf, probeEndpoint, scheduleStop, stopViaHttp } from '../src/storyboard/asr-lifecycle.js';

test('lifecycleConfig: without manage.start configured, nothing is managed', () => {
  assert.equal(lifecycleConfig({}), null);
  assert.equal(lifecycleConfig({ manage: {} }), null);
  const c = lifecycleConfig({ manage: { start: 'x.cmd' } });
  assert.equal(c.start, 'x.cmd');
  assert.equal(c.idleMs, 600_000, 'default 10 minutes: a cold start is 30s; stopping earlier repays it every run');
});

test('probeEndpoint: falls back to /v1/models when /health fails', async () => {
  const calls = [];
  const fake = async (url) => {
    calls.push(url);
    if (url.endsWith('/health')) throw new Error('ECONNREFUSED');
    return { ok: true };
  };
  assert.equal(await probeEndpoint('http://127.0.0.1:8000/v1', { fetchImpl: fake }), true);
  assert.deepEqual(calls, ['http://127.0.0.1:8000/health', 'http://127.0.0.1:8000/v1/models']);
});

test('probeEndpoint: both probes failing means unavailable', async () => {
  const fake = async () => { throw new Error('down'); };
  assert.equal(await probeEndpoint('http://127.0.0.1:8000/v1', { fetchImpl: fake }), false);
});

test('ensureAsr: endpoint already running → no launch, not owned', async () => {
  __resetLifecycle();
  let spawned = 0;
  const r = await ensureAsr({
    baseUrl: 'http://127.0.0.1:8000/v1',
    config: { manage: { start: 'x.cmd' } },
    fetchImpl: async () => ({ ok: true }),
    spawnImpl: () => { spawned += 1; return { pid: 1, unref() {} }; },
  });
  assert.equal(r.owned, false);
  assert.equal(spawned, 0, 'someone else\'s instance is running; must not spawn another');
});

test('ensureAsr: endpoint dead → launch, and return owned=true once ready', async () => {
  __resetLifecycle();
  let spawned = 0;
  let alive = false;
  const r = await ensureAsr({
    baseUrl: 'http://127.0.0.1:8000/v1',
    config: { manage: { start: 'x.cmd', waitMs: 5000 } },
    fetchImpl: async () => { if (!alive) throw new Error('down'); return { ok: true }; },
    spawnImpl: () => { spawned += 1; alive = true; return { pid: 4242, unref() {} }; },
  });
  assert.equal(spawned, 1);
  assert.equal(r.owned, true);
});

test('scheduleStop: stops only the owned instance; foreign ones are never touched', () => {
  __resetLifecycle();
  let killed = 0;
  assert.equal(scheduleStop({ owned: false, config: { manage: { start: 'x' } }, killImpl: () => { killed += 1; } }), false);
  assert.equal(scheduleStop({ owned: true, config: {}, killImpl: () => { killed += 1; } }), false, 'unconfigured means unmanaged');
  assert.equal(killed, 0);
});

test('scheduleStop: stops at the deadline; a keepAlive in between cancels', async () => {
  __resetLifecycle();
  let killed = 0;
  const ok = scheduleStop({
    owned: true,
    config: { manage: { start: 'x', idleMs: 30 } },
    killImpl: () => { killed += 1; },
  });
  assert.equal(ok, true);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(killed, 1, 'should stop once idle past the deadline');

  scheduleStop({ owned: true, config: { manage: { start: 'x', idleMs: 30 } }, killImpl: () => { killed += 1; } });
  keepAlive();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(killed, 1, 'must not stop after keepAlive');
});

test('portOf: extracts the port from baseUrl; protocol default when absent', () => {
  assert.equal(portOf('http://127.0.0.1:8000/v1'), 8000);
  assert.equal(portOf('http://example.com/v1'), 80);
  assert.equal(portOf('https://example.com/v1'), 443);
});

test('stopViaHttp: true when the service supports /shutdown, false on refusal', async () => {
  const ok = await stopViaHttp('http://127.0.0.1:8000/v1', { fetchImpl: async () => ({ ok: true }) });
  assert.equal(ok, true);
  const bad = await stopViaHttp('http://127.0.0.1:8000/v1', { fetchImpl: async () => ({ ok: false }) });
  assert.equal(bad, false);
  const dead = await stopViaHttp('http://127.0.0.1:8000/v1', { fetchImpl: async () => { throw new Error('down'); } });
  assert.equal(dead, false);
});

test('isOwned: only instances we launched count as owned', async () => {
  __resetLifecycle();
  assert.equal(isOwned(), false);

  let n = 0;
  await ensureAsr({
    baseUrl: 'http://127.0.0.1:8000/v1',
    config: { manage: { start: 'x.cmd', waitMs: 3000 } },
    // probeEndpoint tries /health then /v1/models, so the first two failures mean "endpoint not up"
    fetchImpl: async () => { n += 1; if (n <= 2) throw new Error('down'); return { ok: true }; },
    spawnImpl: () => ({ pid: 777, unref() {} }),
  });
  assert.equal(isOwned(), true, 'after launch it must be recorded as "ours"');

  __resetLifecycle();
  await ensureAsr({
    baseUrl: 'http://127.0.0.1:8000/v1',
    config: { manage: { start: 'x.cmd' } },
    fetchImpl: async () => ({ ok: true }),
    spawnImpl: () => { throw new Error('should not spawn'); },
  });
  assert.equal(isOwned(), false, 'already running means never recorded as ours');
});

test('lifecycleConfig: start accepts an array (launch the exe directly, bypassing .cmd)', () => {
  const c = lifecycleConfig({ manage: { start: ['C:/py.exe', 'srv.py'] } });
  assert.deepEqual(c.start, ['C:/py.exe', 'srv.py']);
  const s = lifecycleConfig({ manage: { start: 'a.cmd' } });
  assert.equal(s.start, 'a.cmd');
});

test('ensureAsr: array form spawns [exe, ...args] and hides the window', async () => {
  __resetLifecycle();
  const calls = [];
  let n = 0;
  await ensureAsr({
    baseUrl: 'http://127.0.0.1:8000/v1',
    config: { manage: { start: ['C:/py.exe', 'srv.py'], waitMs: 3000 } },
    fetchImpl: async () => { n += 1; if (n <= 2) throw new Error('down'); return { ok: true }; },
    spawnImpl: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { pid: 99, unref() {} }; },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'C:/py.exe');
  assert.deepEqual(calls[0].args, ['srv.py']);
  assert.equal(calls[0].opts.windowsHide, true, 'the window must be hidden, otherwise a black cmd box pops up');
});

test('lifecycleConfig: a .py start gets an interpreter attached automatically (otherwise spawn does nothing)', () => {
  const c = lifecycleConfig({ manage: { start: 'D:/asr-local/server-sherpa.py' } });
  assert.ok(Array.isArray(c.start), 'a .py must be wrapped as [python, script]');
  assert.equal(c.start.length, 2);
  // the interpreter is named python / python.exe / python3 per platform — it just has to be a python
  assert.match(c.start[0], /python(3|\.exe)?$/i, `unexpected interpreter: ${c.start[0]}`);
  assert.equal(c.start[1], 'D:/asr-local/server-sherpa.py');
  // non-.py stays as-is
  assert.equal(lifecycleConfig({ manage: { start: 'x.cmd' } }).start, 'x.cmd');
});
