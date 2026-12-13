import { createHash } from 'node:crypto';
import type { PageProofreadSnapshot } from '../pageProofread';
import { assetPath, getDoc, readAsset, storeAsset } from './workflowStore';
import { sqlite } from './db';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import type { CensorRect } from '../censor';
import { applyCensors, transformCensors } from './censor';
import { localOperation } from './localWorker';

type CropRegion = { id: string; x: number | null; y: number | null; w: number | null; h: number | null; sourceState?: string; updatedAt?: number };

type CachedCrop = { lineId: string; key: string; hash: string };
type CropCache = { episodeId: string; imageId: string; previous?: PageProofreadSnapshot[] };

/** Crop the raw lettering before using the same FBCNN + Real-ESRGAN pipeline as Prepare. */
export async function localizeRegionCrops(
  raw: Buffer, regions: readonly CropRegion[], signal: AbortSignal,
  censors: readonly CensorRect[] = [], onprogress?: (done: number, total: number) => void,
  operation: typeof localOperation = localOperation,
  cache?: CropCache,
) {
  signal.throwIfAborted();
  const censored = await applyCensors(raw, censors);
  const { width = 0, height = 0 } = await sharp(censored).metadata();
  const targets = regions.filter(r => r.sourceState !== 'ignored').flatMap(region => {
    const { x, y, w, h } = region;
    if (x == null || y == null || w == null || h == null || ![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return [];
    const left = Math.max(0, Math.floor(x * width + 1e-7) - 20);
    const top = Math.max(0, Math.floor(y * height + 1e-7) - 20);
    const right = Math.min(width, Math.ceil((x + w) * width - 1e-7) + 20);
    const bottom = Math.min(height, Math.ceil((y + h) * height - 1e-7) + 20);
    return right > left && bottom > top ? [{ region, left, top, width: right - left, height: bottom - top }] : [];
  });
  if (!targets.length) return [];
  let dir: string | undefined;
  const crops: { lineId: string; image: Buffer; key: string; hash?: string }[] = [];
  const cacheId = `localize-crops:${cache?.imageId}`;
  const cached = cache ? getDoc<{ entries: CachedCrop[] }>(cacheId, { entries: [] }).data.entries : [];
  const saved: CachedCrop[] = [];
  const rawHash = createHash('sha256').update(raw).digest('hex');
  try {
    for (const [i, target] of targets.entries()) {
      signal.throwIfAborted();
      onprogress?.(i, targets.length);
      const rects = transformCensors(censors, { width, height }, {
        sx: 1, sy: 1, dx: -target.left, dy: -target.top, width: target.width, height: target.height,
      });
      const inputBytes = await sharp(censored).extract({ left: target.left, top: target.top, width: target.width, height: target.height }).png().toBuffer();
      // Version covers the padding, scale and enhancement pipeline. Text edits do not invalidate pixels.
      const key = createHash('sha256').update('localize-crop-v1:20px:2x:fbcnn-realesrgan')
        .update(inputBytes).update(JSON.stringify(rects)).digest('hex');
      const candidates = [
        ...cached.filter(entry => entry.key === key),
        ...(cache?.previous ?? []).flatMap(snapshot => (snapshot.regionCrops ?? []).filter(entry =>
          entry.key === key || (!entry.key && entry.lineId === target.region.id && snapshot.raw === rawHash &&
            // Legacy snapshots lack crop bounds. Only trust regions untouched since capture.
            target.region.updatedAt != null && target.region.updatedAt < snapshot.capturedAt))),
      ];
      let image: Buffer | undefined;
      for (const entry of candidates) {
        try {
          const bytes = await readAsset(entry.hash);
          if (createHash('sha256').update(bytes).digest('hex') !== entry.hash) {
            // A damaged file at a content-addressed path must be replaced, not reused by storeAsset.
            await rm(assetPath(entry.hash), { force: true });
            continue;
          }
          const meta = await sharp(bytes).metadata();
          if (meta.width !== target.width * 2 || meta.height !== target.height * 2) continue;
          // Check the complete image, not only its header, before bypassing enhancement.
          await sharp(bytes).raw().toBuffer();
          image = await applyCensors(bytes, rects);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          // Missing or corrupt cached crops are regenerated individually.
        }
      }
      if (!image) {
        dir ??= await mkdtemp(join(tmpdir(), 'komatose-localize-crops-'));
        const input = join(dir, `in-${i}.png`), out = join(dir, `out-${i}.png`);
        await writeFile(input, inputBytes);
        await operation({ cmd: 'upscale', path: input, out, scale: 2 }, signal);
        signal.throwIfAborted();
        image = await applyCensors(await readFile(out), rects);
        const meta = await sharp(image).metadata();
        if (meta.width !== target.width * 2 || meta.height !== target.height * 2)
          throw new Error('The region upscaler did not return a 2× crop.');
      }
      signal.throwIfAborted();
      const hash = cache ? await storeAsset(image) : undefined;
      crops.push({ lineId: target.region.id, image, key, hash });
      if (cache && hash) {
        saved.push({ lineId: target.region.id, key, hash });
        const doc = getDoc<{ entries: CachedCrop[] }>(cacheId, { entries: [] });
        // Save each crop immediately, so cancellation or a failed model call can reuse it.
        const remaining = doc.data.entries.filter(entry => targets.some(t => t.region.id === entry.lineId) && !saved.some(crop => crop.lineId === entry.lineId));
        const data = JSON.stringify({ entries: [...saved, ...remaining] });
        // Derived cache entries are asset references, not user edits or undo history.
        if (data !== JSON.stringify(doc.data)) sqlite.prepare(`
          INSERT INTO workflow_docs(id,episode_id,revision,data,undo,redo,updated_at) VALUES(?,?,1,?,'[]','[]',?)
          ON CONFLICT(id) DO UPDATE SET data=excluded.data, revision=workflow_docs.revision+1,
            updated_at=excluded.updated_at, undo='[]', redo='[]'
        `).run(cacheId, cache.episodeId, data, Date.now());
      }
    }
    onprogress?.(targets.length, targets.length);
    return crops;
  } finally { if (dir) await rm(dir, { recursive: true, force: true }); }
}
