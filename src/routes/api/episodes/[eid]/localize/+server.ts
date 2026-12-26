import { json } from '@sveltejs/kit';
import { requireChatUser } from '$lib/server/chatHttp';
import { fail, messageOf, requireEpisodeAccess, requireEdit, statusOf } from '$lib/server/http';
import { setCompactThreshold, compactLocalize, localizeConversation, localizeSettings, setLocalizeModel, setLocalizeCompactionModel } from '$lib/server/localizeRaw';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, params }) => {
  try {
    const user = requireChatUser(locals.user);
    const { series } = await requireEpisodeAccess(user, params.eid);
    return json(localizeSettings(user, series));
  } catch (error) { return fail(statusOf(error), messageOf(error)); }
};
export const POST: RequestHandler = async ({ locals, params, request }) => {
  try {
    const user = requireChatUser(locals.user);
    const { series } = await requireEpisodeAccess(user, params.eid);
    requireEdit(user);
    const body = await request.json();
    if (body.action === 'model') setLocalizeModel(user, series, String(body.modelId || ''));
    else if (body.action === 'compaction-model') setLocalizeCompactionModel(user, series, String(body.modelId || ''));
    else if (body.action === 'threshold') setCompactThreshold(user, series, body.modelId, body.tokens);
    else if (body.action === 'open') localizeConversation(user, series);
    else if (body.action === 'compact') {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15 * 60_000)]);
      await compactLocalize(user, series, signal);
    } else return fail(400, 'Unknown localization action');
    return json(localizeSettings(user, series));
  } catch (error) { return fail(statusOf(error), messageOf(error)); }
};
