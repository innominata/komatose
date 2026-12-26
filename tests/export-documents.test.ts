import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';

const root = await mkdtemp(join(tmpdir(), 'komatose-export-documents-'));
process.env.SCAN_ROOT = root;
process.env.SCAN_DATA_DIR = join(root, 'data');
process.env.DATABASE_URL = join(root, 'data/test.db');
const { sqlite } = await import('../src/lib/server/db');
const { getDoc, putDoc } = await import('../src/lib/server/workflowStore');
const { getEpisode, getSeries } = await import('../src/lib/server/queries');
const { captureExportMetadata, buildExport } = await import('../src/lib/server/finishedExport');
const { chapterScript, exportDocument } = await import('../src/lib/server/exportDocuments');
const { GET, POST } = await import('../src/routes/api/series/[id]/export-documents/+server');
sqlite.prepare("INSERT INTO users(id,username,password_hash,role,created_at) VALUES('u','fixture','unused','admin',1)").run();
sqlite.prepare("INSERT INTO series(id,slug,title,created_at,updated_at) VALUES('s','fixture','Fixture series',1,1),('other','other','Private',1,1)").run();
const user = { id: 'u', username: 'fixture', role: 'admin' };
after(async () => { sqlite.close(); await rm(root, { recursive: true, force: true }); });

for (const [id, order] of [['third', 3], ['first', 1], ['second', 2]] as const) {
  sqlite.prepare('INSERT INTO episodes(id,series_id,slug,title,sort_order,created_at,updated_at) VALUES(?,?,?,?,?,1,1)').run(id, 's', id, `Chapter ${order}`, order);
  sqlite.prepare('INSERT INTO images(id,episode_id,filename,original_name,sort_order,width,height,caption,page_number,created_at,updated_at) VALUES(?,?,?,?,0,100,200,?,1,1,1)').run(`${id}-page`, id, 'missing.png', 'missing.png', `Scene ${order}: a rainy street.`);
}
sqlite.prepare("INSERT INTO episodes(id,series_id,slug,title,created_at,updated_at) VALUES('private','other','private','Private chapter',1,1)").run();
putDoc(null, 'series:s', { regionKinds: [{ id: 'memory', label: 'Flashback', color: '#abcdef' }] }, 0);
putDoc('first', 'chapter:first', { chapterSummary: 'Two friends meet in Seoul.' }, 0);
function line(id: string, chapterId: string, imageId: string | null, order: number, type: string, extra = {}) {
  sqlite.prepare(`INSERT INTO lines(id,episode_id,image_id,source,body,source_state,status,line_type,sort_order,placed,updated_at)
    VALUES(?,?,?,'안녕하세요','Hello there','read','needs_work',?,?,?,1)`).run(id, chapterId, imageId, type, order, imageId ? 1 : 0);
  if (Object.keys(extra).length) putDoc(chapterId, `region:${id}`, extra, 0);
}
// Insert out of order so tests catch reliance on row/insertion order.
line('late', 'first', 'first-page', 8, 'memory');
line('early', 'first', 'first-page', 1, '()');
line('ignored', 'first', 'first-page', 9, 'plain');
sqlite.prepare("UPDATE lines SET source_state='ignored',ignore_reason='watermark',source='',body='' WHERE id='ignored'").run();
line('unplaced', 'first', null, 10, '""');
line('second-line', 'second', 'second-page', 0, '::');
line('third-line', 'third', 'third-page', 0, '[]');
const series = (await getSeries('s'))!;
const episode = (await getEpisode('first'))!;
const snapshot = () => captureExportMetadata(series, episode);
function event(body?: unknown, actor: typeof user | null = user, seriesId = 's') {
  return { locals: { user: actor }, params: { id: seriesId }, request: new Request('http://fixture/export-documents', {
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  }) } as any;
}

test('bilingual and English scripts retain region types, stable IDs, scene notes and all text', () => {
  const text = chapterScript(snapshot(), true);
  assert.match(text, /Series: Fixture series/);
  assert.match(text, /Chapter: Chapter 1 \[first\]/);
  assert.match(text, /Chapter scene summary:\nTwo friends meet in Seoul\./);
  assert.ok(text.indexOf('--- Page 1 ---') < text.indexOf('Scene notes:'));
  assert.ok(text.indexOf('Scene 1: a rainy street.') < text.indexOf('ID: early'));
  assert.ok(text.indexOf('ID: early') < text.indexOf('ID: late'));
  assert.match(text, /Thought \[\(\)\]/);
  assert.match(text, /Flashback \[memory\]/);
  assert.match(text, /Original:\n안녕하세요\nEnglish:\nHello there/);
  assert.match(text, /ignored: watermark/);
  assert.match(text, /\[not translated\]/);
  assert.match(text, /Unplaced \/ no page[\s\S]*ID: unplaced/);
  const english = chapterScript(snapshot(), false);
  assert.match(english, /Thought/);
  assert.match(english, /Scene 1: a rainy street\./);
  assert.doesNotMatch(english, /안녕하세요|Original:/);
  const withoutNotes = chapterScript(snapshot(), true, false);
  assert.doesNotMatch(withoutNotes, /rainy street|Two friends|Scene notes/);
  assert.match(withoutNotes, /안녕하세요/);
  const compact = chapterScript(snapshot(), true, { includeEmptyPages: false, includeIds: false });
  assert.doesNotMatch(compact, /ID: early|\[No regions\]/);
  assert.match(compact, /Region 1 · Thought/);
});

test('script export can omit empty pages and region IDs', () => {
  sqlite.prepare("INSERT INTO images(id,episode_id,filename,original_name,sort_order,width,height,caption,page_number,created_at,updated_at) VALUES('empty-page','first','blank.png','blank.png',1,100,200,'Blank',3,1,1)").run();
  const withEmpty = chapterScript(captureExportMetadata(series, episode), true);
  assert.match(withEmpty, /--- Page 2 ---[\s\S]*Scene notes:\nBlank[\s\S]*\[No regions\]/);
  const withoutEmpty = chapterScript(captureExportMetadata(series, episode), true, { includeEmptyPages: false });
  assert.doesNotMatch(withoutEmpty, /--- Page 2 ---|\[No regions\]/);
  assert.match(withoutEmpty, /--- Page 1 ---/);
  const noIds = chapterScript(snapshot(), true, { includeIds: false });
  assert.doesNotMatch(noIds, /ID: early|ID: late|ID: unplaced/);
  assert.match(noIds, /Region 1 · Thought \[\(\)\] · needs_work/);
});

test('metadata capture reads incomplete pages without preparing images or changing any saved data', () => {
  const before = sqlite.prepare('SELECT total_changes() AS changes').get();
  const snap = snapshot();
  assert.equal(snap.pages[0].source.prepared, undefined);
  assert.ok(snap.issues.length);
  assert.deepEqual(sqlite.prepare('SELECT total_changes() AS changes').get(), before);
  assert.equal((sqlite.prepare('SELECT count(*) AS n FROM workflow_jobs').get() as any).n, 0);
  assert.equal(getDoc('page:first-page', {}).revision, 0);
});

test('viewer endpoint combines chapters in series order and preserves structured JSON', async () => {
  const list = await GET(event());
  assert.equal(list.status, 200);
  const listing = await list.json();
  assert.deepEqual(listing.chapters.map((chapter: any) => chapter.id), ['first', 'second', 'third']);
  assert.ok(listing.files.some((file: any) => file.id === 'font-manifest.json'));
  assert.ok(!listing.files.some((file: any) => file.id === 'attribution.txt'));
  const before = sqlite.prepare('SELECT total_changes() AS changes').get();
  const response = await POST(event({ episodeIds: ['third', 'first', 'second', 'first'], file: 'bilingual.txt' }));
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { document, chapterCount } = await response.json();
  assert.equal(chapterCount, 3);
  assert.ok(document.text.indexOf('Chapter 1') < document.text.indexOf('Chapter 2'));
  assert.ok(document.text.indexOf('Chapter 2') < document.text.indexOf('Chapter 3'));
  assert.equal(document.text.match(/NEXT CHAPTER/g).length, 2);
  assert.match(document.text, /SFX/);
  const jsonResponse = await POST(event({ episodeIds: ['second', 'first'], file: 'chapter.json' }));
  const combined = (await jsonResponse.json()).document;
  assert.equal(combined.filename, 'chapters.json');
  const data = JSON.parse(combined.text);
  assert.deepEqual(data.chapters.map((chapter: any) => chapter.episode.id), ['first', 'second']);
  assert.equal(data.chapters[0].pages[0].image.caption, 'Scene 1: a rainy street.');
  assert.equal(data.chapters[0].lines.find((line: any) => line.id === 'early').lineType, '()');
  assert.deepEqual(sqlite.prepare('SELECT total_changes() AS changes').get(), before);
});

test('metadata formats include fonts and readiness notes and share script formatting with ZIP exports', async () => {
  const snap = snapshot();
  const font = { id: 'font', hash: 'hash', postscriptName: 'FixtureFont' };
  snap.pages[0].regions[0].data.layout = { font } as any;
  assert.deepEqual(JSON.parse(exportDocument([snap, snap], 'font-manifest.json').text).fonts, [font]);
  assert.match(exportDocument([snap], 'DRAFT.txt').text, /Chapter 1[\s\S]*revision/);
  assert.equal(JSON.parse(exportDocument([snap], 'chapter.json').text).episode.id, 'first');
  const zip = await JSZip.loadAsync(await buildExport(snap));
  for (const id of ['english.txt', 'bilingual.txt', 'chapter.json', 'font-manifest.json', 'DRAFT.txt'] as const)
    assert.equal(await zip.file(id)!.async('string'), exportDocument([snap], id).text);
  const plainScript = { ...snap, format: 'bilingual', includeMetadata: false };
  const scriptZip = await JSZip.loadAsync(await buildExport(plainScript));
  assert.deepEqual(Object.keys(scriptZip.files), ['bilingual.txt']);
  assert.match(await scriptZip.file('bilingual.txt')!.async('string'), /Scene notes:[\s\S]*Thought/);
});

test('document endpoint validates input and protects other series and anonymous requests', async () => {
  assert.equal((await GET(event(undefined, null))).status, 401);
  assert.equal((await POST(event({ episodeIds: ['first'], file: 'english.txt' }, null))).status, 401);
  for (const body of [null, {}, { episodeIds: [], file: 'english.txt' }, { episodeIds: [1], file: 'english.txt' }, { episodeIds: ['first'], file: '../private' }, { episodeIds: ['first'], file: 'english.txt', includeSceneNotes: 'yes' }, { episodeIds: ['first'], file: 'english.txt', includeEmptyPages: 1 }, { episodeIds: ['first'], file: 'english.txt', includeIds: 'no' }])
    assert.equal((await POST(event(body))).status, 400);
  assert.equal((await POST(event({ episodeIds: ['private'], file: 'chapter.json' }))).status, 404);
  const actor = { ...user, role: 'proofreader' };
  assert.equal((await GET(event(undefined, actor))).status, 403);
  sqlite.prepare("INSERT INTO series_members(series_id,user_id,created_at) VALUES('s','u',1)").run();
  assert.equal((await GET(event(undefined, actor))).status, 200);
  assert.equal((await POST(event({ episodeIds: ['first'], file: 'english.txt' }, actor))).status, 200);
  assert.equal((await GET(event(undefined, actor, 'other'))).status, 403);
});

test('attribution appears for licensed works and empty/unlabelled pages remain clear', async () => {
  const snap = snapshot();
  snap.series = { ...snap.series, title: 'Give My Regards to Black Jack' };
  assert.match(exportDocument([snap], 'attribution.txt').text, /佐藤秀峰|Sato|densho/i);
  snap.pages[0].image.pageNumber = null;
  snap.pages[0].image.caption = '';
  snap.pages[0].regions = [];
  snap.lines = [];
  const text = chapterScript(snap, true);
  assert.match(text, /Page 1 \(unnumbered\)/);
  assert.match(text, /Scene notes:\n\[none saved\]/);
  assert.match(text, /\[No regions\]/);
});

test('typeset rows pair saved Korean and English on one line under every page heading', () => {
  const snap = snapshot();
  snap.issues = [];
  const early = snap.pages[0].regions.find(region => region.line.id === 'early')!;
  early.line.source = '안녕\r\n하세요\t친구';
  early.line.body = 'Hello\nthere\rfriend';
  snap.pages[0].regions.find(region => region.line.id === 'late')!.data.renderEnabled = false;
  snap.pages[1].image.pageNumber = null;
  const document = exportDocument([snap], 'typeset-script.txt');
  assert.equal(document.mime, 'text/plain');
  assert.equal(document.text, 'Chapter 1 Page 1\nKorean\tTypeset English\n안녕 하세요 친구\tHello there friend\n\nChapter 1 Page 2\nKorean\tTypeset English\n');
  assert.doesNotMatch(document.text, /unplaced|ignored|Scene|Speaker|Region/);
  assert.equal(exportDocument([snapshot()], 'typeset-script.txt').text, '');
});

test('typeset script exports all completed chapters in order and excludes stale completion marks', async () => {
  const none = await POST(event({ file: 'typeset-script.txt' }));
  assert.equal(none.status, 422);
  assert.match((await none.json()).error, /No completed chapters/);
  const { PAGE_STEPS, pageStepStamp } = await import('../src/lib/workflow');
  for (const id of ['third', 'first']) {
    const chapter = (await getEpisode(id))!;
    const snap = captureExportMetadata(series, chapter);
    for (const page of snap.pages) {
      const doc = getDoc<any>(`page:${page.image.id}`, {});
      const pageLines = page.regions;
      const completed = Object.fromEntries(PAGE_STEPS.map(step => [step,
        pageStepStamp(step, doc.data, pageLines.map(region => region.line), [], pageLines.map(region => ({ id: region.line.id, data: region.data }))),
      ]));
      putDoc(id, `page:${page.image.id}`, { ...doc.data, completed }, doc.revision);
    }
  }
  const before = sqlite.prepare('SELECT total_changes() AS changes').get();
  // Selection is deliberately different: this format always includes the whole completed series.
  const response = await POST(event({ episodeIds: ['second'], file: 'typeset-script.txt' }));
  assert.equal(response.status, 200, await response.clone().text());
  const result = await response.json();
  assert.equal(result.chapterCount, 2);
  assert.ok(result.document.text.indexOf('Chapter 1 Page 1') < result.document.text.indexOf('Chapter 3 Page 1'));
  assert.doesNotMatch(result.document.text, /Chapter 2/);
  assert.equal(result.document.text.match(/안녕하세요\tHello there/g).length, 3);
  assert.deepEqual(sqlite.prepare('SELECT total_changes() AS changes').get(), before);
  sqlite.prepare("UPDATE lines SET body='Edited after completion' WHERE id='early'").run();
  const stale = await (await POST(event({ file: 'typeset-script.txt' }))).json();
  assert.equal(stale.chapterCount, 1);
  assert.doesNotMatch(stale.document.text, /Chapter 1/);
  assert.match(stale.document.text, /Chapter 3 Page 1/);
  assert.equal((await POST(event({ file: 'typeset-script.txt' }, null))).status, 401);
});

test('series glossary exports saved characters and terms without selecting chapters', async () => {
  const terms = [
    { source: '민지', translation: 'Minji', kind: 'character', id: 'minji', aliases: ['Min'], notes: 'First\nsecond', edited: true },
    { source: '서울', translation: 'Seoul' },
  ];
  sqlite.prepare("UPDATE series SET glossary=? WHERE id='s'").run(JSON.stringify(terms));
  const listing = await (await GET(event())).json();
  for (const file of ['glossary.tsv', 'glossary.json']) {
    assert.ok(listing.files.some((item: any) => item.id === file));
    assert.equal((await POST(event({ file }, null))).status, 401);
    const { document } = await (await POST(event({ file }))).json();
    assert.equal(document.filename, file);
    if (file === 'glossary.tsv') assert.deepEqual(document.text.split('\n'), [
      'Source\tTranslation\tKind\tAliases\tNotes', '민지\tMinji\tcharacter\tMin\tFirst second', '서울\tSeoul\tterm\t\t',
    ]);
    else assert.deepEqual(JSON.parse(document.text), (await getSeries('s'))!.glossary);
  }
});
