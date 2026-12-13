import { isSourceSuggestion } from "./regionAi";

/** A line's source or English typed or edited by a person. */
export const MANUAL_ORIGIN = "manual";

/** Steps that name the model after them in a suggestion's reason ("Enquire · Strata: …"). */
const STEPS = new Set(["Review Transcription", "Review Translation", "Enquire", "Proofreading model"]);

/**
 * The models a suggestion's text came from, read from its reason:
 * "Hayai OCR v2.5 Nova · silhouette · Hy-MT2 1.8B Manga v5" read the source with
 * the first and translated it with the last; "Review Translation · Strata: …" and
 * "Translated by Strata · Korean → English." wrote English. Nothing is guessed:
 * a reason that names no model gives no origin.
 */
export function suggestionOrigin(kind: string, reason: string | null | undefined, hasTranslation: boolean): { source?: string; body?: string } {
  // Agreeing readings merged into one card keep one reason per line: every reader is named.
  const each = (reason ?? "").split("\n").map((line) => lineOrigin(kind, line, hasTranslation));
  const sources = [...new Set(each.map((origin) => origin.source).filter((name): name is string => !!name))];
  const body = each.find((origin) => origin.body)?.body;
  return { ...(sources.length ? { source: sources.join(" + ") } : {}), ...(body ? { body } : {}) };
}

function lineOrigin(kind: string, line: string, hasTranslation: boolean): { source?: string; body?: string } {
  const head = line.trim();
  const source = isSourceSuggestion(kind);
  const translated = /^Translated by (.+?) · /.exec(head);
  if (translated) return source ? {} : { body: clean(translated[1]) };
  const parts = head.split(": ")[0].split(" · ").map((part) => part.trim()).filter((part) => part && part !== "silhouette");
  const step = parts.length > 0 && STEPS.has(parts[0]);
  const models = (step ? parts.slice(1) : parts).map(clean).filter(Boolean);
  // A note on its own line is a sentence, not a model's name.
  if (models.some((name) => name.length > 60 || /[.!?]$/.test(name))) return {};
  if (!models.length) return {};
  if (source) return { source: models[0], ...(hasTranslation ? { body: models[models.length - 1] } : {}) };
  return step ? { body: models[0] } : {};
}

function clean(name: string) {
  return name.replace(/\s*\(current\)$/, "").trim();
}

/** The label shown beside a line's text: the model's name, "Manual", or nothing when unknown. */
export function originLabel(by: string | null | undefined): string {
  if (!by) return "";
  return by === MANUAL_ORIGIN ? "Manual" : by;
}
