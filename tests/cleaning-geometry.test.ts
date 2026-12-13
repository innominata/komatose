import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maskInputs } from "../src/lib/maskDiagnostics";
import type { RegionData } from "../src/lib/workflow";

const root = await mkdtemp(join(tmpdir(), "komatose-cleaning-geometry-"));
process.env.SCAN_ROOT = root;
process.env.SCAN_DATA_DIR = join(root, "data");
process.env.DATABASE_URL = join(root, "data/test.db");
const { sqlite } = await import("../src/lib/server/db");
const { getDoc, putDoc } = await import("../src/lib/server/workflowStore");
const { listLines } = await import("../src/lib/server/queries");
const { ensureCleaningGeometry } = await import("../src/lib/server/cleaningGeometry");
sqlite.exec(`INSERT INTO series(id,slug,title,created_at,updated_at) VALUES('s','s','Fixture',1,1);
  INSERT INTO episodes(id,series_id,slug,title,created_at,updated_at) VALUES('e','s','e','Fixture',1,1);
  INSERT INTO images(id,episode_id,filename,original_name,sort_order,width,height,created_at,updated_at)
  VALUES('p','e','page.png','page.png',0,800,600,1,1)`);
after(async () => { sqlite.close(); await rm(root, { recursive: true, force: true }); });
const polygon = [{ x: .05, y: .05 }, { x: .5, y: .05 }, { x: .5, y: .5 }, { x: .05, y: .5 }];
let serial = 0;
function seed(data: RegionData = {}, type = '""', state = 'read') {
  const id = `line-${serial++}`;
  sqlite.prepare(`INSERT INTO lines(id,episode_id,image_id,source,body,source_state,line_type,sort_order,placed,x,y,w,h,updated_at)
    VALUES(?,'e','p','source','English',?,?,0,1,.1,.1,.2,.2,1)`).run(id, state, type);
  putDoc('e', `region:${id}`, data, 0);
  return id;
}
async function run(ids: string[], operation: Parameters<typeof ensureCleaningGeometry>[4], signal?: AbortSignal) {
  await ensureCleaningGeometry('e', 'p', (await listLines('e')).filter(l => ids.includes(l.id)), signal, operation);
}
const region = (id: string) => getDoc<RegionData>(`region:${id}`, {});
putDoc('e', 'page:p', { prepared: 'a'.repeat(64), preparedAt: 1 }, 0);

test('missing bubble geometry is fitted before region mask inputs are read, then reused', async () => {
  const id = seed({ detectionKind: 'bubble' });
  let calls = 0;
  await run([id], async payload => {
    calls++;
    assert.equal(payload.cmd, 'geometry-batch');
    assert.equal(payload.method, 'opencv');
    assert.deepEqual((payload.regions as any[])[0].box, [.1, .1, .2, .2]);
    return { regions: [{ polygon, confidence: .9 }] };
  });
  const inputs = maskInputs((await listLines('e')).filter(l => l.id === id), region);
  assert.deepEqual(inputs[0].polygon, polygon);
  assert.equal(region(id).data.geometryApproved, false);
  assert.equal(region(id).data.geometryConfidence, .9);
  const revision = region(id).revision;
  await run([id], async () => { calls++; return {}; });
  assert.equal(calls, 1);
  assert.equal(region(id).revision, revision);
});

test('saved shapes, source contours, locks, approvals, ignored text and free lettering are preserved', async () => {
  const variants: [RegionData, string?, string?][] = [
    [{ polygon }], [{ polygon, detectionKind: 'free' }], [{ locked: true }],
    [{ geometryApproved: true }], [{}, '""', 'ignored'],
    [{ detectionKind: 'free' }, 'plain'], [{}, 'plain'], [{ renderEnabled: false }],
    [{ directorPresentation: { enclosure: 'none' } as never }],
  ];
  const ids = variants.map(([data, type, state]) => seed(data, type, state));
  const before = ids.map(region);
  let calls = 0;
  await run(ids, async () => { calls++; return {}; });
  assert.equal(calls, 0, 'No geometry operation needed');
  assert.deepEqual(ids.map(region), before);
});

test('invalid interiors and unavailable fitting fall back to text bounds without saving fake geometry', async () => {
  const id = seed();
  await run([id], async () => ({ regions: [{ polygon: [{ x: 5, y: 5 }, { x: 6, y: 5 }, { x: 6, y: 6 }] }] }));
  assert.equal(region(id).data.polygon, undefined);
  await run([id], async () => { throw new Error('unavailable fixture'); });
  assert.equal(region(id).data.polygon, undefined);
});

test('an editor changing geometry during fitting keeps their shape', async () => {
  const id = seed();
  await assert.rejects(run([id], async () => {
    const doc = region(id);
    putDoc('e', doc.id, { ...doc.data, polygon, geometryApproved: true }, doc.revision);
    return { regions: [{ polygon }] };
  }), /Region changed/);
  assert.equal(region(id).data.geometryApproved, true);
});

test('cancellation does not save geometry', async () => {
  const id = seed();
  const abort = new AbortController();
  await assert.rejects(run([id], async () => {
    abort.abort();
    return { regions: [{ polygon }] };
  }, abort.signal), { name: 'AbortError' });
  assert.equal(region(id).data.polygon, undefined);
});
