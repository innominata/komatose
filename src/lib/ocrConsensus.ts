export const OCR_RECOGNIZERS = [
  { id: 'hayai-ocr-v2', label: 'Hayai OCR v2' },
  { id: 'paddleocr-vl-1.6', label: 'PaddleOCR-VL-1.6' },
] as const;

export type OcrReading = {
  model: string;
  source: string;
  error?: string;
  translation?: string;
  /** Read from the lettering-mask silhouette instead of the masked crop. */
  view?: 'silhouette';
  /** A calibrated font reader's verdict on its own reading; other readers leave it unset. */
  sure?: boolean;
};
export type OcrConsensus = { agreed: boolean; source: string; readings: OcrReading[]; decision?: import('./decider').TranscriptionDecision };

/** A decider resolution is distinct from the OCR plurality evidence. */
export function ocrResolutionAccepted(result: OcrConsensus): boolean {
  return result.decision ? result.decision.status === 'accepted' : result.agreed;
}

/** Crop/OCR failed; the region still exists so the disagreement can be reviewed. */
export function failedOcrConsensus(error: string, modelIds: string[] = OCR_RECOGNIZERS.map((m) => m.id)): OcrConsensus {
  return {
    agreed: false,
    source: '',
    readings: modelIds.map((model) => ({ model, source: '', error })),
  };
}

/**
 * Compare OCR lettering while ignoring wrap/spacing and interchangeable
 * dashes/tildes/separator dots. Prolonged-sound ー, letters, numbers, and
 * other punctuation (! vs ?) still count as real differences.
 */
export function ocrComparableKey(value: string): string {
  return value.normalize('NFKC').replace(/[\s\p{Cf}\p{Pd}~˜∼〜～＿_·•∙⋅・‧]/gu, '');
}

export function compareOcrReadings(
  readings: OcrReading[],
  preferIds: string[] = [],
): OcrConsensus {
  const clusters = new Map<string, OcrReading[]>();
  for (const reading of readings) {
    const key = ocrComparableKey(reading.source);
    if (reading.error || !/[\p{L}\p{N}]/u.test(key)) continue;
    const list = clusters.get(key) || [];
    list.push(reading);
    clusters.set(key, list);
  }
  // A model reading both the crop and its silhouette is one voice, not two.
  const votes = (list: OcrReading[]) => new Set(list.map((reading) => reading.model)).size;
  // On a tie, readings of the crop itself outrank silhouette second opinions, so one
  // model whose silhouette read differs from its crop read does not disagree with itself.
  const cropVotes = (list: OcrReading[]) => new Set(list.filter((reading) => reading.view !== 'silhouette').map((reading) => reading.model)).size;
  const ranked = [...clusters.values()].sort((a, b) => votes(b) - votes(a) || cropVotes(b) - cropVotes(a));
  const top = ranked[0];
  const second = ranked[1];
  const agreed = Boolean(top && (!second || votes(top) > votes(second) ||
    (votes(top) === votes(second) && cropVotes(top) > cropVotes(second))));
  let source = '';
  if (agreed && top) {
    const preferred = preferIds.map((id) => top.find((reading) => reading.model === id)).find(Boolean);
    const longest = [...top].sort((a, b) => b.source.length - a.source.length)[0];
    source = (preferred || longest).source.trim();
  }
  // The series' own font reader, trained on its lettering, outreads general readers: when it is
  // sure, its reading stands against any disagreement. When it is unsure and no other reader
  // backs it, the region goes to review rather than taking an unchecked reading.
  const lead = preferIds[0] ? readings.find((reading) => reading.model === preferIds[0] && reading.view !== 'silhouette'
    && !reading.error && reading.sure !== undefined && /[\p{L}\p{N}]/u.test(ocrComparableKey(reading.source))) : undefined;
  if (lead?.sure && !(agreed && top?.includes(lead))) {
    return { agreed: true, source: lead.source.trim(), readings: readings.filter((reading) => reading.view !== 'silhouette' || ocrComparableKey(reading.source) === ocrComparableKey(lead.source)) };
  }
  if (lead && !lead.sure && agreed && top?.includes(lead) && votes(top) < 2) return { agreed: false, source: '', readings };
  // A silhouette read only breaks ties; one that lost is not a reading of its own.
  const kept = agreed && top
    ? readings.filter((reading) => reading.view !== 'silhouette' || top.includes(reading))
    : readings;
  return { agreed, source, readings: kept };
}
