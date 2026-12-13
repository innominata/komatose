import { exportBlockers } from '../workflow';
import { sqlite } from './db';
import { getEpisode, getSeries, listImages, listLines } from './queries';
import { readiness } from './workflowService';
import { compactCompletedChapter, pruneDirectorRuns } from './workflowRetention';
import { scheduleAssetCollection } from './assetGc';
import { pageEditLocks } from './pageEditLock';
import { seriesMaintenanceMessage } from './seriesMaintenance';
import { broadcast } from './realtime';

export async function maintainChapterRetention(episodeId: string) {
  const episode = await getEpisode(episodeId);
  if (!episode || pageEditLocks.has(episodeId) || seriesMaintenanceMessage(episode.seriesId)) return;
  // Never compact across an asynchronous edit or a Director recovery.
  if (sqlite.prepare("SELECT 1 FROM workflow_jobs WHERE episode_id=? AND state IN ('running','queued','cancelling') LIMIT 1").get(episodeId) ||
    sqlite.prepare("SELECT 1 FROM director_runs WHERE episode_id=? AND state IN ('running','recovering','pausing','stopping') LIMIT 1").get(episodeId)) return;
  const series = await getSeries(episode.seriesId);
  if (!series) return;
  const [images, lines] = await Promise.all([listImages(episodeId), listLines(episodeId)]);
  if (pageEditLocks.has(episodeId) || seriesMaintenanceMessage(episode.seriesId)) return;
  // The exact same blockers gate finished exports. Warnings do not block completion.
  if (images.length && !exportBlockers(readiness(series, episode, images, lines)).length) {
    if (compactCompletedChapter(sqlite, episodeId))
      broadcast(episodeId, { type: 'workflow:changed', id: `chapter:${episodeId}`, revision: 0 });
  } else pruneDirectorRuns(sqlite, episodeId);
  scheduleAssetCollection();
}

export async function maintainWorkflowRetention() {
  for (const row of sqlite.prepare('SELECT id FROM episodes').all() as { id: string }[]) {
    await maintainChapterRetention(row.id);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  scheduleAssetCollection();
}

const runtime = globalThis as typeof globalThis & { __workflowRetentionStarted?: boolean };
export function startWorkflowRetention() {
  if (runtime.__workflowRetentionStarted) return;
  runtime.__workflowRetentionStarted = true;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await maintainWorkflowRetention(); }
    catch (error) { console.error('Workflow retention:', error); }
    finally { running = false; }
  };
  void run();
  setInterval(run, 15 * 60_000).unref();
}
