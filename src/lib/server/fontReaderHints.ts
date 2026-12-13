import sharp from 'sharp';
import { isFontReaderId, type FontReaderId } from '../localReviewModels';
import type { OcrLang } from '../types';
import { regionAiSettings } from '../regionAi';
import { regionRectangle } from '../regionGeometry';
import { bubbleFromNorm } from './bubbles';
import { localTranscriptionReading, withLocalReview } from './localReview';
import { transcriptionModelIds } from './ocrConsensus';
import { detectLetteringMask, transcribeBubbleCrop } from './reviewMask';
import { preferences } from './workflowService';

export type FontReaderReading = { lineId: string; source: string; confidence?: number; sure?: boolean };
export type FontReaderHints = { model: string; readings: FontReaderReading[] };

type Region = { id: string; x: number | null; y: number | null; w: number | null; h: number | null };

/** The series' font reader, when one is in its transcription set: its preferred reader first. */
export function seriesFontReader(seriesId: string, episodeId: string): string | undefined {
  const settings = regionAiSettings(preferences(episodeId, seriesId).regionAi);
  const ids = transcriptionModelIds(settings.transcriptionModels);
  const preferred = settings.preferredTranscription;
  if (preferred && isFontReaderId(preferred) && ids.includes(preferred)) return preferred;
  return ids.find(isFontReaderId);
}

/**
 * Reads each region with the series' font reader, exactly as Transcribe crops it (the page's
 * lettering mask, then the masked region), so the localizer can weigh what a reader trained
 * on this font saw. Returns null without a font reader; a reader failure never blocks localizing.
 */
export async function fontReaderHints(opts: {
  seriesId: string; episodeId: string; raw: Buffer; regions: Region[]; lang?: OcrLang; signal: AbortSignal;
  read?: (model: string, crop: Buffer, signal: AbortSignal) => Promise<{ source: string; confidence?: number; sure?: boolean }>;
  mask?: (raw: Buffer, regions: ReturnType<typeof regionRectangle>[], signal: AbortSignal) => Promise<Buffer | undefined>;
}): Promise<FontReaderHints | null> {
  const model = seriesFontReader(opts.seriesId, opts.episodeId);
  if (!model) return null;
  const boxed = opts.regions.filter((region) => region.x != null && region.y != null && (region.w ?? 0) > 0 && (region.h ?? 0) > 0);
  if (!boxed.length) return { model, readings: [] };
  const read = opts.read ?? ((id, crop, signal) => withLocalReview((inner) => localTranscriptionReading(id as FontReaderId, crop, inner, opts.lang), signal));
  const { width = 0, height = 0 } = await sharp(opts.raw).metadata();
  let mask: Buffer | undefined;
  try {
    const shapes = boxed.map((region) => regionRectangle({ x: region.x!, y: region.y!, w: region.w!, h: region.h! }));
    mask = opts.mask ? await opts.mask(opts.raw, shapes, opts.signal) : await detectLetteringMask(opts.raw, shapes, 3, opts.signal);
  } catch (error) {
    if (opts.signal.aborted) throw error;
  }
  const readings: FontReaderReading[] = [];
  for (const region of boxed) {
    opts.signal.throwIfAborted();
    try {
      const bubble = bubbleFromNorm(width, height, region.x!, region.y!, region.w!, region.h!);
      if (bubble.width < 4 || bubble.height < 4) continue;
      const crop = await transcribeBubbleCrop(opts.raw, bubble, opts.signal, mask);
      const result = await read(model, crop, opts.signal);
      readings.push({
        lineId: region.id,
        source: result.source.trim(),
        ...(typeof result.confidence === 'number' && Number.isFinite(result.confidence) ? { confidence: result.confidence } : {}),
        ...(typeof result.sure === 'boolean' ? { sure: result.sure } : {}),
      });
    } catch (error) {
      if (opts.signal.aborted) throw error;
      console.warn(`[localize] font reader ${model} could not read region ${region.id}: ${error instanceof Error ? error.message : error}`);
    }
  }
  return { model, readings };
}

/** Certainty as a percentage: the reader's mean per-token log-likelihood, exponentiated. */
function certainty(confidence: number) {
  return `${Math.round(Math.exp(Math.min(0, confidence)) * 100)}%`;
}

/**
 * The readings as prompt text, numbered by the close-up they belong to (the whole page is
 * image 1, so close-up n is image n + 1). Empty when there is nothing to add.
 */
export function fontReaderPrompt(hints: FontReaderHints | null, cropLineIds: string[], where = ''): string {
  if (!hints?.readings.length) return '';
  const byLine = new Map(hints.readings.map((reading) => [reading.lineId, reading]));
  const rows = cropLineIds.flatMap((lineId, index) => {
    const reading = byLine.get(lineId);
    if (!reading) return [];
    const notes = [
      ...(reading.confidence !== undefined ? [`certainty ${certainty(reading.confidence)}`] : []),
      ...(reading.sure === true ? ['confident'] : reading.sure === false ? ['unsure'] : []),
    ];
    return [`- Close-up ${index + 1} (image ${index + 2}): ${reading.source ? JSON.stringify(reading.source) : '(no text read)'}${notes.length ? ` (${notes.join(', ')})` : ''}`];
  });
  if (!rows.length) return '';
  return [
    `Font reader readings${where ? ` for ${where}` : ''}: an OCR model trained on this series' lettering font (${hints.model}) read each region close-up. It is usually exact on dialogue; readings marked unsure, or with low certainty, are more often wrong. Use them to check your own reading of the images, which remain the authority: correct a reading when the image shows otherwise. Sound effects and stylised lettering are outside its training.`,
    ...rows,
  ].join('\n');
}
