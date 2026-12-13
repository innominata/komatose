import { json } from '@sveltejs/kit';
import { fail, messageOf, requireEdit, requireFullAi, requireSeriesAccess, requireUser, statusOf } from '$lib/server/http';
import { deleteFontReader, fontReader, listFontReaders, renameFontReader } from '$lib/server/fontReaders';
import { goldSummary, seriesGold, verifyGold } from '$lib/server/readerGold';
import {
	activeReaderTraining, cancelReaderTraining, deleteReaderTrainingFiles, listReaderTrainings, startReaderTraining, trainingPlan,
} from '$lib/server/readerTraining';
import { addReaderToTranscriptionSet, seriesTranscriptionSet } from '$lib/server/readerSet';
import type { RequestHandler } from './$types';

const noStore = { 'cache-control': 'no-store' };

/**
 * Font readers for a series: the training plan, runs, trained readers and gold-text state.
 * `?gold=disputed|verified|trusted` lists gold entries of that tier for review.
 */
export const GET: RequestHandler = async ({ locals, params, url }) => {
	try {
		const series = await requireSeriesAccess(requireUser(locals.user), params.id);
		const tier = url.searchParams.get('gold');
		if (tier) {
			const entries = seriesGold(series.id).filter((entry) => entry.tier === tier || (tier === 'stale' && entry.stale));
			return json({ entries: entries.slice(0, 2000) }, { headers: noStore });
		}
		const plan = trainingPlan(series.id);
		const active = activeReaderTraining();
		return json({
			plan,
			gold: goldSummary(seriesGold(series.id)),
			runs: listReaderTrainings(series.id),
			active: active ? { id: active.id, seriesId: active.seriesId } : null,
			readers: listFontReaders().map((reader) => ({ ...reader, dir: undefined, own: reader.series === series.id })),
			transcriptionSet: seriesTranscriptionSet(series.id),
		}, { headers: noStore });
	} catch (e) {
		return fail(statusOf(e), messageOf(e));
	}
};

export const POST: RequestHandler = async ({ locals, params, request }) => {
	try {
		const user = requireUser(locals.user);
		const series = await requireSeriesAccess(user, params.id);
		const body = await request.json().catch(() => ({}));
		switch (body?.action) {
			case 'start':
				requireFullAi(user);
				return json({ run: startReaderTraining(series.id, body.options ?? {}, user.id) });
			case 'plan':
				return json({ plan: trainingPlan(series.id, body.options ?? {}) });
			case 'cancel':
				requireFullAi(user);
				return json({ run: cancelReaderTraining(String(body.runId || '')) });
			case 'delete-run-files':
				requireFullAi(user);
				deleteReaderTrainingFiles(String(body.runId || ''));
				return json({ ok: true });
			case 'verify': {
				requireEdit(user);
				const origin = ['reply', 'saved', 'edited'].includes(body.origin) ? body.origin : 'edited';
				verifyGold(series.id, String(body.lineId || ''), String(body.text ?? ''), { origin, note: body.note, by: user.id });
				return json({ ok: true });
			}
			case 'add-to-set':
				requireFullAi(user);
				return json(await addReaderToTranscriptionSet(series.id, String(body.readerId || ''), body.preferred !== false));
			case 'rename':
				requireFullAi(user);
				return json({ reader: await renameFontReader(String(body.readerId || ''), String(body.label || '')) });
			case 'delete-reader': {
				requireFullAi(user);
				const reader = fontReader(String(body.readerId || ''));
				if (!reader) return fail(404, 'Font reader not found');
				const { assertReaderUnused, stopReaderServer } = await import('$lib/server/readerSet');
				assertReaderUnused(reader.id);
				await stopReaderServer(reader.id);
				await deleteFontReader(reader.id);
				return json({ ok: true });
			}
			default:
				return fail(400, 'Unknown action');
		}
	} catch (e) {
		return fail(statusOf(e), messageOf(e));
	}
};
