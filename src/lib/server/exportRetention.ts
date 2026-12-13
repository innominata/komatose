import type Database from "better-sqlite3";

const LIVE = new Set(["running", "queued", "cancelling"]);

export type ExportJobFields = {
  format: string;
  draft: boolean;
  quality: number;
  includeMetadata: boolean;
  /** Censor boxes painted over the pages. One zip of each kind is kept per chapter. */
  censored: boolean;
};

/** Fields the editor needs after the zip exists. The chapter snapshot stays in memory for this process only. */
export function exportJobPayload(input: {
  format?: unknown;
  draft?: unknown;
  quality?: unknown;
  includeMetadata?: unknown;
  censored?: unknown;
}): ExportJobFields {
  return {
    format: typeof input.format === "string" && input.format ? input.format : "png",
    draft: !!input.draft,
    quality: Number.isInteger(input.quality) ? (input.quality as number) : 95,
    includeMetadata: input.includeMetadata === true,
    censored: input.censored === true,
  };
}

function artifactHash(progress: string | null): string {
  try {
    const parsed = JSON.parse(progress || "{}") as { artifact?: unknown };
    return typeof parsed.artifact === "string" ? parsed.artifact : "";
  } catch {
    return "";
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Keep one export job per chapter and censoring variant (the job just finished, or otherwise the newest).
 * Other finished exports are deleted. In-flight exports are left alone.
 * Returns zip hashes and job ids that were deleted.
 */
export function pruneExportJobs(
  db: Database.Database,
  opts: { episodeId?: string; keepJobId?: string } = {},
): { hashes: string[]; jobIds: string[] } {
  const rows = (
    opts.episodeId
      ? db
          .prepare(
            "SELECT id, episode_id, state, payload, progress, created_at FROM workflow_jobs WHERE kind='export' AND episode_id=? ORDER BY created_at DESC, id DESC",
          )
          .all(opts.episodeId)
      : db
          .prepare(
            "SELECT id, episode_id, state, payload, progress, created_at FROM workflow_jobs WHERE kind='export' ORDER BY created_at DESC, id DESC",
          )
          .all()
  ) as {
    id: string;
    episode_id: string;
    state: string;
    payload: string;
    progress: string;
    created_at: number;
  }[];
  // A censored and an uncensored zip are separate deliverables; keep the newest of each.
  const variant = (row: { episode_id: string; payload: string }) =>
    `${row.episode_id}:${safeParse(row.payload).censored ? "censored" : "full"}`;
  const keep = new Map<string, string>();
  if (opts.keepJobId) {
    const pinned = rows.find((row) => row.id === opts.keepJobId);
    if (pinned) keep.set(variant(pinned), pinned.id);
  }
  const drop: string[] = [];
  const hashes: string[] = [];
  const slim = db.prepare("UPDATE workflow_jobs SET payload=? WHERE id=?");
  for (const row of rows) {
    const key = variant(row);
    if (!keep.has(key)) keep.set(key, row.id);
    if (row.id === keep.get(key)) {
      slim.run(JSON.stringify(exportJobPayload(safeParse(row.payload))), row.id);
      continue;
    }
    if (LIVE.has(row.state)) continue;
    drop.push(row.id);
    const hash = artifactHash(row.progress);
    if (hash) hashes.push(hash);
  }
  for (const ids of chunk(drop, 400)) {
    const marks = ids.map(() => "?").join(",");
    db.prepare(`DELETE FROM job_pages WHERE job_id IN (${marks})`).run(...ids);
    db.prepare(`DELETE FROM workflow_jobs WHERE id IN (${marks})`).run(...ids);
  }
  return { hashes, jobIds: drop };
}

function safeParse(payload: string): ExportJobFields {
  try {
    return exportJobPayload(JSON.parse(payload || "{}"));
  } catch {
    return exportJobPayload({});
  }
}
