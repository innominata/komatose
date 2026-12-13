/**
 * Gold labels for training a series font reader.
 *
 * A trusted proofreader's raw page reply lists the original text it read from
 * the page image as numbered items, in its own reading order, interleaved with
 * notes in English. The saved region source is not evidence: approved chapters
 * can still hold raw OCR. It is used only to find which region an item belongs
 * to, by comparing the characters of the item with each region's saved and
 * snapshot source.
 */

export type GoldTier = 'trusted' | 'disputed' | 'verified';

export type GoldLineInput = {
  id: string;
  /** The region's current saved source. */
  source: string;
  /** The source the proofreader was shown, from the reply's snapshot. */
  snapshotSource?: string;
};

export type GoldMatch = {
  lineId: string;
  /** The cleaned proofreader item: the label when the match is trusted. */
  item: string;
  /** Character-bag similarity between the item and the region text it matched. */
  score: number;
  /** Item length over region text length, on comparable characters. */
  ratio: number;
  trusted: boolean;
};

const HANGUL = /[가-힣]/g;
const LATIN = /[A-Za-z]/g;
const NUMBERED = /^[ \t]*(\d{1,3})[.)][ \t]+(.+)$/gm;
/** A match below this is a guess; above TRUSTED with a comparable length it is the region's own text. */
export const MATCH_MIN = 0.5;
export const MATCH_TRUSTED = 0.8;
const RATIO_MIN = 0.8;
const RATIO_MAX = 1.25;

/** The characters two readings must share: Hangul, digits and Latin letters, without spacing or punctuation. */
export function goldKey(text: string): string {
  return (text || '').normalize('NFKC').replace(/[^가-힣\p{Nd}A-Za-z]/gu, '');
}

/** One numbered item as original text, or '' when it is a note rather than a reading. */
export function cleanProofreaderItem(raw: string): string {
  let text = raw.replace(/\*\*|__|`/g, '').trim();
  // "Sign: 토로드웨이 극장", "Title logo: 토끼동산 / 나나니", "SFX: 쨍그랑"
  text = text.replace(/^[A-Za-z][A-Za-z ’'-]{0,30}:\s*/, '');
  // "우적 → “CRUNCH”", "응!! — “Yeah!!”"
  text = text.replace(/\s*(?:→|->|=>).*$/, '').replace(/\s+[—–]\s+[“"].*$/, '');
  // "(SFX)", "(Mom’s thought)", "(SFX, three times)", "[narration box]"
  text = text.replace(/\s*[([（［][^()[\]（）［］]*[A-Za-z][^()[\]（）［］]*[)\]）］]/g, '');
  text = text.replace(/^[“"「『]+|[”"」』]+$/g, '').replace(/\s*\/\s*/g, ' ').replace(/\s+/g, ' ').trim();
  const hangul = text.match(HANGUL)?.length ?? 0;
  const latin = text.match(LATIN)?.length ?? 0;
  return hangul && hangul >= latin ? text.normalize('NFC') : '';
}

/** The original-text items of a raw proofreader reply, in reply order, without notes. */
export function parseProofreaderItems(critique: string): string[] {
  const items: string[] = [];
  for (const match of (critique || '').matchAll(NUMBERED)) {
    const text = cleanProofreaderItem(match[2]);
    if (text) items.push(text);
  }
  return items;
}

/** Shared characters as a share of both strings (Dice on character counts); order does not matter. */
export function bagSimilarity(a: string, b: string): number {
  if (!a.length || !b.length) return 0;
  const counts = new Map<string, number>();
  for (const ch of a) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let shared = 0;
  for (const ch of b) {
    const left = counts.get(ch) ?? 0;
    if (left > 0) {
      shared++;
      counts.set(ch, left - 1);
    }
  }
  return (2 * shared) / ([...a].length + [...b].length);
}

/** Levenshtein distance over code points. */
export function editDistance(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  let previous = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const current = [i];
    for (let j = 1; j <= y.length; j++)
      current.push(Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1)));
    previous = current;
  }
  return previous[y.length];
}

/** 1 - edit distance over the longer string; 1 is identical. */
export function orderedSimilarity(a: string, b: string): number {
  const length = Math.max([...a].length, [...b].length);
  return length ? 1 - editDistance(a, b) / length : 0;
}

/**
 * Pairs each reply item with at most one region on the page, best pairs first.
 * Scrambled OCR in the saved source still matches on its characters; the order
 * of the characters only breaks ties.
 */
export function matchItemsToLines(items: string[], lines: GoldLineInput[]): GoldMatch[] {
  const pairs: { item: number; line: number; bag: number; ordered: number; ratio: number; exact: boolean }[] = [];
  items.forEach((item, i) => {
    const itemKey = goldKey(item);
    if (!itemKey) return;
    lines.forEach((line, l) => {
      let best: (typeof pairs)[number] | undefined;
      for (const candidate of [line.source, line.snapshotSource]) {
        const key = goldKey(candidate ?? '');
        if (!key) continue;
        const pair = {
          item: i, line: l, bag: bagSimilarity(itemKey, key), ordered: orderedSimilarity(itemKey, key),
          ratio: [...itemKey].length / [...key].length, exact: itemKey === key,
        };
        if (!best || pair.bag > best.bag || (pair.bag === best.bag && pair.ordered > best.ordered)) best = pair;
      }
      if (best && best.bag >= MATCH_MIN) pairs.push(best);
    });
  });
  pairs.sort((a, b) => b.bag - a.bag || b.ordered - a.ordered);
  const usedItems = new Set<number>();
  const usedLines = new Set<number>();
  const matches: GoldMatch[] = [];
  for (const pair of pairs) {
    if (usedItems.has(pair.item) || usedLines.has(pair.line)) continue;
    usedItems.add(pair.item);
    usedLines.add(pair.line);
    matches.push({
      lineId: lines[pair.line].id,
      item: items[pair.item],
      score: pair.bag,
      ratio: pair.ratio,
      trusted: pair.exact || (pair.bag >= MATCH_TRUSTED && pair.ratio >= RATIO_MIN && pair.ratio <= RATIO_MAX),
    });
  }
  return matches;
}

/** Where a crop sits, so a verified reading lapses when the region is moved or re-cut. */
export function goldCropKey(imageId: string | null, box: { x: number | null; y: number | null; w: number | null; h: number | null }): string {
  const round = (value: number | null) => Math.round((value ?? 0) * 500);
  return `${imageId ?? ''}|${round(box.x)}|${round(box.y)}|${round(box.w)}|${round(box.h)}`;
}

/** Overlap a refitted box needs with the checked one for the check to still hold. */
export const GOLD_CROP_OVERLAP = 0.85;

/**
 * Whether a verified reading still describes the region's crop: same page, and a box that
 * either overlaps the checked one almost entirely or holds it with a little padding added.
 * Refits nudge and pad boxes; a moved or re-cut region is a different crop.
 */
export function sameGoldCrop(key: string, imageId: string | null, box: { x: number | null; y: number | null; w: number | null; h: number | null }): boolean {
  const [image, ...rest] = key.split('|');
  if (image !== (imageId ?? '') || rest.length !== 4) return false;
  const [ax, ay, aw, ah] = rest.map(Number);
  const [bx, by, bw, bh] = [box.x, box.y, box.w, box.h].map((value) => (value ?? 0) * 500);
  const ix = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx));
  const iy = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by));
  const inter = ix * iy;
  const union = aw * ah + bw * bh - inter;
  if (union <= 0) return false;
  if (inter / union >= GOLD_CROP_OVERLAP) return true;
  // Padding: the new box keeps all of the checked one and is not much bigger. A box that
  // grew to take in another line of text roughly doubles, and fails.
  return aw * ah > 0 && inter / (aw * ah) >= 0.92 && inter / (bw * bh) >= 0.55;
}
