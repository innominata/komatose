import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
	allDetectorSetups,
	clampDetectConf,
	detectorSetupId,
	detectorSetupLabel,
	parseDetectorSetup,
} from '../src/lib/detectorSetup';

const root = await mkdtemp(join(tmpdir(), 'scan-detector-'));
process.env.SCAN_ROOT = root;
process.env.SCAN_DATA_DIR = join(root, 'data');
delete process.env.SCAN_DETECT_CONF;

const { detectorDefaults, resolveDetector, saveDetectorDefaults } = await import('../src/lib/server/detectorConfig');
const { putDoc } = await import('../src/lib/server/workflowStore');

after(() => rm(root, { recursive: true, force: true }));

test('setup ids round-trip and reject nonsense', () => {
	assert.deepEqual(parseDetectorSetup('ctd+sam-ts-l'), { base: 'ctd', coo: false, samTsL: true });
	assert.deepEqual(parseDetectorSetup('paddle+coo+sam-ts-l'), { base: 'paddle', coo: true, samTsL: true });
	assert.equal(detectorSetupId({ base: 'rtdetr', coo: true, samTsL: true }), 'rtdetr+coo+sam-ts-l');
	assert.deepEqual(parseDetectorSetup('sam-ts-l'), { base: 'sam-ts-l', coo: false, samTsL: false });
	assert.deepEqual(parseDetectorSetup('yolo'), { base: 'yolo', coo: false, samTsL: false });
	// Setups saved before the rename spell the SAM-TS-L add-on `koharu`.
	assert.deepEqual(parseDetectorSetup('rtdetr+koharu'), { base: 'rtdetr', coo: false, samTsL: true });
	assert.equal(detectorSetupId(parseDetectorSetup('ctd+coo+koharu')!), 'ctd+coo+sam-ts-l');
	assert.equal(parseDetectorSetup('ctd+koharu+sam-ts-l'), undefined);
	for (const bad of ['', 'ctd+ctd', 'heuristic+sam-ts-l', 'ctd+nope', '../yolo', 'bad id', null]) {
		assert.equal(parseDetectorSetup(bad), undefined, String(bad));
	}
	const ids = allDetectorSetups().map(detectorSetupId);
	assert.equal(new Set(ids).size, ids.length);
	assert.ok(ids.includes('ctd+coo+sam-ts-l') && ids.includes('heuristic'));
	assert.match(detectorSetupLabel({ base: 'ctd', coo: false, samTsL: true }), /SAM-TS-L/);
});

test('confidence is clamped and blank means "use the default"', () => {
	assert.equal(clampDetectConf(''), undefined);
	assert.equal(clampDetectConf(null), undefined);
	assert.equal(clampDetectConf(2), 0.9);
	assert.equal(clampDetectConf('0.01'), 0.05);
	assert.equal(clampDetectConf('0.35'), 0.35);
});

test('admin default is saved and chapters follow it unless a choice was saved', () => {
	assert.equal(detectorDefaults().saved, false);
	assert.throws(() => saveDetectorDefaults({ setup: 'heuristic+sam-ts-l' }), /Unknown detector setup/);
	const saved = saveDetectorDefaults({ setup: 'heuristic', conf: 0.4 });
	assert.equal(saved.saved, true);
	assert.equal(saved.setup, 'heuristic');
	assert.equal(saved.conf, 0.4);

	const onDefault = resolveDetector('ep-default');
	assert.equal(onDefault.source, 'default');
	assert.equal(detectorSetupId(onDefault.setup), 'heuristic');
	assert.equal(onDefault.conf, 0.4);

	putDoc(null, 'chapter:ep-own', { detectorSetup: 'ctd', detectConf: 0.3 }, 0);
	const own = resolveDetector('ep-own');
	assert.equal(own.source, 'chapter');
	assert.equal(detectorSetupId(own.setup), 'ctd');
	assert.equal(own.conf, 0.3);

	const request = resolveDetector('ep-own', { setup: { base: 'paddle', coo: false, samTsL: false }, conf: 0.5 });
	assert.equal(request.source, 'request');
	assert.equal(request.setup.base, 'paddle');
	assert.equal(request.conf, 0.5);
});

test('add-ons that are not installed are dropped and reported', () => {
	saveDetectorDefaults({ setup: 'ctd+coo+sam-ts-l' });
	const resolved = resolveDetector('ep-missing');
	assert.equal(resolved.conf, 0.4, 'saving a setup keeps the saved confidence');
	assert.deepEqual(resolved.setup, { base: 'ctd', coo: false, samTsL: false });
	assert.equal(resolved.skipped.length, 2);
});

test('the series detector and confidence apply to every chapter and replace old chapter choices', async () => {
	const { sqlite } = await import('../src/lib/server/db');
	const { getDoc } = await import('../src/lib/server/workflowStore');
	const { preferences, saveSeriesDetectionPreferences } = await import('../src/lib/server/workflowService');
	sqlite.prepare("INSERT INTO series(id,slug,title,created_at,updated_at) VALUES('s-det','s-det','Series',1,1)").run();
	sqlite.prepare("INSERT INTO episodes(id,series_id,slug,title,status,created_at,updated_at) VALUES('ep-a','s-det','a','A','raws',1,1),('ep-b','s-det','b','B','raws',1,1)").run();
	putDoc('ep-a', 'chapter:ep-a', { detectConf: 0.3, transcribeEnglish: true }, 0);

	assert.equal(resolveDetector('ep-a').conf, 0.3, 'an old chapter choice still runs until the series has one');
	assert.throws(() => saveSeriesDetectionPreferences('s-det', 0, { detectConf: 'abc' }), /Invalid detection confidence/);
	assert.throws(() => saveSeriesDetectionPreferences('s-det', 0, { detectorSetup: 'ctd+nope' }), /Invalid detector setup/);

	saveSeriesDetectionPreferences('s-det', 0, { detectConf: 0.8, detectorSetup: 'ctd' });
	for (const id of ['ep-a', 'ep-b']) {
		const resolved = resolveDetector(id);
		assert.equal(resolved.source, 'series');
		assert.equal(resolved.conf, 0.8);
		assert.equal(detectorSetupId(resolved.setup), 'ctd');
		assert.equal(preferences(id, 's-det').detectConf, 0.8);
	}
	assert.deepEqual(getDoc('chapter:ep-a', {}).data, { transcribeEnglish: true }, 'the old chapter copy is dropped, other chapter settings kept');

	const series = getDoc('series:s-det', {});
	saveSeriesDetectionPreferences('s-det', series.revision, { detectConf: null });
	assert.equal(resolveDetector('ep-b').conf, 0.4, 'clearing the series confidence falls back to the admin default');
	assert.equal(detectorSetupId(resolveDetector('ep-b').setup), 'ctd', 'and leaves the series detector alone');
});
