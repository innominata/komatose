import { DEFAULT_CHAT_MODEL_ID } from '../modelDefaults';
import { captureGeometry, applyPageGeometry, restoreGeometry, transformRaster, type PixelTransform, type GeometrySnapshot, type GeometryOptions, type EdgeColors, type RasterBackground } from "./pageGeometry";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import type {
  Episode,
  ImageRow,
  PublicUser,
  Series,
  TranslateEngine,
} from "../types";
import { creditRole, isCreditsPage, storyPages } from "../credits";
import { logActivity } from "./activity";
import { undoPsdImport } from "./psdImport";
import { describePageWithCli, compactSceneNotesWithCli } from "./cliTranslate";
import { runCompactSceneNotes, type CompactNotesHandlers } from "./compactNotes";
import { isSingleColorPage, runDescribePage, type DescribePageHandlers } from "./pageDescribe";
import { db, sqlite } from "./db";
import { images, lines } from "./db/schema";
import { nid, now } from "./ids";
import {
  compactSceneNotes,
  DESCRIBE_SYSTEM,
  DESCRIBE_USER,
  describePage,
  llmReachable,
} from "./llm";
import { imageMessage, localChat, withLocalReview } from "./localReview";
import { qwen3VlReviewId } from "../qwenModels";
import { regionAiSettings } from "../regionAi";
import { seriesCreditsOf } from "./seriesCredits";
import { preferences } from "./workflowService";
import { getDoc, putDoc, readAsset, storeAsset } from "./workflowStore";
import type { PageData } from "../workflow";
import { localOperation } from "./localWorker";
import { pageEditLocks } from "./pageEditLock";
import type { Preferences } from "../workflow";
import { popUndo, pushUndo, readUndoLog, pageUndoToken, type PageUndoOp } from "./pageUndo";
import { listImages, listLines, toImage } from "./queries";
import { broadcast } from "./realtime";
import { findWhiteGutter, SOLID_STDEV, splitXFromAt } from "./spreadGutter";
import {
  imagePath,
  episodeDir,
  nextImageBackupPath,
  origImagePath,
  readWorkingOrOrig,
  removeImageFile,
  saveImageFile,
} from "./storage";
import { undoInpaint } from "./inpaint";
import {
  appendJobLog,
  createJob,
  jobContext,
  pageResult,
  runWithJob,
  sanitizeLlmMessages,
  updateJob,
} from "./jobs";

export class PageEditError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status = 400, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type Ctx = { series: Series; episode: Episode; user: PublicUser };

function fillFromSample(sample: { r: number; g: number; b: number }): {
  r: number;
  g: number;
  b: number;
} {
  const luma = 0.2126 * sample.r + 0.7152 * sample.g + 0.0722 * sample.b;
  if (luma < 40) return { r: 0, g: 0, b: 0 };
  if (luma > 220) return { r: 255, g: 255, b: 255 };
  return {
    r: Math.round(sample.r),
    g: Math.round(sample.g),
    b: Math.round(sample.b),
  };
}

async function backupWorking(ctx: Ctx, img: ImageRow) {
  const src = imagePath(ctx.series.slug, ctx.episode.slug, img.filename);
  if (!existsSync(src)) return;
  const bak = await nextImageBackupPath(
    ctx.series.slug,
    ctx.episode.slug,
    img.filename,
  );
  await copyFile(src, bak);
}

async function commitPixels(
  ctx: Ctx,
  img: ImageRow,
  bytes: Buffer,
  undo = true,
  transform?: PixelTransform,
  background: RasterBackground = "#ffffff",
  description = 'Edit page artwork',
  geometryOptions?: GeometryOptions,
): Promise<ImageRow> {
  const geometry = transform ? await captureGeometry(ctx.episode.id, img.id) : undefined;
  if (undo) {
    await backupWorking(ctx, img);
    await pushUndo(ctx.series.slug, ctx.episode.slug, {
      type: "pixels",
      imageId: img.id,
      description,
      ...(geometry ? { geometry: { [img.id]: geometry } } : {}),
    });
  }
  const path = imagePath(ctx.series.slug, ctx.episode.slug, img.filename);
  await writeFile(path, bytes);
  const meta = await sharp(bytes).metadata();
  const t = now();
  await db
    .update(images)
    .set({
      width: meta.width || img.width,
      height: meta.height || img.height,
      updatedAt: t,
    })
    .where(eq(images.id, img.id));
  const row = await db.select().from(images).where(eq(images.id, img.id)).get();
  if (!row) throw new PageEditError("Image not found", 404);
  const image = toImage(row);
  if (transform && geometry) await applyPageGeometry(ctx.episode.id, img, image, geometry, transform, background, geometryOptions);
  broadcast(ctx.episode.id, { type: "image:upsert", image });
  return image;
}

function requireImage(list: ImageRow[], id: string): ImageRow {
  const img = list.find((i) => i.id === id);
  if (!img) throw new PageEditError("Image not found", 404);
  return img;
}

export type ContentBox = { x: number; y: number; w: number; h: number };

export async function contentBBox(bytes: Buffer): Promise<ContentBox> {
  const meta = await sharp(bytes).metadata();
  const width = meta.width || 1;
  const height = meta.height || 1;
  const { data, info } = await sharp(bytes)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const ch = info.channels;
  const rowVar = (y: number) => {
    let sum = 0;
    let sum2 = 0;
    const n = width;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * ch;
      const luma =
        0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      sum += luma;
      sum2 += luma * luma;
    }
    const mean = sum / n;
    const v = sum2 / n - mean * mean;
    return { mean, stdev: Math.sqrt(Math.max(0, v)) };
  };
  const colVar = (x: number) => {
    let sum = 0;
    let sum2 = 0;
    const n = height;
    for (let y = 0; y < height; y++) {
      const i = (y * width + x) * ch;
      const luma =
        0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      sum += luma;
      sum2 += luma * luma;
    }
    const mean = sum / n;
    const v = sum2 / n - mean * mean;
    return { mean, stdev: Math.sqrt(Math.max(0, v)) };
  };
  const isMargin = (stat: { stdev: number }) => stat.stdev < SOLID_STDEV;

  let top = 0;
  let bottom = height;
  let left = 0;
  let right = width;
  const step = Math.max(1, Math.round(Math.min(width, height) / 400));
  while (top < height - 8 && isMargin(rowVar(top))) top += step;
  while (bottom > top + 8 && isMargin(rowVar(bottom - 1))) bottom -= step;
  while (left < width - 8 && isMargin(colVar(left))) left += step;
  while (right > left + 8 && isMargin(colVar(right - 1))) right -= step;
  top = Math.max(0, top - step);
  left = Math.max(0, left - step);
  bottom = Math.min(height, bottom + step);
  right = Math.min(width, right + step);
  const w = Math.max(1, right - left);
  const h = Math.max(1, bottom - top);
  if (
    w < Math.max(8, Math.round(width * 0.15)) ||
    h < Math.max(8, Math.round(height * 0.15))
  ) {
    return { x: 0, y: 0, w: width, h: height };
  }
  return { x: left, y: top, w, h };
}

async function sampleBg(
  bytes: Buffer,
): Promise<{ r: number; g: number; b: number }> {
  const { data } = await sharp(bytes)
    .resize(32, 32, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({
      resolveWithObject: true,
    });
  const corners = [0, 31, 32 * 31, 32 * 32 - 1];
  let r = 0;
  let g = 0;
  let b = 0;
  for (const i of corners) {
    r += data[i * 3];
    g += data[i * 3 + 1];
    b += data[i * 3 + 2];
  }
  return fillFromSample({ r: r / 4, g: g / 4, b: b / 4 });
}

async function samplePadding(bytes: Buffer): Promise<EdgeColors> {
  const { data, info } = await sharp(bytes)
    .flatten({ background: "#ffffff" })
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const solidEdge = (start: number, stride: number, count: number) => {
    const min = [255, 255, 255], max = [0, 0, 0], sum = [0, 0, 0];
    for (let n = 0; n < count; n++) {
      for (let c = 0; c < 3; c++) {
        const value = data[(start + n * stride) * info.channels + c];
        min[c] = Math.min(min[c], value);
        max[c] = Math.max(max[c], value);
        // Allow small compression differences, but never average artwork into a fill.
        if (max[c] - min[c] > 4) return "#ffffff";
        sum[c] += value;
      }
    }
    return { r: Math.round(sum[0] / count), g: Math.round(sum[1] / count), b: Math.round(sum[2] / count) };
  };
  return {
    left: solidEdge(0, info.width, info.height),
    right: solidEdge(info.width - 1, info.width, info.height),
    top: solidEdge(0, 1, info.width),
    bottom: solidEdge((info.height - 1) * info.width, 1, info.width),
  };
}

export async function cropPage(
  ctx: Ctx,
  imageId: string,
  box: ContentBox,
  opts: { undo?: boolean } = {},
): Promise<ImageRow> {
  const imgs = await listImages(ctx.episode.id);
  const img = requireImage(imgs, imageId);
  const raw = await readFile(
    imagePath(ctx.series.slug, ctx.episode.slug, img.filename),
  );
  const left = Math.max(0, Math.round(box.x));
  const top = Math.max(0, Math.round(box.y));
  const width = Math.max(1, Math.round(box.w));
  const height = Math.max(1, Math.round(box.h));
  const bytes = await sharp(raw)
    .extract({ left, top, width, height })
    .png()
    .toBuffer();
  const image = await commitPixels(ctx, img, bytes, opts.undo !== false, { sx: 1, sy: 1, dx: -left, dy: -top, width, height }, '#ffffff', 'Crop page');
  void logActivity({
    seriesId: ctx.series.id,
    episodeId: ctx.episode.id,
    userId: ctx.user.id,
    action: "cropped_page",
    payload: { imageId },
  });
  return image;
}

export async function resizePage(
  ctx: Ctx,
  imageId: string,
  width: number,
  height: number,
): Promise<ImageRow> {
  const imgs = await listImages(ctx.episode.id);
  const img = requireImage(imgs, imageId);
  const w = Math.round(width);
  const h = Math.round(height);
  if (w < 32 || h < 32 || w > 20000 || h > 20000)
    throw new PageEditError("Invalid size");
  const raw = await readFile(
    imagePath(ctx.series.slug, ctx.episode.slug, img.filename),
  );
  const bytes = await sharp(raw).resize(w, h, { fit: "fill" }).png().toBuffer();
  const image = await commitPixels(ctx, img, bytes, true, { sx: w / img.width, sy: h / img.height, dx: 0, dy: 0, width: w, height: h }, '#ffffff', `Resize page to ${w} × ${h} pixels`);
  void logActivity({
    seriesId: ctx.series.id,
    episodeId: ctx.episode.id,
    userId: ctx.user.id,
    action: "resized_page",
    payload: { imageId, width: w, height: h },
  });
  return image;
}

export async function nudgePage(
  ctx: Ctx,
  imageId: string,
  dx: number,
  dy: number,
  fill?: "auto" | "white" | "black",
): Promise<ImageRow> {
  const imgs = await listImages(ctx.episode.id);
  const img = requireImage(imgs, imageId);
  const raw = await readFile(
    imagePath(ctx.series.slug, ctx.episode.slug, img.filename),
  );
  const meta = await sharp(raw).metadata();
  const width = meta.width || img.width;
  const height = meta.height || img.height;
  const bg =
    fill === "white"
      ? { r: 255, g: 255, b: 255 }
      : fill === "black"
        ? { r: 0, g: 0, b: 0 }
        : await sampleBg(raw);
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) throw new PageEditError("Invalid nudge");
  const transform = { sx: 1, sy: 1, dx: Math.round(dx), dy: Math.round(dy), width, height };
  const bytes = await transformRaster(raw, transform, bg);
  const image = await commitPixels(ctx, img, bytes, true, transform, bg, `Nudge page by ${Math.round(dx)}, ${Math.round(dy)} pixels`);
  void logActivity({
    seriesId: ctx.series.id,
    episodeId: ctx.episode.id,
    userId: ctx.user.id,
    action: "nudged_page",
    payload: { imageId, dx, dy },
  });
  return image;
}

export async function scalePageToWidth(
  ctx: Ctx,
  img: ImageRow,
  targetW: number,
  opts: { undo?: boolean } = {},
): Promise<ImageRow> {
  const raw = await readFile(
    imagePath(ctx.series.slug, ctx.episode.slug, img.filename),
  );
  const meta = await sharp(raw).metadata();
  const width = meta.width || img.width;
  const height = meta.height || img.height;
  if (width === targetW) return img;
  const bytes = await sharp(raw).resize({ width: targetW }).png().toBuffer();
  const out = await sharp(bytes).metadata();
  const newH = out.height || Math.max(1, Math.round(height * (targetW / width)));
  const transform: PixelTransform = {
    sx: targetW / width,
    sy: newH / height,
    dx: 0,
    dy: 0,
    width: targetW,
    height: newH,
  };
  return commitPixels(ctx, img, bytes, opts.undo !== false, transform, "#ffffff", 'Scale page width');
}

/**
 * Prepare › Normalize widths: scale every page that is not `width` wide to that width, keeping
 * its aspect ratio, for chapters where some pages arrived upscaled (or shrunk). Regions, masks,
 * cleaning and lettering move with the pixels, as in a resize. Lettering DPI is left alone, so a
 * point size covers the same pixels on every page once they match. One Undo page edit.
 * `imageIds` limits it to the pages the preview showed.
 */
export async function normalizePageWidths(ctx: Ctx, width: unknown, imageIds?: string[]): Promise<{ images: ImageRow[]; changed: string[] }> {
  const target = Number(width);
  const imgs = await listImages(ctx.episode.id);
  if (!Number.isInteger(target) || target < 32 || target > 20000) throw new PageEditError("Choose a page width to keep");
  if (!imgs.some((img) => img.width === target)) throw new PageEditError(`No page in this chapter is ${target} px wide`, 409);
  const targets = imgs.filter((img) => img.width !== target && (!imageIds?.length || imageIds.includes(img.id)));
  if (!targets.length) throw new PageEditError(`Every page is already ${target} px wide`, 409);
  const next = new Map<string, ImageRow>();
  const geometry: Record<string, GeometrySnapshot> = {};
  const changed: string[] = [];
  try {
    for (const img of targets) {
      await backupWorking(ctx, img);
      geometry[img.id] = await captureGeometry(ctx.episode.id, img.id);
      changed.push(img.id);
      next.set(img.id, await scalePageToWidth(ctx, img, target, { undo: false }));
    }
  } finally {
    // Pages already scaled keep one undo entry, even when a later page failed.
    if (changed.length)
      await pushUndo(ctx.series.slug, ctx.episode.slug, {
        type: "pixels",
        imageId: changed[0],
        imageIds: changed,
        geometry,
        description: `Normalize page widths to ${target} px`,
      });
  }
  void logActivity({
    seriesId: ctx.series.id,
    episodeId: ctx.episode.id,
    userId: ctx.user.id,
    action: "normalized_page_widths",
    payload: { width: target, pages: changed.length },
  });
  return { images: imgs.map((img) => next.get(img.id) ?? img), changed };
}

export async function autoCropPages(
  ctx: Ctx,
  imageIds?: string[],
): Promise<ImageRow[]> {
  const imgs = await listImages(ctx.episode.id);
  const targets = storyPages(
    imageIds?.length ? imgs.filter((i) => imageIds.includes(i.id)) : imgs,
  );
  const out: ImageRow[] = [];
  const changed: string[] = [];
  const geometry: Record<string, GeometrySnapshot> = {};
  for (const img of targets) {
    const raw = await readFile(
      imagePath(ctx.series.slug, ctx.episode.slug, img.filename),
    );
    const box = await contentBBox(raw);
    if (
      box.x <= 1 &&
      box.y <= 1 &&
      box.w >= img.width - 2 &&
      box.h >= img.height - 2
    ) {
      out.push(img);
      continue;
    }
    await backupWorking(ctx, img);
    geometry[img.id] = await captureGeometry(ctx.episode.id, img.id);
    changed.push(img.id);
    out.push(await cropPage(ctx, img.id, box, { undo: false }));
  }
  if (changed.length) {
    await pushUndo(ctx.series.slug, ctx.episode.slug, {
      type: "pixels",
      imageId: changed[0],
      imageIds: changed,
      geometry,
      description: 'Auto-crop page margins',
    });
  }
  return out;
}

export async function autoAlignPages(ctx: Ctx): Promise<ImageRow[]> {
  const imgs = await listImages(ctx.episode.id);
  if (!imgs.length) return [];
  const loaded = [];
  for (const img of imgs) {
    const raw = await readFile(
      imagePath(ctx.series.slug, ctx.episode.slug, img.filename),
    );
    const box = await contentBBox(raw);
    loaded.push({ img, raw, box });
  }
  const story = loaded.filter((p) => !isCreditsPage(p.img));
  if (!story.length) return imgs;
  const targetW = Math.max(...story.map((p) => p.box.w));
  const targetH = Math.max(...story.map((p) => p.box.h));
  const next = new Map<string, ImageRow>();
  const geometry: Record<string, GeometrySnapshot> = {};
  const changed: string[] = [];
  for (const p of story) {
    const art = await sharp(p.raw)
      .extract({
        left: p.box.x,
        top: p.box.y,
        width: p.box.w,
        height: p.box.h,
      })
      .png()
      .toBuffer();
    const bg = await samplePadding(art);
    const left = Math.round((targetW - p.box.w) / 2);
    const top = Math.round((targetH - p.box.h) / 2);
    const transform: PixelTransform = {
      sx: 1, sy: 1, dx: left - p.box.x, dy: top - p.box.y,
      width: targetW, height: targetH, crop: p.box,
    };
    const bytes = await transformRaster(p.raw, transform, bg);
    await backupWorking(ctx, p.img);
    geometry[p.img.id] = await captureGeometry(ctx.episode.id, p.img.id);
    changed.push(p.img.id);
    next.set(p.img.id, await commitPixels(ctx, p.img, bytes, false, transform, bg));
  }
  for (const p of loaded.filter((row) => isCreditsPage(row.img))) {
    const width = (await sharp(p.raw).metadata()).width || p.img.width;
    if (width === targetW) {
      next.set(p.img.id, p.img);
      continue;
    }
    await backupWorking(ctx, p.img);
    geometry[p.img.id] = await captureGeometry(ctx.episode.id, p.img.id);
    changed.push(p.img.id);
    next.set(p.img.id, await scalePageToWidth(ctx, p.img, targetW, { undo: false }));
  }
  if (changed.length) {
    await pushUndo(ctx.series.slug, ctx.episode.slug, {
      type: "pixels",
      imageId: changed[0],
      imageIds: changed,
      geometry,
      description: 'Auto-align pages',
    });
  }
  void logActivity({
    seriesId: ctx.series.id,
    episodeId: ctx.episode.id,
    userId: ctx.user.id,
    action: "aligned_pages",
    payload: { width: targetW, height: targetH },
  });
  return imgs.map((img) => next.get(img.id) ?? img);
}

export const UPSCALE_SCALES = [1, 2, 4] as const;
export type UpscaleScale = (typeof UPSCALE_SCALES)[number];
// On globalThis, like reslice's: a second bundling pass can duplicate module state.
const upscaleAborts = ((globalThis as typeof globalThis & { __scanUpscale?: Map<string, AbortController> }).__scanUpscale ??= new Map());

/**
 * Prepare › Upscale pages: FBCNN JPEG cleanup, then the anime upscaler, kept at 4x or
 * reduced to 2x or the page's own size. Regions, lettering, masks and edit history
 * move with the pixels as in a resize; the page's current artwork (raw, prepared and
 * cleaned) is upscaled too, older history is resampled. Lettering DPI scales with the
 * page so point sizes keep their size on the page. One Undo page edit restores it all.
 */
export async function upscalePages(
  ctx: Ctx,
  scale: UpscaleScale,
  opts: { imageIds?: string[]; jobId?: string; abort?: AbortSignal } = {},
): Promise<ImageRow[]> {
  if (scale !== 1 && preferences(ctx.episode.id, ctx.series.id).dpi)
    throw new PageEditError("This chapter has a fixed DPI. Clear it in the chapter defaults before upscaling, or the lettering would shrink.", 409);
  const imgs = await listImages(ctx.episode.id);
  const targets = opts.imageIds?.length ? imgs.filter((i) => opts.imageIds!.includes(i.id)) : imgs;
  const dir = await mkdtemp(join(tmpdir(), "komatose-upscale-"));
  const geometry: Record<string, GeometrySnapshot> = {};
  const changed: string[] = [];
  const next = new Map<string, ImageRow>();
  const upscale = async (bytes: Buffer) => {
    const input = join(dir, "in.png"), out = join(dir, "out.png");
    await writeFile(input, await sharp(bytes).png().toBuffer());
    await localOperation({ cmd: "upscale", path: input, out, scale }, opts.abort);
    return readFile(out);
  };
  const samePixels = async (a: Buffer, b: Buffer) => {
    const [x, y] = await Promise.all([a, b].map((bytes) => sharp(bytes).removeAlpha().raw().toBuffer()));
    return x.equals(y);
  };
  try {
    for (const [index, img] of targets.entries()) {
      opts.abort?.throwIfAborted();
      if (opts.jobId) updateJob(opts.jobId, "running", { message: `Upscaling page ${index + 1} of ${targets.length}…`, completed: index, total: targets.length });
      const raw = await readWorkingOrOrig(ctx.series.slug, ctx.episode.slug, img.filename);
      if (!raw) throw new PageEditError(`Missing source: ${img.originalName}`, 404);
      const meta = await sharp(raw).metadata();
      const width = meta.width || img.width, height = meta.height || img.height;
      await backupWorking(ctx, img);
      geometry[img.id] = await captureGeometry(ctx.episode.id, img.id);
      changed.push(img.id);
      if (isCreditsPage(img)) {
        // The group's own credits artwork is clean; it only needs to match the new width.
        next.set(img.id, scale === 1 ? img : await scalePageToWidth(ctx, img, width * scale, { undo: false }));
        continue;
      }
      const bytes = await upscale(raw);
      const page = getDoc<PageData>(`page:${img.id}`, {}).data;
      const assets = new Map<string, string>();
      for (const key of ["prepared", "original", "cleanBase", "cleaned"] as const) {
        const asset = page[key];
        if (!asset || assets.has(asset)) continue;
        const art = await readAsset(asset);
        assets.set(asset, await storeAsset(await samePixels(art, raw) ? bytes : await upscale(art)));
      }
      const transform: PixelTransform = { sx: scale, sy: scale, dx: 0, dy: 0, width: width * scale, height: height * scale };
      next.set(img.id, await commitPixels(ctx, img, bytes, false, transform, "#ffffff", "Upscale pages", { assets, dpiScale: scale }));
      if (opts.jobId) pageResult(opts.jobId, img.id, "completed");
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    // Pages already written keep one undo entry, even when a later page failed.
    if (changed.length)
      await pushUndo(ctx.series.slug, ctx.episode.slug, {
        type: "pixels",
        imageId: changed[0],
        imageIds: changed,
        geometry,
        description: scale === 1 ? "Clean up pages" : `Upscale pages ×${scale}`,
      });
  }
  void logActivity({
    seriesId: ctx.series.id,
    episodeId: ctx.episode.id,
    userId: ctx.user.id,
    action: "upscaled_pages",
    payload: { scale, pages: changed.length },
  });
  return imgs.map((img) => next.get(img.id) ?? img);
}

/** Upscaling a chapter takes seconds a page, so it runs as a job with the page-edit lock held. */
export function startUpscalePages(ctx: Ctx, scale: unknown, imageIds?: string[]) {
  return { jobId: runUpscaleJob(ctx, scale, imageIds).jobId };
}

/** Upscale as a background job. `done` settles with the pages, or undefined if it did not complete. */
export function runUpscaleJob(ctx: Ctx, scale: unknown, imageIds?: string[]): { jobId: string; done: Promise<ImageRow[] | undefined> } {
  const factor = Number(scale) as UpscaleScale;
  if (!UPSCALE_SCALES.includes(factor)) throw new PageEditError("Upscale by 1, 2 or 4");
  const blocking = sqlite
    .prepare("SELECT kind,state FROM workflow_jobs WHERE episode_id=? AND state IN ('running','queued','cancelling') LIMIT 1")
    .get(ctx.episode.id) as { kind: string; state: string } | undefined;
  if (blocking)
    throw new PageEditError(`Wait for active chapter jobs to finish before upscaling (${blocking.kind}: ${blocking.state})`, 409);
  const jobId = createJob(ctx.episode.id, "upscale", { scale: factor, imageIds });
  pageEditLocks.add(ctx.episode.id);
  const abort = new AbortController();
  upscaleAborts.set(ctx.episode.id, abort);
  updateJob(jobId, "running", { message: "Loading the upscaler…", completed: 0, total: 0 });
  const done = (async (): Promise<ImageRow[] | undefined> => {
    let upscaled: ImageRow[] | undefined;
    try {
      await runWithJob({ jobId, step: "upscale" }, async () => {
        const images = await upscalePages(ctx, factor, { imageIds, jobId, abort: abort.signal });
        upscaled = images;
        const count = imageIds?.length ?? images.length;
        updateJob(jobId, "completed", {
          message: factor === 1 ? `Cleaned up ${count} pages at their own size.` : `Upscaled ${count} pages ×${factor}.`,
          completed: count,
          total: count,
        });
      });
    } catch (e) {
      updateJob(jobId, abort.signal.aborted ? "cancelled" : "failed",
        { message: abort.signal.aborted ? "Cancelled. Pages already upscaled can be restored with Undo page edit." : e instanceof Error ? e.message : String(e) },
        e instanceof Error ? e.message : String(e));
    } finally {
      pageEditLocks.delete(ctx.episode.id);
      upscaleAborts.delete(ctx.episode.id);
    }
    return upscaled;
  })();
  return { jobId, done };
}

export function cancelUpscalePages(episodeId: string) {
  upscaleAborts.get(episodeId)?.abort();
}

export async function addSeriesCredits(ctx: Ctx): Promise<{ images: ImageRow[]; added: number }> {
  const credits = seriesCreditsOf(ctx.series);
  const kinds = (["pre", "post"] as const).filter((kind) => credits[kind]);
  if (!kinds.length) throw new PageEditError("This series has no credits pages");
  const created: ImageRow[] = [];
  for (const kind of kinds) {
    const current = await listImages(ctx.episode.id);
    if (current.some((img) => img.role === creditRole(kind))) continue;
    const credit = credits[kind]!;
    const bytes = await readAsset(credit.hash);
    const sortOrder = kind === "pre" ? 0 : current.length;
    if (kind === "pre") {
      for (const img of current) {
        await db
          .update(images)
          .set({ sortOrder: img.sortOrder + 1 })
          .where(eq(images.id, img.id));
      }
    }
    const saved = await saveImageFile({
      seriesSlug: ctx.series.slug,
      episodeSlug: ctx.episode.slug,
      sortOrder,
      originalName: credit.originalName,
      bytes,
      mime: "image/png",
    });
    const t = now();
    const row = {
      id: nid(),
      episodeId: ctx.episode.id,
      filename: saved.filename,
      originalName: credit.originalName,
      sortOrder,
      width: saved.width,
      height: saved.height,
      dpi: saved.dpi,
      caption: "",
      role: creditRole(kind),
      createdAt: t,
      updatedAt: t,
    };
    await db.insert(images).values(row);
    const image = toImage(row);
    created.push(image);
    broadcast(ctx.episode.id, { type: "image:upsert", image });
  }
  const story = storyPages(await listImages(ctx.episode.id));
  const targetW = story.length ? Math.max(...story.map((img) => img.width)) : 0;
  if (targetW) {
    for (const img of created) {
      await scalePageToWidth(ctx, img, targetW, { undo: false });
    }
  }
  const next = await listImages(ctx.episode.id);
  broadcast(ctx.episode.id, {
    type: "image:reorder",
    order: next.map((img) => ({ id: img.id, sortOrder: img.sortOrder })),
  });
  void logActivity({
    seriesId: ctx.series.id,
    episodeId: ctx.episode.id,
    userId: ctx.user.id,
    action: "added_series_credits",
    payload: { count: created.length, kinds },
  });
  return { images: next, added: created.length };
}

/** Join adjacent pages into an RTL spread or top-to-bottom strip. */
async function combineAdjacent(ctx: Ctx, input: unknown, direction: "spread" | "strip"): Promise<ImageRow> {
  const all = await listImages(ctx.episode.id);
  if (!Array.isArray(input) || input.length !== 2 || input.some(id => typeof id !== "string") || input[0] === input[1])
    throw new PageEditError("Select exactly two consecutive pages");
  const selected = all.filter(img => input.includes(img.id));
  if (selected.length !== 2 || all.indexOf(selected[1]) !== all.indexOf(selected[0]) + 1)
    throw new PageEditError("Select exactly two consecutive pages");
  const [first, second] = selected;
  if (selected.some(isCreditsPage)) throw new PageEditError("Credits pages cannot be combined");
  const { executeReframe } = await import('./pageReframe');
  const rtl=preferences(ctx.episode.id,ctx.series.id).direction==='rtl';
  const width=direction==='spread'?first.width+second.width:Math.max(first.width,second.width);
  const height=direction==='strip'?first.height+second.height:Math.max(first.height,second.height);
  const result=await executeReframe(ctx,[first.id,second.id],[{id:first.id,width,height,placements:selected.map(img=>({
    imageId:img.id,rect:{x:0,y:0,width:img.width,height:img.height},
    x:direction==='spread'?(rtl?(img.id===first.id?second.width:0):(img.id===second.id?first.width:0)):0,
    y:direction==='strip'&&img.id===second.id?first.height:0,
  }))}],direction==='strip'?'Join strips':'Combine pages into a spread');
  return result.images.find(i=>i.id===first.id)!;
}

export function combineSpread(ctx: Ctx, input: unknown): Promise<ImageRow> {
  return combineAdjacent(ctx, input, "spread");
}

export function joinStrip(ctx: Ctx, input: unknown): Promise<ImageRow> {
  return combineAdjacent(ctx, input, "strip");
}

export async function splitSpread(
  ctx: Ctx,
  imageId: string,
  opts: { force?: boolean; at?: number } = {},
): Promise<ImageRow[]> {
  const imgs = await listImages(ctx.episode.id);
  const img = requireImage(imgs, imageId);
  if (isCreditsPage(img)) throw new PageEditError("Credits pages cannot be split");
  const raw = await readWorkingBytes(ctx, img);
  const meta = await sharp(raw).metadata();
  const width = meta.width || img.width;
  const height = meta.height || img.height;
  if (width < 80) throw new PageEditError("Page is too narrow to split");
  const at =
    typeof opts.at === "number" && Number.isFinite(opts.at)
      ? opts.at
      : undefined;
  const gutter = await findWhiteGutter(raw, at != null ? { around: at } : {});
  if (!gutter && !opts.force) {
    throw new PageEditError(
      at != null
        ? "No full-height white gutter at the clicked position."
        : "No full-height white gutter in the middle. Split only runs when each half would be at least 40% of the width.",
      400,
      "no_gutter",
    );
  }
  const mid =
    at != null ? splitXFromAt(width, at) : (gutter?.x ?? Math.round(width / 2));
  const {executeReframe}=await import('./pageReframe');
  const rtl=preferences(ctx.episode.id,ctx.series.id).direction==='rtl';
  const left={id:rtl?nid():img.id,width:mid,height,placements:[{imageId:img.id,rect:{x:0,y:0,width:mid,height},x:0,y:0}]};
  const right={id:rtl?img.id:nid(),width:width-mid,height,placements:[{imageId:img.id,rect:{x:mid,y:0,width:width-mid,height},x:0,y:0}]};
  const result=await executeReframe(ctx,[img.id],rtl?[right,left]:[left,right],'Split page into two halves');
  return result.images;
}

export async function splitWideSpreads(
  ctx: Ctx,
  opts: { force?: boolean; imageIds?: string[] } = {},
): Promise<{ images: ImageRow[]; skipped: string[] }> {
  const imgs = await listImages(ctx.episode.id);
  const targets = (opts.imageIds?.length
    ? imgs.filter((img) => opts.imageIds!.includes(img.id))
    : imgs
  ).filter((img) => !isCreditsPage(img));
  const skipped: string[] = [];
  for (const img of targets) {
    try {
      await splitSpread(ctx, img.id, { force: opts.force });
    } catch (e) {
      if (e instanceof PageEditError && e.code === "no_gutter") {
        skipped.push(img.id);
        continue;
      }
      if (e instanceof PageEditError) continue;
      throw e;
    }
  }
  return { images: await listImages(ctx.episode.id), skipped };
}

export async function reorderPages(
  ctx: Ctx,
  order: { id: string; sortOrder: number }[],
): Promise<void> {
  const imgs = await listImages(ctx.episode.id);
  if (order.length !== imgs.length || new Set(order.map(item => item.id)).size !== imgs.length ||
    order.some(item => !imgs.some(image => image.id === item.id) || !Number.isInteger(item.sortOrder) || item.sortOrder < 0) ||
    new Set(order.map(item => item.sortOrder)).size !== imgs.length)
    throw new PageEditError('Order must include each chapter page exactly once');
  await pushUndo(ctx.series.slug, ctx.episode.slug, {
    type: "reorder",
    order: imgs.map((i) => ({ id: i.id, sortOrder: i.sortOrder })),
  });
  for (const item of order) {
    await db
      .update(images)
      .set({ sortOrder: item.sortOrder })
      .where(eq(images.id, item.id));
  }
  broadcast(ctx.episode.id, { type: "image:reorder", order });
}

async function readWorkingBytes(ctx: Ctx, img: ImageRow): Promise<Buffer> {
  const bytes = await readWorkingOrOrig(
    ctx.series.slug,
    ctx.episode.slug,
    img.filename,
  );
  if (!bytes)
    throw new PageEditError(`Missing image file for ${img.originalName}`, 404);
  return bytes;
}

async function describePageWithQwen3Vl(
  jpeg: Buffer,
  abort?: AbortSignal,
  model?: string,
): Promise<string> {
  const id = qwen3VlReviewId(model);
  const messages = [
    { role: "system" as const, content: DESCRIBE_SYSTEM },
    imageMessage(jpeg, DESCRIBE_USER),
  ];
  const request = sanitizeLlmMessages(messages);
  try {
    const text = await withLocalReview(
      (signal) => localChat(id, messages, signal, undefined, 256),
      abort,
    );
    const caption = text.replace(/^["'\s]+|["'\s]+$/g, "").trim();
    const ctx = jobContext();
    if (ctx)
      appendJobLog(ctx.jobId, {
        engine: id,
        model: id,
        request,
        response: caption,
      });
    return caption;
  } catch (e) {
    const ctx = jobContext();
    if (ctx)
      appendJobLog(ctx.jobId, {
        engine: id,
        model: id,
        request,
        error: e instanceof Error ? e.message : String(e),
      });
    throw e;
  }
}

/** The real scene-describe handlers — exported so model probes run the very same path. */
export const describePageHandlers: DescribePageHandlers = {
  cli: (engine, opts) => describePageWithCli(engine, opts.jpeg, { model: opts.model, abort: opts.abort }),
  local: (opts) => describePage(opts.jpeg, { model: opts.model, abort: opts.abort }),
  qwen3vl: (opts) => describePageWithQwen3Vl(opts.jpeg, opts.abort, opts.model),
};

async function describeOne(
  jpeg: Buffer,
  engine: TranslateEngine,
  model?: string,
  abort?: AbortSignal,
): Promise<string> {
  return runDescribePage(engine, { jpeg, model, abort });
}

const describeAborts = (globalThis as typeof globalThis & {
  __scanDescribe?: Map<string, AbortController>;
}).__scanDescribe ??
  ((globalThis as typeof globalThis & {
    __scanDescribe?: Map<string, AbortController>;
  }).__scanDescribe = new Map());

export function cancelDescribePages(episodeId: string) {
  describeAborts.get(episodeId)?.abort();
}

export function isDescribeRunning(episodeId: string) {
  return describeAborts.has(episodeId);
}

export function startDescribePages(
  ctx: Ctx,
  imageIds?: string[],
  overwrite = false,
  engine: TranslateEngine = DEFAULT_CHAT_MODEL_ID,
  model?: string,
  compact = true,
) {
  const abort = new AbortController();
  describeAborts.set(ctx.episode.id, abort);
  const jobId = createJob(ctx.episode.id, "describe", {
    engine,
    model,
    modelSelections: [regionAiSettings(preferences(ctx.episode.id, ctx.series.id).regionAi).proofread],
    imageIds,
    overwrite,
  });
  updateJob(jobId, "running", {
    message: "Starting scene description…",
    completed: 0,
    total: 0,
  });
  void (async () => {
    try {
      await runWithJob(
        { jobId, step: "describe", engine, model },
        async () => {
          await describePages(
            ctx,
            imageIds,
            overwrite,
            engine,
            model,
            abort.signal,
            jobId,
            compact,
          );
        },
      );
      updateJob(
        jobId,
        abort.signal.aborted ? "cancelled" : "completed",
        {
          message: abort.signal.aborted ? "Cancelled" : "Page described",
        },
      );
    } catch (e) {
      updateJob(
        jobId,
        abort.signal.aborted ? "cancelled" : "failed",
        { message: e instanceof Error ? e.message : String(e) },
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      describeAborts.delete(ctx.episode.id);
      broadcast(ctx.episode.id, {
        type: "page:describe",
        running: false,
        imageIndex: 0,
        imageCount: 0,
        message: "",
      });
    }
  })();
  return { jobId };
}

/** The real compact-notes handlers — exported so model probes run the very same path. */
export const compactNotesHandlers: CompactNotesHandlers = {
  cli: compactSceneNotesWithCli,
  local: compactSceneNotes,
};

async function compactChapterNotes(
  ctx: Ctx,
  abort?: AbortSignal,
  jobId?: string,
) {
  const imgs = await listImages(ctx.episode.id);
  const captions = imgs
    .map((img, i) => ({ i, id: img.id, caption: (img.caption || "").trim(), revision: img.captionRevision ?? 0 }))
    .filter((row) => row.caption && row.caption !== 'Blank');
  if (!captions.length) return;
  if (jobId)
    updateJob(jobId, "running", {
      message: "Compacting scene notes…",
    });
  const prefs = preferences(ctx.episode.id, ctx.series.id);
  const proof = regionAiSettings(prefs.regionAi, {
    engine: DEFAULT_CHAT_MODEL_ID,
    model: "",
  }).proofread;
  const rows = captions.map(({ i, caption }) => ({ i, caption }));
  const result = await runCompactSceneNotes(
    proof.engine,
    rows,
    { abort, model: proof.model },
  );
  if (jobId) {
    appendJobLog(jobId, {
      step: "compact-notes",
      engine: proof.engine,
      model: proof.model,
      request: captions.map((row) => `[${row.i}]\n${row.caption}`).join("\n\n"),
      response: JSON.stringify(result, null, 2),
    });
  }
  for (const row of captions) {
    const next = result.pages.find((p) => p.i === row.i)?.caption ?? row.caption;
    if (!next || next === row.caption) continue;
    const saved = await db
      .update(images)
      .set({ caption: next })
      .where(and(eq(images.id, row.id), eq(images.captionRevision, row.revision)));
    if (!saved.changes) continue;
    const image = toImage(
      (await db.select().from(images).where(eq(images.id, row.id)).get())!,
    );
    broadcast(ctx.episode.id, { type: "image:upsert", image });
  }
  if (result.chapter.trim() && result.chapter !== prefs.chapterSummary) {
    const doc = getDoc<Partial<Preferences>>(`chapter:${ctx.episode.id}`, {});
    try {
      putDoc(
        ctx.episode.id,
        doc.id,
        { ...doc.data, chapterSummary: result.chapter.trim() },
        doc.revision,
      );
    } catch {
      /* concurrent chapter-pref edit; page notes still saved */
    }
  }
}

export async function describePages(
  ctx: Ctx,
  imageIds?: string[],
  overwrite = false,
  engine: TranslateEngine = DEFAULT_CHAT_MODEL_ID,
  model?: string,
  abort?: AbortSignal,
  jobId?: string,
  compact = true,
): Promise<ImageRow[]> {
  const imgs = await listImages(ctx.episode.id);
  const targets = imageIds?.length
    ? imgs.filter((i) => imageIds.includes(i.id))
    : imgs;
  const jobs = overwrite
    ? targets
    : targets.filter((img) => !img.caption.trim());
  try {
    if (jobId)
      updateJob(jobId, "running", {
        message: jobs.length
          ? `Describing 1 of ${jobs.length}…`
          : "Nothing to describe",
        completed: 0,
        total: jobs.length,
        imageIndex: 0,
        imageCount: jobs.length,
      });
    for (let i = 0; i < jobs.length; i++) {
      if (abort?.aborted) throw new Error("Cancelled");
      const img = jobs[i];
      const message = `Describing ${i + 1} of ${jobs.length}…`;
      broadcast(ctx.episode.id, {
        type: "page:describe",
        running: true,
        imageIndex: i,
        imageCount: jobs.length,
        message,
        imageId: img.id,
      });
      if (jobId) {
        pageResult(jobId, img.id, "running");
        updateJob(jobId, "running", {
          message,
          completed: i,
          total: jobs.length,
          imageIndex: i,
          imageCount: jobs.length,
        });
      }
      let raw: Buffer;
      try {
        raw = await readWorkingBytes(ctx, img);
      } catch (e) {
        if (e instanceof PageEditError && e.status === 404 && jobs.length > 1) {
          console.warn(`[describe] skip ${img.filename}: missing file`);
          if (jobId) pageResult(jobId, img.id, "failed", "Missing image file");
          continue;
        }
        throw e;
      }
      const blank = await isSingleColorPage(raw);
      if (abort?.aborted) throw new Error("Cancelled");
      const caption = blank ? 'Blank' : await runWithJob(
        {
          jobId: jobId || jobContext()?.jobId || "",
          step: "describe",
          imageId: img.id,
          engine,
          model,
        },
        async () => describeOne(await sharp(raw).jpeg({ quality: 75 }).toBuffer(), engine, model, abort),
      );
      if (blank && jobId) appendJobLog(jobId, {
        step: 'describe', imageId: img.id, request: 'Local single-color check', response: 'Blank · model skipped',
      });
      if (!caption)
        throw new PageEditError("Describe returned an empty scene note", 502);
      if (abort?.aborted) throw new Error("Cancelled");
      const saved = await db
        .update(images)
        .set({ caption })
        .where(
          and(
            eq(images.id, img.id),
            eq(images.captionRevision, img.captionRevision ?? 0),
          ),
        );
      if (!saved.changes)
        throw new PageEditError(
          "Scene note changed during description; the newer note was preserved",
          409,
        );
      const row = await db
        .select()
        .from(images)
        .where(eq(images.id, img.id))
        .get();
      if (!row) continue;
      const image = toImage(row);
      if (jobId) {
        pageResult(jobId, img.id, "completed");
        updateJob(jobId, "running", {
          message,
          completed: i + 1,
          total: jobs.length,
          imageIndex: i + 1,
          imageCount: jobs.length,
        });
      }
      broadcast(ctx.episode.id, { type: "image:upsert", image });
    }
    try {
      if (abort?.aborted) throw new Error("Cancelled");
      if (jobId && compact) await compactChapterNotes(ctx, abort, jobId);
    } catch (e) {
      if (abort?.aborted || (e instanceof Error && e.message === "Cancelled"))
        throw e;
      console.warn(
        `[describe] compact notes failed: ${e instanceof Error ? e.message : e}`,
      );
      if (jobId)
        appendJobLog(jobId, {
          step: "compact-notes",
          request: "",
          error: e instanceof Error ? e.message : String(e),
        });
    }
    const latest = await listImages(ctx.episode.id);
    const wanted = new Set(targets.map((img) => img.id));
    return latest.filter((img) => wanted.has(img.id));
  } finally {
    broadcast(ctx.episode.id, {
      type: "page:describe",
      running: false,
      imageIndex: jobs.length,
      imageCount: jobs.length,
      message: jobs.length ? "Page described" : "",
    });
  }
}

export async function revertPageToRaw(
  ctx: Ctx,
  imageId: string,
): Promise<ImageRow> {
  const imgs = await listImages(ctx.episode.id);
  const img = requireImage(imgs, imageId);
  const orig = origImagePath(ctx.series.slug, ctx.episode.slug, img.filename);
  if (!existsSync(orig))
    throw new PageEditError("This page has no saved raw to revert to", 404);
  const bytes = await readFile(orig);
  const image = await commitPixels(ctx, img, bytes, true, undefined, '#ffffff', 'Revert page to original raw');
  void logActivity({
    seriesId: ctx.series.id,
    episodeId: ctx.episode.id,
    userId: ctx.user.id,
    action: "reverted_to_raw",
    payload: { imageId },
  });
  return image;
}

export async function setCaption(
  ctx: Ctx,
  imageId: string,
  caption: string,
  expectedRevision?: number,
): Promise<ImageRow> {
  const existing = await db
    .select()
    .from(images)
    .where(and(eq(images.id, imageId), eq(images.episodeId, ctx.episode.id)))
    .get();
  if (!existing) throw new PageEditError("Image not found", 404);
  if (!Number.isInteger(expectedRevision))
    throw new PageEditError("A scene-note revision is required", 428);
  if (existing.captionRevision !== expectedRevision)
    throw Object.assign(
      new PageEditError(
        "This scene note changed. Your draft is retained.",
        409,
      ),
      { current: { ...toImage(existing), revision: existing.captionRevision } },
    );
  const result = await db
    .update(images)
    .set({ caption })
    .where(
      and(
        eq(images.id, imageId),
        eq(images.captionRevision, expectedRevision!),
      ),
    );
  if (!result.changes)
    throw new PageEditError("Scene note changed during saving", 409);
  const image = toImage(
    (await db.select().from(images).where(eq(images.id, imageId)).get())!,
  );
  broadcast(ctx.episode.id, { type: "image:upsert", image });
  return image;
}

async function applyOrder(
  episodeId: string,
  order: { id: string; sortOrder: number }[],
) {
  for (const item of order) {
    await db
      .update(images)
      .set({ sortOrder: item.sortOrder })
      .where(eq(images.id, item.id));
  }
  broadcast(episodeId, { type: "image:reorder", order });
}

export async function undoPageOp(
  ctx: Ctx,
  expectedUndoToken?: string,
): Promise<{ op: PageUndoOp | null; image?: ImageRow; images?: ImageRow[] }> {
  const next = (await readUndoLog(ctx.series.slug, ctx.episode.slug)).at(-1);
  if (expectedUndoToken !== undefined && (!next || pageUndoToken(next) !== expectedUndoToken))
    throw new PageEditError('The next undo action changed. Review its updated description and confirm again.', 409);
  if(next?.type==='reframe') {
    const {undoReframe}=await import('./pageReframe');
    const result=await undoReframe(ctx,next);
    await popUndo(ctx.series.slug,ctx.episode.slug,expectedUndoToken);
    return {op:next,...result};
  }
  if (next?.type === 'reslice') {
    const savedLines = new Set(next.lines.map(line => line.id));
    for (const imageId of next.createdIds) {
      const image = sqlite.prepare('SELECT id FROM images WHERE id=? AND episode_id=?').get(imageId, ctx.episode.id);
      if (!image) throw new PageEditError('These sliced pages changed. The page edit cannot be undone safely.', 409);
      const page = sqlite.prepare('SELECT revision,updated_at FROM workflow_docs WHERE id=?').get(`page:${imageId}`) as { revision: number; updated_at: number } | undefined;
      const live = sqlite.prepare('SELECT id,updated_at FROM lines WHERE image_id=? AND episode_id=?').all(imageId, ctx.episode.id) as { id: string; updated_at: number }[];
      const changed = (page?.revision ?? 0) > 1 || live.some(line => {
        const region = sqlite.prepare('SELECT updated_at FROM workflow_docs WHERE id=?').get(`region:${line.id}`) as { updated_at: number } | undefined;
        return !savedLines.has(line.id) || (page && (line.updated_at > page.updated_at || (region?.updated_at ?? 0) > page.updated_at));
      });
      if (changed) throw new PageEditError('These sliced pages contain later work. Undo would detach regions or overwrite saved artwork/lettering, so it was stopped. Your work and undo history are unchanged.', 409);
    }
    // Series/chapter renames must not make an old absolute backup path unusable.
    const localBackup = join(episodeDir(ctx.series.slug, ctx.episode.slug), basename(next.dir));
    const backup = existsSync(localBackup) ? localBackup : next.dir;
    for (const image of next.previous) {
      if (!existsSync(join(backup, image.filename))) throw new PageEditError('The original page backup is missing. Undo was stopped before changing any pages.', 409);
      if (sqlite.prepare('SELECT 1 FROM images WHERE id=?').get(image.id)) throw new PageEditError('The original pages already exist. Undo was stopped before changing any pages.', 409);
    }
  }
  const op = await popUndo(ctx.series.slug, ctx.episode.slug, expectedUndoToken);
  if (!op) throw new PageEditError("Nothing to undo");
  if(op.type==='reframe') throw new PageEditError('The undo action changed. Retry.',409);
  if (op.type === "combine") {
    await db.insert(images).values(op.removed);
    for (const saved of op.geometry[op.removed.id].lines)
      await db.update(lines).set({ imageId: op.removed.id }).where(and(eq(lines.id, saved.id), eq(lines.episodeId, ctx.episode.id)));
    const restored = await undoInpaint({ ...ctx, imageId: op.originalId });
    await restoreGeometry(ctx.episode.id, restored.image, op.geometry[op.originalId]);
    await restoreGeometry(ctx.episode.id, op.removed, op.geometry[op.removed.id]);
    broadcast(ctx.episode.id, { type: "image:upsert", image: op.removed });
    return { op, images: await listImages(ctx.episode.id) };
  }
  if (op.type === "pixels") {
    const ids = op.imageIds?.length ? op.imageIds : [op.imageId];
    const restored: ImageRow[] = [];
    let lastErr: unknown;
    for (const imageId of ids) {
      try {
        const result = await undoInpaint({
          series: ctx.series,
          episode: ctx.episode,
          user: ctx.user,
          imageId,
        });
        if (op.geometry?.[imageId]) await restoreGeometry(ctx.episode.id, result.image, op.geometry[imageId]);
        restored.push(result.image);
      } catch (e) {
        lastErr = e;
      }
    }
    if (!restored.length) {
      if (lastErr instanceof Error) throw lastErr;
      throw new PageEditError("Nothing to undo");
    }
    return { op, image: restored[0], images: restored };
  }
  if (op.type === "psd-import") {
    const image = (await listImages(ctx.episode.id)).find((p) => p.id === op.imageId);
    if (!image) throw new PageEditError("The imported page no longer exists");
    await undoPsdImport(ctx.episode.id, image, op);
    return { op, image };
  }
  if (op.type === "reorder") {
    await applyOrder(ctx.episode.id, op.order);
    return { op };
  }
  if (op.type === "reslice") {
    const { copyFile } = await import("node:fs/promises");
    const localBackup = join(episodeDir(ctx.series.slug, ctx.episode.slug), basename(op.dir));
    const backup = existsSync(localBackup) ? localBackup : op.dir;
    for (const id of op.createdIds) {
      const row = await db.select().from(images).where(eq(images.id, id)).get();
      if (row) {
        await db.delete(images).where(eq(images.id, id));
        await removeImageFile(ctx.series.slug, ctx.episode.slug, row.filename);
        broadcast(ctx.episode.id, { type: "image:delete", id });
      }
    }
    for (const img of op.previous) {
      await db.insert(images).values({
        id: img.id,
        episodeId: img.episodeId,
        filename: img.filename,
        originalName: img.originalName,
        sortOrder: img.sortOrder,
        width: img.width,
        height: img.height,
        dpi: img.dpi ?? 72,
        caption: img.caption,
        role: img.role ?? "page",
        createdAt: img.createdAt,
        updatedAt: img.updatedAt,
      });
      const dest = imagePath(ctx.series.slug, ctx.episode.slug, img.filename);
      const src = join(backup, img.filename);
      if (existsSync(src)) await copyFile(src, dest);
      const origSrc = join(backup, `${img.filename}.orig`);
      const origDest = origImagePath(ctx.series.slug, ctx.episode.slug, img.filename);
      if (existsSync(origSrc)) await copyFile(origSrc, origDest);
      const row = await db.select().from(images).where(eq(images.id, img.id)).get();
      if (row) broadcast(ctx.episode.id, { type: "image:upsert", image: toImage(row) });
    }
    // The reslice moved the pages after the window down to make room for its slices; undo
    // puts every page back on the order it had before, including those.
    for (const item of op.order ?? []) {
      await db
        .update(images)
        .set({ sortOrder: item.sortOrder })
        .where(eq(images.id, item.id));
    }
    for (const line of op.lines) {
      const current = await db.select().from(lines).where(eq(lines.id, line.id)).get();
      if (!current) continue;
      await db
        .update(lines)
        .set({
          imageId: line.imageId,
          x: line.x,
          y: line.y,
          w: line.w,
          h: line.h,
          revision: current.revision + 1,
          updatedAt: now(),
        })
        .where(eq(lines.id, line.id));
      sqlite.prepare("UPDATE suggestions SET base_revision=? WHERE episode_id=? AND line_id=? AND base_revision=? AND state='pending'")
        .run(current.revision + 1, ctx.episode.id, line.id, current.revision);
    }
    for (const img of op.previous) {
      const snapshot = op.geometry?.[img.id];
      const row = await db.select().from(images).where(eq(images.id, img.id)).get();
      if (snapshot && row) await restoreGeometry(ctx.episode.id, toImage(row), snapshot);
    }
    const next = await listImages(ctx.episode.id);
    broadcast(ctx.episode.id, {
      type: "image:reorder",
      order: next.map((img) => ({ id: img.id, sortOrder: img.sortOrder })),
    });
    return { op, images: next };
  }
  const created = await db
    .select()
    .from(images)
    .where(eq(images.id, op.createdId))
    .get();
  if (created) {
    await db.delete(images).where(eq(images.id, created.id));
    await removeImageFile(ctx.series.slug, ctx.episode.slug, created.filename);
    broadcast(ctx.episode.id, { type: "image:delete", id: created.id });
  }
  await undoInpaint({
    series: ctx.series,
    episode: ctx.episode,
    user: ctx.user,
    imageId: op.originalId,
  });
  await applyOrder(ctx.episode.id, op.order);
  return { op };
}
