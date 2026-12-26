import type Database from 'better-sqlite3';
import { existsSync, readdirSync, statSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { episodeDir } from './storage';
import { REVIEW_JOB_KINDS } from '../jobRetention';

const LIVE = ['running', 'queued', 'cancelling', 'recovering', 'pausing', 'stopping'];

/** Current styles and text live outside these run records and survive their cascades. */
export function pruneDirectorRuns(db: Database.Database, episodeId: string, keep = 2) {
  return db.transaction(() => {
    const runs = db.prepare('SELECT id,state FROM director_runs WHERE episode_id=? ORDER BY created_at DESC,rowid DESC')
      .all(episodeId) as { id: string; state: string }[];
    const dropped = runs.slice(keep).filter(run => !LIVE.includes(run.state));
    for (const run of dropped) {
      // Older versions did not tag child jobs, but stage records identify their children.
      db.prepare(`DELETE FROM workflow_jobs WHERE episode_id=? AND kind NOT IN (${REVIEW_JOB_KINDS.map(() => '?')})
        AND state NOT IN (${LIVE.map(() => '?')}) AND (id=? OR json_extract(payload,'$.directorRunId')=?
        OR id IN (SELECT child_id FROM director_stages WHERE run_id=?)
        OR id IN (SELECT json_extract(detail,'$.jobId') FROM director_events WHERE run_id=?))`)
        .run(episodeId, ...REVIEW_JOB_KINDS, ...LIVE, run.id, run.id, run.id, run.id);
      db.prepare('DELETE FROM director_pages WHERE episode_id=? AND run_id=?').run(episodeId, run.id);
      db.prepare('DELETE FROM director_runs WHERE id=?').run(run.id);
    }
    return dropped.length;
  })();
}

/** Called only after the ordinary export readiness checks pass and chapter jobs are idle. */
export function compactCompletedChapter(db: Database.Database, episodeId: string) {
  if (db.prepare(`SELECT 1 FROM workflow_jobs WHERE episode_id=? AND state IN (${LIVE.map(() => '?')}) LIMIT 1`)
    .get(episodeId, ...LIVE) || db.prepare(`SELECT 1 FROM director_runs WHERE episode_id=? AND state IN (${LIVE.map(() => '?')}) LIMIT 1`)
    .get(episodeId, ...LIVE)) return false;
  const chapter = db.prepare('SELECT e.slug,s.slug AS seriesSlug,e.series_id FROM episodes e JOIN series s ON s.id=e.series_id WHERE e.id=?')
    .get(episodeId) as { slug: string; seriesSlug: string; series_id: string } | undefined;
  if (!chapter) return false;
  db.transaction(() => {
    pruneDirectorRuns(db, episodeId, 0);
    db.prepare('DELETE FROM director_pages WHERE episode_id=?').run(episodeId);
    db.prepare('DELETE FROM director_dismissals WHERE episode_id=?').run(episodeId);
    // Keep director_examples: completed chapters remain series-memory references, so
    // deleting their learned examples here makes Director re-learn them on every run.
    // Still prune orphaned memory assets whose examples were deleted elsewhere.
    const memory = db.prepare('SELECT data FROM director_examples WHERE series_id=? UNION ALL SELECT data FROM director_series WHERE series_id=?')
      .all(chapter.series_id, chapter.series_id) as { data: string }[];
    const memoryHashes = new Set(memory.flatMap(row => row.data.match(/[a-f0-9]{64}/g) ?? []));
    for (const row of db.prepare('SELECT hash FROM director_memory_assets WHERE series_id=?').all(chapter.series_id) as { hash: string }[])
      if (!memoryHashes.has(row.hash)) db.prepare('DELETE FROM director_memory_assets WHERE series_id=? AND hash=?').run(chapter.series_id, row.hash);
    db.prepare('DELETE FROM workflow_revisions WHERE episode_id=?').run(episodeId);
    db.prepare('DELETE FROM deleted_regions WHERE episode_id=?').run(episodeId);
    db.prepare('DELETE FROM detection_runs WHERE episode_id=?').run(episodeId);
    db.prepare('DELETE FROM suggestions WHERE episode_id=?').run(episodeId);
    db.prepare(`DELETE FROM workflow_jobs WHERE episode_id=? AND kind NOT IN (${[...REVIEW_JOB_KINDS, 'export'].map(() => '?')})`)
      .run(episodeId, ...REVIEW_JOB_KINDS, 'export');
    db.prepare(`DELETE FROM workflow_docs WHERE episode_id=? AND (id LIKE 'frame:%'
      OR (id LIKE 'page:%' AND substr(id,6) NOT IN (SELECT id FROM images WHERE episode_id=?))
      OR (id LIKE 'region:%' AND substr(id,8) NOT IN (SELECT id FROM lines WHERE episode_id=?)))`)
      .run(episodeId, episodeId, episodeId);
    const docs = db.prepare('SELECT id,data,(octet_length(undo)>2 OR octet_length(redo)>2) AS history FROM workflow_docs WHERE episode_id=?').all(episodeId) as
      { id: string; data: string; history: number }[];
    for (const doc of docs) {
      const data = JSON.parse(doc.data);
      if (doc.id.startsWith('page:')) {
        for (const key of ['previousArtwork', 'cleanFinishes', 'reframeHistory', 'directorCleaning', 'directorRemovedArtwork', 'directorUnresolved']) delete data[key];
      }
      const json = JSON.stringify(data);
      if (json !== doc.data || doc.history)
        db.prepare("UPDATE workflow_docs SET data=?,undo='[]',redo='[]',revision=revision+1 WHERE id=?")
          .run(json, doc.id);
    }
  })();
  clearChapterFileHistory(chapter.seriesSlug, chapter.slug);
  return true;
}

export function clearChapterFileHistory(seriesSlug: string, chapterSlug: string) {
  const dir = episodeDir(seriesSlug, chapterSlug);
  if (!existsSync(dir)) return;
  const undo = join(dir, 'undo.json');
  if (existsSync(undo) && statSync(undo).size !== 2) writeFileSync(undo, '[]');
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && /\.bak(?:\.\d+)?$/.test(entry.name)) rmSync(join(dir, entry.name));
    // Reslicing can move the only immutable uploads into its undo folder. Keep
    // those source files as a raw archive, even though the operation is forgotten.
    if (entry.isDirectory() && entry.name.startsWith('reslice-undo-')) {
      const archive = join(dir, entry.name);
      for (const name of readdirSync(archive))
        if (/\.bak(?:\.\d+)?$/.test(name) || name === 'undo.json') rmSync(join(archive, name), { force: true });
      renameSync(archive, join(dir, entry.name.replace('reslice-undo-', 'raw-originals-')));
    }
  }
}
