import { json } from '@sveltejs/kit';
import { asc, eq } from 'drizzle-orm';
import { EXPORT_DOCUMENTS, GLOSSARY_DOCUMENTS, type ExportDocumentId } from '$lib/exportDocuments';
import { workCredit } from '$lib/workCredit';
import { db, sqlite } from '$lib/server/db';
import { episodes } from '$lib/server/db/schema';
import { toEpisode } from '$lib/server/queries';
import { fail, messageOf, requireSeriesAccess, requireUser, statusOf } from '$lib/server/http';
import { captureExportMetadata } from '$lib/server/finishedExport';
import { glossaryDocument, exportDocument, isCompletedScriptChapter } from '$lib/server/exportDocuments';
import type { RequestHandler } from './$types';

function seriesChapters(seriesId: string) {
  return db.select().from(episodes).where(eq(episodes.seriesId, seriesId))
    .orderBy(asc(episodes.sortOrder), asc(episodes.createdAt), asc(episodes.id)).all().map(toEpisode);
}

export const GET: RequestHandler = async ({ locals, params }) => {
  try {
    const series = await requireSeriesAccess(requireUser(locals.user), params.id);
    return json({
      chapters: seriesChapters(series.id).map(chapter => ({ id: chapter.id, title: chapter.title })),
      files: EXPORT_DOCUMENTS.filter(file => file.id !== 'attribution.txt' || workCredit(series.title)),
    }, { headers: { 'cache-control': 'no-store' } });
  } catch (e) {
    return fail(statusOf(e), messageOf(e));
  }
};

/** Selected chapters, or the whole completed series for typeset rows. Read-only. */
export const POST: RequestHandler = async ({ locals, params, request }) => {
  try {
    const series = await requireSeriesAccess(requireUser(locals.user), params.id);
    let body;
    try { body = await request.json(); }
    catch { return fail(400, 'Invalid JSON request'); }
    const glossaryFile = GLOSSARY_DOCUMENTS.find(file => file.id === body?.file);
    if (glossaryFile) {
      return json({ document: glossaryDocument(series.glossary ?? [], glossaryFile), chapterCount: 0 },
        { headers: { 'cache-control': 'no-store' } });
    }
    const allCompleted = body?.file === 'typeset-script.txt';
    if (!body || (!allCompleted && (!Array.isArray(body.episodeIds) || !body.episodeIds.length || body.episodeIds.some((id: unknown) => typeof id !== 'string'))))
      return fail(400, 'Select at least one chapter');
    if (!EXPORT_DOCUMENTS.some(file => file.id === body.file)) return fail(400, 'Unknown metadata file');
    for (const key of ['includeSceneNotes', 'includeEmptyPages', 'includeIds'] as const) {
      if (body[key] !== undefined && typeof body[key] !== 'boolean') return fail(400, 'Invalid script export option');
    }
    const selected = new Set<string>(allCompleted ? [] : body.episodeIds);
    const chapters = seriesChapters(series.id).filter(chapter => allCompleted || selected.has(chapter.id));
    if (!allCompleted && chapters.length !== selected.size) return fail(404, 'Chapter not found in this series');
    const { document, chapterCount } = sqlite.transaction(() => {
      const snapshots = chapters.map(chapter => captureExportMetadata(series, chapter))
        .filter(snapshot => !allCompleted || isCompletedScriptChapter(snapshot));
      if (allCompleted && !snapshots.length) throw Object.assign(new Error('No completed chapters. Mark every page complete in Translate, Review, Clean, and Typeset first.'), { status: 422 });
      return {
        chapterCount: snapshots.length,
        document: exportDocument(snapshots, body.file as Exclude<ExportDocumentId, (typeof GLOSSARY_DOCUMENTS)[number]['id']>, {
          includeSceneNotes: body.includeSceneNotes !== false,
          includeEmptyPages: body.includeEmptyPages !== false,
          includeIds: body.includeIds !== false,
        }),
      };
    })();
    return json({ document, chapterCount }, { headers: { 'cache-control': 'no-store' } });
  } catch (e) {
    return fail(statusOf(e), messageOf(e));
  }
};
