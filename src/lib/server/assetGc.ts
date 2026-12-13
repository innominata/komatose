import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DATA_DIR, DB_PATH, IMAGES_DIR } from './paths';

export type AssetGcResult = { removed: number; bytes: number; deferred: boolean };

// A separate SQLite connection keeps large historical documents off the HTTP
// thread. The read snapshot must still be current when the sweep takes its write
// lock; otherwise no files are removed and the next maintenance pass retries.
const workerSource = String.raw`
const { parentPort, workerData: o } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const Database = require(o.sqliteModule);
const db = new Database(o.databasePath, { fileMustExist: true, timeout: 0 });
const quote = s => '"' + s.replaceAll('"', '""') + '"';
const cutoff = Date.now() - o.minAgeMs;
const candidates = new Map();
const undoFiles = new Map();
const restoring = () => fs.existsSync(o.backupsDir) && fs.readdirSync(o.backupsDir).some(name => name.startsWith('.restore-'));
const mark = text => {
  for (const hash of String(text).match(/[a-f0-9]{64}/g) || []) candidates.delete(hash);
};
function scanUndo(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) scanUndo(file);
    else if (e.isFile() && e.name === 'undo.json') {
      const st = fs.statSync(file);
      undoFiles.set(file, [st.mtimeMs, st.size, st.ino].join(':'));
      mark(fs.readFileSync(file, 'utf8'));
    }
  }
}
try {
  // Recover a file moved aside if the previous collector was interrupted.
  db.exec('BEGIN IMMEDIATE');
  if (fs.existsSync(o.assetDir)) for (const e of fs.readdirSync(o.assetDir)) {
    if (!/^\.gc-[a-f0-9]{64}$/.test(e)) continue;
    const trash = path.join(o.assetDir, e), file = path.join(o.assetDir, e.slice(4));
    try { fs.linkSync(trash, file); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    fs.unlinkSync(trash);
  }
  db.exec('COMMIT');
  if (fs.existsSync(o.assetDir)) for (const e of fs.readdirSync(o.assetDir, { withFileTypes: true })) {
    if (!e.isFile() || !/^[a-f0-9]{64}$/.test(e.name)) continue;
    const st = fs.statSync(path.join(o.assetDir, e.name));
    if (st.mtimeMs < cutoff) candidates.set(e.name, st);
  }
  const version = db.pragma('data_version', { simple: true });
  db.exec('BEGIN');
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  for (const { name } of tables) {
    const cols = db.prepare('PRAGMA table_info(' + quote(name) + ')').all().filter(c => /TEXT/i.test(c.type));
    if (!cols.length) continue;
    for (const row of db.prepare('SELECT ' + cols.map(c => quote(c.name)).join(',') + ' FROM ' + quote(name)).iterate())
      for (const value of Object.values(row)) if (typeof value === 'string') mark(value);
  }
  scanUndo(o.imagesDir);
  db.exec('COMMIT');
  db.exec('BEGIN IMMEDIATE');
  let changed = restoring() || db.pragma('data_version', { simple: true }) !== version;
  for (const [file, signature] of undoFiles) {
    if (!fs.existsSync(file)) { changed = true; break; }
    const st = fs.statSync(file);
    if ([st.mtimeMs, st.size, st.ino].join(':') !== signature) { changed = true; break; }
  }
  let removed = 0, bytes = 0;
  if (!changed) for (const [hash] of candidates) {
    const file = path.join(o.assetDir, hash);
    // Rename before the final age check so a concurrent storeAsset reuse either
    // refreshes this inode or creates a fresh copy at the original path.
    const trash = path.join(o.assetDir, '.gc-' + hash);
    try { fs.renameSync(file, trash); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    const st = fs.statSync(trash);
    const restoreStarted = restoring();
    if (st.mtimeMs >= cutoff || restoreStarted) {
      try { fs.linkSync(trash, file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    } else { removed++; bytes += st.size; }
    fs.unlinkSync(trash);
    if (restoreStarted) { changed = true; break; }
  }
  db.exec('COMMIT');
  parentPort.postMessage({ removed, bytes, deferred: changed });
} catch (error) {
  if (db.inTransaction) db.exec('ROLLBACK');
  if (error.code === 'SQLITE_BUSY') parentPort.postMessage({ removed: 0, bytes: 0, deferred: true });
  else throw error;
} finally { db.close(); }
`;

export function collectUnusedAssets(options: {
  databasePath?: string; assetDir?: string; imagesDir?: string; backupsDir?: string; minAgeMs?: number;
} = {}): Promise<AssetGcResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerSource, { eval: true, workerData: {
      databasePath: options.databasePath ?? DB_PATH,
      assetDir: options.assetDir ?? join(DATA_DIR, 'workflow', 'assets'),
      imagesDir: options.imagesDir ?? IMAGES_DIR,
      backupsDir: options.backupsDir ?? join(DATA_DIR, 'series-backups'),
      minAgeMs: options.minAgeMs ?? 60 * 60_000,
      sqliteModule: createRequire(import.meta.url).resolve('better-sqlite3'),
    } });
    let answered = false;
    worker.once('message', result => { answered = true; resolve(result); });
    worker.once('error', reject);
    worker.once('exit', code => { if (!answered) reject(new Error(`Asset collection exited with code ${code}`)); });
  });
}

const state = globalThis as typeof globalThis & { __assetGcTimer?: ReturnType<typeof setTimeout>; __assetGcRunning?: boolean };
export function cancelScheduledAssetCollection() {
  if (state.__assetGcTimer) clearTimeout(state.__assetGcTimer);
  state.__assetGcTimer = undefined;
}
export function scheduleAssetCollection() {
  if (state.__assetGcTimer || state.__assetGcRunning) return;
  state.__assetGcTimer = setTimeout(async () => {
    state.__assetGcTimer = undefined;
    state.__assetGcRunning = true;
    let retry = false;
    try {
      const result = await collectUnusedAssets();
      retry = result.deferred;
      if (result.removed) console.info('Workflow asset retention:', result);
    } catch (error) { console.error('Workflow asset retention:', error); }
    finally { state.__assetGcRunning = false; }
    if (retry) scheduleAssetCollection();
  }, 60_000);
  state.__assetGcTimer.unref();
}
