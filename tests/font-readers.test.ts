import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'komatose-font-readers-'));
process.env.SCAN_ROOT = root;
process.env.SCAN_DATA_DIR = join(root, 'data');
process.env.DATABASE_URL = join(root, 'data/test.db');
process.env.SCAN_REVIEW_MODELS_DIR = join(root, 'data/models/review');
mkdirSync(process.env.SCAN_REVIEW_MODELS_DIR, { recursive: true });

const { sqlite } = await import('../src/lib/server/db');
// A run left mid-training by a restart, recorded before the module loads.
sqlite.prepare("INSERT INTO series(id,slug,title,created_at,updated_at) VALUES('s','rabbit','Rabbit',1,1)").run();
sqlite.prepare(`INSERT INTO reader_trainings (id, series_id, state, options, created_at, updated_at)
  VALUES ('old', 's', 'training', '{}', 1, 1)`).run();

const { isFontReaderId } = await import('../src/lib/localReviewModels');
const { listFontReaders, fontReader, fontReaderId, registerFontReader, deleteFontReader, FONT_READER_FILES } = await import('../src/lib/server/fontReaders');
const { reviewListenPort } = await import('../src/lib/server/gpuMode');
const { defaultSplit, getReaderTraining } = await import('../src/lib/server/readerTraining');
const { compareOcrReadings } = await import('../src/lib/ocrConsensus');
const { regionAiSettings } = await import('../src/lib/regionAi');
after(() => { sqlite.close(); rmSync(root, { recursive: true, force: true }); });

function makeReader(id: string, marker: Record<string, unknown>, files = FONT_READER_FILES) {
	const dir = join(process.env.SCAN_REVIEW_MODELS_DIR!, id);
	mkdirSync(dir, { recursive: true });
	for (const file of files) writeFileSync(join(dir, file), 'x');
	writeFileSync(join(dir, 'komatose-reader.json'), JSON.stringify(marker));
	return dir;
}

test('reader ids are reader-<slug>-<run> and nothing else counts as one', () => {
	const id = fontReaderId('Rabbit Garden!', '5c36a7c5-6559-4147');
	assert.equal(id, 'reader-rabbit-garden-5c36a7c5');
	assert.ok(isFontReaderId(id));
	assert.ok(!isFontReaderId('hayai-ocr-v2.5-nova'));
	assert.ok(!isFontReaderId('reader-../../etc'));
});

test('only complete reader folders are listed, newest first, with their ports and languages', () => {
	makeReader('reader-a-1', { label: 'Older', createdAt: 1, port: 18121 });
	makeReader('reader-b-2', { label: 'Newer', createdAt: 2, port: 18122, languages: ['japanese'] });
	makeReader('reader-c-3', { label: 'Half copied', createdAt: 3 }, ['config.json']);
	const readers = listFontReaders();
	assert.deepEqual(readers.map((r) => r.id), ['reader-b-2', 'reader-a-1']);
	assert.deepEqual(fontReader('reader-a-1')?.languages, ['korean']);
	assert.deepEqual(fontReader('reader-b-2')?.languages, ['japanese']);
	assert.equal(reviewListenPort('reader-b-2'), 18122);
	assert.equal(fontReader('reader-c-3'), undefined);
});

test('registering gives a free port and a native OCR package; deleting removes both', async () => {
	makeReader('reader-new-4', { label: 'Rabbit reader', createdAt: 4, languages: ['korean'] });
	const reader = await registerFontReader('reader-new-4');
	assert.ok(reader);
	assert.equal(reader!.port, 18120, 'the lowest port no other reader holds');
	const pkg = JSON.parse(readFileSync(join(root, 'data/model-packages/reader-new-4/model.json'), 'utf8'));
	assert.equal(pkg.adapter.id, 'native-ocr');
	assert.equal(pkg.name, 'Rabbit reader');
	const { findRegistryRow } = await import('../src/lib/server/modelRegistryStore');
	const row = findRegistryRow('reader-new-4');
	assert.equal(row?.name, 'Rabbit reader');
	assert.deepEqual(row?.languages, ['korean']);
	assert.ok(row?.implementedTasks?.includes('vision'));
	await deleteFontReader('reader-new-4');
	assert.ok(!existsSync(join(root, 'data/model-packages/reader-new-4')));
	assert.ok(!existsSync(join(process.env.SCAN_REVIEW_MODELS_DIR!, 'reader-new-4')));
	assert.equal(findRegistryRow('reader-new-4'), undefined);
});

test('the default split holds out two chapters of each page size and validates on the next best of each', () => {
	const chapter = (n: number, width: number, gold: number) =>
		({ episodeId: `e${n}`, chapter: String(n), order: n, width, gold, lines: gold + 5 });
	const split = defaultSplit([
		chapter(1, 720, 40), chapter(2, 720, 90), chapter(3, 720, 70), chapter(4, 720, 10),
		chapter(5, 1440, 100), chapter(6, 1440, 50), chapter(7, 1440, 60), chapter(8, 1440, 30),
	]);
	assert.deepEqual(split.testChapters.sort(), ['2', '3', '5', '7']);
	assert.deepEqual(split.valChapters.sort(), ['1', '6']);
});

test('a run the server was killed during reads as interrupted', () => {
	const run = getReaderTraining('old');
	assert.equal(run?.state, 'interrupted');
	assert.match(run?.error ?? '', /restarted/);
});

test('the series font reader spells agreeing readings, ahead of the Transcribe default', () => {
	const readings = [
		{ model: 'strata', source: '엄마도물 속에들어와!' },
		{ model: 'reader-rabbit-1', source: '엄마도 물 속에 들어와!' },
	];
	assert.equal(compareOcrReadings(readings, ['reader-rabbit-1', 'strata']).source, '엄마도 물 속에 들어와!');
	assert.equal(compareOcrReadings(readings, ['strata']).source, '엄마도물 속에들어와!');
	assert.equal(regionAiSettings({ preferredTranscription: ' reader-rabbit-1 ' } as never).preferredTranscription, 'reader-rabbit-1');
	assert.equal(regionAiSettings({}).preferredTranscription, undefined);
});

test('a sure font reader stands against disagreement; an unsure one alone goes to review', () => {
	const pp = { model: 'pp-ocrv5-korean', source: '온내주러 왔다' };
	const sure = { model: 'reader-rabbit-1', source: '혼내주러 왔다!', sure: true };
	const unsure = { ...sure, sure: false };
	assert.deepEqual([compareOcrReadings([sure, pp], ['reader-rabbit-1']).agreed, compareOcrReadings([sure, pp], ['reader-rabbit-1']).source], [true, '혼내주러 왔다!']);
	assert.equal(compareOcrReadings([unsure, pp], ['reader-rabbit-1']).agreed, false, 'unsure and contradicted');
	assert.equal(compareOcrReadings([unsure], ['reader-rabbit-1']).agreed, false, 'unsure and alone');
	assert.equal(compareOcrReadings([unsure, { ...pp, source: '혼내주러왔다!' }], ['reader-rabbit-1']).agreed, true, 'unsure but backed');
	assert.equal(compareOcrReadings([sure, pp], ['strata']).agreed, false, 'only the series reader counts');
	// Readers without a verdict vote as before.
	assert.equal(compareOcrReadings([{ model: 'reader-rabbit-1', source: '혼내주러' }, pp], ['reader-rabbit-1']).agreed, false);
	assert.equal(compareOcrReadings([{ model: 'reader-rabbit-1', source: '혼내주러' }], ['reader-rabbit-1']).agreed, true);
});

test('Localize Raw gets the series font reader readings, numbered by close-up, with confidence', async () => {
	const { fontReaderHints, fontReaderPrompt, seriesFontReader } = await import('../src/lib/server/fontReaderHints');
	const { putDoc, getDoc } = await import('../src/lib/server/workflowStore');
	const sharp = (await import('sharp')).default;
	const raw = await sharp({ create: { width: 200, height: 400, channels: 3, background: '#fff' } }).png().toBuffer();
	const regions = [
		{ id: 'a', x: 0.1, y: 0.1, w: 0.5, h: 0.1 },
		{ id: 'b', x: 0.1, y: 0.5, w: 0.5, h: 0.1 },
		{ id: 'c', x: null, y: null, w: null, h: null },
	];
	const signal = new AbortController().signal;
	const read = async (_model: string, crop: Buffer) => {
		assert.ok((await sharp(crop).metadata()).width! > 0);
		return seen++ === 0 ? { source: '혼내주러 왔다!', confidence: -0.02, sure: true } : { source: '먹을', confidence: -0.4, sure: false };
	};
	let seen = 0;
	const opts = { seriesId: 's', episodeId: 'e', raw, regions, signal, read, mask: async () => undefined };
	// No font reader in the transcription set: nothing is read or sent.
	putDoc(null, 'series:s', { regionAi: { transcriptionModels: ['hayai-ocr-v2.5-nova'] } }, getDoc('series:s', {}).revision);
	assert.equal(seriesFontReader('s', 'e'), undefined);
	assert.equal(await fontReaderHints(opts), null);
	assert.equal(seen, 0);
	putDoc(null, 'series:s', { regionAi: { transcriptionModels: ['hayai-ocr-v2.5-nova', 'reader-rabbit-1'], preferredTranscription: 'reader-rabbit-1' } }, getDoc('series:s', {}).revision);
	const hints = await fontReaderHints(opts);
	assert.deepEqual(hints, { model: 'reader-rabbit-1', readings: [
		{ lineId: 'a', source: '혼내주러 왔다!', confidence: -0.02, sure: true },
		{ lineId: 'b', source: '먹을', confidence: -0.4, sure: false },
	] });
	// Close-ups follow the crop order; the whole page is image 1.
	const prompt = fontReaderPrompt(hints, ['b', 'a'], 'Chapter 22, Page 3');
	assert.match(prompt, /^Font reader readings for Chapter 22, Page 3: /);
	assert.match(prompt, /reader-rabbit-1/);
	assert.match(prompt, /Close-up 1 \(image 2\): "먹을" \(certainty 67%, unsure\)/);
	assert.match(prompt, /Close-up 2 \(image 3\): "혼내주러 왔다!" \(certainty 98%, confident\)/);
	assert.equal(fontReaderPrompt(hints, ['c']), '');
	assert.equal(fontReaderPrompt(null, ['a']), '');
});
