import sharp from 'sharp';
import { sqlite } from '$lib/server/db';
import { fail, messageOf, requireSeriesAccess, requireUser, statusOf } from '$lib/server/http';
import { readWorkingOrOrig } from '$lib/server/storage';
import type { RequestHandler } from './$types';

/** A line's region exactly as its box cuts it (the crop a reader sees), as a JPEG for gold review. */
export const GET: RequestHandler = async ({ locals, params }) => {
	try {
		const series = await requireSeriesAccess(requireUser(locals.user), params.id);
		const row = sqlite.prepare(
			`SELECT l.x, l.y, l.w, l.h, e.slug AS episode, i.filename FROM lines l
			 JOIN images i ON i.id = l.image_id JOIN episodes e ON e.id = l.episode_id
			 WHERE l.id=? AND e.series_id=?`,
		).get(params.lineId, series.id) as { x: number; y: number; w: number; h: number; episode: string; filename: string } | undefined;
		if (!row) return fail(404, 'Not found');
		const raw = await readWorkingOrOrig(series.slug, row.episode, row.filename);
		if (!raw) return fail(404, 'Page image is missing');
		const { width = 1, height = 1 } = await sharp(raw).metadata();
		const x0 = Math.max(0, Math.floor(row.x * width));
		const y0 = Math.max(0, Math.floor(row.y * height));
		const x1 = Math.min(width, Math.ceil((row.x + row.w) * width));
		const y1 = Math.min(height, Math.ceil((row.y + row.h) * height));
		if (x1 <= x0 || y1 <= y0) return fail(404, 'Empty region');
		const jpeg = await sharp(raw)
			.extract({ left: x0, top: y0, width: x1 - x0, height: y1 - y0 })
			.resize({ width: 720, height: 480, fit: 'inside', withoutEnlargement: true })
			.jpeg({ quality: 85 })
			.toBuffer();
		return new Response(new Uint8Array(jpeg), {
			headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=300' },
		});
	} catch (e) {
		return fail(statusOf(e), messageOf(e));
	}
};
