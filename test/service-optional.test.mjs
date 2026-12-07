/**
 * service-optional.test.mjs — fetching an **optional service** must go through `ctx.get()`,
 * never rely on `ctx?.xxx`.
 *
 * ## The incident
 *
 * 0.5.9 removed `attachments` from `inject` to fix "host hangs after installing the plugin"
 * (cordis's `inject` is a hard dependency: when a service is missing, `apply` never gets called
 * at all). But the access site only gained a `?.`:
 *
 *     const saveImage = ctx?.attachments?.saveImage;   // looks like runtime probing
 *
 * **It still throws under cordis**: its ctx is a Proxy, and when the service was not declared in
 * `inject` the `get` trap throws `cannot get property "attachments" without inject`. `?.` only
 * guards null/undefined, not exceptions.
 *
 * User report (2026-11-01, Win10 / DSH 0.2.1-rc.3 / Node 24.21): after installing 0.5.9 the
 * storyboard tool failed right away with `cannot get property "attachments" without inject`;
 * rolling back to 0.5.3 restored normal behavior.
 *
 * ## What is pinned down here
 *
 * A ctx that "throws like cordis does" is built, then asserted: `serviceOf()` absorbs the throw
 * and `attachSheetImages()` surfaces a **readable error** instead of the host's internal wording.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { serviceOf, attachSheetImages } from '../src/tools/shared.js';

/** Mimic a cordis scoped ctx: accessing a service not declared in inject throws */
function cordisCtx({ provided = {}, hasGet = true } = {}) {
  const ctx = hasGet
    ? { get: (name) => provided[name] }
    : {};
  return new Proxy(ctx, {
    get(target, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return target[prop];
      if (prop in target) return target[prop];
      if (prop in provided) return provided[prop];
      throw new Error(`cannot get property "${String(prop)}" without inject`);
    },
  });
}

test('serviceOf: absorbs cordis "without inject" throws and returns null', () => {
  const ctx = cordisCtx();
  assert.equal(serviceOf(ctx, 'attachments'), null, 'unregistered service must yield null, not throw');
});

test('serviceOf: registered services resolve as usual', () => {
  const saveImage = async () => ({ url: 'x' });
  const ctx = cordisCtx({ provided: { attachments: { saveImage } } });
  assert.equal(serviceOf(ctx, 'attachments')?.saveImage, saveImage);
});

test('serviceOf: falls back to property access on older hosts without get()', () => {
  const attachments = { saveImage: 'fn' };
  const plain = { attachments };
  assert.equal(serviceOf(plain, 'attachments'), attachments);
  // an **error-throwing** plain object is also absorbed (a Proxy does not always carry get())
  const throwing = { get attachments() { throw new Error('boom'); } };
  assert.equal(serviceOf(throwing, 'attachments'), null);
});

test('serviceOf: null / undefined ctx yields null directly', () => {
  assert.equal(serviceOf(null, 'attachments'), null);
  assert.equal(serviceOf(undefined, 'attachments'), null);
});

test('attachSheetImages: readable error when attachments is missing, not the host wording', async () => {
  const ctx = cordisCtx();          // accessing attachments throws "without inject"
  await assert.rejects(
    () => attachSheetImages(ctx, { sheets: [{ png: Buffer.from('x'), sheet: 1 }] }),
    (e) => {
      assert.match(e.message, /no `attachments` service/, `expected a human-readable message, got: ${e.message}`);
      assert.doesNotMatch(e.message, /without inject/, 'must not leak the host internal error verbatim');
      return true;
    },
  );
});

test('attachSheetImages: submits every image normally when attachments exists', async () => {
  const saved = [];
  const ctx = cordisCtx({
    provided: { attachments: { saveImage: async (a) => { saved.push(a.name); return { url: a.name }; } } },
  });
  const images = await attachSheetImages(ctx, {
    sheets: [{ png: Buffer.from('a'), sheet: 1 }, { png: Buffer.from('b'), sheet: 2 }],
  });
  assert.deepEqual(saved, ['storyboard-1.png', 'storyboard-2.png']);
  assert.equal(images.length, 2);
});

/* ------------------------------------------------------------------ this binding */

/**
 * The newer host's `attachments.saveImage` reads `this.compression` internally (0.2.1-rc.5).
 * Taking the method off the service and calling it bare → `this` is undefined →
 * `Cannot read properties of undefined (reading 'compression')`.
 *
 * User report (2026-11-01, Bilibili comment): every tool that produces images failed at the
 * "save as attachment" final step with this error. So call sites must `.call(attachments, ...)`,
 * never `const f = svc.m; f(...)`.
 */
function ctxWithThisBoundService(extra = {}) {
  const attachments = {
    compression: 'zstd',
    calls: [],
    async saveImage({ data, mediaType, name }) {
      // exactly what the host does internally: read the config off the instance
      if (!this || typeof this.compression !== 'string') {
        throw new TypeError("Cannot read properties of undefined (reading 'compression')");
      }
      this.calls.push({ bytes: data?.length ?? 0, mediaType, name });
      return { attachmentId: `${name}#${this.compression}`, mediaType, bytes: data?.length ?? 0 };
    },
    ...extra,
  };
  return { get: (n) => (n === 'attachments' ? attachments : undefined), _svc: attachments };
}

test('attachSheetImages: saveImage must be invoked on the service instance (newer host reads this.compression)', async () => {
  const ctx = ctxWithThisBoundService();
  const result = { sheets: [{ sheet: 1, png: Buffer.alloc(64) }, { sheet: 2, png: Buffer.alloc(32) }] };
  const images = await attachSheetImages(ctx, result);
  assert.equal(images.length, 2);
  assert.equal(images[0].attachmentId, 'storyboard-1.png#zstd', 'a lost `this` cannot assemble this id');
  assert.deepEqual(ctx._svc.calls.map((c) => c.name), ['storyboard-1.png', 'storyboard-2.png']);
  assert.equal(ctx._svc.calls[0].mediaType, 'image/png');
});

test('attachSheetImages: readable error when the service is missing, not a TypeError', async () => {
  const ctx = { get: () => undefined };
  await assert.rejects(
    () => attachSheetImages(ctx, { sheets: [{ sheet: 1, png: Buffer.alloc(8) }] }),
    /no `attachments` service/,
  );
});
