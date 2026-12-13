import sharp from "sharp";
import type { PageData } from "../workflow";
import { sqlite } from "./db";
import { bandsFromBytes, chooseCuts } from "./reslice";
import { getDoc } from "./workflowStore";

/** A horizontal strip of a page, as fractions of the page height, and its image. */
export type CoverageTile = { top: number; height: number; image: Buffer };

/** The longest strip side sent; well inside every Director model's image limit. */
export const TILE_MAX_EDGE = 2000;
/** A strip may be at most this many times as tall as it is wide. */
export const TILE_MAX_ASPECT = 2;
/** Strips cut where no gutter was found overlap by this share of their height. */
const FORCED_OVERLAP = 0.15;

/**
 * How many times a page was upscaled in the app: the extra pixels carry no detail, so a
 * model can be shown the page at its original size. Pages upscaled before the factor was
 * recorded take it from their completed Upscale jobs, when the page's DPI agrees.
 */
export function pageUpscale(imageId: string): number {
  const page = getDoc<PageData>(`page:${imageId}`, {}).data;
  if (page.upscaled && page.upscaled > 1) return page.upscaled;
  const jobs = sqlite.prepare(`SELECT j.payload FROM workflow_jobs j JOIN job_pages p ON p.job_id=j.id
    WHERE j.kind='upscale' AND j.state='completed' AND p.image_id=? AND p.state='completed'`).all(imageId) as { payload: string }[];
  const factor = jobs.reduce((product, job) => {
    try { return product * (Number(JSON.parse(job.payload)?.scale) || 1); } catch { return product; }
  }, 1);
  if (factor <= 1) return 1;
  const image = sqlite.prepare("SELECT dpi FROM images WHERE id=?").get(imageId) as { dpi: number | null } | undefined;
  const dpi = page.dpi ?? image?.dpi ?? 72;
  // An undone upscale leaves the job behind; its DPI went back with the pixels.
  return Math.abs(dpi - 72 * factor) < 0.5 ? factor : 1;
}

/**
 * The page cut into strips a model can see at full detail: a tall webtoon page sent whole
 * is shrunk to a sliver, and boxes drawn on it land hundreds of pixels off. The page is
 * first taken back to its size before upscaling, then cut in panel gutters as Reslice
 * cuts; artwork with no gutter is cut into overlapping strips. Blank strips are left out.
 */
export async function coverageTiles(raw: Buffer, upscale = 1): Promise<CoverageTile[]> {
  const meta = await sharp(raw, { limitInputPixels: false }).metadata();
  if (!meta.width || !meta.height) throw new Error("The raw page could not be read");
  const scale = upscale > 1 ? 1 / upscale : 1;
  const width = Math.max(1, Math.round(meta.width * scale));
  const page = scale === 1 ? raw : await sharp(raw, { limitInputPixels: false })
    .resize({ width, kernel: "lanczos3" }).png().toBuffer();
  const { bands, height } = await bandsFromBytes(page);
  const maxH = Math.max(400, Math.min(TILE_MAX_EDGE, Math.round(Math.min(width, TILE_MAX_EDGE) * TILE_MAX_ASPECT)));
  const { cuts } = height > maxH ? chooseCuts(height, bands, maxH) : { cuts: [] as number[] };
  const edges = [0, ...cuts, height];
  const spans: [number, number][] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const [start, end] = [edges[i], edges[i + 1]];
    const length = end - start;
    if (length <= maxH * 1.25) { spans.push([start, end]); continue; }
    const overlap = Math.round(maxH * FORCED_OVERLAP);
    const count = Math.ceil((length - overlap) / (maxH - overlap));
    const size = Math.ceil((length + (count - 1) * overlap) / count);
    for (let k = 0; k < count; k++) {
      const top = Math.min(start + k * (size - overlap), end - size);
      spans.push([Math.max(start, top), Math.min(end, Math.max(start, top) + size)]);
    }
  }
  const tiles: CoverageTile[] = [];
  for (const [top, bottom] of spans) {
    const image = await sharp(page, { limitInputPixels: false })
      .extract({ left: 0, top, width, height: bottom - top }).png().toBuffer();
    const stats = await sharp(image).stats();
    if (spans.length > 1 && stats.channels.slice(0, 3).every((c) => c.max - c.min <= 6)) continue;
    tiles.push({ top: top / height, height: (bottom - top) / height, image });
  }
  return tiles;
}

type Box = [number, number, number, number];

/** A page box as fractions of the strip, cut to the strip; undefined when outside it. */
export function toTile(box: Box, tile: Pick<CoverageTile, "top" | "height">): Box | undefined {
  const top = Math.max(box[1], tile.top), bottom = Math.min(box[1] + box[3], tile.top + tile.height);
  if (bottom <= top) return undefined;
  return [box[0], (top - tile.top) / tile.height, box[2], (bottom - top) / tile.height];
}

/** A strip box as fractions of the page. */
export function fromTile<T extends { x: number; y: number; w: number; h: number }>(item: T, tile: Pick<CoverageTile, "top" | "height">): T {
  return { ...item, y: tile.top + item.y * tile.height, h: item.h * tile.height };
}

/** Whether a page box lies wholly inside the strip. */
export function insideTile(box: Box, tile: Pick<CoverageTile, "top" | "height">): boolean {
  const slack = 1e-6;
  return box[1] >= tile.top - slack && box[1] + box[3] <= tile.top + tile.height + slack;
}
