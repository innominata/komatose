import { createServer } from 'node:http';
import { ensureAiUser } from './src/lib/server/aiUser.ts';
import { attachWss } from './src/lib/server/realtime.ts';
import { startKomatoseGpu } from './src/lib/server/komatoseGpu.ts';
import { recordStartupEnvFile } from './src/lib/server/envFile.ts';

// Remember which keys --env-file copied from .env, so later .env edits win over them.
recordStartupEnvFile();

// A series backup includes artwork and can be much larger than adapter-node's
// default 512 KB request body. Read the override before loading its handler.
process.env.BODY_SIZE_LIMIT ??= '8G';
// @ts-ignore generated output is built by adapter-node
const { handler } = await import('./build/handler.js');

const port = Number(process.env.PORT || 3847);
const host = process.env.HOST || '127.0.0.1';

const server = createServer((req, res) => {
	handler(req, res, () => {});
});
server.on('error', (err) => {
	console.error('HTTP server error', err);
});
process.on('uncaughtException', (err) => {
	const error = err as NodeJS.ErrnoException;
	if (error.code === 'ENOENT' && String(error.path || '').includes('/build/')) {
		console.error('Missing built asset', error.path);
		return;
	}
	console.error(err);
	process.exit(1);
});

const wss = attachWss(server);

let shuttingDown = false;
async function shutdown(signal: string) {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`Received ${signal}, shutting down Komatose...`);
	const forceExit = setTimeout(() => process.exit(1), 10_000);
	forceExit.unref();
	try {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		for (const client of wss.clients) client.terminate();
		wss.close();
		const [
			{ stopTranslationRuntime },
			{ stopLocalReviewModels },
			{ komatoseGpuEnabled },
			{ stopWorker },
			{ retireWorkflowWorker },
			{ sqlite }
		] = await Promise.all([
			import('./src/lib/server/translationRuntime.ts'),
			import('./src/lib/server/localReview.ts'),
			import('./src/lib/server/gpuMode.ts'),
			import('./src/lib/server/ocr.ts'),
			import('./src/lib/server/localWorker.ts'),
			import('./src/lib/server/db/index.ts')
		]);
		if (!komatoseGpuEnabled()) stopLocalReviewModels();
		stopWorker();
		await Promise.allSettled([stopTranslationRuntime(), retireWorkflowWorker()]);
		try {
			sqlite.close();
		} catch {}
	} catch (err) {
		console.error('Error during shutdown', err);
	}
	process.exit(0);
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
	process.once(signal, () => {
		void shutdown(signal);
	});
}
process.on('unhandledRejection', (reason) => {
	console.error('Unhandled promise rejection:', reason);
});

server.listen(port, host, () => {
	console.log(`Komatose listening on http://${host}:${port}`);
	ensureAiUser().catch((err) => console.error('AI/OCR user setup failed', err));
	startKomatoseGpu().catch((err) => console.error('Komatose GPU startup failed', err));
});
