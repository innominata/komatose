import type { LineRow } from "../types";
import type { PageData, RegionData } from "../workflow";
import { maskPlacement } from "../maskRegions";
import { automaticRegionPolygon, bubbleFitPoints } from "../regionGeometry";
import { localOperation } from "./localWorker";
import { listLines } from "./queries";
import { assetPath, getDoc, putDoc, WorkflowError } from "./workflowStore";

/** Fit missing balloon interiors only when cleaning is about to detect a region mask.
 * Saved shapes, source contours, approved geometry and locked regions stay intact.
 * Whole-page detection does not need this boundary preparation.
 */
export async function ensureCleaningGeometry(
  episodeId: string,
  imageId: string,
  lines: LineRow[],
  signal?: AbortSignal,
  operation = localOperation,
) {
  signal?.throwIfAborted();
  const page = getDoc<PageData>(`page:${imageId}`, {});
  if (!page.data.prepared) return;
  const targets = lines.filter(line => line.imageId === imageId).map(line => ({
    line, doc: getDoc<RegionData>(`region:${line.id}`, {}),
  })).filter(({ line, doc }) =>
    line.sourceState !== "ignored" && !doc.data.locked &&
    doc.data.renderEnabled !== false && !doc.data.geometryApproved &&
    !doc.data.polygon?.length && maskPlacement(line, doc.data) === "inside" &&
    line.x != null && line.y != null && line.w != null && line.h != null &&
    [line.x, line.y, line.w, line.h].every(Number.isFinite) && line.w > 0 && line.h > 0,
  );
  if (!targets.length) return;
  let result: Record<string, any>;
  try {
    result = await operation({
      cmd: "geometry-batch", path: assetPath(page.data.prepared), method: "opencv",
      regions: targets.map(({ line, doc }) => ({
        box: [line.x, line.y, line.w, line.h], kind: doc.data.detectionKind,
        points: bubbleFitPoints(line),
      })),
    }, signal);
  } catch (error) {
    signal?.throwIfAborted();
    console.warn("[cleaning] Bubble geometry unavailable; using text bounds:", error instanceof Error ? error.message : error);
    return;
  }
  signal?.throwIfAborted();
  if (getDoc(`page:${imageId}`, {}).revision !== page.revision)
    throw new WorkflowError("Page changed during bubble fitting; retry", 409);
  const current = await listLines(episodeId);
  // Validate every input before saving anything; a concurrent editor keeps their changes.
  for (const { line, doc } of targets) {
    if (getDoc(doc.id, {}).revision !== doc.revision ||
        current.find(l => l.id === line.id)?.revision !== line.revision)
      throw new WorkflowError("Region changed during bubble fitting; retry", 409);
  }
  targets.forEach(({ line, doc }, i) => {
    const found = result?.regions?.[i];
    if (!Array.isArray(found?.polygon)) return;
    const polygon = automaticRegionPolygon(line, found.polygon);
    if (polygon !== found.polygon) return;
    putDoc(episodeId, doc.id, {
      ...doc.data, polygon, geometryConfidence: found.confidence ?? 0,
      geometryApproved: false, ...(found.boxed ? { boxed: true } : {}),
    }, doc.revision);
  });
}
