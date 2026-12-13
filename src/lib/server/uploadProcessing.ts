import type { Episode, PublicUser, Series } from "../types";
import type { Preferences } from "../workflow";
import { MAX_SLICE_HEIGHT, MIN_SLICE_HEIGHT, sliceHeight, type ResliceSizeOptions } from "../reslice";
import { getDoc } from "./workflowStore";
import { runResliceJob } from "./reslice";
import { runUpscaleJob } from "./pageEdit";

type Ctx = { series: Series; episode: Episode; user: PublicUser };

/**
 * The slice size to cut at before upscaling, so pages come out at the series size once
 * upscaled. A height relative to the page width is unaffected by upscaling.
 */
export function uploadSliceSize(slice: NonNullable<Preferences["uploadSlice"]>, upscale = 1): ResliceSizeOptions {
  if (slice.sizing === "pages" || upscale <= 1) return slice;
  const final = sliceHeight(0, slice);
  return {
    sizing: "custom",
    maxHeight: Math.min(MAX_SLICE_HEIGHT, Math.max(MIN_SLICE_HEIGHT, Math.round(final / upscale))),
  };
}

/**
 * The series' processing for pages just uploaded: slice them to the series page size,
 * then upscale the result. Runs as the usual Reslice and Upscale jobs, one after the
 * other. Returns the first job, or undefined when the series processes nothing.
 */
export function startUploadProcessing(ctx: Ctx, imageIds: string[]): { jobId: string; summary: string } | undefined {
  if (!imageIds.length) return undefined;
  const prefs = getDoc<Partial<Preferences>>(`series:${ctx.series.id}`, {}).data;
  const slice = prefs.uploadSlice;
  const upscale = prefs.uploadUpscale;
  if (!slice && !upscale) return undefined;
  const upscaleThen = (ids: string[]) => (upscale ? runUpscaleJob(ctx, upscale, ids) : undefined);
  const upscaling = upscale === 1 ? "cleaning them up with the upscaler" : upscale ? `upscaling them ×${upscale}` : "";
  if (!slice) return { jobId: upscaleThen(imageIds)!.jobId, summary: upscaling };
  const sliced = runResliceJob(ctx, { ...uploadSliceSize(slice, upscale), imageIds });
  // A reslice that failed or was cancelled leaves its pages for review: nothing is upscaled.
  void sliced.done.then((pages) => {
    if (pages?.length && upscale) upscaleThen(pages.map((page) => page.id));
  }).catch((error) => {
    // Another chapter job started meanwhile: the pages stay sliced, and Prepare › Upscale
    // pages can still be run by hand.
    console.warn(`Upload processing could not upscale ${ctx.episode.id}:`, error instanceof Error ? error.message : error);
  });
  const size = slice.sizing === "pages" ? "the page size" : `${sliceHeight(0, slice).toLocaleString("en")} px pages`;
  return { jobId: sliced.jobId, summary: `slicing them to ${size}${upscaling ? `, then ${upscaling}` : ""}` };
}
