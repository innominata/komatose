import sharp from "sharp";
import type { PlacedAsset } from "../cleanAssets";
import { intersectsAsset } from "../cleanAssets";
import { sqlite } from "./db";
import { listLines } from "./queries";
import { capturePageImages } from "./pageImages";

type Size = { width: number; height: number };
// Keep existing human work intact. Only the Director's view excludes these lines.
export async function directorLines(episodeId: string) {
  const lines = await listLines(episodeId);
  const rows = sqlite
    .prepare(
      `SELECT i.id,i.width,i.height,json_extract(d.data,'$.placedAssets') AS assets
    FROM images i JOIN workflow_docs d ON d.id='page:'||i.id
    WHERE i.episode_id=? AND json_array_length(d.data,'$.placedAssets')>0`,
    )
    .all(episodeId) as (Size & { id: string; assets: string })[];
  if (!rows.length) return lines;
  const pages = new Map(
    rows.map((row) => [row.id, { ...row, assets: JSON.parse(row.assets) as PlacedAsset[] }]),
  );
  return lines.filter((line) => {
    const page = line.imageId && pages.get(line.imageId);
    return !page || !intersectsAsset(line, page, page.assets);
  });
}

export async function captureDirectorPage(...args: Parameters<typeof capturePageImages>) {
  const capture = await capturePageImages(...args);
  const { page } = capture;
  const assets = page.source.placedAssets?.filter((a) => a.opacity > 0);
  if (!assets?.length) return capture;
  page.regions = page.regions.filter((r) => !intersectsAsset(r.line, page.image, assets));
  // Hide both source lettering and replacement lettering from visual reviewers.
  capture.raw = await hideAssetAreas(capture.raw, page.image, assets);
  if (capture.typeset) capture.typeset = await hideAssetAreas(capture.typeset, page.image, assets);
  return capture;
}

export async function hideAssetAreas(bytes: Buffer, { width, height }: Size, assets: PlacedAsset[]) {
  if (!assets.length) return bytes;
  const rectangles = assets
    .filter((a) => a.opacity > 0)
    .map(
      (a) =>
        `<rect transform="translate(${a.x} ${a.y}) rotate(${a.rotation})" x="${-a.width / 2}" y="${-a.height / 2}" width="${a.width}" height="${a.height}" fill="white"/>`,
    )
    .join("");
  const input = Buffer.from(`<svg width="${width}" height="${height}">${rectangles}</svg>`);
  return sharp(bytes).composite([{ input }]).png().toBuffer();
}
