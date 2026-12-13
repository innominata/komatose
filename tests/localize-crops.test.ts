import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtemp, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
const root = await mkdtemp(join(tmpdir(), 'komatose-localize-crops-test-'));
Object.assign(process.env, { SCAN_ROOT: root, DATABASE_URL: join(root, 'test.db') });
const { localizeRegionCrops } = await import('../src/lib/server/localizeCrops');
after(() => rm(root, { recursive: true, force: true }));
const signal = () => new AbortController().signal;

test('region close-ups add 20 original pixels, clamp page edges, preserve order and run the 2× upscaler', async () => {
  const source = await sharp({ create: { width: 200, height: 160, channels: 3, background: 'white' } })
    .composite([{ input: { create: { width: 20, height: 20, channels: 3, background: 'black' } }, left: 50, top: 40 }]).png().toBuffer();
  const calls: { path: string; width: number; height: number; bytes: Buffer }[] = [];
  const crops = await localizeRegionCrops(source, [
    { id: 'center', x: .25, y: .25, w: .1, h: .125 },
    { id: 'edge', x: 0, y: 0, w: .1, h: .125 },
    { id: 'ignored', x: 0, y: 0, w: .1, h: .1, sourceState: 'ignored' },
    { id: 'missing', x: null, y: null, w: null, h: null },
    { id: 'invalid', x: NaN, y: 0, w: .1, h: .1 },
    { id: 'outside', x: 2, y: 0, w: .1, h: .1 },
  ], signal(), [], undefined, async payload => {
    assert.equal(payload.cmd, 'upscale'); assert.equal(payload.scale, 2);
    const bytes = await readFile(String(payload.path));
    const meta = await sharp(bytes).metadata();
    calls.push({ path: String(payload.path), width: meta.width!, height: meta.height!, bytes });
    await sharp(bytes).resize(meta.width! * 2, meta.height! * 2).png().toFile(String(payload.out));
    return { ok: true } as any;
  });
  assert.deepEqual(crops.map(c => c.lineId), ['center', 'edge']);
  assert.deepEqual(calls.map(c => [c.width, c.height]), [[60, 60], [40, 40]]);
  assert.deepEqual(await Promise.all(crops.map(async c => { const m = await sharp(c.image).metadata(); return [m.width, m.height]; })), [[120, 120], [80, 80]]);
  const original = await sharp(calls[0].bytes).removeAlpha().raw().toBuffer();
  assert.equal(original[(20 * 60 + 20) * 3], 0, 'lettering remains at its padded offset');
  assert.equal(original[0], 255, 'context padding is retained');
  await assert.rejects(access(dirname(calls[0].path)), { code: 'ENOENT' });
});

test('censors are burned in before enhancement and repainted on the enhanced crops', async () => {
  const source = await sharp({ create: { width: 100, height: 100, channels: 3, background: 'white' } }).png().toBuffer();
  const crops = await localizeRegionCrops(source, [{ id: 'r', x: .4, y: .4, w: .2, h: .2 }], signal(),
    [{ id: 'c', x: .4, y: .4, w: .2, h: .2 }], undefined, async payload => {
      const pixels = await sharp(await readFile(String(payload.path))).removeAlpha().raw().toBuffer();
      assert.equal(pixels[(30 * 60 + 30) * 3], 0, 'upscaler input is already censored');
      // Deliberately erase the black box to verify repainting after enhancement.
      await sharp({ create: { width: 120, height: 120, channels: 3, background: 'white' } }).png().toFile(String(payload.out));
      return { ok: true } as any;
    });
  const pixels = await sharp(crops[0].image).removeAlpha().raw().toBuffer();
  assert.equal(pixels[(60 * 120 + 60) * 3], 0);
  assert.equal(pixels[0], 255);
});

test('upscaler failures and cancellation clean scratch files rather than silently sending ordinary resized crops', async () => {
  const source = await sharp({ create: { width: 100, height: 100, channels: 3, background: 'white' } }).png().toBuffer();
  const regions = [{ id: 'r', x: .4, y: .4, w: .2, h: .2 }];
  let input = '';
  await assert.rejects(localizeRegionCrops(source, regions, signal(), [], undefined, async payload => {
    input = String(payload.path); throw new Error('Upscaler unavailable');
  }), /Upscaler unavailable/);
  await assert.rejects(access(dirname(input)), { code: 'ENOENT' });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(localizeRegionCrops(source, regions, controller.signal), { name: 'AbortError' });
});

const { sqlite } = await import('../src/lib/server/db');
const { assetPath, hash, storeAsset, getDoc } = await import('../src/lib/server/workflowStore');
const { writeFile } = await import('node:fs/promises');
sqlite.prepare("INSERT INTO series(id,slug,title,created_at,updated_at) VALUES('s','s','Series',1,1)").run();
sqlite.prepare("INSERT INTO episodes(id,series_id,slug,title,created_at,updated_at) VALUES('e','s','e','Chapter',1,1)").run();
const patterned = () => sharp({ create: { width: 200, height: 160, channels: 3, background: 'white' } })
  .composite([{ input: { create: { width: 30, height: 20, channels: 3, background: 'black' } }, left: 50, top: 40 }]).png().toBuffer();
const box = { id: 'r', x: .25, y: .25, w: .1, h: .125, updatedAt: 1 };
const resize: Parameters<typeof localizeRegionCrops>[5] = async payload => {
  const bytes = await readFile(String(payload.path));
  const { width, height } = await sharp(bytes).metadata();
  await sharp(bytes).resize(width! * 2, height! * 2).png().toFile(String(payload.out));
  return { ok: true } as any;
};

test('disk cache reuses upscaled crops across runs and text edits, but refreshes changed pixels, bounds and censors', async () => {
  const raw = await patterned(), cache = { episodeId: 'e', imageId: 'cache-page' };
  let calls = 0;
  const operation: typeof resize = async (payload, abort) => { calls++; return resize!(payload, abort); };
  const run = (source = raw, region = box, censors: any[] = []) => localizeRegionCrops(source, [region], signal(), censors, undefined, operation, cache);
  const first = await run();
  assert.equal(calls, 1);
  const again = await run(raw, { ...box, updatedAt: Date.now() });
  assert.equal(calls, 1, 'text-only edits do not require enhancement');
  assert.equal(again[0].hash, first[0].hash);
  const moved = await run(raw, { ...box, x: .3 });
  assert.equal(calls, 2);
  assert.notEqual(moved[0].key, first[0].key);
  await run(await sharp(raw).negate().png().toBuffer(), { ...box, x: .3 });
  assert.equal(calls, 3);
  await run(raw, box, [{ id: 'c', x: .25, y: .25, w: .1, h: .1 }]);
  assert.equal(calls, 4);
  await run(raw, box, [{ id: 'c', x: .25, y: .25, w: .1, h: .1 }]);
  assert.equal(calls, 4, 'unchanged censored crops are reused');
  const doc = getDoc<any>('localize-crops:cache-page', {});
  assert.equal(doc.canUndo, false, 'derived cache does not add user undo history');
});

test('existing job snapshots reuse legacy crop files only when the raw page and region are unchanged', async () => {
  const raw = await patterned();
  const original = await localizeRegionCrops(raw, [box], signal(), [], undefined, resize);
  const saved = await storeAsset(original[0].image);
  const previous = [{ raw: hash(raw), capturedAt: 100, imageId: 'legacy', pageLabel: 'Page 1', regionCrops: [{ lineId: box.id, hash: saved }] }];
  const noUpscale: typeof resize = async () => { throw new Error('Unexpected upscaling'); };
  const reused = await localizeRegionCrops(raw, [box], signal(), [], undefined, noUpscale, { episodeId: 'e', imageId: 'legacy', previous });
  assert.equal(reused[0].hash, saved);
  for (const [imageId, source, region] of [
    ['legacy-moved', raw, { ...box, x: .3, updatedAt: 101 }],
    ['legacy-changed', await sharp(raw).negate().png().toBuffer(), box],
  ] as const) {
    let calls = 0;
    await localizeRegionCrops(source, [region], signal(), [], undefined, async (payload, abort) => { calls++; return resize!(payload, abort); }, { episodeId: 'e', imageId, previous });
    assert.equal(calls, 1);
  }
});

test('missing or corrupt crop files regenerate only the damaged entry and remain reusable', async () => {
  const raw = await patterned(), cache = { episodeId: 'e', imageId: 'damaged' };
  const regions = [box, { ...box, id: 'other', x: .7 }];
  let calls = 0;
  const operation: typeof resize = async (payload, abort) => { calls++; return resize!(payload, abort); };
  let crops = await localizeRegionCrops(raw, regions, signal(), [], undefined, operation, cache);
  assert.equal(calls, 2);
  await rm(assetPath(crops[0].hash!));
  crops = await localizeRegionCrops(raw, regions, signal(), [], undefined, operation, cache);
  assert.equal(calls, 3);
  await writeFile(assetPath(crops[0].hash!), 'broken image');
  await localizeRegionCrops(raw, regions, signal(), [], undefined, operation, cache);
  assert.equal(calls, 4);
  await localizeRegionCrops(raw, regions, signal(), [], undefined, operation, cache);
  assert.equal(calls, 4);
});

test('completed crops survive an interrupted batch before a job snapshot is saved', async () => {
  const raw = await patterned(), cache = { episodeId: 'e', imageId: 'interrupted' };
  const regions = [box, { ...box, id: 'other', x: .7 }];
  let calls = 0;
  await assert.rejects(localizeRegionCrops(raw, regions, signal(), [], undefined, async (payload, abort) => {
    if (++calls === 2) throw new Error('Stopped');
    return resize!(payload, abort);
  }, cache), /Stopped/);
  let retried = 0;
  await localizeRegionCrops(raw, regions, signal(), [], undefined, async (payload, abort) => { retried++; return resize!(payload, abort); }, cache);
  assert.equal(retried, 1);
});

test('saved crop cache references survive asset collection without a proofread job snapshot', async () => {
  const raw = await patterned(), cache = { episodeId: 'e', imageId: 'retained' };
  const crops = await localizeRegionCrops(raw, [box], signal(), [], undefined, resize, cache);
  const { collectUnusedAssets } = await import('../src/lib/server/assetGc');
  const result = await collectUnusedAssets({ minAgeMs: 0 });
  assert.equal(result.deferred, false);
  assert.deepEqual(await readFile(assetPath(crops[0].hash!)), crops[0].image);
  const reused = await localizeRegionCrops(raw, [box], signal(), [], undefined, async () => {
    throw new Error('Retained crop should bypass the upscaler');
  }, cache);
  assert.equal(reused[0].hash, crops[0].hash);
});
