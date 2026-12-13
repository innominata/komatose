/** A series' transcription set, as font readers join it. */
import { MAX_TRANSCRIPTION_MODELS, regionAiSettings } from "../regionAi";
import type { Preferences } from "../workflow";
import { fontReader } from "./fontReaders";
import { activeModelUses } from "./modelUsage";
import { effectiveDefault } from "./modelDefaultStore";
import { findRegistryRow } from "./modelRegistryStore";
import { saveSeriesRegionAi } from "./workflowService";
import { getDoc, WorkflowError } from "./workflowStore";

export function seriesTranscriptionSet(seriesId: string) {
  const doc = getDoc<Partial<Preferences>>(`series:${seriesId}`, {});
  const settings = regionAiSettings(doc.data.regionAi);
  return {
    saved: settings.transcriptionModels,
    /** What Transcribe reads with: the saved set, or the Transcribe default when none is saved. */
    effective: settings.transcriptionModels.length ? settings.transcriptionModels : [effectiveDefault("transcribe")].filter(Boolean),
    preferred: settings.preferredTranscription ?? null,
    revision: doc.revision,
  };
}

/**
 * Add a reader to the series set (seeding it with the Transcribe default when the series
 * follows the default) and, by default, make its spelling the series' preferred one.
 * The reader passes the Read Text check first, so the set never holds a reader that cannot run.
 */
export async function addReaderToTranscriptionSet(seriesId: string, readerId: string, preferred = true) {
  const reader = fontReader(readerId);
  if (!reader) throw new WorkflowError("Font reader not found", 404);
  const row = findRegistryRow(reader.id);
  if (!row) throw new WorkflowError("The reader is not in the model list yet; reload and try again", 409);
  const { ensureDefaultQualification } = await import("./modelQualification");
  await ensureDefaultQualification(row, "vision");
  const current = seriesTranscriptionSet(seriesId);
  const ids = [reader.id, ...current.effective.filter((id) => id !== reader.id)].slice(0, MAX_TRANSCRIPTION_MODELS);
  const doc = getDoc<Partial<Preferences>>(`series:${seriesId}`, {});
  const regionAi = { ...(doc.data.regionAi ?? {}), transcriptionModels: ids,
    ...(preferred ? { preferredTranscription: reader.id } : {}) } as NonNullable<Preferences["regionAi"]>;
  saveSeriesRegionAi(seriesId, doc.revision, regionAi);
  return seriesTranscriptionSet(seriesId);
}

export function assertReaderUnused(readerId: string) {
  if (activeModelUses(readerId) > 0) throw new WorkflowError("A chapter job is reading with this reader; wait for it to finish", 409);
}

export async function stopReaderServer(readerId: string) {
  const { listReviewServerStatuses, operateReviewServer, waitReviewOperation } = await import("./localReview");
  const status = (await listReviewServerStatuses()).find((server) => server.id === readerId);
  if (!status || status.state === "stopped") return;
  operateReviewServer(readerId, "stop");
  await waitReviewOperation(readerId);
}
