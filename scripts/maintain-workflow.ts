import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { sqlite } from '../src/lib/server/db';
import { DATA_DIR } from '../src/lib/server/paths';
import { REVIEW_JOB_KINDS } from '../src/lib/jobRetention';
import { maintainWorkflowRetention } from '../src/lib/server/retentionMaintenance';
import { collectUnusedAssets, cancelScheduledAssetCollection } from '../src/lib/server/assetGc';
import { createHash } from 'node:crypto';

function summary() {
  const directory = join(DATA_DIR, 'workflow', 'assets');
  const files = readdirSync(directory).filter(name => /^[a-f0-9]{64}$/.test(name));
  return {
    assets: files.length,
    assetBytes: files.reduce((sum, name) => sum + statSync(join(directory, name)).size, 0),
    directorRuns: (sqlite.prepare('SELECT count(*) AS n FROM director_runs').get() as { n: number }).n,
    revisions: (sqlite.prepare('SELECT count(*) AS n FROM workflow_revisions').get() as { n: number }).n,
    reviews: (sqlite.prepare(`SELECT count(*) AS n FROM workflow_jobs WHERE kind IN (${REVIEW_JOB_KINDS.map(() => '?')})`).get(...REVIEW_JOB_KINDS) as { n: number }).n,
  };
}

function reviewDigest() {
  const hash = createHash('sha256');
  for (const row of sqlite.prepare(`SELECT * FROM workflow_jobs WHERE kind IN (${REVIEW_JOB_KINDS.map(() => '?')}) ORDER BY id`).iterate(...REVIEW_JOB_KINDS))
    hash.update(JSON.stringify(row));
  return hash.digest('hex');
}

const before = summary();
const reviews = reviewDigest();
console.info('Before retention:', before);
await maintainWorkflowRetention();
cancelScheduledAssetCollection();
if (reviewDigest() !== reviews) throw new Error('Proofreader review records changed during retention; collection stopped.');
const collection = await collectUnusedAssets();
console.info('After retention:', summary());
console.info('Asset collection:', collection);
console.info('Proofreader review records verified unchanged.');
if (collection.deferred) console.info('Database changed during collection; files were preserved. Run again when idle.');
