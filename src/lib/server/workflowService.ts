import { MAX_SLICE_HEIGHT, MIN_SLICE_HEIGHT, validSliceHeight, type ResliceSizing } from "../reslice";
import { suggestionOrigin } from "../textOrigin";
import { charRunFonts } from "../charStyles";
import { directorUnresolvedNote } from "../directorNotes";
import { censorDocId, type CensorData } from "../censor";
import { deleteRegions, deletedRegionPages, lastDeletion } from "./regionTrash";
import { maskInputs, currentMaskDiagnostics } from "../maskDiagnostics";
import { sfxEnglishChoices } from "../sfx";
import { isSourceSuggestion } from "../regionAi";
import { automaticRegionPolygon, bubbleFitPoints, needsBubbleFit } from "../regionGeometry";
import { contrastingText } from "./textContrast";
import { clampDetectConf, detectorSetupId, parseDetectorSetup } from "../detectorSetup";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { db, sqlite } from "./db";
import { lines, images, episodes } from "./db/schema";
import { listImages, listLines, listComments, toLine, toImage, getEpisodePreviewToken } from "./queries";
import { ensureOriginal, readWorkingOrOrig } from "./storage";
import {
  assetPath,
  getDoc,
  putDoc,
  previousSavedArtwork,
  readAsset,
  rejectPendingSuggestions,
  storeAsset,
  WorkflowError,
} from "./workflowStore";
import {
  DEFAULT_PREFERENCES,
  isBlankRegion,
  isIgnoredLine,
  DEFAULT_STYLE,
  pickStyle,
  STYLE_KEYS,
  styleKeys,
  PAGE_STEPS,
  pageArtwork,
  pageStepLabel,
  pageStepStamp,
  type PageData,
  type RegionData,
  type Preferences,
  type ReadinessIssue,
  type TextStyle,
} from "../workflow";
import { glossaryMismatches } from "../glossary";
import { activeRegionKinds, isBuiltinRegionKind, normalizeRegionKinds, regionKindFromLabel, regionKindLabel, type RegionKind } from "../regionCatalog";
import { LINE_TYPES } from "../types";
import { isCreditsPage } from "../credits";
import type { Episode, Series, ImageRow, LineRow } from "../types";
import { fitText, layoutKey, listFonts, validateStyle, regionPolygon, effectiveLayoutStyle } from "./typesetting";
import { effectiveTextRotation } from "../textRotation";
import { cleaningDeviceLabel, localOperation } from "./localWorker";
import { detectorDefaults, resolveDetector } from "./detectorConfig";
import { gpuClientStatus } from "./gpuMode";
import { presentGpuStatus } from "./computeDevices";
import { broadcast, withDeferredBroadcasts } from "./realtime";
import { storePageThumbnail } from "./pageThumbnail";
import { approveAllCleaning, completeOutstandingPages } from "./stepUndo";

/** Approve everything, then mark every step done on every page (stamped after the approvals). */
export function approveEverything(episodeId: string, userId: string) {
  return withDeferredBroadcasts(() => sqlite.transaction(() => {
    const result = {
      translations: approveAllTranslations(episodeId, userId),
      geometry: approveAllGeometry(episodeId),
      cleaning: approveAllCleaning(episodeId),
      layouts: keepCurrentLayouts(episodeId),
    };
    return { ...result, pages: completeOutstandingPages(episodeId).pages };
  })());
}

export function removePageRegions(episodeId: string, imageId: string | string[]): string[] {
  const imageIds = [...new Set(Array.isArray(imageId) ? imageId : [imageId])];
  const select = sqlite.prepare("SELECT id FROM lines WHERE episode_id=? AND image_id=?");
  const ids = imageIds.flatMap(id => (select.all(episodeId, id) as { id: string }[]).map(row => row.id));
  return deleteRegions(episodeId, ids, imageIds.length === 1 ? "Remove page regions" : "Remove regions on selected pages");
}

export function removeBlankRegions(episodeId: string): string[] {
  const ids = sqlite.transaction(() => {
    const candidates = db.select().from(lines).where(eq(lines.episodeId, episodeId)).all();
    const pendingSource = new Set((sqlite.prepare("SELECT DISTINCT line_id FROM suggestions WHERE episode_id=? AND state='pending' AND kind IN ('source-review','source-enquiry')")
      .all(episodeId) as { line_id: string }[]).map(s => s.line_id));
    return candidates.filter(line => isBlankRegion(line) && !pendingSource.has(line.id)).map((line) => line.id);
  })();
  return deleteRegions(episodeId, ids, "Remove blank regions");
}

export function approveAllGeometry(episodeId: string): number {
  return sqlite.transaction(() => {
    const candidates = db
      .select({ id: lines.id, sourceState: lines.sourceState, ignoreReason: lines.ignoreReason })
      .from(lines)
      .innerJoin(images, eq(lines.imageId, images.id))
      .where(and(eq(lines.episodeId, episodeId), eq(images.episodeId, episodeId)))
      .all();
    let approved = 0;
    for (const line of candidates) {
      if (isIgnoredLine(line)) continue;
      const doc = getDoc<RegionData>(`region:${line.id}`, {});
      if (doc.data.geometryApproved) continue;
      putDoc(episodeId, doc.id, { ...doc.data, geometryApproved: true }, doc.revision);
      approved += 1;
    }
    return approved;
  })();
}

export function approveAllTranslations(episodeId: string, userId: string): number {
  const ids = sqlite.transaction(() => {
    const candidates = db.select().from(lines).where(eq(lines.episodeId, episodeId)).all();
    const approved: string[] = [];
    const t = Date.now();
    for (const line of candidates) {
      if (isIgnoredLine(line)) continue;
      if (line.status === "approved") continue;
      if (!line.body.trim()) continue;
      sqlite
        .prepare(
          "UPDATE lines SET status='approved', updated_by=?, updated_at=? WHERE id=? AND episode_id=?",
        )
        .run(userId, t, line.id, episodeId);
      rejectPendingSuggestions(episodeId, line.id);
      approved.push(line.id);
    }
    return approved;
  })();
  for (const id of ids) {
    const updated = db.select().from(lines).where(eq(lines.id, id)).get();
    if (updated) broadcast(episodeId, { type: "line:upsert", line: toLine(updated) });
  }
  return ids.length;
}

export function keepCurrentLayouts(episodeId: string): number {
  return sqlite.transaction(() => {
    const episode = db.select().from(episodes).where(eq(episodes.id, episodeId)).get();
    if (!episode) return 0;
    const prefs = preferences(episodeId, episode.seriesId);
    const imgs = db
      .select()
      .from(images)
      .where(eq(images.episodeId, episodeId))
      .all()
      .map(toImage);
    let kept = 0;
    for (const img of imgs) {
      const page = getDoc<PageData>(`page:${img.id}`, {}).data;
      const pageLines = db
        .select()
        .from(lines)
        .where(and(eq(lines.episodeId, episodeId), eq(lines.imageId, img.id)))
        .all()
        .map(toLine);
      for (const line of pageLines) {
        if (isIgnoredLine(line)) continue;
        const doc = getDoc<RegionData>(`region:${line.id}`, {});
        const layout = doc.data.layout;
        if (!layout) continue;
        const style = resolveStyle(line, doc.data, episodeId, episode.seriesId);
        const key = layoutKey(
          line,
          doc.data,
          img,
          effectiveLayoutStyle(doc.data, style),
          effectiveDpi(page, img, prefs),
        );
        if (layout.key === key) continue;
        putDoc(
          episodeId,
          doc.id,
          { ...doc.data, layout: { ...layout, key } },
          doc.revision,
        );
        kept += 1;
      }
    }
    return kept;
  })();
}

export function preferences(episodeId: string, seriesId: string): Preferences {
  const s = getDoc<Partial<Preferences>>(`series:${seriesId}`, {}).data;
  const c = getDoc<Partial<Preferences>>(`chapter:${episodeId}`, {}).data;
  return {
    ...DEFAULT_PREFERENCES,
    ...s,
    ...c,
    lang: s.lang ?? DEFAULT_PREFERENCES.lang,
    direction: s.direction ?? DEFAULT_PREFERENCES.direction,
    pageMode: s.pageMode === "strip" ? "strip" : "pages",
    regionAi: s.regionAi ?? c.regionAi,
    rtdetrNeedsSecondOpinion: s.rtdetrNeedsSecondOpinion === true,
    // Series settings; a chapter copy only remains from before they were.
    detectorSetup: s.detectorSetup ?? c.detectorSetup,
    detectConf: s.detectConf ?? c.detectConf,
    regionKinds: s.regionKinds,
    // Series only.
    uploadSlice: s.uploadSlice,
    uploadUpscale: s.uploadUpscale,
    style: { ...s.style },
    styles: Object.fromEntries(
      styleKeys({ regionKinds: s.regionKinds, styles: s.styles }).map(
        (key) => [
          key,
          {
            ...s.style,
            ...s.styles?.[key],
          },
        ],
      ),
    ),
  };
}
export function resolveStyle(
  line: LineRow,
  region: RegionData,
  episodeId: string,
  seriesId: string,
): TextStyle {
  const s = getDoc<Partial<Preferences>>(`series:${seriesId}`, {}).data;
  return validateStyle({
    ...DEFAULT_STYLE,
    ...s.style,
    ...s.styles?.[line.lineType],
    ...pickStyle(region.style),
  });
}

export function seriesRegionKindIds(seriesId: string): string[] {
  const stored = getDoc<Partial<Preferences>>(`series:${seriesId}`, {}).data.regionKinds;
  return activeRegionKinds(stored).map((kind) => kind.id);
}

/** Built-in types stay valid so existing pages and transcription keep working. Series-added types are valid too. */
export function acceptedRegionKind(seriesId: string, id: string): boolean {
  return isBuiltinRegionKind(id) || seriesRegionKindIds(seriesId).includes(id);
}

export function saveSeriesRegionKinds(
  seriesId: string,
  expectedRevision: number,
  kinds: RegionKind[] | null,
) {
  const current = getDoc<Partial<Preferences>>(`series:${seriesId}`, {});
  const data = { ...current.data };
  if (kinds == null) delete data.regionKinds;
  else data.regionKinds = normalizeRegionKinds(kinds);
  return putDoc(null, current.id, data, expectedRevision);
}

/** Add one region type and store this region's style as that type's series default. */
export function saveStyleAsRegionType(
  seriesId: string,
  expectedRevision: number,
  label: string,
  style: Partial<TextStyle>,
) {
  const current = getDoc<Partial<Preferences>>(`series:${seriesId}`, {});
  const active = activeRegionKinds(current.data.regionKinds);
  // A name already in use replaces that type's style, the same as saving it as the type's
  // series default: other regions of that type keep their current look.
  const name = label.trim().replace(/\s+/g, " ").toLowerCase();
  const existing = active.find((item) => item.label.toLowerCase() === name);
  if (existing) {
    const doc = saveSeriesTypeSettings(seriesId, expectedRevision, { styles: { [existing.id]: style } });
    return { doc, kind: existing, replaced: true };
  }
  const kind = regionKindFromLabel(label, active);
  const kinds = normalizeRegionKinds([
    ...activeRegionKinds(current.data.regionKinds),
    kind,
  ]);
  const fonts = new Set(listFonts(seriesId).map((font) => font.id));
  const base = validateStyle({ ...current.data.style });
  const merged = validateStyle({ ...base, ...pickStyle(style) });
  if (merged.fontId && !fonts.has(merged.fontId))
    throw new WorkflowError("Choose a font available to this series");
  const doc = putDoc(
    null,
    current.id,
    {
      ...current.data,
      regionKinds: kinds,
      styles: { ...current.data.styles, [kind.id]: merged },
    },
    expectedRevision,
  );
  return { doc, kind, replaced: false };
}

function sameStyle(a: Partial<TextStyle>, b: Partial<TextStyle>) {
  return STYLE_KEYS.every((key) => a[key] === b[key] || JSON.stringify(a[key] ?? null) === JSON.stringify(b[key] ?? null));
}

/** Keep the look already on each region of this type. A series-style save must not rewrite their panels. */
function pinExistingTypeStyle(
  seriesId: string,
  lineType: string,
  previous: TextStyle,
  next: TextStyle,
) {
  const rows = sqlite
    .prepare(
      `SELECT l.id AS id, l.episode_id AS episodeId
       FROM lines l JOIN episodes e ON e.id = l.episode_id
       WHERE e.series_id = ? AND l.line_type = ?`,
    )
    .all(seriesId, lineType) as { id: string; episodeId: string }[];
  for (const row of rows) {
    const doc = getDoc<RegionData>(`region:${row.id}`, {});
    const frozen = doc.data.layout?.style
      ? validateStyle({ ...DEFAULT_STYLE, ...doc.data.layout.style,
          rotation: effectiveTextRotation(-(doc.data.geometryRotation ?? 0), doc.data.layout.style.rotation) })
      : validateStyle({ ...previous, ...pickStyle(doc.data.style) });
    if (sameStyle(frozen, next)) continue;
    if (sameStyle(pickStyle(doc.data.style), pickStyle(frozen))) continue;
    putDoc(row.episodeId, doc.id, { ...doc.data, style: pickStyle(frozen) }, doc.revision);
  }
}

function seriesTypeStyle(seriesId: string, lineType: string): TextStyle {
  const saved = getDoc<Partial<Preferences>>(`series:${seriesId}`, {}).data;
  return validateStyle({
    ...DEFAULT_STYLE,
    ...saved.style,
    ...saved.styles?.[lineType],
  });
}

/**
 * A region's saved style re-based on a new type: fields still matching the old type's
 * series default follow the new type, and fields that differ are kept. The Director's
 * automatic type corrections use this, so a correction does not discard a region's look.
 */
export function rebaseStyleForType(
  seriesId: string,
  style: Partial<TextStyle> | undefined,
  fromType: string,
  toType: string,
) {
  if (!style) return undefined;
  const previous = seriesTypeStyle(seriesId, fromType);
  const next: Partial<TextStyle> = { ...seriesTypeStyle(seriesId, toType) };
  for (const key of STYLE_KEYS)
    if (style[key] !== undefined && style[key] !== previous[key])
      (next as Record<string, unknown>)[key] = style[key];
  return pickStyle(next);
}

/**
 * A region's saved style after a type change: the new type's series default, as Reset to
 * Default gives. Fields the region had from fitting (auto-contrast colours) or from an older
 * default pinned onto it cannot be told apart from deliberate changes, so none carry over.
 */
export function restyleForType(
  seriesId: string,
  style: Partial<TextStyle> | undefined,
  _fromType: string,
  toType: string,
) {
  if (!style) return undefined;
  return pickStyle(seriesTypeStyle(seriesId, toType));
}

/** Keys a complete saved style may leave out: absent means "none" (no layer style, not stacked). */
const OPTIONAL_STYLE_KEYS = new Set<string>(["effects", "stacked", "stackSpacing"]);

function styleIsOwned(style: Partial<TextStyle> | undefined) {
  return !!style && STYLE_KEYS.every((key) => OPTIONAL_STYLE_KEYS.has(key) || style[key] !== undefined);
}

/** Copy the series default onto regions that do not yet have their own saved style. */
export function ensureOwnRegionStyles(
  seriesId: string,
  episodeId: string,
  rows: { id: string; lineType: string }[],
) {
  return withDeferredBroadcasts(() => {
    let stamped = 0;
    for (const row of rows) {
      const doc = getDoc<RegionData>(`region:${row.id}`, {});
      if (doc.data.styleFromSeries || styleIsOwned(doc.data.style)) continue;
      const layoutStyle = pickStyle(doc.data.layout?.style);
      if (layoutStyle.rotation !== undefined)
        layoutStyle.rotation = effectiveTextRotation(-(doc.data.geometryRotation ?? 0), layoutStyle.rotation);
      const style = pickStyle(validateStyle({
        ...seriesTypeStyle(seriesId, row.lineType),
        ...pickStyle(doc.data.style),
        ...layoutStyle,
      }));
      try {
        putDoc(episodeId, doc.id, { ...doc.data, style }, doc.revision);
        stamped++;
      } catch (e) {
        if (!(e instanceof WorkflowError) || e.status !== 409) throw e;
      }
    }
    return stamped;
  });
}

/** Replace unfitted regions of this type with the series default. Fitted text is refit separately. Locked layouts stay. */
export function applyDefaultToUnfitted(
  seriesId: string,
  episodeId: string,
  lineType: string,
  fittedIds: string[],
) {
  const keep = new Set(fittedIds);
  const style = pickStyle(seriesTypeStyle(seriesId, lineType));
  const rows = sqlite
    .prepare("SELECT id FROM lines WHERE episode_id=? AND line_type=?")
    .all(episodeId, lineType) as { id: string }[];
  let applied = 0;
  for (const row of rows) {
    if (keep.has(row.id)) continue;
    const doc = getDoc<RegionData>(`region:${row.id}`, {});
    if (doc.data.locked || sameStyle(pickStyle(doc.data.style), style)) continue;
    putDoc(episodeId, doc.id, { ...doc.data, style }, doc.revision);
    applied++;
  }
  return applied;
}

export function saveSeriesTypeSettings(
  seriesId: string,
  expectedRevision: number,
  input: {
    style?: Partial<TextStyle>;
    styles?: Partial<Record<string, Partial<TextStyle>>>;
  },
) {
  const current = getDoc<Partial<Preferences>>(`series:${seriesId}`, {});
  const fonts = new Set(listFonts(seriesId).map((font) => font.id));
  const style = validateStyle({ ...current.data.style, ...pickStyle(input.style) });
  if (style.fontId && !fonts.has(style.fontId))
    throw new WorkflowError("Choose a font available to this series");
  const styles: Preferences["styles"] = { ...current.data.styles };
  const incoming = input.styles ?? {};
  const saved = styles ?? {};
  // Series-added region types are valid keys too; a type that was removed keeps
  // its saved style so existing regions still load it.
  for (const [type, raw] of Object.entries(incoming)) {
    if (!acceptedRegionKind(seriesId, type) && !(type in saved))
      throw new WorkflowError("Invalid text category");
    const merged = validateStyle({
      ...style,
      ...(styles[type] ?? {}),
      ...pickStyle(raw),
    });
    if (merged.fontId && !fonts.has(merged.fontId))
      throw new WorkflowError("Choose a font available to this series");
    const previousType = validateStyle({
      ...DEFAULT_STYLE,
      ...current.data.style,
      ...current.data.styles?.[type],
    });
    if (!sameStyle(previousType, merged))
      pinExistingTypeStyle(seriesId, type, previousType, merged);
    styles[type] = merged;
  }
  // Keep every built-in type materialized, as before.
  for (const type of LINE_TYPES) {
    if (type in incoming || styles[type]) continue;
    const merged = validateStyle({
      ...style,
      ...(styles[type] ?? {}),
    });
    if (merged.fontId && !fonts.has(merged.fontId))
      throw new WorkflowError("Choose a font available to this series");
    styles[type] = merged;
  }
  return putDoc(
    null,
    current.id,
    { ...current.data, style, styles },
    expectedRevision,
  );
}

export function saveSeriesRegionAi(
  seriesId: string,
  expectedRevision: number,
  regionAi: NonNullable<Preferences["regionAi"]>,
) {
  const current = getDoc<Partial<Preferences>>(`series:${seriesId}`, {});
  return putDoc(null, current.id, { ...current.data, regionAi }, expectedRevision);
}

export function saveSeriesReadingPreferences(
  seriesId: string,
  expectedRevision: number,
  input: { lang?: unknown; direction?: unknown; pageMode?: unknown },
) {
  if (Object.keys(input).some(key => key !== "lang" && key !== "direction" && key !== "pageMode"))
    throw new WorkflowError("Save series format, language and reading direction separately from other settings");
  if ("lang" in input && input.lang !== "japanese" && input.lang !== "korean")
    throw new WorkflowError("Invalid language");
  if ("direction" in input && input.direction !== "rtl" && input.direction !== "ltr")
    throw new WorkflowError("Invalid reading direction");
  if ("pageMode" in input && input.pageMode !== "pages" && input.pageMode !== "strip")
    throw new WorkflowError("Invalid page mode");
  const doc = sqlite.transaction(() => {
    const current = getDoc<Partial<Preferences>>(`series:${seriesId}`, {});
    const saved = putDoc(null, current.id, { ...current.data, ...input }, expectedRevision);
    sqlite.prepare("UPDATE episodes SET revision=revision+1 WHERE series_id=?").run(seriesId);
    return saved;
  })();
  const chapters = sqlite.prepare("SELECT id FROM episodes WHERE series_id=?").all(seriesId) as { id: string }[];
  for (const chapter of chapters)
    broadcast(chapter.id, { type: "workflow:changed", id: doc.id, revision: doc.revision });
  return doc;
}

/**
 * Series processing for new uploads: slice to a page size, then upscale. Each is off when
 * unset. A fixed slice height is the final page height, after upscaling.
 */
export function saveSeriesUploadProcessing(
  seriesId: string,
  expectedRevision: number,
  input: { sizing?: unknown; maxHeight?: unknown; upscale?: unknown },
) {
  const sizing = input.sizing === "" || input.sizing == null ? undefined : input.sizing;
  if (sizing !== undefined && (typeof sizing !== "string" || !["pages", "strips", "custom", "2500", "4000"].includes(sizing)))
    throw new WorkflowError("Choose normal pages, 2,500 px, 4,000 px, a custom height or tall strips");
  const maxHeight = sizing === "custom" ? Number(input.maxHeight) : undefined;
  if (sizing === "custom" && !validSliceHeight(maxHeight))
    throw new WorkflowError(`Choose a whole-number slice height from ${MIN_SLICE_HEIGHT} to ${MAX_SLICE_HEIGHT}px`);
  const upscale = input.upscale === "" || input.upscale == null ? undefined : Number(input.upscale);
  if (upscale !== undefined && ![1, 2, 4].includes(upscale)) throw new WorkflowError("Upscale by 1, 2 or 4, or leave it off");
  const current = getDoc<Partial<Preferences>>(`series:${seriesId}`, {});
  return putDoc(null, current.id, {
    ...current.data,
    uploadSlice: sizing ? { sizing: sizing as ResliceSizing, ...(maxHeight ? { maxHeight } : {}) } : undefined,
    uploadUpscale: upscale as Preferences["uploadUpscale"],
  }, expectedRevision);
}

/** Series detection choices that apply to every chapter's Transcribe. */
export function saveSeriesDetectionPreferences(
  seriesId: string,
  expectedRevision: number,
  input: { rtdetrNeedsSecondOpinion?: unknown; detectorSetup?: unknown; detectConf?: unknown },
) {
  const keys = ["rtdetrNeedsSecondOpinion", "detectorSetup", "detectConf"];
  if (Object.keys(input).some((key) => !keys.includes(key)))
    throw new WorkflowError("Save series detection settings separately from other settings");
  let setupId: string | null | undefined;
  if ("detectorSetup" in input) {
    if (input.detectorSetup == null || input.detectorSetup === "") setupId = null;
    else {
      const setup = parseDetectorSetup(input.detectorSetup);
      if (!setup) throw new WorkflowError("Invalid detector setup");
      setupId = detectorSetupId(setup);
    }
  }
  let conf: number | null | undefined;
  if ("detectConf" in input) {
    if (input.detectConf == null || input.detectConf === "") conf = null;
    else {
      conf = clampDetectConf(input.detectConf) ?? undefined;
      if (conf === undefined) throw new WorkflowError("Invalid detection confidence");
    }
  }
  const chapters = sqlite.prepare("SELECT id FROM episodes WHERE series_id=?").all(seriesId) as { id: string }[];
  const doc = sqlite.transaction(() => {
    const current = getDoc<Partial<Preferences>>(`series:${seriesId}`, {});
    const data = { ...current.data };
    if ("rtdetrNeedsSecondOpinion" in input) {
      if (input.rtdetrNeedsSecondOpinion === true) data.rtdetrNeedsSecondOpinion = true;
      else delete data.rtdetrNeedsSecondOpinion;
    }
    if (setupId !== undefined) {
      if (setupId) data.detectorSetup = setupId;
      else delete data.detectorSetup;
    }
    if (conf !== undefined) {
      if (conf != null) data.detectConf = conf;
      else delete data.detectConf;
    }
    const saved = putDoc(null, current.id, data, expectedRevision);
    // Chapters saved before these were series settings drop their own copy,
    // so the series choice (or the admin default) is what every chapter runs.
    if (setupId !== undefined || conf !== undefined) {
      for (const chapter of chapters) {
        const own = getDoc<Partial<Preferences>>(`chapter:${chapter.id}`, {});
        const next = { ...own.data };
        if (setupId !== undefined) {
          delete next.detectorSetup;
          delete next.detector;
        }
        if (conf !== undefined) delete next.detectConf;
        if (Object.keys(next).length !== Object.keys(own.data).length)
          putDoc(chapter.id, own.id, next, own.revision);
      }
    }
    sqlite.prepare("UPDATE episodes SET revision=revision+1 WHERE series_id=?").run(seriesId);
    return saved;
  })();
  for (const chapter of chapters)
    broadcast(chapter.id, { type: "workflow:changed", id: doc.id, revision: doc.revision });
  return doc;
}

export function resetRegionStyles(
  episodeId: string,
  opts: { imageId?: string; clearChapter?: boolean } = {},
) {
  const rows = sqlite
    .prepare(
      "SELECT id,image_id FROM lines WHERE episode_id=? AND source_state!='ignored'",
    )
    .all(episodeId) as { id: string; image_id: string | null }[];
  let cleared = 0;
  let locked = 0;
  for (const row of rows) {
    if (opts.imageId && row.image_id !== opts.imageId) continue;
    const doc = getDoc<RegionData>(`region:${row.id}`, {});
    if (doc.data.locked) {
      locked += 1;
      continue;
    }
    if (doc.data.styleFromSeries && !doc.data.style) continue;
    // Mark the region as following its type's series style. Without this, the next studio
    // load (ensureOwnRegionStyles) would stamp the old fitted layout's style straight back,
    // e.g. the typeface of the type a region had before it was changed.
    putDoc(episodeId, doc.id, { ...doc.data, style: undefined, styleFromSeries: true }, doc.revision);
    cleared += 1;
  }
  let chapterCleared = false;
  if (opts.clearChapter) {
    const chapter = getDoc<Partial<Preferences>>(`chapter:${episodeId}`, {});
    if (chapter.data.styles && Object.keys(chapter.data.styles).length) {
      putDoc(
        episodeId,
        chapter.id,
        { ...chapter.data, styles: {} },
        chapter.revision,
      );
      chapterCleared = true;
    }
  }
  return { cleared, locked, chapterCleared };
}
export function applyCleaning(
  episodeId: string,
  imageId: string,
  expectedRevision: number,
) {
  const doc = getDoc<PageData>(`page:${imageId}`, {});
  if (!doc.data.cleaned)
    throw new WorkflowError("Run cleaning before applying a pass");
  return putDoc(
    episodeId,
    doc.id,
    {
      ...doc.data,
      cleanBase: doc.data.cleaned,
      cleaned: undefined,
      mask: undefined,
      strokes: undefined,
      expansion: undefined,
      maskApproved: false,
      cleanApproved: false,
      cleanMethod: undefined,
      backend: undefined,
    },
    expectedRevision,
  );
}

export async function ensurePageThumbnail(
  series: Series,
  episode: Episode,
  img: ImageRow,
) {
  const doc = getDoc<PageData>(`page:${img.id}`, {});
  if (doc.data.thumbnail && doc.data.thumbnailAt === img.updatedAt) return doc;
  const working = await readWorkingOrOrig(
    series.slug,
    episode.slug,
    img.filename,
  );
  if (!working) return doc;
  const thumbnail = await storePageThumbnail(working);
  return putDoc(
    episode.id,
    doc.id,
    { ...doc.data, thumbnail, thumbnailAt: img.updatedAt },
    doc.revision,
  );
}

export async function preparePage(
  series: Series,
  episode: Episode,
  img: ImageRow,
) {
  const doc = getDoc<PageData>(`page:${img.id}`, {});
  if (doc.data.prepared && doc.data.preparedAt === img.updatedAt) {
    if (doc.data.thumbnail && doc.data.thumbnailAt === img.updatedAt) return doc;
    const thumbnail = await storePageThumbnail(
      await readAsset(doc.data.prepared),
    );
    return putDoc(
      episode.id,
      doc.id,
      { ...doc.data, thumbnail, thumbnailAt: img.updatedAt },
      doc.revision,
    );
  }
  const original = await ensureOriginal(
    series.slug,
    episode.slug,
    img.filename,
  );
  const working = await readWorkingOrOrig(
    series.slug,
    episode.slug,
    img.filename,
  );
  if (!working)
    throw new WorkflowError(`Missing source: ${img.originalName}`, 404);
  const meta = await sharp(working).metadata();
  const preparedPng = await sharp(working).png().toBuffer();
  const [prepared, orig, thumbnail] = await Promise.all([
    storeAsset(preparedPng),
    storeAsset(
      await sharp(await readFile(original))
        .png()
        .toBuffer(),
    ),
    storePageThumbnail(preparedPng),
  ]);
  const current = await db
    .select()
    .from(images)
    .where(eq(images.id, img.id))
    .get();
  if (!current || current.updatedAt !== img.updatedAt)
    throw new WorkflowError("Page changed during preparation. Retry.", 409);
  return putDoc(
    episode.id,
    doc.id,
    {
      prepared,
      original: orig,
      thumbnail,
      thumbnailAt: img.updatedAt,
      preparedAt: img.updatedAt,
      dpi:
        doc.data.dpi ??
        (meta.density && meta.density >= 10 && meta.density <= 2400
          ? meta.density
          : (img.dpi ?? 72)),
      cleanApproved: false,
      maskApproved: false,
    },
    doc.revision,
  );
}
export function effectiveDpi(
  page: PageData,
  img: ImageRow,
  prefs: Preferences,
) {
  return prefs.dpi ?? page.dpi ?? img.dpi ?? 72;
}
export function readiness(
  series: Series,
  episode: Episode,
  imgs: ImageRow[],
  lns: LineRow[],
): ReadinessIssue[] {
  const issues: ReadinessIssue[] = [];
  const pageLabel = (img: ImageRow) =>
    img.pageNumber != null ? `Page ${img.pageNumber}` : `Page ${imgs.findIndex((row) => row.id === img.id) + 1}`;
  const regionLabel = (img: ImageRow, line: LineRow, pageLines: LineRow[]) => {
    const index = pageLines.findIndex((row) => row.id === line.id);
    return `${pageLabel(img)} · region ${index >= 0 ? index + 1 : line.sortOrder + 1}`;
  };
  const current = sqlite
    .prepare("SELECT numbering_stale FROM episodes WHERE id=?")
    .get(episode.id) as { numbering_stale: number };
  if (!imgs.length)
    issues.push({ code: "empty", message: "Upload pages first" });
  if (current.numbering_stale || imgs.some((p, i) => p.pageNumber !== i + 1))
    issues.push({
      code: "numbering",
      message: "Renumber pages in chapter order",
    });
  const prefs = preferences(episode.id, series.id);
  const kinds = activeRegionKinds(prefs.regionKinds);
  const comments = sqlite
    .prepare(
      `SELECT comments.id, comments.line_id AS lineId, comments.body, comments.correction
       FROM comments JOIN lines ON lines.id=comments.line_id WHERE lines.episode_id=?`,
    )
    .all(episode.id) as { id: string; lineId: string; body: string; correction: number }[];
  const fonts = new Set(
    listFonts(series.id)
      .filter((f) => existsSync(assetPath(f.hash)))
      .map((f) => f.id),
  );
  for (const img of imgs) {
    const p = getDoc<PageData>(`page:${img.id}`, {}).data;
    const pageLines = lns.filter((l) => l.imageId === img.id);
    const live = pageLines.filter((l) => !isIgnoredLine(l));
    if (!pageLines.length && !isCreditsPage(img))
      issues.push({
        code: "regions",
        severity: "warning",
        imageId: img.id,
        pageLabel: pageLabel(img),
        message:
          "No reviewed regions; add an ignore region for a page without text",
      });
    if (live.length && (!p.prepared || p.preparedAt !== img.updatedAt))
      issues.push({
        code: "prepared",
        imageId: img.id,
        pageLabel: pageLabel(img),
        message: "Prepared source changed; prepare this page again",
      });
    if (live.length && !p.cleanApproved)
      issues.push({
        code: "cleaning",
        imageId: img.id,
        pageLabel: pageLabel(img),
        message:
          "Review and approve cleaning (or explicitly approve source without cleaning)",
      });
    for (const line of live) {
      const add = (code: string, message: string) =>
        issues.push({
          code,
          message,
          imageId: img.id,
          lineId: line.id,
          pageLabel: pageLabel(img),
          regionLabel: regionLabel(img, line, live),
        });
      const rendering=getDoc<RegionData>(`region:${line.id}`,{}).data;
      if(rendering.renderEnabled===false) {
        if(rendering.directorRenderingReview&&!rendering.directorRenderingReview.reviewed)
          add("render-review","Review the Director decision to turn rendering off");
        continue;
      }
      if (!line.source?.trim() || line.sourceState !== "read")
        add("source", "Review unreadable source");
      if (!line.body.trim())
        add("translation", "English translation is missing");
      if (line.status !== "approved")
        add("review", "Approve the English translation");
      if (directorUnresolvedNote(line, rendering))
        add("director-unresolved", "Director couldn't apply the saved proofread here; enter the text by hand");
      const region = getDoc<RegionData>(`region:${line.id}`, {}).data;
      if (!region.geometryApproved)
        add("geometry", "Approve the bubble interior or text box");
      const style = resolveStyle(line, region, episode.id, series.id);
      if (!fonts.has(style.fontId)) {
        add("font", "Select an uploaded font");
        continue;
      }
      const layout = region.layout;
      if (!layout) add("layout", "Fit this text");
      else {
        if (
          layout.key !==
          layoutKey(line, region, img, effectiveLayoutStyle(region, style), effectiveDpi(p, img, prefs))
        )
          add(
            "stale",
            region.locked
              ? "Locked layout is stale; unlock and refit"
              : "Text layout is stale; refit",
          );
        if (layout.overflow)
          add("overflow", "Text does not fit at minimum size");
        else if (
          layout.size < (layout.style?.size ?? layout.size) - 0.01 &&
          !/sfx/i.test(regionKindLabel(line.lineType, kinds))
        )
          issues.push({
            code: "shrunk",
            severity: "warning",
            imageId: img.id,
            lineId: line.id,
            pageLabel: pageLabel(img),
            regionLabel: regionLabel(img, line, live),
            message: "Text was shrunk below its set size to fit",
          });
        if (layout.missingGlyphs.length)
          add("glyphs", `Font lacks: ${layout.missingGlyphs.join(" ")}`);
      }
    }
    const regions = pageLines.map((line) => ({
      id: line.id,
      data: getDoc<RegionData>(`region:${line.id}`, {}).data,
    }));
    const pageComments = comments.filter((comment) => pageLines.some((line) => line.id === comment.lineId));
    for (const step of PAGE_STEPS) {
      const stamp = pageStepStamp(
        step,
        p,
        pageLines,
        pageComments.map((comment) => ({ ...comment, correction: !!comment.correction })),
        regions,
      );
      if (p.completed?.[step] !== stamp)
        issues.push({
          code: "step-complete",
          imageId: img.id,
          pageLabel: pageLabel(img),
          message: `Mark this page complete in ${pageStepLabel(step)}`,
        });
    }
  }
  for (const line of lns.filter((l) => !l.imageId && !isIgnoredLine(l)))
    issues.push({
      code: "unplaced",
      lineId: line.id,
      message: "Assign this region to a page",
    });
  for (const line of lns.filter((l) => !isIgnoredLine(l))) {
    for (const term of glossaryMismatches(line.source || "", line.body, series.glossary || [])) {
      const img = imgs.find((row) => row.id === line.imageId);
      const pageLines = img ? lns.filter((row) => row.imageId === img.id && !isIgnoredLine(row)) : [];
      issues.push({
        code: "glossary",
        lineId: line.id,
        imageId: line.imageId ?? undefined,
        pageLabel: img ? pageLabel(img) : undefined,
        regionLabel: img ? regionLabel(img, line, pageLines) : undefined,
        severity: "warning",
        message: `Series term “${term.source}” should stay “${term.translation}”`,
      });
    }
  }
  return issues;
}
export async function workflowState(series: Series, episode: Episode) {
  const imgs = await listImages(episode.id);
  const lns = await listLines(episode.id);
  ensureOwnRegionStyles(series.id, episode.id, lns);
  return {
    images: imgs,
    comments: await listComments(episode.id),
    lines: lns,
    chapter: getDoc<Partial<Preferences>>(`chapter:${episode.id}`, {}),
    seriesDefaults: getDoc<Partial<Preferences>>(`series:${series.id}`, {}),
    preferences: preferences(episode.id, series.id),
    pages: Object.fromEntries(
      imgs.map((i) => {
        const doc = getDoc<PageData>(`page:${i.id}`, {});
        return [i.id, { ...doc, data: { ...doc.data,
          maskDiagnostics: currentMaskDiagnostics(doc.data, JSON.stringify(maskInputs(
            lns.filter(l => l.imageId === i.id), id => getDoc<RegionData>(`region:${id}`, {}),
          ))), previousArtwork: previousSavedArtwork(doc.id, doc.data) } }];
      }),
    ),
    regions: Object.fromEntries(
      lns.map((l) => [l.id, getDoc<RegionData>(`region:${l.id}`, {})]),
    ),
    /** Black boxes burned into proofreader images and censored exports. */
    censors: Object.fromEntries(
      imgs.map((i) => [i.id, getDoc<CensorData>(censorDocId(i.id), {})]),
    ),
    fonts: listFonts(series.id),
    suggestions: sqlite
      .prepare(
        "SELECT * FROM suggestions WHERE episode_id=? ORDER BY created_at DESC",
      )
      .all(episode.id),
    issues: await readiness(series, episode, imgs, lns),
    previewToken: await getEpisodePreviewToken(episode.id),
    /** The newest region deletion Undo can restore. */
    deletion: lastDeletion(episode.id),
    /** Pages whose deleted regions Ctrl+Z on that page can put back. */
    deletedRegionPages: deletedRegionPages(episode.id),
    gpu: presentGpuStatus(gpuClientStatus(cleaningDeviceLabel())),
    credits: series.credits ?? {},
    /** What "use the default" means in Chapter Settings, and which setups can run here. */
    detectorDefaults: detectorDefaults(),
    /** What Transcribe chapter would run now, after missing add-ons are dropped. */
    detection: resolveDetector(episode.id),
  };
}
export async function fitRegion(
  series: Series,
  episode: Episode,
  id: string,
  expected: number,
  opts: { resetStyle?: boolean; style?: Partial<TextStyle>; inheritStyle?: boolean; preserveStyle?: boolean; contrastArtwork?: string } = {},
) {
  const line = (await listLines(episode.id)).find((l) => l.id === id);
  if (!line) throw new WorkflowError("Region not found", 404);
  const img = (await listImages(episode.id)).find((i) => i.id === line.imageId);
  if (!img) throw new WorkflowError("Assign a page before fitting");
  const doc = getDoc<RegionData>(`region:${id}`, {});
  if (doc.revision !== expected)
    throw new WorkflowError("Geometry changed; refresh before fitting", 409);
  if (doc.data.locked)
    throw new WorkflowError("Unlock this layout before fitting");
  const p = getDoc<PageData>(`page:${img.id}`, {}).data;
  let data = { ...doc.data };
  if (!opts.preserveStyle) {
    if (opts.resetStyle) delete data.style;
    if (opts.style !== undefined) data.style = pickStyle(opts.style);
    if (opts.inheritStyle) data.styleFromSeries = true;
    else delete data.styleFromSeries;
  }
  const style = resolveStyle(line, data, episode.id, series.id);
  if ((!opts.preserveStyle || opts.contrastArtwork) && style.autoContrast !== false) {
    const background = opts.contrastArtwork || pageArtwork(p);
    const bytes = background ? await readAsset(background) : await readWorkingOrOrig(series.slug, episode.slug, img.filename);
    if (!bytes) throw new WorkflowError("Page image is missing");
    const polygon = regionPolygon(line, data, img).map(p => ({ x: p.x / img.width, y: p.y / img.height }));
    style.fill = await contrastingText(bytes, polygon);
    style.outline = style.fill === "#000000" ? "#ffffff" : "#000000";
    // Director keeps the region's font, transforms and inheritance. Store only
    // the sampled colours with the layout so its key matches the resolved style.
    if (opts.preserveStyle)
      data.style = { ...data.style, fill: style.fill, outline: style.outline };
  }
  if (!opts.preserveStyle) data = { ...data, style: opts.inheritStyle ? pickStyle(opts.style) : pickStyle(style) };
  const seriesFonts = listFonts(series.id);
  if (!seriesFonts.some((f) => f.id === style.fontId))
    throw new WorkflowError("Font does not belong to this series");
  if (charRunFonts(data.charRuns).some((id) => !seriesFonts.some((f) => f.id === id)))
    throw new WorkflowError("A character style uses a font that does not belong to this series");
  const layout = await fitText(
    line,
    data,
    img,
    style,
    effectiveDpi(p, img, preferences(episode.id, series.id)),
  );
  const latest = (await listLines(episode.id)).find((l) => l.id === id);
  if (latest?.revision !== line.revision)
    throw new WorkflowError("Text changed during fitting; retry", 409);
  return putDoc(episode.id, doc.id, { ...data, layout }, doc.revision);
}
export function renumberPages(episodeId: string) {
  sqlite.transaction(() => {
    const pages = sqlite
      .prepare(
        "SELECT id FROM images WHERE episode_id=? ORDER BY sort_order,created_at,id",
      )
      .all(episodeId) as { id: string }[];
    pages.forEach((p, i) =>
      sqlite
        .prepare("UPDATE images SET page_number=? WHERE id=?")
        .run(i + 1, p.id),
    );
    sqlite
      .prepare(
        "UPDATE episodes SET numbering_stale=0,revision=revision+1 WHERE id=?",
      )
      .run(episodeId);
  })();
  broadcast(episodeId, {
    type: "workflow:changed",
    id: `chapter:${episodeId}`,
    revision: 0,
  });
}
export function acceptSuggestion(
  episodeId: string,
  id: string,
  userId: string,
  decision: string,
  _force = false,
  /** One of a sound-effect suggestion's English alternatives, applied instead of all of them. */
  english?: string,
) {
  return sqlite.transaction(() => {
    const suggestion = sqlite
      .prepare("SELECT * FROM suggestions WHERE id=? AND episode_id=?")
      .get(id, episodeId) as
      | { line_id: string; state: string; base_revision: number; body: string; kind: string; translation: string; reason: string | null }
      | undefined;
    if (!suggestion) throw new WorkflowError("Suggestion not found", 404);
    if (suggestion.state !== "pending") return;
    const source = isSourceSuggestion(suggestion.kind);
    const paired = suggestion.kind === "source-review" && !!suggestion.translation;
    const previous = db.select().from(lines).where(and(eq(lines.id, suggestion.line_id), eq(lines.episodeId, episodeId))).get();
    if (!previous) throw new WorkflowError("Region not found", 404);
    const sourceChanged = source && previous.source !== suggestion.body;
    const applyPairedEnglish = paired;
    const origin = suggestionOrigin(suggestion.kind, suggestion.reason, applyPairedEnglish);
    const assignment = source
      ? `source=?,source_state='read',ocr_confidence=NULL${applyPairedEnglish ? ",body=?" : ""}`
      : "body=?";
    let textValues = applyPairedEnglish ? [suggestion.body, suggestion.translation] : [suggestion.body];
    // The text keeps the name of the model the suggestion came from; '' when its reason names none.
    const origins = source ? `,source_by=?${applyPairedEnglish ? ",body_by=?" : ""}` : ",body_by=?";
    const originValues = source ? [origin.source ?? "", ...(applyPairedEnglish ? [origin.body ?? ""] : [])] : [origin.body ?? ""];
    if (english !== undefined && decision === "accept") {
      const choices = source
        ? sfxEnglishChoices(suggestion.body, suggestion.translation, previous.lineType)
        : sfxEnglishChoices(previous.source ?? "", suggestion.body, previous.lineType);
      if (!choices.includes(english) || (source && !applyPairedEnglish))
        throw new WorkflowError("Choose one of this suggestion's English alternatives");
      textValues = source ? [suggestion.body, english] : [english];
    }
    if (decision === "accept") {
      sqlite
        .prepare(
          `UPDATE lines SET ${assignment}${origins},status='needs_work',updated_by=?,updated_at=? WHERE id=? AND episode_id=?`,
        )
        .run(
          ...textValues,
          ...originValues,
          userId,
          Date.now(),
          suggestion.line_id,
          episodeId,
        );
    }
    sqlite
      .prepare("UPDATE suggestions SET state=? WHERE id=?")
      .run(decision === "accept" ? "accepted" : "rejected", id);
    if (decision === "accept")
      sqlite.prepare(`UPDATE suggestions SET state='rejected' WHERE episode_id=? AND line_id=? AND state='pending' AND kind ${source ? "IN" : "NOT IN"} ('source-review','source-enquiry')`)
        .run(episodeId, suggestion.line_id);
    broadcast(episodeId, {
      type: "suggestion:changed",
      lineId: suggestion.line_id,
    });
    if (decision === "accept") {
      const updated = db.select().from(lines).where(eq(lines.id, suggestion.line_id)).get()!;
      broadcast(episodeId, { type: "line:upsert", line: toLine(updated) });
      if (source && sourceChanged && !paired) return { lineId: updated.id, expectedRevision: updated.revision };
    }
  })();
}

export async function typesetRegions(
  series: Series,
  episode: Episode,
  pages: ImageRow[],
  targets: LineRow[],
  signal: AbortSignal,
  progress: (result: {
    completed: number;
    skipped: number;
    total: number;
    errors: string[];
  }) => void,
  operation = localOperation,
  opts: { savedStyle?: boolean; preserveStyle?: boolean; contrastArtwork?: string } = {},
) {
  const geometryLines = opts.savedStyle ? [] : await listLines(episode.id);
  const errors: string[] = [];
  let completed = 0,
    skipped = 0;
  for (const line of targets) {
    if (signal.aborted) throw new Error("Cancelled");
    await (async () => {
      try {
        let region = getDoc<RegionData>(`region:${line.id}`, {});
        if (region.data.locked || region.data.renderEnabled===false) {
          skipped++;
          return;
        }
        const img = pages.find((p) => p.id === line.imageId)!;
        const page = getDoc<PageData>(`page:${img.id}`, {});
        if (!page.data.prepared || page.data.preparedAt !== img.updatedAt)
          throw new Error("Prepare this page first");
        // Check saved interiors too: earlier detections may span connected bubbles.
        if (!opts.savedStyle) {
          const existing = !needsBubbleFit(line, region.data);
          const result = await operation(
            {
              cmd: "geometry",
              path: assetPath(page.data.prepared),
              method: existing ? "split" : "opencv",
              kind: region.data.detectionKind,
              polygon: existing ? region.data.polygon : undefined,
              box: [line.x, line.y, line.w, line.h],
              points: existing ? undefined : bubbleFitPoints(line),
              neighbors: geometryLines.filter((other) => other.imageId === line.imageId && other.id !== line.id).flatMap((other) => other.x != null && other.y != null && other.w != null && other.h != null ? [[other.x, other.y, other.w, other.h]] : []),
            },
            signal,
          );
          if (signal.aborted) throw new Error("Cancelled");
          const current = (await listImages(episode.id)).find(
            (p) => p.id === img.id,
          );
          const currentLine = (await listLines(episode.id)).find(
            (l) => l.id === line.id,
          );
          if (
            current?.updatedAt !== img.updatedAt ||
            currentLine?.revision !== line.revision
          )
            throw new Error("Page or text changed; retry");
          const found = Array.isArray(result.polygon) && result.polygon.length >= 3;
          const polygon = existing && !result.split ? region.data.polygon :
            automaticRegionPolygon(line, result.polygon);
          if (!existing || result.split) region = putDoc(
            episode.id,
            region.id,
            {
              ...region.data,
              polygon,
              geometryConfidence: found && polygon === result.polygon ? result.confidence : 0,
              geometryApproved: false,
            },
            region.revision,
          );
        }
        if (opts.savedStyle) {
          const currentLine = (await listLines(episode.id)).find(l => l.id === line.id);
          if (currentLine?.revision !== line.revision || currentLine?.lineType !== line.lineType)
            throw new Error('Text or region type changed; retry');
          // Replace appearance overrides with series defaults, retaining each
          // region's placement transforms and all saved geometry/masks.
          const style: Partial<TextStyle> = {};
          for (const key of ['rotation', 'skewX', 'skewY', 'warpStyle', 'warpBend', 'warpHorizontal', 'warpVertical', 'warpOrientation'] as const) {
            const value = region.data.style?.[key];
            if (value !== undefined) Object.assign(style, { [key]: value });
          }
          await fitRegion(series, episode, line.id, region.revision, { style, inheritStyle: true });
        } else await fitRegion(series, episode, line.id, region.revision, {
          preserveStyle: opts.preserveStyle,
          contrastArtwork: opts.contrastArtwork,
        });
        completed++;
      } catch (e) {
        errors.push(
          `${line.id}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    })();
    progress({
      completed,
      skipped,
      total: targets.length,
      errors: [...errors],
    });
  }
  return { completed, skipped, total: targets.length, errors };
}


export function acceptTranslationSuggestions(episodeId: string, userId: string, imageId?: string, force = false) {
  if (imageId !== undefined && !sqlite.prepare("SELECT id FROM images WHERE id=? AND episode_id=?").get(imageId, episodeId))
    throw new WorkflowError("Page not found", 404);
  return sqlite.transaction(() => {
    const pending = sqlite.prepare(
      "SELECT id,line_id,base_revision FROM suggestions WHERE episode_id=? AND kind='translation' AND state='pending' AND (? IS NULL OR line_id IN (SELECT id FROM lines WHERE image_id=? AND episode_id=?)) ORDER BY created_at DESC,id DESC"
    ).all(episodeId, imageId ?? null, imageId ?? null, episodeId) as { id: string; line_id: string; base_revision: number }[];
    const chosen = new Map<string, { id: string; base_revision: number; revision: number }>();
    for (const suggestion of pending) {
      const current = sqlite.prepare("SELECT revision FROM lines WHERE id=? AND episode_id=?")
        .get(suggestion.line_id, episodeId) as { revision: number } | undefined;
      if (!current) continue;
      const existing = chosen.get(suggestion.line_id);
      if (!existing) {
        chosen.set(suggestion.line_id, { id: suggestion.id, base_revision: suggestion.base_revision, revision: current.revision });
        continue;
      }
      const existingMatch = existing.base_revision === existing.revision;
      const nextMatch = suggestion.base_revision === current.revision;
      if (!existingMatch && nextMatch)
        chosen.set(suggestion.line_id, { id: suggestion.id, base_revision: suggestion.base_revision, revision: current.revision });
    }
    let accepted = 0;
    for (const suggestion of chosen.values()) {
      acceptSuggestion(episodeId, suggestion.id, userId, "accept", force);
      accepted++;
    }
    return { accepted, skipped: pending.length - accepted };
  })();
}
