/**
 * direct-url.test.mjs — field normalization of direct-link records.
 *
 * `fetch.js`'s frameSource uses `uri`, `resolveDirectUrl` uses `url`, and `pipeline.js` reads
 * only `.uri`. Without normalization the direct link from a successful re-resolution is
 * silently dropped: high-res zoom falls back to the local low-res copy, output stays
 * byte-identical with a scan-tier zoom while the manifest still claims reads 1080p.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { frameSourceFromDirect } from '../src/storyboard/direct-url.js';

test('frameSourceFromDirect: resolveDirectUrl’s url normalizes into the uri the pipeline knows', () => {
  const direct = {
    url: 'https://cdn.example/v.mp4?deadline=1',
    height: 1080,
    userAgent: 'UA/1.0',
    referer: 'https://example/',
    expiresAt: 1_700_000_000_000,
  };
  assert.deepEqual(frameSourceFromDirect(direct), {
    uri: 'https://cdn.example/v.mp4?deadline=1',
    userAgent: 'UA/1.0',
    referer: 'https://example/',
    height: 1080,
    expiresAt: 1_700_000_000_000,
  });
});

test('frameSourceFromDirect: input already in frameSource shape keeps its uri (the cache-hit path)', () => {
  assert.deepEqual(
    frameSourceFromDirect({ uri: 'https://cdn.example/v.mp4', userAgent: 'UA' }),
    { uri: 'https://cdn.example/v.mp4', userAgent: 'UA', referer: undefined, height: undefined, expiresAt: undefined },
  );
});

test('frameSourceFromDirect: null and address-less inputs return null', () => {
  assert.equal(frameSourceFromDirect(null), null);
  assert.equal(frameSourceFromDirect(undefined), null);
  assert.equal(frameSourceFromDirect({}), null);
  assert.equal(frameSourceFromDirect({ height: 1080 }), null);
});
