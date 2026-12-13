import { requireChatUser } from '$lib/server/chatHttp';
import { json } from '@sveltejs/kit';
import { startPageProofread, startPageProofreadFollowUp, startChapterRawProofread } from '$lib/server/pageProofread';
import { assertProofreaderGrant, isKnownProofreaderEngine } from '$lib/server/proofreadService';
import { fail, messageOf, requireEdit, requireEpisodeAccess, requireUser, statusOf } from '$lib/server/http';
import { listImages } from '$lib/server/queries';
import { listJobs } from '$lib/server/jobs';
import type { RequestHandler } from './$types';

function pastedImages(raw: unknown): Buffer[] {
	if (!Array.isArray(raw)) return [];
	const out: Buffer[] = [];
	for (const item of raw.slice(0, 8)) {
		if (!item || typeof item !== 'object') continue;
		const rec = item as { data?: unknown };
		const data = String(rec.data || '').replace(/^data:[^;]+;base64,/, '');
		if (!data) continue;
		try {
			const bytes = Buffer.from(data, 'base64');
			if (bytes.length) out.push(bytes);
		} catch {
			/* Skip a malformed paste rather than failing the whole follow-up. */
		}
	}
	return out;
}

export const POST: RequestHandler = async ({ locals, params, request }) => {
  try {
    const user = requireUser(locals.user);
    const { series, episode } = await requireEpisodeAccess(user, params.eid);
    requireEdit(user);
    const body = await request.json();
    if (isKnownProofreaderEngine(String(body?.model?.engine || ''))) {
      assertProofreaderGrant(user, String(body.model.engine));
    }
    if (body?.scope === 'chapter') {
      if (!['raw', 'localize'].includes(body?.mode)) return fail(400, 'Chapter page proofreading requires Raw or Localize mode');
      return json(await startChapterRawProofread({ series, episode, model: body.model,
        ...(body.mode === 'localize' ? { localizeUser: requireChatUser(user) } : {}) }), { status: 202 });
    }
    if (body?.followUpOf) {
      const parent = listJobs(episode.id).find((job) => job.id === body.followUpOf);
      const imageId = String(parent?.payload?.imageId || '');
      if (!imageId || !(await listImages(episode.id)).some((image) => image.id === imageId))
        return fail(404, 'Page not found');
      return json(startPageProofreadFollowUp({
        series,
        episode,
        parentJobId: String(body.followUpOf),
        user,
        prompt: String(body.prompt || ''),
        images: pastedImages(body.images),
      }), { status: 202 });
    }
    if (!(await listImages(episode.id)).some(image => image.id === body.imageId)) return fail(404, 'Page not found');
    if (body?.mode != null && !['raw', 'critique', 'localize'].includes(body.mode)) return fail(400, 'Unknown proofread mode');
    return json(startPageProofread({ series, episode, imageId: body.imageId, model: body.model, mode: body.mode === 'localize' ? 'raw' : body.mode,
      ...(body.mode === 'localize' ? { localizeUser: requireChatUser(user) } : {}) }), { status: 202 });
  } catch (error) { return fail(statusOf(error), messageOf(error)); }
};
