import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
process.env.SCAN_ROOT = await mkdtemp(join(tmpdir(), 'komatose-region-fit-'));
process.env.SCAN_DATA_DIR = join(process.env.SCAN_ROOT, 'data');
process.env.DATABASE_URL = join(process.env.SCAN_DATA_DIR, 'test.db');
const { putDoc } = await import('../src/lib/server/workflowStore');
const { tightenOversizedRegions, sameText } = await import('../src/lib/server/directorRegionFit');

const raw = await sharp({ create: { width: 1000, height: 2000, channels: 3, background: '#fff' } }).png().toBuffer();
const region = (id: string, kind = 'free') => {
  putDoc(null, `region:${id}`, { detectionKind: kind }, 0);
  // A detector boxed a whole building; the sign's lettering is its left fifth.
  return { id, x: 0.1, y: 0.1, w: 0.6, h: 0.1, source: '토로드웨이 극장', sourceState: 'read' } as any;
};
const signal = new AbortController().signal;

test('readings compare letters only', () => {
  assert.equal(sameText('토로드웨이\n극장', '토로드웨이 극장!'), 1);
  assert.ok(sameText('토로드웨어 극장', '토로드웨이 극장') > 0.75, 'one misread syllable still matches');
  assert.ok(sameText('토로', '토로드웨이 극장') < 0.75, 'half the text cut off does not');
});

test('a region boxed round a whole building shrinks to the lettering on its sign', async () => {
  const line = region('building');
  const edits = await tightenOversizedRegions({
    lines: [line], raw, signal,
    call: (async () => ({ fits: false, x: 0, y: 0.3, w: 0.25, h: 0.5, reason: 'The lettering is on the signboard at the left' })) as any,
    read: async () => ['토로드웨이 극장', ''],
  });
  assert.equal(edits.length, 1);
  const e = edits[0];
  assert.equal(e.fitted, true, 'marked so the detector-driven extension leaves it alone');
  assert.ok(e.x >= 0.1 && e.x + e.w <= 0.7 && e.y >= 0.1 && e.y + e.h <= 0.2, 'stays inside the old region');
  assert.ok(e.w * e.h < 0.6 * 0.1 * 0.25, `much smaller: ${e.w}x${e.h}`);
});

test('a proposal that cuts the lettering is refused, and one that already fits changes nothing', async () => {
  const rejected: string[] = [];
  const cut = await tightenOversizedRegions({
    lines: [region('cut')], raw, signal,
    call: (async () => ({ fits: false, x: 0, y: 0.3, w: 0.1, h: 0.5, reason: 'Left edge' })) as any,
    read: async () => ['토로'],
    onRejected: (_line, reason) => rejected.push(reason),
  });
  assert.equal(cut.length, 0);
  assert.match(rejected[0], /not the region's text/);
  const fits = await tightenOversizedRegions({
    lines: [region('fits')], raw, signal,
    call: (async () => ({ fits: true, x: 0, y: 0, w: 1, h: 1, reason: 'Lettering fills the box' })) as any,
    read: async () => { throw new Error('not read when the region fits'); },
  });
  assert.equal(fits.length, 0);
  let asked = false;
  await tightenOversizedRegions({
    lines: [region('bubble', 'bubble')], raw, signal,
    call: (async () => { asked = true; return { fits: true }; }) as any,
    read: async () => [],
  });
  assert.equal(asked, false, 'balloons keep their own geometry');
});
