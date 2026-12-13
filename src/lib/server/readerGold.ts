import { sqlite } from "./db";
import {
  goldCropKey, matchItemsToLines, sameGoldCrop, parseProofreaderItems, type GoldLineInput, type GoldTier,
} from "../readerGold";

/**
 * Gold labels for a series font reader: what each region's lettering actually says.
 *
 * Only one proofreader's raw page replies are evidence (for Rabbit Garden, Claude Web as
 * proofreader-c; smaller proofreader models misread too often). The saved source is used
 * only to work out which region a reply item belongs to. A region a person or Claude has
 * checked by reading its crop is `verified` and wins until the region is moved.
 */

export const DEFAULT_GOLD_PROOFREADER = "proofreader-c";

export type GoldReason =
  | "reply" // a close match to a reply item
  | "verified" // checked by reading the crop
  | "weak-match" // a reply item matched, but not closely enough to trust
  | "no-item" // the page has a reply, but no item matched this region
  | "no-reply"; // the page has no reply from the gold proofreader

export type GoldEntry = {
  lineId: string;
  episodeId: string;
  chapter: string;
  chapterOrder: number;
  imageId: string | null;
  page: number;
  box: { x: number; y: number; w: number; h: number };
  lineType: string;
  saved: string;
  reply?: string;
  score?: number;
  tier: GoldTier;
  reason: GoldReason;
  /** The training and test label: present for trusted and verified regions only. */
  label?: string;
  note?: string;
  /** A verification exists but the region has moved since. */
  stale?: boolean;
};

type Reply = { jobId: string; items: string[]; script: Map<string, string>; at: number };

/** The latest completed raw reply per page from one proofreader engine. Follow-up answers are not readings. */
export function goldReplies(seriesId: string, engine = DEFAULT_GOLD_PROOFREADER): Map<string, Reply> {
  const rows = sqlite.prepare(`SELECT j.id, j.payload, j.progress, j.updated_at FROM workflow_jobs j
    JOIN episodes e ON e.id=j.episode_id
    WHERE e.series_id=? AND j.kind='page-proofread' AND j.state='completed'
      AND json_extract(j.payload,'$.engine')=?
    ORDER BY j.updated_at`).all(seriesId, engine) as { id: string; payload: string; progress: string; updated_at: number }[];
  const replies = new Map<string, Reply>();
  for (const row of rows) {
    let payload: { imageId?: string };
    let progress: { critique?: string; followUp?: boolean; snapshot?: { script?: { id?: string; source?: string }[] } };
    try {
      payload = JSON.parse(row.payload);
      progress = JSON.parse(row.progress);
    } catch {
      continue;
    }
    if (!payload.imageId || progress.followUp || !progress.critique?.trim()) continue;
    const items = parseProofreaderItems(progress.critique);
    if (!items.length) continue;
    const script = new Map<string, string>();
    for (const entry of progress.snapshot?.script ?? [])
      if (entry?.id && typeof entry.source === "string") script.set(entry.id, entry.source);
    replies.set(payload.imageId, { jobId: row.id, items, script, at: row.updated_at });
  }
  return replies;
}

type LineRow = {
  id: string; episode_id: string; title: string; chapter_order: number; image_id: string | null; page: number | null;
  x: number | null; y: number | null; w: number | null; h: number | null; line_type: string; source: string;
};
type VerifiedRow = { line_id: string; crop: string; text: string; note: string };

/** Every readable region of the series with its gold tier, in chapter, page and reading order. */
export function seriesGold(seriesId: string, opts: { engine?: string; episodeIds?: string[] } = {}): GoldEntry[] {
  const lines = (sqlite.prepare(`SELECT l.id, l.episode_id, e.title, e.sort_order AS chapter_order, l.image_id,
      i.sort_order AS page, l.x, l.y, l.w, l.h, l.line_type, l.source
    FROM lines l JOIN episodes e ON e.id=l.episode_id LEFT JOIN images i ON i.id=l.image_id
    WHERE e.series_id=? AND l.source_state<>'ignored' AND l.image_id IS NOT NULL AND l.w>0 AND l.h>0
    ORDER BY e.sort_order, i.sort_order, l.sort_order`).all(seriesId) as LineRow[])
    .filter((line) => !opts.episodeIds || opts.episodeIds.includes(line.episode_id));
  const replies = goldReplies(seriesId, opts.engine);
  const verified = new Map((sqlite.prepare("SELECT line_id, crop, text, note FROM reader_gold WHERE series_id=?")
    .all(seriesId) as VerifiedRow[]).map((row) => [row.line_id, row]));
  const byPage = new Map<string, LineRow[]>();
  for (const line of lines) {
    const page = byPage.get(line.image_id!) ?? [];
    page.push(line);
    byPage.set(line.image_id!, page);
  }
  const matches = new Map<string, ReturnType<typeof matchItemsToLines>[number]>();
  for (const [imageId, pageLines] of byPage) {
    const reply = replies.get(imageId);
    if (!reply) continue;
    const inputs: GoldLineInput[] = pageLines.map((line) => ({
      id: line.id, source: line.source, snapshotSource: reply.script.get(line.id),
    }));
    for (const match of matchItemsToLines(reply.items, inputs)) matches.set(match.lineId, match);
  }
  return lines.map((line) => {
    const entry: GoldEntry = {
      lineId: line.id, episodeId: line.episode_id, chapter: line.title, chapterOrder: line.chapter_order,
      imageId: line.image_id, page: line.page ?? 0,
      box: { x: line.x ?? 0, y: line.y ?? 0, w: line.w ?? 0, h: line.h ?? 0 },
      lineType: line.line_type, saved: line.source, tier: "disputed",
      reason: replies.has(line.image_id!) ? "no-item" : "no-reply",
    };
    const match = matches.get(line.id);
    if (match) {
      entry.reply = match.item;
      entry.score = match.score;
      entry.reason = match.trusted ? "reply" : "weak-match";
      if (match.trusted) {
        entry.tier = "trusted";
        entry.label = match.item;
      }
    }
    const check = verified.get(line.id);
    if (check) {
      if (sameGoldCrop(check.crop, line.image_id, line)) {
        entry.tier = "verified";
        entry.reason = "verified";
        entry.label = check.text;
        entry.note = check.note;
      } else entry.stale = true;
    }
    return entry;
  });
}

/** Records what a region's crop actually says. An empty text clears the check. */
export function verifyGold(seriesId: string, lineId: string, text: string,
  opts: { origin: "reply" | "saved" | "edited"; note?: string; by?: string }) {
  const line = sqlite.prepare(`SELECT l.image_id, l.x, l.y, l.w, l.h FROM lines l JOIN episodes e ON e.id=l.episode_id
    WHERE l.id=? AND e.series_id=?`).get(lineId, seriesId) as
    { image_id: string | null; x: number | null; y: number | null; w: number | null; h: number | null } | undefined;
  if (!line) throw new Error("Region not found in this series");
  const value = text.normalize("NFC").trim();
  if (!value) {
    sqlite.prepare("DELETE FROM reader_gold WHERE line_id=?").run(lineId);
    return;
  }
  sqlite.prepare(`INSERT INTO reader_gold(line_id, series_id, crop, text, origin, note, verified_by, updated_at)
    VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(line_id) DO UPDATE SET crop=excluded.crop, text=excluded.text, origin=excluded.origin,
      note=excluded.note, verified_by=excluded.verified_by, updated_at=excluded.updated_at`)
    .run(lineId, seriesId, goldCropKey(line.image_id, line), value, opts.origin, (opts.note ?? "").slice(0, 2000),
      opts.by ?? "", Date.now());
}

export type GoldChapterSummary = { episodeId: string; chapter: string; order: number } & Record<GoldTier, number>;

/** Tier counts per chapter, in chapter order. */
export function goldSummary(entries: GoldEntry[]): GoldChapterSummary[] {
  const chapters = new Map<string, GoldChapterSummary>();
  for (const entry of entries) {
    const row = chapters.get(entry.episodeId) ??
      { episodeId: entry.episodeId, chapter: entry.chapter, order: entry.chapterOrder, trusted: 0, disputed: 0, verified: 0 };
    row[entry.tier]++;
    chapters.set(entry.episodeId, row);
  }
  return [...chapters.values()].sort((a, b) => a.order - b.order);
}
