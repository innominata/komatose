import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, utimes, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

process.env.SCAN_ROOT = await mkdtemp(join(tmpdir(), 'komatose-retention-'));
process.env.SCAN_DATA_DIR = join(process.env.SCAN_ROOT, 'data');
process.env.DATABASE_URL = join(process.env.SCAN_DATA_DIR, 'scan.db');
const { sqlite } = await import('../src/lib/server/db');
const { storeAsset, assetPath, getDoc, putDoc } = await import('../src/lib/server/workflowStore');
const { pruneDirectorRuns, compactCompletedChapter } = await import('../src/lib/server/workflowRetention');
const { maintainChapterRetention } = await import('../src/lib/server/retentionMaintenance');
const { completeOutstandingPages } = await import('../src/lib/server/stepUndo');
const { collectUnusedAssets } = await import('../src/lib/server/assetGc');
const { episodeDir } = await import('../src/lib/server/storage');
const { clearFinishedJobs, clearAllJobs, createJob } = await import('../src/lib/server/jobs');
const { withDirector } = await import('../src/lib/server/directorAudit');
sqlite.exec("INSERT INTO users(id,username,password_hash,role,created_at) VALUES('u','u','x','admin',1); INSERT INTO series(id,slug,title,created_at,updated_at) VALUES('s','s','Series',1,1)");

function chapter(id: string) {
  sqlite.prepare("INSERT INTO episodes(id,series_id,slug,title,numbering_stale,created_at,updated_at) VALUES(?,'s',?,?,0,1,1)").run(id, id, id);
  sqlite.prepare("INSERT INTO images(id,episode_id,filename,original_name,width,height,page_number,created_at,updated_at) VALUES(?,?,?,'raw.png',20,20,1,1,1)").run(`${id}-p`, id, 'raw.png');
  sqlite.prepare("INSERT INTO lines(id,episode_id,image_id,body,source_state,updated_at) VALUES(?,?,?,'','ignored',1)").run(`${id}-l`, id, `${id}-p`);
}
function run(episode: string, id: string, at: number, state = 'completed') {
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,scope,model,proofreader,state,page_ids,created_at,updated_at) VALUES(?,?,'chapter','{}','{}',?,'[]',?,?)").run(id, episode, state, at, at);
  sqlite.prepare("INSERT INTO director_events(run_id,episode_id,kind,detail,created_at) VALUES(?,?,'model','{}',1)").run(id, episode);
}
function job(episode: string, id: string, kind: string, payload = {}, progress = {}) {
  sqlite.prepare("INSERT INTO workflow_jobs(id,episode_id,kind,state,payload,progress,created_at,updated_at) VALUES(?,?,?,'completed',?,?,1,1)")
    .run(id, episode, kind, JSON.stringify(payload), JSON.stringify(progress));
}

test('only the latest two runs per chapter retain evidence; reviews and current styles survive', () => {
  chapter('runs'); chapter('other');
  run('runs', 'r1', 1); run('runs', 'r2', 2); run('runs', 'r3', 3);
  run('other', 'other-run', 1);
  job('runs', 'r1', 'director');
  job('runs', 'child', 'clean', { directorRunId: 'r1' });
  job('runs', 'legacy-child', 'transcribe');
  job('runs', 'review', 'page-proofread', { directorRunId: 'r1' }, { critique: 'Keep this review for training.' });
  sqlite.prepare("INSERT INTO director_stages(run_id,image_id,stage,state,input,child_id,updated_at) VALUES('r1','runs-p','transcribe','done','{}','legacy-child',1)").run();
  putDoc(null, 'series:s', { styles: { adopted: { fontId: 'font' } } }, 0);
  assert.equal(pruneDirectorRuns(sqlite, 'runs'), 1);
  assert.deepEqual(sqlite.prepare("SELECT id FROM director_runs WHERE episode_id='runs' ORDER BY id").all(), [{ id: 'r2' }, { id: 'r3' }]);
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM director_events WHERE run_id='r1'").get() as { n: number }).n, 0);
  for (const id of ['r1', 'child', 'legacy-child']) assert.equal(sqlite.prepare('SELECT 1 FROM workflow_jobs WHERE id=?').get(id), undefined);
  assert.ok(sqlite.prepare("SELECT 1 FROM workflow_jobs WHERE id='review'").get());
  assert.ok(sqlite.prepare("SELECT 1 FROM director_runs WHERE id='other-run'").get());
  assert.equal(getDoc<any>('series:s', {}).data.styles.adopted.fontId, 'font');
});

test('running work is protected and Director child jobs record their owner', () => {
  chapter('live');
  run('live', 'live-old', 1, 'running'); run('live', 'live-new1', 2); run('live', 'live-new2', 3);
  assert.equal(pruneDirectorRuns(sqlite, 'live'), 0);
  assert.equal(compactCompletedChapter(sqlite, 'live'), false);
  const id = withDirector({ runId: 'live-old', episodeId: 'live' }, () => createJob('live', 'clean', {}));
  assert.equal(JSON.parse((sqlite.prepare('SELECT payload FROM workflow_jobs WHERE id=?').get(id) as { payload: string }).payload).directorRunId, 'live-old');
});

test('export-ready chapters lose history, retain editable layers and reviews, and collect only orphaned files', async () => {
  chapter('finished'); chapter('unfinished');
  const raw = await storeAsset(Buffer.from('immutable raw'));
  const art = await storeAsset(Buffer.from('current cleaned artwork'));
  const old = await storeAsset(Buffer.from('old undo artwork'));
  const reviewImage = await storeAsset(Buffer.from('proofreader snapshot'));
  const undoOnly = await storeAsset(Buffer.from('other chapter prepare undo'));
  const shared = await storeAsset(Buffer.from('shared current lettering mask'));
  const orphan = await storeAsset(Buffer.from('already orphaned crop'));
  const fresh = await storeAsset(Buffer.from('in-flight asset'));
  const reused = await storeAsset(Buffer.from('reused orphan still being saved'));
  await utimes(assetPath(reused), new Date(1_000), new Date(1_000));
  await storeAsset(Buffer.from('reused orphan still being saved'));
  putDoc('finished', 'page:finished-p', { prepared: raw, original: raw, preparedAt: 1, cleanBase: old }, 0);
  putDoc('finished', 'page:finished-p', { prepared: raw, original: raw, preparedAt: 1, cleanBase: art, previousArtwork: old, cleanFinishes: [{ answer: old }] }, 1);
  putDoc('finished', 'region:finished-l', { textMask: shared, style: { fontId: 'font' }, layout: { key: 'editable' } }, 0);
  putDoc('unfinished', 'region:unfinished-l', { textMask: shared }, 0);
  const dir = episodeDir('s', 'finished');
  const otherDir = episodeDir('s', 'unfinished');
  await mkdir(join(dir, 'reslice-undo-example'), { recursive: true });
  await mkdir(otherDir, { recursive: true });
  for (const name of ['raw.png', 'raw.png.orig', 'raw.png.bak.1']) await writeFile(join(dir, name), name);
  await writeFile(join(dir, 'reslice-undo-example', 'upload.png.orig'), 'original before slicing');
  await writeFile(join(dir, 'undo.json'), JSON.stringify([{ old, shared }]));
  await writeFile(join(otherDir, 'undo.json'), JSON.stringify([{ artwork: undoOnly }]));
  run('finished', 'finish-run', 1);
  sqlite.prepare('INSERT INTO director_assets VALUES(?,?)').run('finish-run', old);
  sqlite.prepare("INSERT INTO director_examples(id,series_id,episode_id,image_id,line_id,type_id,fingerprint,data,updated_at) VALUES('finished-ex','s','finished','finished-p','finished-l','plain','fp',?,1)")
    .run(JSON.stringify({ id: 'finished-ex', crop: shared }));
  job('finished', 'finish-review', 'page-proofread', { followUpOf: 'prior-review' }, { critique: 'Reference review', snapshot: { raw: reviewImage }, log: [{ response: 'Full review transcript' }] });
  job('finished', 'finish-old-job', 'clean', {}, { artifact: old });
  await maintainChapterRetention('unfinished');
  assert.ok(sqlite.prepare("SELECT 1 FROM workflow_docs WHERE id='region:unfinished-l'").get());
  completeOutstandingPages('finished');
  const { readiness } = await import('../src/lib/server/workflowService');
  const { getSeries, getEpisode, listImages, listLines } = await import('../src/lib/server/queries');
  const { exportBlockers } = await import('../src/lib/workflow');
  const ready = async () => exportBlockers(readiness((await getSeries('s'))!, (await getEpisode('finished'))!, await listImages('finished'), await listLines('finished')));
  assert.deepEqual(await ready(), []);
  const savedReview = sqlite.prepare("SELECT * FROM workflow_jobs WHERE id='finish-review'").get();
  await maintainChapterRetention('finished');
  assert.deepEqual(await ready(), [], 'compaction must preserve export readiness stamps');
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM director_runs WHERE episode_id='finished'").get() as { n: number }).n, 0);
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM director_examples WHERE episode_id='finished'").get() as { n: number }).n, 1, 'compaction must preserve learned series-memory examples for completed chapters');
  assert.equal((sqlite.prepare("SELECT count(*) AS n FROM workflow_revisions WHERE episode_id='finished'").get() as { n: number }).n, 0);
  assert.deepEqual(sqlite.prepare("SELECT * FROM workflow_jobs WHERE id='finish-review'").get(), savedReview);
  const current = getDoc<any>('page:finished-p', {});
  assert.equal(current.canUndo, false);
  assert.equal(current.data.cleanBase, art);
  assert.equal(current.data.original, raw);
  assert.equal(current.data.previousArtwork, undefined);
  assert.equal(getDoc<any>('region:finished-l', {}).data.layout.key, 'editable');
  assert.equal(await readFile(join(dir, 'undo.json'), 'utf8'), '[]');
  assert.equal(existsSync(join(dir, 'raw.png.bak.1')), false);
  assert.equal(await readFile(join(dir, 'raw.png.orig'), 'utf8'), 'raw.png.orig');
  assert.equal(await readFile(join(dir, 'raw-originals-example', 'upload.png.orig'), 'utf8'), 'original before slicing');
  const past = new Date(1_000);
  for (const hash of [raw, art, old, reviewImage, undoOnly, shared, orphan]) await utimes(assetPath(hash), past, past);
  await rename(assetPath(reviewImage), join(process.env.SCAN_DATA_DIR!, 'workflow', 'assets', `.gc-${reviewImage}`));
  const result = await collectUnusedAssets();
  assert.equal(result.deferred, false);
  for (const hash of [raw, art, reviewImage, undoOnly, shared, fresh, reused]) assert.ok(existsSync(assetPath(hash)), `preserve ${hash}`);
  for (const hash of [old, orphan]) assert.equal(existsSync(assetPath(hash)), false);
  assert.equal(getDoc<any>('region:unfinished-l', {}).data.textMask, shared);
  // Corrections still use the ordinary editor and save current artwork/metadata.
  putDoc('finished', current.id, { ...current.data, cleanBase: raw }, current.revision);
  assert.equal(getDoc<any>(current.id, {}).data.cleanBase, raw);
});

test('asset collection defers while a series restore is staging its references', async () => {
  const orphan = await storeAsset(Buffer.from('orphan during restore'));
  await utimes(assetPath(orphan), new Date(1_000), new Date(1_000));
  const staging = join(process.env.SCAN_DATA_DIR!, 'series-backups', '.restore-test');
  await mkdir(staging, { recursive: true });
  const result = await collectUnusedAssets();
  assert.equal(result.deferred, true);
  assert.equal(result.removed, 0);
  assert.ok(existsSync(assetPath(orphan)));
  await rm(staging, { recursive: true });
});

test('a glossary decision survives chapter cleanup with the other suggestions still pending', async () => {
  const { decideGlossaryMineTerms } = await import('../src/lib/server/glossaryMine');
  const { getSeries, getEpisode } = await import('../src/lib/server/queries');
  const { listJobs } = await import('../src/lib/server/jobs');
  chapter('terms');
  job('terms', 'term-review', 'glossary-mine', {}, { terms: [
    { source: '東京', translation: 'Tokyo', kind: 'place', state: 'pending' },
    { source: '大阪', translation: 'Osaka', kind: 'place', state: 'pending' },
  ] });
  const opts = { series: (await getSeries('s'))!, episode: (await getEpisode('terms'))!,
    user: { id: 'u', username: 'u', role: 'admin' as const }, jobId: 'term-review' };
  await decideGlossaryMineTerms({ ...opts, decisions: [{ source: '東京', decision: 'accept' }] });
  assert.ok(compactCompletedChapter(sqlite, 'terms'));
  const review = listJobs('terms', 'summary').find(j => j.id === opts.jobId);
  assert.equal(review?.progress.terms[1].state, 'pending');
  const next = await decideGlossaryMineTerms({ ...opts, decisions: [{ source: '大阪', decision: 'reject' }] });
  assert.deepEqual(next.terms.map(t => t.state), ['accepted', 'rejected']);
});

test('clearing job lists preserves proofreader references', () => {
  chapter('clear');
  job('clear', 'clear-review', 'page-proofread', {}, { critique: 'Keep me' });
  job('clear', 'clear-clean', 'clean');
  assert.equal(clearFinishedJobs('clear'), 1);
  assert.ok(sqlite.prepare("SELECT 1 FROM workflow_jobs WHERE id='clear-review'").get());
  assert.equal(clearAllJobs('clear'), 0);
});

test('visible typesetting renders identically after compaction and remains editable', async () => {
  const sharp = (await import('sharp')).default;
  const { uploadFont } = await import('../src/lib/server/typesetting');
  const { typesetRegions, readiness } = await import('../src/lib/server/workflowService');
  const { getSeries, getEpisode, listImages, listLines } = await import('../src/lib/server/queries');
  const { renderPage } = await import('../src/lib/server/finishedExport');
  const { exportBlockers } = await import('../src/lib/workflow');
  chapter('render');
  sqlite.prepare("UPDATE images SET width=400,height=500 WHERE id='render-p'").run();
  sqlite.prepare("UPDATE lines SET source='source',body='Hello there',source_state='read',status='approved',placed=1,x=.1,y=.1,w=.8,h=.8 WHERE id='render-l'").run();
  const font = (await uploadFont('s', 'Fixture.otf', await readFile('/usr/share/fonts/julietaula-montserrat-fonts/Montserrat-Regular.otf'))).font;
  const prefs = getDoc<any>('series:s', {});
  putDoc(null, prefs.id, { ...prefs.data, style: { fontId: font.id, size: 23, minSize: 6, autoContrast: false } }, prefs.revision);
  const bytes = await sharp({ create: { width: 400, height: 500, channels: 3, background: 'white' } }).png().toBuffer();
  const raw = await storeAsset(bytes);
  putDoc('render', 'page:render-p', { prepared: raw, original: raw, preparedAt: 1, cleanBase: raw, cleanApproved: true }, 0);
  putDoc('render', 'region:render-l', { geometryApproved: true, polygon: [{ x: .1, y: .1 }, { x: .9, y: .1 }, { x: .9, y: .9 }, { x: .1, y: .9 }], style: { fontId: font.id, size: 23, minSize: 6, autoContrast: false } }, 0);
  const series = (await getSeries('s'))!, episode = (await getEpisode('render'))!;
  const fitted = await typesetRegions(series, episode, await listImages('render'), await listLines('render'), new AbortController().signal, () => {}, undefined, { savedStyle: true });
  assert.equal(fitted.completed, 1, JSON.stringify(fitted));
  completeOutstandingPages('render');
  const render = async () => renderPage({ image: (await listImages('render'))[0], source: getDoc<any>('page:render-p', {}).data, sourceRevision: 0, dpi: 72,
    regions: (await listLines('render')).map(line => ({ line, data: getDoc<any>(`region:${line.id}`, {}).data, revision: 0 })) });
  const before = (await render()).composite;
  assert.equal(exportBlockers(readiness(series, episode, await listImages('render'), await listLines('render'))).length, 0);
  await maintainChapterRetention('render');
  assert.deepEqual((await render()).composite, before);
  const region = getDoc<any>('region:render-l', {});
  assert.equal(region.canUndo, false);
  assert.equal(getDoc<any>('series:s', {}).data.style.fontId, font.id);
  assert.ok(region.data.layout);
  assert.ok((await readFile(assetPath(raw))).length);
});
