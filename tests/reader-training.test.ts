import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';

/**
 * The font reader job end to end with stand-in scripts: gold crops are exported per split,
 * the renderer and trainer get the right request, the trained folder is registered, a
 * second run is refused while one trains, and a cancelled run stops its script.
 */
const root = mkdtempSync(join(tmpdir(), 'komatose-reader-training-'));
const data = join(root, 'data');
Object.assign(process.env, {
	SCAN_ROOT: root, SCAN_DATA_DIR: data, DATABASE_URL: join(data, 'test.db'),
	SCAN_REVIEW_MODELS_DIR: join(data, 'models/review'),
	SCAN_REVIEW_PYTHON: 'python3', SCAN_WORKFLOW_PYTHON: 'python3',
	SCAN_READER_DATA_SCRIPT: join(root, 'stub_data.py'), SCAN_READER_TRAIN_SCRIPT: join(root, 'stub_train.py'),
});
mkdirSync(join(data, 'models/review/hayai-ocr-v2.5-nova'), { recursive: true });
writeFileSync(join(data, 'models/review/hayai-ocr-v2.5-nova/model.safetensors'), 'x');

const protocol = `
import json, sys, time, pathlib
req = json.loads(sys.stdin.readline())
def emit(**e): print(json.dumps({"protocol": 1, "requestId": req["requestId"], **e}), flush=True)
`;
writeFileSync(join(root, 'stub_data.py'), `${protocol}
out = pathlib.Path(req["out"]); out.mkdir(parents=True, exist_ok=True)
(out / "labels.jsonl").write_text(json.dumps({"image": "a.jpg", "text": "가"}) + "\\n")
pathlib.Path(req["out"]).parent.joinpath("data-request.json").write_text(json.dumps(req))
emit(type="progress", stage="render", message="Rendered 1 of 1 crops", done=1, total=1)
emit(type="result", ok=True, output={"count": 1})
`);
writeFileSync(join(root, 'stub_train.py'), `${protocol}
pathlib.Path(req["train"][0]["labels"]).parent.parent.joinpath("train-request.json").write_text(json.dumps(req))
if req["marker"]["label"] == "slow":
    emit(type="progress", stage="train", message="Step 1 of 9", step=1, total=9)
    time.sleep(60)
out = pathlib.Path(req["out"]); out.mkdir(parents=True, exist_ok=True)
for name in ["model.safetensors", "config.json", "modeling_hayai.py", "configuration_hayai.py", "tokenizer.json"]:
    (out / name).write_text("x")
(out / "komatose-reader.json").write_text(json.dumps({"version": 1, "arch": "nova", "createdAt": 5, **req["marker"]}))
emit(type="progress", stage="validate", message="Step 2 of 2: validation CER 1.00%", step=2, total=2, valCer=0.01)
score = {"cer": 0.01, "exact": 0.9, "lines": 5}
emit(type="result", ok=True, output={"steps": 2, "test": {"base": {**score, "cer": 0.05}, "tuned": score}, "screened": [], "lines": []})
`);

const { sqlite } = await import('../src/lib/server/db');
const { verifyGold } = await import('../src/lib/server/readerGold');
const { startReaderTraining, getReaderTraining, cancelReaderTraining, isTerminal, runDir, trainingPlan, decodeSettings } = await import('../src/lib/server/readerTraining');
const { fontReader } = await import('../src/lib/server/fontReaders');
const { imagePath } = await import('../src/lib/server/storage');
after(() => { sqlite.close(); rmSync(root, { recursive: true, force: true }); });

// A series of three chapters, one page each, every line checked by hand.
sqlite.prepare("INSERT INTO series(id,slug,title,created_at,updated_at) VALUES('s','garden','Garden',1,1)").run();
const fontHash = 'a'.repeat(64);
mkdirSync(join(data, 'workflow/assets'), { recursive: true });
writeFileSync(join(data, 'workflow/assets', fontHash), 'font bytes');
sqlite.prepare("INSERT INTO global_font_assets(id,hash,filename,metadata,created_at) VALUES('bold',?,'Bold.ttf','{}',1)").run(fontHash);
const regularHash = 'b'.repeat(64);
writeFileSync(join(data, 'workflow/assets', regularHash), 'font bytes');
sqlite.prepare("INSERT INTO global_font_assets(id,hash,filename,metadata,created_at) VALUES('regular',?,'Regular.ttf','{}',0)").run(regularHash);
const page = await sharp({ create: { width: 720, height: 1000, channels: 3, background: '#ffffff' } }).png().toBuffer();
for (const [n, count] of [[1, 60], [2, 45], [3, 6]] as const) {
	sqlite.prepare("INSERT INTO episodes(id,series_id,slug,title,sort_order,created_at,updated_at) VALUES(?,?,?,?,?,1,1)").run(`e${n}`, 's', `ch${n}`, String(n), n);
	sqlite.prepare("INSERT INTO images(id,episode_id,filename,original_name,width,height,created_at) VALUES(?,?,?,?,720,1000,1)").run(`p${n}`, `e${n}`, 'p.png', 'p.png');
	mkdirSync(join(data, 'images/garden', `ch${n}`), { recursive: true });
	writeFileSync(imagePath('garden', `ch${n}`, 'p.png'), page);
	for (let i = 0; i < count; i++) {
		const id = `l${n}-${i}`;
		sqlite.prepare("INSERT INTO lines(id,episode_id,image_id,source,body,x,y,w,h,source_state,sort_order,updated_at) VALUES(?,?,?,?,'',?,?,0.1,0.01,'read',?,1)")
			.run(id, `e${n}`, `p${n}`, `대사 ${i}`, (i % 8) / 10, Math.floor(i / 8) / 10, i);
		verifyGold('s', id, `대사 ${n}-${i}`, { origin: 'edited', by: null as never });
	}
}

async function settle(id: string) {
	for (let i = 0; i < 600; i++) {
		const run = getReaderTraining(id)!;
		if (isTerminal(run.state)) return run;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error('run did not finish');
}

test('the plan counts gold lines per role', () => {
	const plan = trainingPlan('s', { testChapters: ['3'], valChapters: ['2'] });
	assert.deepEqual(plan.counts, { train: 60, val: 45, test: 6, live: 0, disputed: 0 });
});

test('a run exports crops, renders, trains and registers the reader', async () => {
	const started = startReaderTraining('s', {
		fontIds: ['bold', 'regular'], testChapters: ['3'], valChapters: ['2'], masked: false, synthetic: 1000, label: 'Garden reader',
	});
	assert.throws(() => startReaderTraining('s', { fontIds: ['bold'], testChapters: ['3'], valChapters: ['2'] }), /already training/);
	const run = await settle(started.id);
	assert.equal(run.state, 'completed', run.error ?? '');
	assert.equal(run.readerId, `reader-garden-${started.id.replace(/-/g, '').slice(0, 8)}`);
	assert.equal(fontReader(run.readerId!)?.label, 'Garden reader');
	assert.deepEqual(run.report.export, { train: 60, val: 45, test: 6, live: 0 });
	assert.equal(run.report.test.tuned.cer, 0.01);

	const dir = runDir(started.id);
	const rendering = JSON.parse(readFileSync(join(dir, 'data-request.json'), 'utf8'));
	assert.deepEqual(rendering.fonts.map((f: { name: string }) => f.name), ['Bold.ttf', 'Regular.ttf'], 'the chosen order, main face first');
	assert.ok(rendering.fonts[0].weight > rendering.fonts[1].weight);
	assert.ok(rendering.exclude.includes('대사 3-0'), 'held-out text is kept out of the synthetic text');
	assert.ok(!rendering.texts.series.includes('대사 2-0'));
	const training = JSON.parse(readFileSync(join(dir, 'train-request.json'), 'utf8'));
	assert.equal(training.train[0].real, true);
	assert.deepEqual(training.marker.languages, ['korean']);
	assert.equal(training.lrDecoder, 3e-5);
	assert.deepEqual(training.decode, { mask: true, latin: false, lines: true, edgeRetry: true, fonts: ['0-aaaaaaaaaaaa', '1-bbbbbbbbbbbb'] },
		'a Korean series without Latin text; the lettering fonts for the font check');
	assert.equal(training.fontDir, join(dir, 'fonts'));
	assert.ok(existsSync(join(training.fontDir, training.decode.fonts[0])));
	assert.equal(training.lineCrops, true);
	assert.equal(rendering.lineShare, 0.3);
	const rows = readFileSync(join(dir, 'real/test.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
	assert.equal(rows.length, 6);
	assert.equal(rows[0].text, '대사 3-0');
	assert.ok(existsSync(join(dir, 'real', rows[0].image)));
	assert.ok(existsSync(join(data, 'model-packages', run.readerId!, 'model.json')));
});

test('Latin stays allowed when the series uses it, and other languages are not masked', () => {
	const texts = (series: string[]) => ({ series, other: [] });
	assert.equal(decodeSettings({ language: 'korean', texts: texts(['OK 가자', 'TV 봐', 'CEO 님', '안녕']) }).latin, true);
	assert.equal(decodeSettings({ language: 'korean', texts: texts(['a', '수u', '안녕']) }).latin, false, 'stray OCR letters');
	assert.deepEqual(decodeSettings({ language: 'japanese', texts: texts(['こんにちは']) }), { mask: false, latin: true, lines: true, edgeRetry: true });
});

test('cancelling stops the running script', async () => {
	const started = startReaderTraining('s', { fontIds: ['bold'], testChapters: ['3'], valChapters: ['2'], masked: false, synthetic: 1000, label: 'slow' });
	for (let i = 0; i < 400 && getReaderTraining(started.id)!.progress.step !== 1; i++) await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(getReaderTraining(started.id)!.progress.step, 1);
	cancelReaderTraining(started.id);
	const run = await settle(started.id);
	assert.equal(run.state, 'cancelled');
	assert.equal(run.error, null);
});
