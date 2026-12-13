import { sqlite } from "./db";

/**
 * Name the origin of a line's text after a write. A write that changes the text and
 * leaves the label as it was clears it (see db/textOrigins.ts), so text that keeps its
 * origin (a reformat, a split) names it again here. Neither bumps the line's revision.
 */
export function setTextOrigin(lineId: string, origin: { source?: string; body?: string }) {
  if (origin.source === undefined && origin.body === undefined) return;
  sqlite.prepare("UPDATE lines SET source_by=COALESCE(?,source_by),body_by=COALESCE(?,body_by) WHERE id=?")
    .run(origin.source ?? null, origin.body ?? null, lineId);
}
