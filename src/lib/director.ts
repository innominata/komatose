import type { TaskEngine } from "./aiTasks";
import type { LineRow } from "./types";
import { canonicalModelId } from "./samTsL";
import type { RegionData } from "./workflow";

export const DIRECTOR_VERSION = 19;
export function currentDirectorPresentation(
  line: LineRow,
  data: RegionData,
  raw: string,
) {
  const evidence = data.directorPresentation;
  return evidence?.raw === raw &&
    evidence.box === JSON.stringify([line.x, line.y, line.w, line.h])
    ? evidence
    : undefined;
}
export const DIRECTOR_STAGES = [
  "prepare",
  "read",
  "raw-proofread",
  "transcribe",
  "classify",
  "translate",
  "clean",
  "typeset",
  "check",
] as const;
export type DirectorStage = (typeof DIRECTOR_STAGES)[number];
/** User-selectable Director tasks. Each runs one or more pipeline stages. */
export const DIRECTOR_TASKS = [
  {
    id: "prepare",
    label: "Prepare",
    description: "Prepare page images and numbering",
    stages: ["prepare"],
  },
  {
    id: "regions", label: "Check region geometry",
    description: "Find missing regions and correct their bounds and placement",
    stages: ["read"],
  },
  {
    id: "request-raw", label: "Request missing raw proofreads",
    description: "Paid proofreader task. Reuse existing readings; request only pages with no saved raw proofread",
    stages: ["raw-proofread"],
  },
  {
    id: "localize-raw", label: "Localize Raw",
    description: "Use your series localization chat for missing raw readings, in page order. Reuse saved raw replies",
    stages: ["raw-proofread"],
  },
  {
    id: "classify", label: "Classify region types",
    description: "Correct dialogue, thought, aside and SFX types using saved text and visual evidence",
    stages: ["classify"],
  },
  {
    id: "transcribe", label: "OCR unresolved regions",
    description: "Allow OCR of unresolved regions during geometry checks and text mapping",
    stages: ["transcribe"],
  },
  {
    id: "proofread-raw",
    label: "Apply raw proofread",
    description: "Apply source and English from raw proofreading to the regions",
    stages: ["translate"],
  },
  {
    id: "proofread-followups", label: "Ask proofreader about unresolved text",
    description: "Paid proofreader task. Reuse saved answers before requesting a crop clarification",
    stages: ["translate"],
  },
  {
    id: "clean-bubbles",
    label: "Clean bubbles",
    description: "Easy bubbles only, using bubble fill",
    stages: ["clean"],
  },
  {
    id: "clean-hard",
    label: "Clean hard bubbles",
    description: "Bubbles that need LaMa Manga",
    stages: ["clean"],
  },
  {
    id: "clean-sfx",
    label: "Clean SFX",
    description: "Lettering over artwork, using LaMa Manga or the image editor",
    stages: ["clean"],
  },
  {
    id: "typeset",
    label: "Typeset",
    description: "Fit and render the English lettering",
    stages: ["typeset"],
  },
  {
    id: "proof",
    label: "Proofread final page",
    description: "Paid proofreader task. Critique the rendered page and fix its findings",
    stages: ["check"],
  },
] as const satisfies readonly {
  id: string;
  label: string;
  description: string;
  stages: readonly DirectorStage[];
}[];
export type DirectorTask = (typeof DIRECTOR_TASKS)[number]["id"];
export const ALL_DIRECTOR_TASKS: DirectorTask[] = DIRECTOR_TASKS.map(
  (task) => task.id,
);
/** Both readers supply the same raw reading. Applying it to regions is a separate task. */
export function directorTaskCount(tasks: readonly DirectorTask[]) {
  return new Set(tasks.map(task => task === "localize-raw" ? "request-raw" : task)).size;
}
export const DIRECTOR_TASK_COUNT = directorTaskCount(ALL_DIRECTOR_TASKS);
export const SAVED_DIRECTOR_TASKS: DirectorTask[] = ['prepare', 'regions', 'classify', 'proofread-raw', 'typeset'];
export function directorTaskStages(tasks: readonly DirectorTask[]) {
  return new Set<DirectorStage>(
    DIRECTOR_TASKS.filter((task) => tasks.includes(task.id)).flatMap(
      (task) => task.stages,
    ),
  );
}
export type CleanScope = { easy: boolean; hard: boolean; sfx: boolean };
export const cleanScope = (tasks: readonly DirectorTask[]): CleanScope => ({
  easy: tasks.includes("clean-bubbles"),
  hard: tasks.includes("clean-hard"),
  sfx: tasks.includes("clean-sfx"),
});
export const fullDirectorTasks = (tasks: readonly DirectorTask[]) =>
  ALL_DIRECTOR_TASKS.filter(task => !['request-raw', 'localize-raw', 'proofread-followups', 'transcribe'].includes(task))
    .every((task) => tasks.includes(task));
export type DirectorFinding = {
  code: string;
  message: string;
  lineId?: string;
  stage: DirectorStage;
  severity: "blocker" | "warning";
  evidence?: string;
  attempts?: number;
};
/** Stable identity for a finding, so a reviewer's dismissal survives reruns that report it again. */
export const directorFindingKey = (finding: DirectorFinding) =>
  JSON.stringify([finding.code, finding.lineId ?? "", finding.message]);
/** Page state and detail after Director finishes a page. Warnings never block. */
export function directorPageOutcome(findings: DirectorFinding[], full: boolean) {
  const blockers = findings.filter((f) => f.severity === "blocker");
  const warnings = findings.length - blockers.length;
  if (blockers.length)
    return { state: "unresolved", detail: blockers.map((f) => f.message).join("; ") };
  const note = warnings ? ` · ${warnings} warning${warnings === 1 ? "" : "s"} to review` : "";
  return full
    ? { state: "passed", detail: `Automated checks passed; human approval is still required${note}` }
    : { state: "partial", detail: `Selected Director tasks finished${note}` };
}
export type DirectorPolicy = {
  fallbacks: TaskEngine[];
  cleanMethod: string;
  cleanFallbackModel: string;
  maskEngine: string;
  repairCycles: number;
  /**
   * Pages Director works on at once. Cleaning is not counted: it has its own lane,
   * one page at a time, so the image models run in sequence beside the text work.
   */
  threads: number;
  requestTimeoutMs: number;
  tasks: DirectorTask[];
  savedProofreadsOnly: boolean;
};
export const MAX_DIRECTOR_THREADS = 8;
export const DEFAULT_DIRECTOR_POLICY: DirectorPolicy = {
  fallbacks: [],
  cleanMethod: "auto",
  cleanFallbackModel: "",
  maskEngine: "auto",
  repairCycles: 3,
  threads: 3,
  requestTimeoutMs: 180_000,
  tasks: SAVED_DIRECTOR_TASKS,
  savedProofreadsOnly: false,
};
export function directorPolicy(
  input: Partial<DirectorPolicy> = {},
): DirectorPolicy {
  return {
    ...DEFAULT_DIRECTOR_POLICY,
    fallbacks: Array.isArray(input.fallbacks)
      ? input.fallbacks
          .filter(
            (x) =>
              x && typeof x.engine === "string" && typeof x.model === "string",
          )
          .slice(0, 3)
      : [],
    cleanMethod:
      typeof input.cleanMethod === "string" ? input.cleanMethod : "auto",
    cleanFallbackModel:
      typeof input.cleanFallbackModel === "string"
        ? input.cleanFallbackModel.trim()
        : "",
    maskEngine:
      typeof input.maskEngine === "string" ? canonicalModelId(input.maskEngine) : "auto",
    repairCycles: Number.isInteger(input.repairCycles)
      ? Math.max(1, Math.min(3, input.repairCycles!))
      : 3,
    threads: Number.isInteger(input.threads)
      ? Math.max(1, Math.min(MAX_DIRECTOR_THREADS, input.threads!))
      : DEFAULT_DIRECTOR_POLICY.threads,
    requestTimeoutMs: Number.isFinite(input.requestTimeoutMs)
      ? Math.max(1000, Math.min(600_000, input.requestTimeoutMs!))
      : 180_000,
    savedProofreadsOnly: input.savedProofreadsOnly === true,
    // Legacy all-task policies keep standard raw requests; the UI selects one reader.
    tasks: (Array.isArray(input.tasks)
      ? ALL_DIRECTOR_TASKS.filter((task) => input.tasks!.includes(task) &&
          (task !== 'localize-raw' || !input.tasks!.includes('request-raw')))
      : SAVED_DIRECTOR_TASKS).filter(task => input.savedProofreadsOnly !== true ||
        !['clean-bubbles', 'clean-hard', 'clean-sfx', 'proof', 'request-raw', 'localize-raw', 'proofread-followups', 'transcribe'].includes(task)),
  };
}
export const directorStatusLabel = (state: string) =>
  ({
    pending: "Queued",
    working: "Working",
    waiting: "Waiting to retry",
    passed: "Checks passed",
    unresolved: "Needs attention",
    stale: "Stale",
    partial: "Selected tasks done",
  })[state] || state;

/** Latin letters, digits and punctuation only: nothing for the translator to do. */
export function latinOrNumbersOnly(source: string) {
  const text = source.normalize("NFKC").trim();
  if (!/[\p{L}\p{N}]/u.test(text)) return false;
  return [...text].every(
    (ch) => !/\p{L}/u.test(ch) || /\p{Script=Latin}/u.test(ch),
  );
}

export type DirectorIssuePage = {
  id: string;
  pageNumber: number;
  state: string;
  stage: DirectorStage | null;
  runId: string | null;
  tasks: DirectorTask[];
  model: string;
  findings: DirectorFinding[];
};
export type DirectorIssues = {
  pages: DirectorIssuePage[];
  active: { id: string; message: string } | null;
  latest: { id: string; message: string } | null;
};
