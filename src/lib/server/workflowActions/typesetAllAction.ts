import { json } from "@sveltejs/kit";
import type { Episode, PublicUser, Series } from "../../types";
import { messageOf, requireClean } from "../http";
import { createJob, listJobs, updateJob } from "../jobs";
import { listImages, listLines } from "../queries";
import { acceptedRegionKind, typesetRegions } from "../workflowService";
import { WorkflowError } from "../workflowStore";

const startingTypesetAll = new Set<string>();

export async function handleTypesetAllAction(opts: {
  body: Record<string, any>;
  series: Series;
  episode: Episode;
  user: PublicUser;
  aborts: Map<string, AbortController>;
}): Promise<Response> {
  const { body: b, series, episode, user, aborts } = opts;
  requireClean(user);
  if (!["page", "chapter"].includes(b.scope)) {
    throw new WorkflowError("Choose page or chapter");
  }
  const savedStyle = b.savedStyle === true;
  if (
    savedStyle &&
    (b.scope !== "chapter" || typeof b.lineType !== "string" || !acceptedRegionKind(series.id, b.lineType))
  ) {
    throw new WorkflowError("Choose a chapter region type to refit from its saved series style.");
  }
  if (
    startingTypesetAll.has(episode.id) ||
    listJobs(episode.id).some(
      (j) => j.kind === "typeset-all" && ["running", "queued"].includes(j.state),
    )
  ) {
    throw new WorkflowError("Automatic typesetting is already running", 409);
  }

  startingTypesetAll.add(episode.id);
  let jobId: string;
  let pages: Awaited<ReturnType<typeof listImages>>;
  let selectedTargets: Awaited<ReturnType<typeof listLines>>;
  try {
    pages = (await listImages(episode.id)).filter(
      (p) => b.scope === "chapter" || p.id === b.imageId,
    );
    if (!pages.length) throw new WorkflowError("Page not found", 404);
    const targets = (await listLines(episode.id)).filter(
      (l) =>
        pages.some((p) => p.id === l.imageId) &&
        l.placed &&
        l.sourceState !== "ignored" &&
        l.body.trim(),
    );
    selectedTargets = savedStyle ? targets.filter((l) => l.lineType === b.lineType) : targets;
    jobId = createJob(episode.id, "typeset-all", { request: b });
  } finally {
    startingTypesetAll.delete(episode.id);
  }

  const abort = new AbortController();
  aborts.set(jobId, abort);
  void (async () => {
    const errors: string[] = [];
    let completed = 0;
    let skipped = 0;
    try {
      await typesetRegions(
        series,
        episode,
        pages,
        selectedTargets,
        abort.signal,
        (progress) => {
          completed = progress.completed;
          skipped = progress.skipped;
          errors.splice(0, errors.length, ...progress.errors);
          updateJob(jobId, "running", progress);
        },
        undefined,
        { savedStyle },
      );
      updateJob(jobId, abort.signal.aborted ? "cancelled" : "completed", {
        completed,
        skipped,
        total: selectedTargets.length,
        errors,
      });
    } catch (e) {
      updateJob(
        jobId,
        abort.signal.aborted ? "cancelled" : "failed",
        { completed, skipped, errors },
        messageOf(e),
      );
    } finally {
      aborts.delete(jobId);
    }
  })();
  return json({ jobId }, { status: 202 });
}
