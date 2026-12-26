export const GLOSSARY_DOCUMENTS = [
  { id: 'glossary.tsv', label: 'Series glossary (TSV)', mime: 'text/tab-separated-values' },
  { id: 'glossary.json', label: 'Series glossary (JSON)', mime: 'application/json' },
] as const;

export const EXPORT_DOCUMENTS = [
  { id: 'typeset-script.txt', label: 'Korean / Typeset English rows (all completed chapters)', mime: 'text/plain' },
  { id: 'bilingual.txt', label: 'Bilingual script', mime: 'text/plain' },
  { id: 'english.txt', label: 'English script', mime: 'text/plain' },
  ...GLOSSARY_DOCUMENTS,
  { id: 'chapter.json', label: 'Chapter JSON', mime: 'application/json' },
  { id: 'font-manifest.json', label: 'Font manifest', mime: 'application/json' },
  { id: 'DRAFT.txt', label: 'Draft / readiness notes', mime: 'text/plain' },
  { id: 'attribution.txt', label: 'Attribution', mime: 'text/plain' },
] as const;

export type ExportDocumentId = (typeof EXPORT_DOCUMENTS)[number]['id'];
export type ExportDocument = { filename: string; mime: string; text: string };
