import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
	CHAT_AND_CLI_OPERATIONS,
	cliRowId,
	type ModelRow,
	hydrateTaskEngine,
	mergeRegistry,
	pickerSeedEngines,
	RESERVED_LEGACY_HOST_IDS,
	resolveAssistant,
	rowAllowedForRole,
	rowHasOperation,
	allowedOperations,
	sanitizeModelSlug,
	isValidModelSlug,
	SEED_ROWS,
	truncateOutputPreview,
} from '../src/lib/modelRegistry';
import { enginesForRegionAiField, isNonLocalReviewer, isOnDemandReviewer } from '../src/lib/regionAi';
import { providerRunGate, selectProvidersForOperation } from '../src/lib/providerCatalog';
import { compareOcrReadings } from '../src/lib/ocrConsensus';
import {
	parseCodexDebugModels,
	parseCodexDebugModelsText,
	parseCursorModelList,
	cursorAuthError,
	parseGrokModelList,
	parseOpenAiModelList,
} from '../src/lib/cliModelLists';
import {
	batchedPageMs,
	medianMs,
	serialPageMs,
	transcribeSetPageMs,
} from '../src/lib/modelEstimate';
import { QWEN3_VL_ID, QWEN_38_27B_ID } from '../src/lib/qwenModels';

const root = await mkdtemp(join(tmpdir(), 'scan-models-'));
process.env.SCAN_ROOT = root;
process.env.SCAN_DATA_DIR = join(root, 'data');
process.env.DATABASE_URL = join(root, 'data', 'test.db');
const { probeModelRow } = await import('../src/lib/server/modelProbe');
/**
 * CLI rows are discovered, not seeded. Tests that need one build it the way
 * discovery/Add does.
 */
function cliTestRow(id: string, slug: string, cliAdapter: ModelRow['cliAdapter'], name = id): ModelRow {
	return {
		id,
		name,
		slug,
		access: 'cli',
		cliAdapter,
		operations: [...CHAT_AND_CLI_OPERATIONS],
		roles: ['admin', 'translator', 'proofreader', 'typesetter'],
		seeded: false,
		operationsLocked: true,
	};
}

const store = await import('../src/lib/server/modelRegistryStore');
after(() => rm(root, { recursive: true, force: true }));

/**
 * The chat model is no longer seeded: tests that resolve the legacy "qwen"
 * host to it pass the row an operator adds in Setup → Local models.
 */
function chatTestRow(): ModelRow {
	return {
		id: QWEN_38_27B_ID,
		name: 'Qwen 3.8 27B',
		slug: QWEN_38_27B_ID,
		access: 'local_http',
		runtime: 'llamacpp',
		operations: [...CHAT_AND_CLI_OPERATIONS],
		roles: ['admin', 'translator', 'proofreader', 'typesetter'],
		requestPreset: 'qwen-thinking',
		seeded: false,
		operationsLocked: false,
	};
}

test('hydrate maps every legacy host/model pair onto named rows', () => {
	// Chat rows are operator-added now, so legacy "qwen" hydration needs a row
	// list that contains one.
	const chatSeeds: ModelRow[] = [...SEED_ROWS, chatTestRow()];
	assert.deepEqual(hydrateTaskEngine({ engine: 'qwen', model: 'qwen3.8-27b-q4' }, chatSeeds), {
		engine: QWEN_38_27B_ID,
		model: '',
	});
	// No built-in model: an unchosen legacy host stays unchosen until the server
	// resolves it to the operator's default.
	assert.deepEqual(hydrateTaskEngine({ engine: 'qwen', model: '' }, chatSeeds), {
		engine: 'qwen',
		model: '',
	});
	assert.deepEqual(hydrateTaskEngine({ engine: 'qwen', model: 'hy-mt2-manga-v5' }, chatSeeds), {
		engine: 'hy-mt2-manga-v5',
		model: '',
	});
	assert.deepEqual(hydrateTaskEngine({ engine: 'qwen', model: 'saved-local-model' }, chatSeeds), {
		engine: 'qwen',
		model: 'saved-local-model',
	});
	// CLI models are discovered, not seeded: an unadded slug stays a host+model pair.
	assert.deepEqual(hydrateTaskEngine({ engine: 'cursor', model: 'composer-2.5' }), {
		engine: 'cursor',
		model: 'composer-2.5',
	});
	assert.deepEqual(hydrateTaskEngine({ engine: 'cursor', model: 'auto' }), {
		engine: 'cursor',
		model: 'auto',
	});
	// Once discovery/Add creates the row, the same pair maps onto it.
	const discovered: ModelRow[] = [
		...SEED_ROWS,
		cliTestRow('composer-2.5', 'composer-2.5', 'cursor', 'Composer 2.5'),
	];
	assert.deepEqual(hydrateTaskEngine({ engine: 'cursor', model: 'composer-2.5' }, discovered), {
		engine: 'composer-2.5',
		model: '',
	});
	assert.deepEqual(hydrateTaskEngine({ engine: 'grok', model: 'chosen-model' }), {
		engine: 'grok',
		model: 'chosen-model',
	});
	const leftover = hydrateTaskEngine({ engine: 'mystery', model: 'x' });
	assert.equal(leftover.engine, 'mystery');
	assert.equal(leftover.model, 'x');
});

test('unknown engines throw; an unchosen engine needs a passed chat row', () => {
	// Empty means "not chosen": it only resolves to a chat row that passed its tests.
	assert.throws(() => resolveAssistant(''), /No chat model has passed/);
	assert.throws(() => resolveAssistant('', '', undefined, false), /No model is chosen/);
	assert.throws(() => resolveAssistant('not-a-model'), /Unsupported translation engine/);
	const claude = resolveAssistant('claude');
	assert.equal(claude.host, 'claude');
	assert.equal(claude.row.cliAdapter, 'claude');
});

test('naming Qwen 3.8 27B does not substitute the seeded Qwen3-VL row', async () => {
	const { assistantDisplayName, isLocalOcrReviewer } = await import('../src/lib/modelRegistry');
	const { QWEN_38_27B_LABEL, QWEN3_VL_LABEL } = await import('../src/lib/qwenModels');
	assert.equal(assistantDisplayName(QWEN_38_27B_ID), QWEN_38_27B_LABEL);
	assert.notEqual(assistantDisplayName(QWEN_38_27B_ID), QWEN3_VL_LABEL);
	assert.equal(assistantDisplayName(QWEN3_VL_ID), QWEN3_VL_LABEL);
	assert.equal(isLocalOcrReviewer(QWEN_38_27B_ID), false);
	assert.equal(isLocalOcrReviewer(QWEN3_VL_ID), true);
});

test('CLI id collisions are prefixed; cursor auto stays cursor-auto', () => {
	const taken = new Set(SEED_ROWS.map((row) => row.id));
	assert.equal(cliRowId('cursor', 'auto', taken), 'cursor-auto');
	// Free slug: the plain slug becomes the id, as discovery adds it.
	assert.equal(cliRowId('codex', 'gpt-5.4', taken), 'gpt-5.4');
	// Once another adapter owns the slug, later ones are prefixed.
	taken.add('gpt-5.4');
	assert.equal(cliRowId('cursor', 'gpt-5.4', taken), 'cursor-gpt-5.4');
	assert.equal(cliRowId('grok', 'brand-new-grok', taken), 'brand-new-grok');
});

test('overlay can add a remote row; seeded rows stay and retired chat rows are gone', () => {
	store.invalidateRegistryCache();
	const remote = store.createRemoteHttpRow({
		id: 'work-gpt4o',
		name: 'Work GPT-4o',
		slug: 'gpt-4o',
		baseUrl: 'https://api.openai.com/v1',
		apiKeyEnv: 'OPENAI_API_KEY',
	});
	assert.equal(remote.access, 'remote_http');
	assert.equal(remote.http?.apiKeyEnv, 'OPENAI_API_KEY');
	assert.ok(!JSON.stringify(store.readModelOverlay()).includes('sk-'));
	assert.throws(() => store.removeOverlayRow(QWEN3_VL_ID), /Seeded models cannot be deleted/);
	// The chat model is retired, not seeded: its id no longer names a row at all.
	assert.throws(() => store.removeOverlayRow(QWEN_38_27B_ID), /Model not found/);
	store.removeOverlayRow('work-gpt4o');
});

test('mergeRegistry keeps seeds when overlay is empty or malformed', () => {
	assert.ok(mergeRegistry(null).some((row) => row.id === QWEN3_VL_ID));
	assert.ok(mergeRegistry({ rows: [{ id: '' }] }).some((row) => row.id === 'hayai-ocr-v2'));
});

test('a fresh registry does not invent proofreaders, and an overlay proofreader stays page-image only', () => {
	assert.equal(mergeRegistry(null).some((row) => row.id === 'proofreader-a'), false);
	const row = mergeRegistry({
		rows: [{
			id: 'proofreader-a',
			name: 'Proofreader A',
			slug: 'proofreader-a',
			access: 'proofreader',
			operations: ['translate'],
			seeded: false,
			probes: {
				pageImageProofread: { operation: 'pageImageProofread', ok: true, at: 1, ms: 12 },
			},
		}],
	}).find((item) => item.id === 'proofreader-a');
	assert.ok(row);
	assert.equal(row.access, 'proofreader');
	assert.deepEqual(row.operations, ['pageImageProofread']);
	assert.equal(row.operationsLocked, true);
	assert.equal(row.seeded, false);
	assert.equal(row.probes?.pageImageProofread?.ok, true);
	assert.equal(row.probes?.pageImageProofread?.ms, 12);
});

test('Qwen3-VL is one row that widens into a chat model — never a twin entry', () => {
	assert.equal(mergeRegistry(null).filter((row) => row.slug === QWEN3_VL_ID).length, 1);
	const reader = mergeRegistry(null).find((row) => row.id === QWEN3_VL_ID)!;
	assert.deepEqual(reader.operations, [...CHAT_AND_CLI_OPERATIONS], 'task-agnostic from the seed: no boxes');
	assert.equal(reader.operationsLocked, false, 'no box may be locked onto it');
	// A saved overlay with a narrowed job list cannot put a box back on the seed.
	const boxed = mergeRegistry({ rows: [{ id: QWEN3_VL_ID, operations: ['describe', 'vision', 'advisory'] }] })
		.find((row) => row.id === QWEN3_VL_ID)!;
	assert.deepEqual(boxed.operations, [...CHAT_AND_CLI_OPERATIONS]);
	const merged = mergeRegistry({
		rows: [{
			id: QWEN3_VL_ID,
			operations: [...CHAT_AND_CLI_OPERATIONS],
			http: { baseUrl: '', apiKeyEnv: 'LLAMASWAP_API_KEY' },
			managedLaunch: {
				preset: 'generic' as const,
				executable: '/usr/bin/llama-server',
				modelPath: '/models/review/qwen3-vl-8b/Qwen3-VL-8B-Instruct-Q8_0.gguf',
				projectorPath: '/models/review/qwen3-vl-8b/mmproj-F16.gguf',
				port: 18084,
				device: 'auto',
				contextSize: 16384,
				gpuLayers: 999,
				slots: 2,
				startOnBoot: true,
				extraArgs: [],
			},
		}],
	}).find((row) => row.id === QWEN3_VL_ID)!;
	assert.ok(merged.managedLaunch, 'the one row carries the launch');
	assert.ok(merged.operations.includes('translate'));
	assert.equal(merged.operationsLocked, false);
});

test('CLI list parsers keep Cursor/Grok/Codex/OpenAI catalogs', () => {
	assert.equal(cursorAuthError('Error: Authentication required. Run \'agent login\''), 'Cursor CLI is not signed in on this server. Run `cursor-agent login` as the account Komatose runs under.');
	assert.equal(cursorAuthError('Not logged in\n'), 'Cursor CLI is not signed in on this server. Run `cursor-agent login` as the account Komatose runs under.');
	assert.equal(cursorAuthError('auto - Auto (default)\n'), null);
	assert.deepEqual(
		parseCursorModelList('Available models\n\nauto - Auto (default)\ncomposer-2.5 - Composer 2.5\ngpt-5.4 - GPT-5.4\n'),
		[
			{ id: 'auto', label: 'Auto (default)' },
			{ id: 'composer-2.5', label: 'Composer 2.5' },
			{ id: 'gpt-5.4', label: 'GPT-5.4' },
		],
	);
	assert.deepEqual(parseGrokModelList('Available:\n  grok-4.6\n  grok-4.5\n'), [
		{ id: 'grok-4.6', label: 'grok-4.6' },
		{ id: 'grok-4.5', label: 'grok-4.5' },
	]);
	const codex = parseCodexDebugModels({
		models: [
			{ slug: 'gpt-5.4', display_name: 'GPT-5.4', visibility: 'list', supported_in_api: true, model_messages: 'HUGE' },
			{ slug: 'hidden', display_name: 'Hidden', visibility: 'hidden' },
			{ slug: 'no-api', display_name: 'No API', visibility: 'list', supported_in_api: false },
		],
	});
	assert.deepEqual(codex, [{ id: 'gpt-5.4', label: 'GPT-5.4' }]);
	assert.deepEqual(
		parseCodexDebugModelsText('noise\n{"models":[{"slug":"o3","display_name":"o3"}]}\n'),
		[{ id: 'o3', label: 'o3' }],
	);
	assert.deepEqual(parseOpenAiModelList({ data: [{ id: 'gpt-4o' }, { id: 'gpt-4o' }] }), [
		{ id: 'gpt-4o', label: 'gpt-4o' },
	]);
});

test('native-path Tests use fake adapters, not TRANSLATE_SCHEMA on Hayai', async () => {
	const hayai = SEED_ROWS.find((row) => row.id === 'hayai-ocr-v2')!;
	const hy = SEED_ROWS.find((row) => row.id === 'hy-mt2-manga-v5')!;
	const grok = cliTestRow('grok-4.6', 'grok-4.6', 'grok', 'Grok 4.6');
	const cursor = cliTestRow('composer-2.5', 'composer-2.5', 'cursor', 'Composer 2.5');
	const okHayai = await probeModelRow(hayai, 'vision', {
		vision: async (_row, jpeg) => {
			assert.ok(jpeg.length > 2000);
			return { source: '待って', lineType: '""' };
		},
	});
	assert.equal(okHayai.ok, true);
	assert.match(okHayai.outputPreview || '', /待って/);
	const okHy = await probeModelRow(hy, 'translate', {
		invoke: async () => [{ translation: 'Test' }],
	});
	assert.equal(okHy.ok, true);
	assert.match(okHy.outputPreview || '', /Test/);
	const grokText = await probeModelRow(grok, 'translate', {
		translate: async () => [{
			x: 0, y: 0, w: 1, h: 1, lineType: '""', source: 'テスト',
			literal: '', translation: 'Test', reasoning: '',
		}],
	});
	assert.equal(grokText.ok, true);
	const grokVisionFail = await probeModelRow(grok, 'vision', {
		vision: async () => ({ source: '' }),
	});
	assert.equal(grokVisionFail.ok, false);
	const cursorVision = await probeModelRow(cursor, 'vision', {
		vision: async () => ({ source: '待って', lineType: '""' }),
	});
	assert.equal(cursorVision.ok, true);
	assert.equal(truncateOutputPreview('Bearer sk-secret hello', 80).includes('sk-secret'), false);
});

test('a Test marks the job it was run for, so the Jobs grid stops retesting the model', async () => {
	// A CLI agent allows every job at once. Each cell runs its own Test and must land
	// under the job it was run for: filed under `translate` instead, the other eight
	// jobs stayed "not tested" and were queued again on every run.
	const gpt = store.addCliSlug('codex', 'gpt-5.6-luna', 'GPT 5.6 Luna');
	try {
		for (const operation of gpt.operations) {
			const sample = await probeModelRow(gpt, operation, {
				translate: async () => [
					{ x: 0, y: 0, w: 1, h: 1, lineType: '""', source: 'テスト', literal: '', translation: 'Test', reasoning: '' },
				],
				vision: async () => ({ source: '待って', lineType: '""' }),
				task: async () => 'ok',
			});
			assert.equal(sample.ok, ['translate', 'vision', 'describe'].includes(operation), `${operation}: ${sample.reason}`);
			assert.equal(sample.operation, operation);
			store.saveProbeResult(gpt.id, sample);
		}
		const saved = store.findRegistryRow(gpt.id)!;
		assert.deepEqual(gpt.operations.filter((op) => !saved.probes?.[op]), []);
	} finally {
		store.removeOverlayRow(gpt.id);
	}
});

test('plurality: two-agree, 2-vs-1, n=1, tie, all fail', () => {
	const two = compareOcrReadings([
		{ model: 'hayai-ocr-v2', source: '나의자유를건' },
		{ model: 'paddleocr-vl-1.6', source: '나의 자유를 건' },
	]);
	assert.equal(two.agreed, true);
	assert.equal(two.source, '나의 자유를 건');
	const majority = compareOcrReadings([
		{ model: 'a', source: 'こんにちは' },
		{ model: 'b', source: 'こんにちは' },
		{ model: 'c', source: 'こんばんは' },
	]);
	assert.equal(majority.agreed, true);
	assert.equal(majority.source, 'こんにちは');
	const one = compareOcrReadings([{ model: 'grok-4.6', source: '待って！' }]);
	assert.equal(one.agreed, true);
	assert.equal(one.source, '待って！');
	const tie = compareOcrReadings([
		{ model: 'a', source: 'はい' },
		{ model: 'b', source: 'いいえ' },
	]);
	assert.equal(tie.agreed, false);
	assert.equal(tie.source, '');
	const failed = compareOcrReadings([
		{ model: 'a', source: '', error: 'down' },
		{ model: 'b', source: '', error: 'down' },
	]);
	assert.equal(failed.agreed, false);
	// One model reading the crop and its silhouette alike is still one vote.
	const views = compareOcrReadings([
		{ model: 'a', source: 'ゴン' },
		{ model: 'a', source: 'ゴン', view: 'silhouette' },
		{ model: 'b', source: 'コン' },
	]);
	assert.equal(views.agreed, false);
	const settled = compareOcrReadings([
		{ model: 'a', source: 'ゴン' },
		{ model: 'b', source: 'コンコン' },
		{ model: 'a', source: 'コンコン', view: 'silhouette' },
	]);
	assert.equal(settled.agreed, true, 'a silhouette reading can settle a disagreement between models');
	assert.equal(settled.source, 'コンコン');
	// One selected model: a differing silhouette read is not a disagreement or a suggestion.
	const alone = compareOcrReadings([
		{ model: 'a', source: 'ドン' },
		{ model: 'a', source: 'ボン', view: 'silhouette' },
	]);
	assert.equal(alone.agreed, true);
	assert.equal(alone.source, 'ドン');
	assert.deepEqual(alone.readings, [{ model: 'a', source: 'ドン' }]);
	// The silhouette still stands in when the crop read found nothing.
	const fallback = compareOcrReadings([
		{ model: 'a', source: '', error: 'empty' },
		{ model: 'a', source: 'ドン', view: 'silhouette' },
	]);
	assert.equal(fallback.agreed, true);
	assert.equal(fallback.source, 'ドン');
});

test('estimate math: vision serial, batched translate, Hy-MT serial, parallel transcribe set', () => {
	assert.equal(medianMs([10, 30, 20]), 20);
	assert.equal(serialPageMs(100, 8), 800);
	assert.equal(batchedPageMs(100, 8), 450);
	assert.equal(transcribeSetPageMs([200, 150, 100], 8, 3), 8 * 200);
	assert.equal(transcribeSetPageMs([200, 150, 100, 90, 80, 70], 8, 3), 8 * (200 + 90));
});

test('vision Test crop is lettering, not a blank tile', async () => {
	const { visionProbeJpeg } = await import('../src/lib/server/modelProbe');
	const jpeg = await visionProbeJpeg();
	assert.ok(jpeg.length > 2000);
	const { default: sharp } = await import('sharp');
	const meta = await sharp(jpeg).metadata();
	assert.ok((meta.width || 0) >= 200);
	assert.ok((meta.height || 0) >= 100);
	const stats = await sharp(jpeg).stats();
	assert.ok(stats.channels[0].stdev > 10);
});

test('parseEnvFile, /v1 base URLs, and missing-key text name the env var not the row id', async () => {
	const { parseEnvFile } = await import('../src/lib/server/envFile');
	const { missingApiKeyMessage, openaiChatCompletions, openaiCompatibleBaseUrl } = await import(
		'../src/lib/server/openaiHttp'
	);
	assert.deepEqual(parseEnvFile('DEEPSEEK_API_KEY=abc\n# skip\nexport FOO="bar"\n'), {
		DEEPSEEK_API_KEY: 'abc',
		FOO: 'bar',
	});
	assert.equal(openaiCompatibleBaseUrl('https://api.deepseek.com'), 'https://api.deepseek.com/v1');
	assert.equal(openaiCompatibleBaseUrl('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1');
	assert.equal(openaiCompatibleBaseUrl('https://api.deepseek.com/'), 'https://api.deepseek.com/v1');
	const msg = missingApiKeyMessage('DEEPSEEK_API_KEY');
	assert.match(msg, /DEEPSEEK_API_KEY/);
	assert.doesNotMatch(msg, /deepseek-flash/);
	await assert.rejects(
		() =>
			openaiChatCompletions([{ role: 'user', content: 'hi' }], {
				config: {
					baseUrl: 'https://api.deepseek.com/v1',
					apiKey: '',
					model: 'deepseek-flash',
					profile: 'openai',
					rowId: 'deepseek-flash',
					apiKeyEnv: 'DEEPSEEK_API_KEY',
				},
			}),
		(error: unknown) => {
			const text = error instanceof Error ? error.message : String(error);
			assert.match(text, /DEEPSEEK_API_KEY/);
			assert.equal(text.includes('API key deepseek-flash'), false);
			return true;
		},
	);
});

test('remote HTTP reads DEEPSEEK_API_KEY from .env when process env is empty', async () => {
	const { envVar, invalidateEnvFileCache } = await import('../src/lib/server/envFile');
	const { httpConfigFor } = await import('../src/lib/server/assistantRoute');
	const saved = process.env.DEEPSEEK_API_KEY;
	delete process.env.DEEPSEEK_API_KEY;
	try {
		await writeFile(join(root, '.env'), 'DEEPSEEK_API_KEY=from-dotenv-file\n');
		invalidateEnvFileCache();
		assert.equal(envVar('DEEPSEEK_API_KEY'), 'from-dotenv-file');
		process.env.DEEPSEEK_API_KEY = 'from-process';
		assert.equal(envVar('DEEPSEEK_API_KEY'), 'from-process');
		delete process.env.DEEPSEEK_API_KEY;
		const cfg = httpConfigFor(
			{
				id: 'deepseek-flash',
				name: 'DeepSeek Flash',
				slug: 'deepseek-flash',
				access: 'remote_http',
				runtime: 'openai',
				operations: ['translate'],
				roles: ['admin'],
				http: { baseUrl: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY' },
				seeded: false,
				operationsLocked: false,
			},
			'deepseek-flash',
		);
		assert.ok(cfg);
		assert.equal(cfg.baseUrl, 'https://api.deepseek.com/v1');
		assert.equal(cfg.apiKeyEnv, 'DEEPSEEK_API_KEY');
		assert.equal(cfg.apiKey, 'from-dotenv-file');
	} finally {
		if (saved === undefined) delete process.env.DEEPSEEK_API_KEY;
		else process.env.DEEPSEEK_API_KEY = saved;
		invalidateEnvFileCache();
	}
});

test('remote OpenAI profile sends json_object, not json_schema', async () => {
	const {
		compatResponseFormat,
		DEEPSEEK_MAX_OUTPUT_TOKENS,
		isDeepSeekHost,
		openaiChatCompletions,
		openaiMaxTokens,
		openaiThinking,
		fireworksReasoningEffort,
		responseFormatRejected,
	} = await import('../src/lib/server/openaiHttp');
	assert.equal(isDeepSeekHost('https://api.deepseek.com/v1'), true);
	assert.equal(isDeepSeekHost('https://api.openai.com/v1'), false);
	assert.deepEqual(openaiThinking('https://api.deepseek.com/v1', true, true), { type: 'disabled' });
	assert.deepEqual(openaiThinking('https://api.deepseek.com/v1', false, true), { type: 'enabled' });
	assert.deepEqual(openaiThinking('https://api.deepseek.com/v1', true, true, true), { type: 'disabled' });
	assert.deepEqual(openaiThinking('https://api.deepseek.com/v1', false, true, true), { type: 'disabled' });
	assert.equal(openaiThinking('https://api.openai.com/v1', true, true), undefined);
	// Tencent TokenHub: hy4 reasoning looped through the whole output budget on JSON/image requests.
	assert.deepEqual(openaiThinking('https://tokenhub-intl.tencentcloudmaas.com/v1', true, true, true), { type: 'disabled' });
	assert.deepEqual(openaiThinking('https://tokenhub.tencentmaas.com/v1', true, true), { type: 'disabled' });
	assert.deepEqual(openaiThinking('https://tokenhub-intl.tencentcloudmaas.com/v1', false, true), { type: 'enabled' });
	assert.equal(openaiThinking('https://api.hunyuan.cloud.tencent.com/v1', true, true), undefined);
	const fw = 'https://api.fireworks.ai/inference/v1';
	const v41 = 'accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast';
	assert.equal(fireworksReasoningEffort(fw, v41, true, true), 'none');
	assert.equal(fireworksReasoningEffort(fw, v41, false, true, true), 'none');
	assert.equal(fireworksReasoningEffort(fw, v41, false, false), 'none');
	assert.equal(fireworksReasoningEffort(fw, v41, false, true), undefined);
	assert.equal(fireworksReasoningEffort(fw, 'accounts/fireworks/models/qwen3p8-235b', true, true), undefined);
	assert.equal(fireworksReasoningEffort('https://api.deepseek.com/v1', 'deepseek-chat', true, true), undefined);
	assert.equal(openaiMaxTokens('https://api.deepseek.com/v1', 8192), DEEPSEEK_MAX_OUTPUT_TOKENS);
	assert.equal(openaiMaxTokens('https://api.openai.com/v1', 8192), 8192);
	const schema = { type: 'json_schema', json_schema: { name: 'scan_translate', strict: true, schema: { type: 'object' } } };
	assert.deepEqual(compatResponseFormat(schema, 'openai'), { type: 'json_object' });
	assert.equal(compatResponseFormat(schema, 'llamacpp'), schema);
	assert.equal(responseFormatRejected(400, '{"error":{"message":"This response_format type is unavailable now"}}'), true);
	assert.equal(responseFormatRejected(401, '{"error":{"message":"This response_format type is unavailable now"}}'), false);

	const bodies: Array<{ response_format?: unknown; thinking?: unknown; max_tokens?: number }> = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
		bodies.push(JSON.parse(String(init?.body || '{}')));
		return new Response(JSON.stringify({ choices: [{ message: { content: '{"items":[]}' } }] }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		});
	}) as typeof fetch;
	try {
		const text = await openaiChatCompletions([{ role: 'user', content: 'hi' }], {
			config: {
				baseUrl: 'https://api.deepseek.com/v1',
				apiKey: 'test-key',
				model: 'deepseek-flash',
				profile: 'openai',
				rowId: 'deepseek-flash',
				apiKeyEnv: 'DEEPSEEK_API_KEY',
			},
			schema,
		});
		assert.equal(text, '{"items":[]}');
		assert.equal(bodies.length, 1);
		assert.deepEqual(bodies[0].response_format, { type: 'json_object' });
		assert.deepEqual(bodies[0].thinking, { type: 'disabled' });
		assert.equal(bodies[0].max_tokens, 4096);
	} finally {
		globalThis.fetch = originalFetch;
	}

	const retryBodies: Array<Record<string, unknown>> = [];
	globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body || '{}'));
		retryBodies.push(body);
		if (body.response_format) {
			return new Response(
				JSON.stringify({ error: { message: 'This response_format type is unavailable now', type: 'invalid_request_error' } }),
				{ status: 400, headers: { 'content-type': 'application/json' } },
			);
		}
		return new Response(JSON.stringify({ choices: [{ message: { content: '{"items":[{"i":0}]}' } }] }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		});
	}) as typeof fetch;
	try {
		const text = await openaiChatCompletions([{ role: 'user', content: 'hi' }], {
			config: {
				baseUrl: 'https://api.deepseek.com/v1',
				apiKey: 'test-key',
				model: 'deepseek-flash',
				profile: 'openai',
			},
			schema: { type: 'json_object' },
		});
		assert.equal(text, '{"items":[{"i":0}]}');
		assert.equal(retryBodies.length, 2);
		assert.deepEqual(retryBodies[0].response_format, { type: 'json_object' });
		assert.equal('response_format' in retryBodies[1], false);
		assert.deepEqual(retryBodies[0].thinking, { type: 'disabled' });
		assert.deepEqual(retryBodies[1].thinking, { type: 'disabled' });
	} finally {
		globalThis.fetch = originalFetch;
	}

	const openaiBodies: Array<{ thinking?: unknown }> = [];
	globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
		openaiBodies.push(JSON.parse(String(init?.body || '{}')));
		return new Response(JSON.stringify({ choices: [{ message: { content: '{"items":[]}' } }] }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		});
	}) as typeof fetch;
	try {
		await openaiChatCompletions([{ role: 'user', content: 'hi' }], {
			config: {
				baseUrl: 'https://api.openai.com/v1',
				apiKey: 'test-key',
				model: 'gpt-4o',
				profile: 'openai',
			},
			schema,
		});
		assert.equal('thinking' in openaiBodies[0], false);
	} finally {
		globalThis.fetch = originalFetch;
	}

	globalThis.fetch = (async () =>
		new Response(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '' } }] }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		})) as typeof fetch;
	try {
		await assert.rejects(
			() =>
				openaiChatCompletions([{ role: 'user', content: 'hi' }], {
					config: {
						baseUrl: 'https://api.deepseek.com/v1',
						apiKey: 'test-key',
						model: 'deepseek-flash',
						profile: 'openai',
					},
					schema,
				}),
			/4096-token output limit/,
		);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('a host that fixes temperature gets a retry with its value, remembered for later calls', async () => {
	const { openaiChatCompletions, temperatureRejected } = await import('../src/lib/server/openaiHttp');
	const subq =
		'{"error":{"message":"Unsupported value: \'temperature\' must be 1.","type":"invalid_request_error","code":"unsupported_value","param":"temperature"}}';
	assert.deepEqual(temperatureRejected(400, subq), { value: 1 });
	assert.deepEqual(
		temperatureRejected(400, '{"error":{"message":"Unsupported value: \'temperature\' does not support 0.3 with this model. Only the default (1) value is supported."}}'),
		{ value: 1 },
	);
	assert.deepEqual(temperatureRejected(400, '{"error":{"message":"temperature is not supported"}}'), { value: null });
	assert.equal(temperatureRejected(401, subq), undefined);
	assert.equal(temperatureRejected(400, '{"error":{"message":"This response_format type is unavailable now"}}'), undefined);

	const temps: unknown[] = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body || '{}'));
		temps.push(body.temperature);
		if (body.temperature !== 1) return new Response(subq, { status: 400 });
		return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
	}) as typeof fetch;
	try {
		const config = {
			baseUrl: 'https://api.subq.ai/v1',
			apiKey: 'test-key',
			model: 'subq-savant-latest',
			profile: 'openai' as const,
			rowId: 'subq-savant-latest',
			apiKeyEnv: 'SUBQ_API_KEY',
		};
		assert.equal(await openaiChatCompletions([{ role: 'user', content: 'hi' }], { config, temperature: 0 }), 'ok');
		assert.deepEqual(temps, [0, 1]);
		assert.equal(await openaiChatCompletions([{ role: 'user', content: 'hi' }], { config, temperature: 0.4 }), 'ok');
		assert.deepEqual(temps, [0, 1, 1]);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('DeepSeek vision requests fold the system turn onto the user image and disable thinking', async () => {
	const {
		deepSeekVisionMessages,
		openaiChatCompletions,
	} = await import('../src/lib/server/openaiHttp');
	const folded = deepSeekVisionMessages([
		{ role: 'system', content: 'Copy the glyphs. Return JSON {source, lineType}.' },
		{
			role: 'user',
			content: [
				{ type: 'text', text: 'Read this crop.' },
				{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QQ==' } },
			],
		},
	]);
	assert.equal(folded.some((m) => m.role === 'system'), false);
	assert.equal(folded.length, 1);
	assert.equal(folded[0].role, 'user');
	assert.ok(Array.isArray(folded[0].content));
	const parts = folded[0].content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
	assert.equal(parts[0].type, 'text');
	assert.match(parts[0].text || '', /Copy the glyphs/);
	assert.match(parts[0].text || '', /Read this crop/);
	assert.equal(parts[1].type, 'image_url');

	const bodies: Array<{
		messages?: Array<{ role: string; content: unknown }>;
		thinking?: unknown;
		response_format?: unknown;
		model?: string;
	}> = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
		bodies.push(JSON.parse(String(init?.body || '{}')));
		return new Response(JSON.stringify({
			choices: [{ message: { content: '{"source":"待て","lineType":"\\"\\""}' } }],
		}), { status: 200, headers: { 'content-type': 'application/json' } });
	}) as typeof fetch;
	try {
		const text = await openaiChatCompletions([
			{ role: 'system', content: 'Copy the glyphs. Return JSON {source, lineType}.' },
			{
				role: 'user',
				content: [
					{ type: 'text', text: 'Read this crop.' },
					{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QQ==' } },
				],
			},
		], {
			config: {
				baseUrl: 'https://api.deepseek.com/v1',
				apiKey: 'test-key',
				model: 'deepseek-flash',
				profile: 'openai',
				rowId: 'deepseek-flash',
				apiKeyEnv: 'DEEPSEEK_API_KEY',
			},
			schema: { type: 'json_schema', json_schema: { name: 'scan_read', schema: { type: 'object' } } },
			thinking: false,
		});
		assert.equal(text, '{"source":"待て","lineType":"\\"\\""}');
		assert.equal(bodies.length, 1);
		assert.equal(bodies[0].model, 'deepseek-flash');
		assert.equal(bodies[0].messages?.some((m) => m.role === 'system'), false);
		assert.deepEqual(bodies[0].thinking, { type: 'disabled' });
		assert.deepEqual(bodies[0].response_format, { type: 'json_object' });
		const user = bodies[0].messages?.[0];
		assert.equal(user?.role, 'user');
		assert.ok(Array.isArray(user?.content));
		assert.ok((user?.content as Array<{ type: string }>).some((part) => part.type === 'image_url'));
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('DeepSeek discards a length-truncated review instead of keeping a few leftover words', async () => {
	const { openaiChatCompletions } = await import('../src/lib/server/openaiHttp');
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		new Response(
			JSON.stringify({
				choices: [{
					finish_reason: 'length',
					message: { content: '{"status":"readable","source":"ここ","translation":"Here","answer":"' },
				}],
			}),
			{ status: 200, headers: { 'content-type': 'application/json' } },
		)) as typeof fetch;
	try {
		await assert.rejects(
			openaiChatCompletions([{ role: 'user', content: 'review' }], {
				config: {
					baseUrl: 'https://api.deepseek.com/v1',
					apiKey: 'test-key',
					model: 'deepseek-flash',
					profile: 'openai',
					rowId: 'deepseek-flash',
					apiKeyEnv: 'DEEPSEEK_API_KEY',
				},
				maxTokens: 8192,
			}),
			/4096-token output limit/,
		);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('live snapshot lets a non-seeded row be chosen and run; changed ops and disabled stay out', () => {
	store.invalidateRegistryCache();
	const remote = store.createRemoteHttpRow({
		id: 'review-qualified',
		name: 'Review Qualified',
		slug: 'review-model',
		baseUrl: 'https://remote.example/v1',
		apiKeyEnv: 'OPENAI_API_KEY',
		operations: ['translate', 'advisory'],
	});
	assert.equal(remote.id, 'review-qualified');
	assert.deepEqual(remote.operations, [...CHAT_AND_CLI_OPERATIONS], 'rows are created task-agnostic');
	assert.equal(rowHasOperation(remote, 'translate'), false, 'an untested job is not offered');
	assert.equal(rowHasOperation(remote, 'advisory'), false);
	store.saveCapabilityResults(remote.id, ['translation', 'conversation'].map(capability => ({ capability: capability as 'translation' | 'conversation', ok: true, at: Date.now(), fingerprint: remote.capabilityFingerprints![capability as 'translation' | 'conversation'] })));
	const passed = store.findRegistryRow('review-qualified')!;
	const snapshot = [{
		id: passed.id,
		label: passed.name,
		available: true,
		operations: allowedOperations(passed),
		access: passed.access,
	}, {
		id: 'vision-only-remote',
		label: 'Vision Only',
		available: true,
		operations: ['vision'] as const,
	}, {
		id: 'turned-off',
		label: 'Off',
		available: false,
		operations: ['translate'] as const,
		reason: 'Disabled',
	}];
	const translate = selectProvidersForOperation(snapshot, 'translate');
	assert.ok(translate.some((engine) => engine.id === 'review-qualified' && engine.available));
	assert.ok(!translate.some((engine) => engine.id === 'vision-only-remote'));
	assert.equal(providerRunGate('review-qualified', 'translate', snapshot).ok, true);
	assert.equal(providerRunGate('review-qualified', 'vision', snapshot).ok, false, 'no vision check means it is not offered');
	const enquire = enginesForRegionAiField('enquire', snapshot);
	assert.ok(enquire.some((engine) => engine.id === 'review-qualified'));
	// Saved job boxes are ignored: an overlay cannot narrow a model's tasks.
	store.updateRegistryRow('review-qualified', { operations: ['vision'] });
	assert.ok(store.findRegistryRow('review-qualified')!.operations.includes('translate'), 'the box does not stick');
	// The test is the verdict: a failed translate run takes it out of that task only.
	store.saveCapabilityResults(remote.id, [{ capability: 'translation', ok: false, outcome: 'failed_validation', at: Date.now(), fingerprint: passed.capabilityFingerprints!.translation, reason: 'no answer' }]);
	const failedRow = store.findRegistryRow('review-qualified')!;
	assert.equal(rowHasOperation(failedRow, 'translate'), false, 'a failed test blocks the task');
	assert.equal(rowHasOperation(failedRow, 'advisory'), false, 'dependent jobs also require translation');
	assert.equal(rowHasOperation(failedRow, 'chapterReview'), true, 'conversation-only jobs remain available');
	const afterFail = [{
		id: 'review-qualified',
		label: 'Review Qualified',
		available: true,
		operations: allowedOperations(failedRow),
	}];
	assert.equal(providerRunGate('review-qualified', 'translate', afterFail).ok, false);
	store.removeOverlayRow('review-qualified');
});

test('qualified slugs survive resolve, hydrate, Test override, and CLI id creation', () => {
	const slug = 'org/model:tag';
	assert.equal(sanitizeModelSlug(slug), slug);
	const rows = mergeRegistry({
		rows: [{
			id: 'qualified-remote',
			name: 'Qualified',
			slug,
			access: 'remote_http',
			runtime: 'openai',
			operations: ['translate', 'vision'],
		}],
	});
	assert.equal(resolveAssistant('qualified-remote', '', rows).slug, slug);
	assert.equal(resolveAssistant('qualified-remote', slug, rows).slug, slug);
	assert.deepEqual(hydrateTaskEngine({ engine: 'qualified-remote', model: '' }, rows), {
		engine: 'qualified-remote',
		model: '',
	});
	assert.deepEqual(hydrateTaskEngine({ engine: 'grok', model: slug }, rows), {
		engine: 'grok',
		model: slug,
	});
	const taken = new Set(SEED_ROWS.map((row) => row.id));
	assert.equal(cliRowId('grok', slug, taken), slug);
});

test('legacy host aliases cannot be used as new row ids and still resolve to the original host', () => {
	store.invalidateRegistryCache();
	for (const host of RESERVED_LEGACY_HOST_IDS) {
		const remote = store.createRemoteHttpRow({
			id: host,
			name: `Shadow ${host}`,
			slug: `${host}-remote`,
			baseUrl: 'https://shadow.example/v1',
			apiKeyEnv: 'OPENAI_API_KEY',
		});
		assert.notEqual(remote.id, host);
		assert.match(remote.id, new RegExp(`^${host}-\\d+$`));
		const cli = store.addCliSlug('grok', host, `CLI ${host}`);
		assert.notEqual(cli.id, host);
	}
	const shadowed = [
		...mergeRegistry({
			rows: [{
				id: 'qwen',
				name: 'Shadow Qwen',
				slug: 'stealth-qwen',
				access: 'remote_http',
				runtime: 'openai',
				operations: ['translate'],
			}],
		}),
		// The chat row is operator-added, so the caller passes it alongside.
		chatTestRow(),
	];
	assert.ok(!shadowed.some((row) => row.id === 'qwen' && row.access === 'remote_http'));
	// The alias never reaches the shadow row. Unchosen, it needs a passed chat row;
	// with a slug it names the local row serving that slug.
	assert.throws(() => resolveAssistant('qwen', '', shadowed), /No chat model has passed/);
	const qwen = resolveAssistant('qwen', QWEN_38_27B_ID, shadowed);
	assert.equal(qwen.host, 'http');
	assert.equal(qwen.row.id, QWEN_38_27B_ID);
	const grok = resolveAssistant('grok', '', shadowed);
	assert.equal(grok.host, 'grok');
	assert.equal(grok.row.access, 'cli');
});

test('added CLI models remain installed for administration while hidden from chapter pickers', async () => {
  const { rowAvailability, rowInstallationAvailability } = await import('../src/lib/server/registryPicker');
  const overrides = ['CODEX_BIN', 'CURSOR_BIN', 'CURSOR_AGENT_BIN'] as const;
  const saved = overrides.map(key => process.env[key]);
  const added: ModelRow[] = [];
  try {
    for (const key of overrides) process.env[key] = process.execPath;
    for (const [adapter, slug, label] of [
      ['codex', 'gpt-6-luna', 'GPT-6-Luna'],
      ['cursor', 'claude-haiku-5-5-low', 'Claude Haiku 5.5 Low'],
      ['cursor', 'claude-haiku-5-5-max', 'Claude Haiku 5.5 Max'],
    ] as const) {
      const row = store.addCliSlug(adapter, slug, label);
      added.push(row);
      assert.equal(row.disabled, true);
      assert.equal((await rowInstallationAvailability(row)).available, true);
      assert.deepEqual(await rowAvailability(row), { available: false, reason: 'Disabled' });
      assert.equal(rowAllowedForRole(row, 'admin'), false);
      const shown = store.updateRegistryRow(row.id, { disabled: false });
      assert.equal((await rowAvailability(shown)).available, true);
      assert.equal(rowAllowedForRole(shown, 'admin'), true);
      store.updateRegistryRow(row.id, { disabled: true });
    }
  } finally {
    for (const row of added) store.removeOverlayRow(row.id);
    overrides.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    });
  }
});

test('any registry row can be hidden from pickers without deleting it', () => {
	store.invalidateRegistryCache();
	const added = store.addCliSlug('grok', 'polluting-slug', 'Polluting');
	assert.equal(added.disabled, true);
	assert.equal(rowAllowedForRole(added, 'translator'), false);
	assert.ok(!pickerSeedEngines(store.listRegistryRows()).some((item) => item.id === added.id));
	const shown = store.updateRegistryRow(added.id, { disabled: false });
	assert.equal(shown.disabled, false);
	assert.equal(rowAllowedForRole(shown, 'translator'), true);
	assert.ok(pickerSeedEngines(store.listRegistryRows()).some((item) => item.id === added.id));
	const extra = store.addCliSlug('cursor', 'other-slug', 'Other');
	store.setRowsDisabled([added.id, extra.id], true);
	const rows = store.listRegistryRows();
	assert.equal(rows.find((row) => row.id === added.id)?.disabled, true);
	assert.equal(rows.find((row) => row.id === extra.id)?.disabled, true);
	assert.ok(pickerSeedEngines(rows).some((item) => item.id === QWEN3_VL_ID));
	assert.ok(!pickerSeedEngines(rows).some((item) => item.id === added.id || item.id === extra.id));
	store.setRowsDisabled([added.id, QWEN3_VL_ID, 'proofreader-a'], true);
	const hidden = pickerSeedEngines(store.listRegistryRows());
	assert.ok(!hidden.some((item) => item.id === added.id));
	assert.ok(!hidden.some((item) => item.id === QWEN3_VL_ID));
	assert.ok(!hidden.some((item) => item.id === 'proofreader-a'));
	store.setRowsDisabled([added.id, QWEN3_VL_ID, 'proofreader-a'], false);
	store.removeOverlayRow(added.id);
	store.removeOverlayRow(extra.id);
});

test('remote advisory checks the selected row, not local Qwen', async () => {
	store.invalidateRegistryCache();
	const remote = store.createRemoteHttpRow({
		id: 'advice-remote',
		name: 'Advice Remote',
		slug: 'advice-slug',
		baseUrl: 'https://advice.example',
		apiKeyEnv: 'OPENAI_API_KEY',
	});
	store.saveCapabilityResults(remote.id, (['translation', 'conversation'] as const).map(capability => ({ capability, ok: true, at: Date.now(), fingerprint: remote.capabilityFingerprints![capability] })));
	const saved = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = 'fake-remote-key';
	const urls: string[] = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = String(input instanceof Request ? input.url : input);
		urls.push(url);
		if (url.includes('127.0.0.1:8081') || url.includes('localhost:8081')) {
			throw new Error('Local model service is unreachable');
		}
		return new Response(JSON.stringify({
			choices: [{ message: { content: '{"answer":"from-remote","suggestions":[]}' } }],
		}), { status: 200, headers: { 'content-type': 'application/json' } });
	}) as typeof fetch;
	try {
		const { assertEngineReady } = await import('../src/lib/server/engineReadiness');
		await assertEngineReady(remote.id);
		assert.ok(urls.every(url => url.startsWith('https://advice.example/')));
		const { advisoryModel } = await import('../src/lib/server/regionAi');
		const out = await advisoryModel(
			{ engine: remote.id, model: '' },
			'Advise.',
			'What does this mean?',
			[],
			undefined,
			{ type: 'object', properties: { answer: { type: 'string' } } },
		) as { answer?: string };
		assert.equal(out.answer, 'from-remote');
		assert.ok(urls.some((url) => url.includes('advice.example')));
		assert.ok(!urls.some((url) => url.includes('127.0.0.1:8081') || url.includes('localhost:8081')));
	} finally {
		globalThis.fetch = originalFetch;
		if (saved === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = saved;
		store.removeOverlayRow(remote.id);
	}
});

test('a failed vision Test does not block a diagnostic retest on the native path', async () => {
	const slug = 'org/' + 'a'.repeat(80) + ':tag';
	store.invalidateRegistryCache();
	const remote = store.createRemoteHttpRow({
		id: 'vision-retest',
		name: 'Vision Retest',
		slug,
		baseUrl: 'https://vision.example',
		apiKeyEnv: 'OPENAI_API_KEY',
		operations: ['translate', 'vision'],
	});
	store.saveProbeResult(remote.id, {
		operation: 'vision',
		ok: false,
		at: Date.now(),
		reason: 'temporary outage',
	});
	const failed = store.findRegistryRow(remote.id)!;
	assert.equal(failed.probes?.vision?.ok, false);
	const { routeAssistant } = await import('../src/lib/server/assistantRoute');
	assert.throws(
		() => routeAssistant(failed.id, failed.slug, 'vision', 'read area'),
		/Needs Transcription/,
	);
	const diagnostic = routeAssistant(failed.id, failed.slug, 'vision', 'read area', { diagnostic: true });
	assert.equal(diagnostic.slug, slug);
	store.saveProbeResult(remote.id, {
		operation: 'vision',
		ok: false,
		at: Date.now(),
		ms: 0,
		reason: 'Deepseek failed its vision Test and cannot read images.',
	});
	const circular = store.findRegistryRow(remote.id)!;
	assert.throws(
		() => routeAssistant(circular.id, circular.slug, 'vision', 'read area'),
		/Needs Transcription/,
	);
	const saved = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = 'fake-remote-key';
	let hits = 0;
	const models: string[] = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
		hits += 1;
		const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
		if (body.model) models.push(body.model);
		return new Response(JSON.stringify({
			choices: [{ message: { content: '{"source":"待って","lineType":"\\"\\""}' } }],
		}), { status: 200, headers: { 'content-type': 'application/json' } });
	}) as typeof fetch;
	try {
		const sample = await probeModelRow(failed, 'vision');
		assert.equal(sample.ok, true);
		assert.ok(hits >= 1);
		assert.ok(models.includes(slug));
		store.updateRegistryRow(remote.id, { slug: 'org/model:tag-v2' });
		assert.ok(store.findRegistryRow(remote.id)?.probes?.vision, 'Earlier evidence is retained as stale');
	} finally {
		globalThis.fetch = originalFetch;
		if (saved === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = saved;
		store.removeOverlayRow(remote.id);
	}
});


test('empty live capabilities override seeded defaults in pickers and Run checks', () => {
	const snapshot = [{ id: QWEN_38_27B_ID, available: true, operations: [] }];
	assert.equal(providerRunGate(QWEN_38_27B_ID, 'translate', snapshot).ok, false);
	assert.deepEqual(selectProvidersForOperation(snapshot, 'translate'), []);
	const saved = selectProvidersForOperation(snapshot, 'translate', QWEN_38_27B_ID);
	assert.equal(saved.length, 1);
	assert.equal(saved[0].available, false);
	// No live operations and no passing test: the task stays closed.
	assert.equal(providerRunGate(QWEN_38_27B_ID, 'translate', [{ id: QWEN_38_27B_ID }]).ok, false);
});

test('long model identifiers survive normal routing, Test overrides and legacy hydration', () => {
	const slug = 'org/' + 'a'.repeat(80);
	const rows = mergeRegistry({ rows: [{
		id: 'long-identifier', name: 'Long identifier', slug,
		access: 'remote_http', runtime: 'openai', operations: ['translate'],
	}] });
	assert.equal(isValidModelSlug(slug), true);
	assert.equal(sanitizeModelSlug(slug), slug);
	assert.equal(resolveAssistant('long-identifier', '', rows).slug, slug);
	assert.equal(resolveAssistant('long-identifier', slug, rows).slug, slug);
	assert.equal(hydrateTaskEngine({ engine: 'grok', model: slug }, rows).model, slug);
});

test('review Autorun persists per non-local model without invalidating qualification', async () => {
	const cli = store.addCliSlug('codex', 'autorun-cli-fixture', 'Autorun CLI fixture');
	const remote = store.createRemoteHttpRow({
		id: 'autorun-remote-fixture', name: 'Autorun remote fixture', slug: 'remote-slug',
		baseUrl: 'https://autorun.example/v1', apiKeyEnv: 'OPENAI_API_KEY',
	});
	const cliModel = { engine: cli.id, model: '' };
	const remoteModel = { engine: remote.id, model: '' };
	const localModel = { engine: QWEN3_VL_ID, model: '' };
	const { validateReviewers } = await import('../src/lib/server/regionAi');
	try {
		store.updateRegistryRow(cli.id, { disabled: false });
		let rows = store.listRegistryRows();
		assert.equal(isOnDemandReviewer(cliModel, rows), true);
		assert.equal(isOnDemandReviewer(remoteModel, rows), true);
		assert.equal(isOnDemandReviewer(localModel, rows), false);
		assert.throws(() => validateReviewers([cliModel]), /Select a paid reviewer/);
		assert.deepEqual(validateReviewers([cliModel], cliModel), [cliModel]);
		const before = store.findRegistryRow(cli.id)!;
		store.updateRegistryRow(cli.id, { autoRun: true });
		store.updateRegistryRow(remote.id, { autoRun: true });
		store.invalidateRegistryCache();
		rows = store.listRegistryRows();
		const after = store.findRegistryRow(cli.id)!;
		assert.equal(after.autoRun, true);
		assert.deepEqual(after.capabilityFingerprints, before.capabilityFingerprints);
		assert.deepEqual(after.taskFingerprints, before.taskFingerprints);
		assert.equal(pickerSeedEngines(rows).find(row => row.id === cli.id)?.autoRun, true);
		assert.equal(isOnDemandReviewer(cliModel, rows), false);
		assert.equal(isOnDemandReviewer(remoteModel, rows), false);
		assert.equal(isNonLocalReviewer(cliModel, rows), true, 'Manual reruns remain available');
		assert.deepEqual(validateReviewers([localModel, cliModel, remoteModel]), [localModel, cliModel, remoteModel]);
		assert.equal(isOnDemandReviewer({ engine: cli.id, model: 'different-slug' }, rows), true);
		assert.throws(() => validateReviewers([{ engine: cli.id, model: 'different-slug' }]), /Select a paid reviewer/);
		assert.equal(isOnDemandReviewer({ engine: 'codex', model: cli.slug }, rows), false);
		assert.equal(isOnDemandReviewer({ engine: 'cursor', model: cli.slug }, rows), true, 'Autorun does not leak across CLI providers');
		store.updateRegistryRow(cli.id, { autoRun: false });
		store.invalidateRegistryCache();
		assert.equal(store.findRegistryRow(cli.id)?.autoRun, false);
		assert.throws(() => validateReviewers([localModel, cliModel]), /Select a paid reviewer/);
	} finally {
		store.removeOverlayRow(cli.id);
		store.removeOverlayRow(remote.id);
	}
});

test('seed overlays retain an explicit review Autorun preference', () => {
	const rows = mergeRegistry({ rows: [{ id: QWEN3_VL_ID, autoRun: true }] });
	assert.equal(rows.find(row => row.id === QWEN3_VL_ID)?.autoRun, true);
});

test('translation review uses saved Autorun rather than a client-supplied flag', async () => {
	const remote = store.createRemoteHttpRow({
		id: 'autorun-translation-fixture', name: 'Autorun translation fixture', slug: 'translation-slug',
		baseUrl: 'https://translation.example/v1', apiKeyEnv: 'AUTORUN_FIXTURE_KEY',
	});
	const { reviseEnglish } = await import('../src/lib/server/reviseEnglish');
	const opts = {
		model: { engine: remote.id, model: '', autoRun: true },
		line: { source: '' }, series: {}, episode: {},
	// The empty source stops this gate test before chapter context is accessed.
	} as unknown as Parameters<typeof reviseEnglish>[0];
	const originalFetch = globalThis.fetch;
	const originalKey = process.env.AUTORUN_FIXTURE_KEY;
	process.env.AUTORUN_FIXTURE_KEY = 'fixture-key';
	let readinessCalls = 0;
	globalThis.fetch = async () => {
		readinessCalls++;
		return new Response(JSON.stringify({ data: [] }), { status: 200 });
	};
	try {
		assert.match((await reviseEnglish(opts)).error!, /Run button/);
		assert.equal(readinessCalls, 0, 'Manual models are rejected before reaching the provider');
		store.updateRegistryRow(remote.id, { autoRun: true });
		assert.match((await reviseEnglish(opts)).error!, /Add source text/);
		assert.ok(readinessCalls > 0, 'Saved Autorun passes the gate and checks readiness');
		store.updateRegistryRow(remote.id, { autoRun: false });
		assert.match((await reviseEnglish(opts)).error!, /Run button/);
	} finally {
		globalThis.fetch = originalFetch;
		if (originalKey === undefined) delete process.env.AUTORUN_FIXTURE_KEY;
		else process.env.AUTORUN_FIXTURE_KEY = originalKey;
		store.removeOverlayRow(remote.id);
	}
});

test('TokenHub image + JSON requests disable hy4 thinking, and a reasoning-only cutoff says so', async () => {
	const { openaiChatCompletions } = await import('../src/lib/server/openaiHttp');
	const originalFetch = globalThis.fetch;
	const bodies: Array<Record<string, unknown>> = [];
	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		bodies.push(JSON.parse(String(init?.body)));
		return new Response(
			JSON.stringify({
				choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'Need include silent bubbles. '.repeat(50) } }],
				usage: { completion_tokens: 6000, completion_tokens_details: { reasoning_tokens: 6000 } },
			}),
			{ status: 200, headers: { 'content-type': 'application/json' } },
		);
	}) as typeof fetch;
	try {
		await assert.rejects(
			openaiChatCompletions(
				[{ role: 'user', content: [{ type: 'text', text: 'Proofread Raw' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AA==' } }] }],
				{
					config: { baseUrl: 'https://tokenhub-intl.tencentcloudmaas.com/v1', apiKey: 'test-key', model: 'hy4', profile: 'openai' },
					schema: { type: 'json_schema', json_schema: { name: 'pageImageProofread', strict: true, schema: { type: 'object' } } },
					maxTokens: 6000,
				},
			),
			/whole 6000-token output budget on hidden reasoning.*finish_reason=length/,
		);
		assert.deepEqual(bodies[0].thinking, { type: 'disabled' });
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('a model row saved as `koharu` before the rename is read, and rewritten, as SAM-TS-L', async () => {
	const { readFile } = await import('node:fs/promises');
	const before = store.readModelOverlay();
	try {
		store.writeModelOverlay({
			rows: [...(before.rows || []), { id: 'koharu', name: 'Koharu', slug: 'koharu', packageId: 'koharu', access: 'local_http', seeded: false } as ModelRow],
			catalogs: before.catalogs,
		});
		const row = store.readModelOverlay().rows?.find((item) => item.id === 'sam-ts-l');
		assert.equal(row?.name, 'SAM-TS-L');
		assert.equal(row?.packageId, 'sam-ts-l');
		assert.equal(row?.slug, 'sam-ts-l');
		const saved = await readFile(store.modelsOverlayPath(), 'utf8');
		assert.ok(!saved.includes('koharu'), saved.slice(Math.max(0, saved.indexOf('koharu') - 200), saved.indexOf('koharu') + 100));
	} finally {
		store.writeModelOverlay(before);
	}
});

test('model card reasoning level and output budget are saved and sent', async () => {
	const { reasoningFields, requestedMaxTokens, openaiMaxTokens } = await import('../src/lib/server/openaiHttp');
	const { normalizeGeneration } = await import('../src/lib/modelRegistry');
	store.invalidateRegistryCache();
	store.createRemoteHttpRow({ id: 'fw-ds', name: 'FW DeepSeek', slug: 'accounts/fireworks/routers/deepseek-v4p1-flash', baseUrl: 'https://api.fireworks.ai/inference/v1', apiKeyEnv: 'FIREWORKS_API_KEY' });
	try {
		assert.throws(() => store.updateRegistryRow('fw-ds', { generation: { reasoning: 'huge' as never } }), /Unknown reasoning level/);
		assert.throws(() => store.updateRegistryRow('fw-ds', { generation: { minOutputTokens: 10 } }), /Output tokens/);
		const saved = store.updateRegistryRow('fw-ds', { generation: { reasoning: 'low', minOutputTokens: 16000 } });
		assert.deepEqual(saved.generation, { reasoning: 'low', minOutputTokens: 16000 });
		store.invalidateRegistryCache();
		assert.deepEqual(store.findRegistryRow('fw-ds')?.generation, { reasoning: 'low', minOutputTokens: 16000 }, 'survives a reload');
		assert.equal(store.updateRegistryRow('fw-ds', { generation: {} }).generation, undefined, 'an empty choice clears it');
	} finally {
		store.removeOverlayRow('fw-ds');
	}
	assert.equal(normalizeGeneration({ reasoning: 'nope', minOutputTokens: 'x' }), undefined);

	const fw = { baseUrl: 'https://api.fireworks.ai/inference/v1', model: 'accounts/fireworks/routers/deepseek-v4p1-flash', profile: 'openai' as const };
	const image = { jsonMode: true, thinking: true, imageRequest: true };
	assert.deepEqual(reasoningFields(fw, image), { reasoning_effort: 'none' }, 'default: off for image JSON');
	assert.deepEqual(reasoningFields({ ...fw, generation: { reasoning: 'high' } }, image), { reasoning_effort: 'high' }, 'a card level wins');
	const ds = { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', profile: 'openai' as const };
	assert.deepEqual(reasoningFields({ ...ds, generation: { reasoning: 'low' } }, image), { thinking: { type: 'enabled' } });
	assert.deepEqual(reasoningFields({ ...ds, generation: { reasoning: 'none' } }, { ...image, jsonMode: false, imageRequest: false }), { thinking: { type: 'disabled' } });
	const local = { baseUrl: 'http://127.0.0.1:8080/v1', model: 'qwen', profile: 'llamacpp' as const };
	assert.deepEqual(reasoningFields({ ...local, requestPreset: 'qwen-thinking' }, { jsonMode: false, thinking: false, imageRequest: false }),
		{ chat_template_kwargs: { enable_thinking: false, reasoning_effort: 'none' } });
	assert.deepEqual(reasoningFields({ ...local, generation: { reasoning: 'medium' } }, image),
		{ chat_template_kwargs: { enable_thinking: true, reasoning_effort: 'medium' } });
	assert.deepEqual(reasoningFields({ ...local, generation: { reasoning: 'low' } }, { ...image, thinking: false }),
		{ chat_template_kwargs: { enable_thinking: false, reasoning_effort: 'none' } }, 'explicit thinking:false disables card reasoning');
	assert.deepEqual(reasoningFields({ baseUrl: 'https://api.openai.com/v1', model: 'gpt', profile: 'openai' }, image), {});
	// Qwen4's template rejects none and medium (HTTP 500); only xhigh, high, low and off are valid.
	const q4 = { ...local, model: 'qwen4-35b-a3b-q4', requestPreset: 'qwen-thinking' as const };
	const effort = (cfg: object, thinking = true) => (reasoningFields(cfg as never, { jsonMode: false, thinking, imageRequest: false }) as any).chat_template_kwargs.reasoning_effort;
	assert.equal(effort(q4, false), 'off');
	assert.equal(effort(q4, true), 'high');
	for (const [level, valid] of [['none', 'off'], ['low', 'low'], ['medium', 'high'], ['high', 'high'], ['max', 'xhigh']] as const)
		assert.equal(effort({ ...q4, generation: { reasoning: level } }), valid, `card level ${level}`);

	assert.equal(requestedMaxTokens({}, 256), 256);
	assert.equal(requestedMaxTokens({ generation: { minOutputTokens: 16000 } }, 256), 16000);
	assert.equal(requestedMaxTokens({ generation: { minOutputTokens: 1024 } }, 12000), 12000, 'a task that needs more still gets it');
	assert.equal(openaiMaxTokens(ds.baseUrl, requestedMaxTokens({ generation: { minOutputTokens: 16000 } })), 4096);
});
