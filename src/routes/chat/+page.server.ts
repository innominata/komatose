import { redirect } from '@sveltejs/kit';
import { canUseChat } from '$lib/server/chatModels';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) redirect(303, '/login');
	if (!canUseChat(locals.user)) redirect(303, '/');
	return { isAdmin: locals.user.role === 'admin' };
};
