import { json } from "@sveltejs/kit";
import { DEFAULT_CHAT_MODEL_ID } from "../../modelDefaults";
import type { Episode, PublicUser, Series } from "../../types";
import {
  cancelAiTranslate,
  cancelFillMissing,
  cancelRegionOcr,
  cancelRegionQueue,
  cancelRereadBatch,
  cancelSourceRetranslation,
  cancelSuggestAlternatives,
  enqueueRegionTranslate,
  startAiProofread,
  startAiReview,
  startAiTranscribe,
  startAiTranslate,
  startFillMissing,
  startRegionOcr,
  startSourceRetranslation,
  startSuggestAlternatives,
} from "../aiTranslate";
import { cancelChapterMask, startChapterMask } from "../chapterMask";
import { assertEngineReady } from "../engineReadiness";
import { captureExport, isExportSnapshot, recallExport, startExport } from "../finishedExport";
import { cancelGlossaryMine, startGlossaryMine } from "../glossaryMine";
import { fail, requireClean, requireEdit, requireUpload } from "../http";
import {
  clearAllJobs,
  clearFinishedJobs,
  deleteProofreadReply,
  listJobs,
  updateJob,
  type JobPayload,
} from "../jobs";
import { cancelDescribePages, cancelUpscalePages, startDescribePages } from "../pageEdit";
import {
  cancelChapterRawProofread,
  cancelPageProofread,
  startChapterRawProofread,
  startPageProofread,
  startPageProofreadFollowUp,
} from "../pageProofread";
import { assertProofreaderGrant, isKnownProofreaderEngine } from "../proofreadService";
import { listImages } from "../queries";
import { cancelReslice, startReslice } from "../reslice";
import { requireChatUser } from "../chatHttp";
import { readAsset, WorkflowError } from "../workflowStore";

function replayArgs<T extends object>(
  payload: JobPayload,
  ctx: { series: Series; episode: Episode; user: PublicUser },
  required: string[],
): T {
  for (const key of required) {
    if (payload[key] === undefined || payload[key] === null) {
      throw new WorkflowError(
        `This job cannot be retried: its saved ${key} is missing. Start a new job instead.`,
        409,
      );
    }
  }
  return { ...payload, ...ctx } as T;
}

export type JobActionOutcome =
  | { handled: false }
  | { handled: true; response: Response }
  | { handled: true; replayRequest: Record<string, any> };

export async function handleWorkflowJobAction(opts: {
  action: string;
  body: Record<string, any>;
  series: Series;
  episode: Episode;
  user: PublicUser;
  aborts: Map<string, AbortController>;
}): Promise<JobActionOutcome> {
  const { action, body: b, series, episode, user, aborts } = opts;

  if (action === "export") {
    const snapshot = await captureExport(
      series,
      episode,
      b.format,
      !!b.draft,
      b.quality ?? 95,
      b.includeMetadata === true,
      b.censored === true,
    );
    return { handled: true, response: json({ jobId: startExport(snapshot) }, { status: 202 }) };
  }

  if (action === "delete-proofread-reply") {
    requireEdit(user);
    if (!deleteProofreadReply(episode.id, String(b.jobId || ""))) {
      return { handled: true, response: fail(404, "That reply no longer exists.") };
    }
    return { handled: true, response: json({ ok: true }) };
  }

  if (action === "clear-finished") {
    requireEdit(user);
    return { handled: true, response: json({ ok: true, removed: clearFinishedJobs(episode.id) }) };
  }

  if (action === "clear-all") {
    requireEdit(user);
    return { handled: true, response: json({ ok: true, removed: clearAllJobs(episode.id) }) };
  }

  if (action !== "cancel" && action !== "retry") {
    return { handled: false };
  }

  const job = listJobs(episode.id).find((j) => j.id === b.jobId);
  if (!job) throw new WorkflowError("Job not found", 404);

  if (job.kind === "export") {
    requireEdit(user);
    if (action === "cancel") {
      updateJob(job.id, "cancelled", job.progress);
    } else {
      if (job.state === "running") throw new WorkflowError("Job is already running", 409);
      const remembered = recallExport(job.id);
      const snapshot =
        remembered ??
        (isExportSnapshot(job.payload)
          ? job.payload
          : await captureExport(
              series,
              episode,
              job.payload?.format || "png",
              !!job.payload?.draft,
              job.payload?.quality ?? 95,
              job.payload?.includeMetadata === true,
              job.payload?.censored === true,
            ));
      startExport(snapshot, job.id);
    }
    return { handled: true, response: json({ ok: true }) };
  }

  if (["describe", "reslice"].includes(job.kind)) requireUpload(user);
  else if (
    [
      "transcribe",
      "translate",
      "proofread",
      "page-proofread",
      "page-proofread-batch",
      "review",
      "selection",
      "reread",
      "fill-missing",
      "suggest",
      "source-translation",
      "region-ocr",
      "glossary-mine",
    ].includes(job.kind)
  ) {
    requireEdit(user);
  } else {
    requireClean(user);
  }

  if (action === "retry" && !["failed", "interrupted", "cancelled"].includes(job.state)) {
    throw new WorkflowError("Only unfinished jobs can be retried", 409);
  }

  if (action === "cancel") {
    if (["transcribe", "translate", "proofread", "review"].includes(job.kind)) cancelAiTranslate(episode.id);
    if (job.kind === "selection") cancelRegionQueue(episode.id);
    if (job.kind === "reread") cancelRereadBatch(episode.id);
    if (job.kind === "fill-missing") cancelFillMissing(episode.id);
    if (job.kind === "suggest") cancelSuggestAlternatives(episode.id);
    if (job.kind === "source-translation") cancelSourceRetranslation(job.id);
    if (job.kind === "region-ocr") cancelRegionOcr(job.id);
    if (job.kind === "glossary-mine") cancelGlossaryMine(job.id);
    if (job.kind === "page-proofread") cancelPageProofread(job.id);
    if (job.kind === "page-proofread-batch") cancelChapterRawProofread(job.id);
    if (job.kind === "describe") cancelDescribePages(episode.id);
    if (job.kind === "mask-chapter") cancelChapterMask(job.id);
    if (job.kind === "reslice") cancelReslice(episode.id);
    if (job.kind === "upscale") cancelUpscalePages(episode.id);
    aborts.get(job.id)?.abort();
    updateJob(job.id, "cancelled", {
      ...(job.progress || {}),
      message:
        job.progress?.total != null
          ? `Cancelled · ${job.progress.completed ?? 0}/${job.progress.total}`
          : "Cancelled",
    });
    return { handled: true, response: json({ ok: true }) };
  }

  const retryProofreader = String(job.payload.engine || "");
  if (
    (job.kind === "page-proofread" || job.kind === "page-proofread-batch") &&
    isKnownProofreaderEngine(retryProofreader)
  ) {
    assertProofreaderGrant(user, retryProofreader);
  }

  if (job.kind === "describe") {
    return {
      handled: true,
      response: json(
        startDescribePages(
          { series, episode, user },
          job.payload.imageIds,
          Boolean(job.payload.overwrite),
          job.payload.engine || DEFAULT_CHAT_MODEL_ID,
          job.payload.model,
        ),
        { status: 202 },
      ),
    };
  }

  if (job.kind === "mask-chapter") {
    return {
      handled: true,
      response: json(
        await startChapterMask({
          series,
          episode,
          maskEngine: String(job.payload.engine || "auto"),
          expansion: Number(job.payload.expansion ?? 5),
          imageIds: job.payload.imageIds?.filter(
            (id) => !job.pages.some((p) => p.image_id === id && p.state === "completed"),
          ),
        }),
        { status: 202 },
      ),
    };
  }

  if (job.kind === "reslice") {
    return { handled: true, response: json(startReslice({ series, episode, user }, job.payload), { status: 202 }) };
  }

  if (job.kind === "page-proofread") {
    if (job.payload.followUpOf) {
      const hashes = Array.isArray(job.progress?.snapshot?.followUpImages)
        ? job.progress.snapshot.followUpImages.filter((hash: unknown) => typeof hash === "string")
        : [];
      const images = await Promise.all(hashes.map((hash: string) => readAsset(hash)));
      return {
        handled: true,
        response: json(
          startPageProofreadFollowUp({
            series,
            episode,
            user,
            parentJobId: String(job.payload.followUpOf),
            prompt: String(job.payload.prompt || job.progress?.prompt || ""),
            images,
          }),
          { status: 202 },
        ),
      };
    }
    const savedImageId = job.payload.imageId;
    if (!savedImageId) {
      throw new WorkflowError(
        "This page-proofread job has no saved page. Start a new proofread instead.",
        409,
      );
    }
    return {
      handled: true,
      response: json(
        startPageProofread({
          series,
          episode,
          imageId: savedImageId,
          model: {
            engine: job.payload.engine || DEFAULT_CHAT_MODEL_ID,
            model: job.payload.model || "",
          },
          snapshot: job.progress.snapshot,
          ...(job.payload.method === "localize" ? { localizeUser: requireChatUser(user) } : {}),
          mode: job.payload.mode === "raw" ? "raw" : "critique",
        }),
        { status: 202 },
      ),
    };
  }

  if (job.kind === "page-proofread-batch") {
    return {
      handled: true,
      response: json(
        await startChapterRawProofread({
          series,
          episode,
          model: { engine: job.payload.engine || DEFAULT_CHAT_MODEL_ID, model: job.payload.model || "" },
          imageIds: job.payload.imageIds,
          ...(job.payload.method === "localize" ? { localizeUser: requireChatUser(user) } : {}),
          completedIds: job.pages.filter((page) => page.state === "completed").map((page) => page.image_id),
        }),
        { status: 202 },
      ),
    };
  }

  if (
    ["translate", "proofread", "review", "selection", "reread", "suggest", "glossary-mine"].includes(
      job.kind,
    )
  ) {
    await assertEngineReady(job.payload.engine || DEFAULT_CHAT_MODEL_ID, job.payload.model);
  }

  if (job.kind === "source-translation") {
    return {
      handled: true,
      response: json(
        startSourceRetranslation(
          replayArgs<Parameters<typeof startSourceRetranslation>[0]>(
            job.payload,
            { series, episode, user },
            ["lineId", "expectedRevision"],
          ),
        ),
        { status: 202 },
      ),
    };
  }

  if (job.kind === "region-ocr") {
    return {
      handled: true,
      response: json(
        startRegionOcr(
          replayArgs<Parameters<typeof startRegionOcr>[0]>(
            job.payload,
            { series, episode, user },
            ["lineId"],
          ),
        ),
        { status: 202 },
      ),
    };
  }

  if (job.kind === "glossary-mine") {
    return {
      handled: true,
      response: json(
        await startGlossaryMine(
          replayArgs<Parameters<typeof startGlossaryMine>[0]>(job.payload, { series, episode, user }, []),
        ),
        { status: 202 },
      ),
    };
  }

  if (job.kind === "fill-missing") {
    return {
      handled: true,
      response: json(
        await startFillMissing(
          replayArgs<Parameters<typeof startFillMissing>[0]>(job.payload, { series, episode, user }, []),
        ),
        { status: 202 },
      ),
    };
  }

  if (job.kind === "suggest") {
    return {
      handled: true,
      response: json(
        await startSuggestAlternatives(
          replayArgs<Parameters<typeof startSuggestAlternatives>[0]>(
            job.payload,
            { series, episode, user },
            ["lineId"],
          ),
        ),
        { status: 202 },
      ),
    };
  }

  if (job.kind === "selection") {
    return {
      handled: true,
      response: json(
        enqueueRegionTranslate(
          replayArgs<Parameters<typeof enqueueRegionTranslate>[0]>(
            job.payload,
            { series, episode, user },
            ["imageId", "x", "y", "w", "h"],
          ),
        ),
        { status: 202 },
      ),
    };
  }

  if (job.kind === "review") {
    return {
      handled: true,
      response: json(
        {
          job: await startAiReview(
            replayArgs<Parameters<typeof startAiReview>[0]>(job.payload, { series, episode, user }, []),
          ),
        },
        { status: 202 },
      ),
    };
  }

  if (job.kind === "transcribe" || job.kind === "translate" || job.kind === "proofread") {
    if (job.kind === "transcribe" || job.kind === "translate") requireUpload(user);
    const completed = new Set(
      job.pages.filter((p: any) => p.state === "completed").map((p: any) => p.image_id),
    );
    const ids = [
      ...(await listImages(episode.id)),
      ...(job.kind === "proofread" ? [{ id: "unplaced" }] : []),
    ]
      .filter(
        (p) =>
          !completed.has(p.id) &&
          (!job.payload.imageIds?.length || job.payload.imageIds.includes(p.id)),
      )
      .map((p) => p.id);
    if (!ids.length) throw new WorkflowError("All requested pages completed");
    const common = { ...job.payload, imageIds: ids };
    const next =
      job.kind === "transcribe"
        ? startAiTranscribe(
            replayArgs<Parameters<typeof startAiTranscribe>[0]>(common, { series, episode, user }, ["imageIds"]),
          )
        : job.kind === "translate"
          ? startAiTranslate(
              replayArgs<Parameters<typeof startAiTranslate>[0]>(
                { ...common, replace: false },
                { series, episode, user },
                ["imageIds"],
              ),
            )
          : startAiProofread(
              replayArgs<Parameters<typeof startAiProofread>[0]>(common, { series, episode, user }, ["imageIds"]),
            );
    return { handled: true, response: json({ job: next }, { status: 202 }) };
  }

  if (["mask", "clean", "geometry"].includes(job.kind) && job.payload.request) {
    if (job.state === "running" || job.state === "queued") {
      throw new WorkflowError("Job is already running", 409);
    }
    return { handled: true, replayRequest: job.payload.request };
  }

  throw new WorkflowError("This older job has no resumable request. Start the operation again.");
}
