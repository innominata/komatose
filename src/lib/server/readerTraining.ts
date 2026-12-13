/**
 * Font readers: a Hayai Nova checkpoint fine-tuned on one series' lettering.
 *
 * One run at a time:
 *  1. export the series' gold crops (readerGold.ts) as the transcribe step sees them;
 *  2. render synthetic crops in the series' library fonts (ocr/font_reader_data.py);
 *  3. fine-tune and score the reader (ocr/font_reader_train.py);
 *  4. register it as a local transcription reader (fontReaders.ts).
 *
 * Everything a run writes lives under data/reader-training/<run id>/, which holds
 * private page crops and is never committed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import sharp from "sharp";
import { regionRectangle } from "../regionGeometry";
import { bubbleFromNorm, cropBubble } from "./bubbles";
import { sqlite } from "./db";
import { DATA_DIR, ROOT } from "./paths";
import { seriesGold, type GoldEntry } from "./readerGold";
import { detectLetteringMask, maskedBubbleCrop } from "./reviewMask";
import { readWorkingOrOrig } from "./storage";
import { retireWorkflowWorker } from "./localWorker";
import { listFonts } from "./typesetting";
import { assetPath, WorkflowError } from "./workflowStore";
import { registerFontReader, fontReaderId } from "./fontReaders";

export type ReaderTrainingState =
  | "preparing" | "rendering" | "training" | "registering"
  | "completed" | "failed" | "cancelled" | "interrupted";

export type ReaderTrainingOptions = {
  /** Library font ids (series or shared) the lettering is set in. */
  fontIds: string[];
  /** Held-out chapters (episode titles) scored for the report and never trained on. */
  testChapters: string[];
  /** Chapters that pick the best checkpoint; one of each page size, so the choice is not noise. */
  valChapters: string[];
  /** Extra held-out chapters, scored separately (e.g. one you verified by hand). */
  liveChapters: string[];
  synthetic: number;
  epochs: number;
  /** Also train on lettering-masked crops, the view Transcribe reads. */
  masked: boolean;
  label: string;
};

export type ReaderTrainingProgress = {
  stage?: string;
  message?: string;
  step?: number;
  total?: number;
  done?: number;
  loss?: number;
  valCer?: number;
  valExact?: number;
  device?: string;
};

export type ReaderTrainingRun = {
  id: string;
  seriesId: string;
  state: ReaderTrainingState;
  options: ReaderTrainingOptions;
  progress: ReaderTrainingProgress;
  log: string[];
  report: Record<string, any>;
  readerId: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
};

type Row = {
  id: string; series_id: string; state: ReaderTrainingState; options: string; progress: string; log: string;
  report: string; reader_id: string | null; error: string | null; created_at: number; updated_at: number;
};

const LOG_CAP = 120;
const TERMINAL = new Set<ReaderTrainingState>(["completed", "failed", "cancelled", "interrupted"]);
const BASE_READER = "hayai-ocr-v2.5-nova";

const live = globalThis as typeof globalThis & {
  __readerTraining?: { id: string; abort: AbortController; child?: ChildProcess } | null;
  __readerTrainingRecovered?: boolean;
};
if (!live.__readerTrainingRecovered) {
  sqlite.prepare("UPDATE reader_trainings SET state='interrupted', error='Server restarted during training', updated_at=? WHERE state IN ('preparing','rendering','training','registering')")
    .run(Date.now());
  live.__readerTrainingRecovered = true;
}

export const runDir = (id: string) => join(DATA_DIR, "reader-training", id);
const reviewModels = () => process.env.SCAN_REVIEW_MODELS_DIR || join(DATA_DIR, "models/review");
const reviewPython = () => process.env.SCAN_REVIEW_PYTHON || join(ROOT, ".venv-review/bin/python");
/** Overridable so tests can stand in a quick script for rendering and training. */
const dataScript = () => process.env.SCAN_READER_DATA_SCRIPT || join(ROOT, "ocr/font_reader_data.py");
const trainScript = () => process.env.SCAN_READER_TRAIN_SCRIPT || join(ROOT, "ocr/font_reader_train.py");
const workflowPython = () => process.env.SCAN_WORKFLOW_PYTHON ||
  (existsSync(join(ROOT, ".venv-workflow/bin/python")) ? join(ROOT, ".venv-workflow/bin/python") : reviewPython());

function toRun(row: Row): ReaderTrainingRun {
  return {
    id: row.id, seriesId: row.series_id, state: row.state, options: JSON.parse(row.options),
    progress: JSON.parse(row.progress), log: JSON.parse(row.log), report: JSON.parse(row.report),
    readerId: row.reader_id, error: row.error, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export function getReaderTraining(id: string): ReaderTrainingRun | undefined {
  const row = sqlite.prepare("SELECT * FROM reader_trainings WHERE id=?").get(id) as Row | undefined;
  return row && toRun(row);
}

export function listReaderTrainings(seriesId: string): ReaderTrainingRun[] {
  return (sqlite.prepare("SELECT * FROM reader_trainings WHERE series_id=? ORDER BY created_at DESC LIMIT 20")
    .all(seriesId) as Row[]).map(toRun);
}

export function activeReaderTraining(): ReaderTrainingRun | undefined {
  return live.__readerTraining ? getReaderTraining(live.__readerTraining.id) : undefined;
}

function update(id: string, patch: { state?: ReaderTrainingState; progress?: ReaderTrainingProgress; log?: string;
  report?: Record<string, any>; readerId?: string; error?: string | null }) {
  const run = getReaderTraining(id);
  if (!run) return;
  const progress = patch.progress ? { ...run.progress, ...patch.progress } : run.progress;
  const log = patch.log ? [...run.log, `${new Date().toISOString().slice(11, 19)} ${patch.log}`].slice(-LOG_CAP) : run.log;
  sqlite.prepare("UPDATE reader_trainings SET state=?, progress=?, log=?, report=?, reader_id=?, error=?, updated_at=? WHERE id=?")
    .run(patch.state ?? run.state, JSON.stringify(progress), JSON.stringify(log), JSON.stringify(patch.report ?? run.report),
      patch.readerId ?? run.readerId, patch.error === undefined ? run.error : patch.error, Date.now(), id);
}

// ------------------------------------------------------------------ planning

type ChapterInfo = { episodeId: string; chapter: string; order: number; width: number; gold: number; lines: number };

/** Chapters with their page width (raw vs upscaled pages differ) and usable gold lines. */
export function chapterGold(seriesId: string, entries = seriesGold(seriesId)): ChapterInfo[] {
  const widths = new Map((sqlite.prepare(`SELECT e.id, MAX(i.width) AS width FROM episodes e JOIN images i ON i.episode_id=e.id
    WHERE e.series_id=? GROUP BY e.id`).all(seriesId) as { id: string; width: number }[]).map((row) => [row.id, row.width]));
  const chapters = new Map<string, ChapterInfo>();
  for (const entry of entries) {
    const info = chapters.get(entry.episodeId) ?? {
      episodeId: entry.episodeId, chapter: entry.chapter, order: entry.chapterOrder,
      width: widths.get(entry.episodeId) ?? 0, gold: 0, lines: 0,
    };
    info.lines++;
    if (entry.label) info.gold++;
    chapters.set(entry.episodeId, info);
  }
  return [...chapters.values()].sort((a, b) => a.order - b.order);
}

/**
 * Two test chapters from each page size the series has (raw and upscaled pages read
 * differently), preferring chapters with the most gold, then a validation chapter.
 */
export function defaultSplit(chapters: ChapterInfo[]) {
  const usable = chapters.filter((c) => c.gold >= 20);
  const groups = new Map<number, ChapterInfo[]>();
  for (const c of usable) {
    const size = Math.round(c.width / 400);
    groups.set(size, [...(groups.get(size) ?? []), c]);
  }
  const ordered = [...groups.values()].sort((a, b) => b.length - a.length);
  const byGold = (group: ChapterInfo[]) => [...group].sort((a, b) => b.gold - a.gold);
  const test = ordered.flatMap((group) => byGold(group).slice(0, ordered.length > 1 ? 2 : 3));
  // Validation: the next best chapter of each page size, at least two chapters in all.
  const val = ordered.flatMap((group) => byGold(group).filter((c) => !test.includes(c)).slice(0, ordered.length > 1 ? 1 : 2));
  return { testChapters: test.map((c) => c.chapter), valChapters: val.map((c) => c.chapter) };
}

function roleOf(opts: ReaderTrainingOptions) {
  return (chapter: string): "train" | "val" | "test" | "live" => opts.testChapters.includes(chapter) ? "test"
    : opts.liveChapters.includes(chapter) ? "live" : opts.valChapters.includes(chapter) ? "val" : "train";
}

export function trainingPlan(seriesId: string, options: Partial<ReaderTrainingOptions> = {}) {
  const entries = seriesGold(seriesId);
  const chapters = chapterGold(seriesId, entries);
  const fonts = listFonts(seriesId);
  const split = defaultSplit(chapters);
  const opts: ReaderTrainingOptions = {
    fontIds: (options.fontIds ?? []).filter((id) => fonts.some((font) => font.id === id)),
    testChapters: options.testChapters ?? split.testChapters,
    valChapters: options.valChapters ?? split.valChapters,
    liveChapters: options.liveChapters ?? [],
    synthetic: Math.min(80_000, Math.max(1_000, Math.round(Number(options.synthetic) || 30_000))),
    epochs: Math.min(10, Math.max(0.5, Number(options.epochs) || 2)),
    masked: options.masked ?? true,
    label: String(options.label ?? "").trim().slice(0, 80),
  };
  const role = roleOf(opts);
  const counts = { train: 0, val: 0, test: 0, live: 0, disputed: 0 };
  for (const entry of entries) {
    if (entry.label) counts[role(entry.chapter)]++;
    else counts.disputed++;
  }
  return { options: opts, chapters: chapters.map((c) => ({ ...c, role: role(c.chapter) })), counts, fonts };
}

// ------------------------------------------------------------------ running

export function startReaderTraining(seriesId: string, input: Partial<ReaderTrainingOptions>, userId?: string | null) {
  if (live.__readerTraining) throw new WorkflowError("A font reader is already training", 409);
  const plan = trainingPlan(seriesId, input);
  const opts = plan.options;
  if (!opts.fontIds.length) throw new WorkflowError("Choose the font the series is lettered in");
  if (!opts.valChapters.length) throw new WorkflowError("Choose a validation chapter");
  if (plan.counts.val < 40) throw new WorkflowError(`Validation has only ${plan.counts.val} gold lines; add a validation chapter`);
  if (plan.counts.train < 50) throw new WorkflowError(`Only ${plan.counts.train} training lines have gold text; proofread more chapters first`);
  if (!existsSync(join(reviewModels(), BASE_READER, "model.safetensors"))) throw new WorkflowError("Install Hayai OCR v2.5 Nova first");
  const id = randomUUID();
  const now = Date.now();
  sqlite.prepare(`INSERT INTO reader_trainings (id, series_id, state, options, progress, log, report, created_by, created_at, updated_at)
    VALUES (?, ?, 'preparing', ?, ?, '[]', '{}', ?, ?, ?)`)
    .run(id, seriesId, JSON.stringify(opts), JSON.stringify({ stage: "export", message: "Exporting gold crops" }), userId ?? null, now, now);
  const abort = new AbortController();
  live.__readerTraining = { id, abort };
  void pipeline(id, seriesId, opts, abort.signal)
    .then(() => update(id, { state: "completed", progress: { stage: "done", message: "Finished" } }))
    .catch((error) => {
      const cancelled = abort.signal.aborted;
      update(id, {
        state: cancelled ? "cancelled" : "failed",
        error: cancelled ? null : error instanceof Error ? error.message : String(error),
        progress: { stage: cancelled ? "cancelled" : "failed", message: cancelled ? "Cancelled" : "Failed" },
      });
    })
    .finally(() => { if (live.__readerTraining?.id === id) live.__readerTraining = null; });
  return getReaderTraining(id)!;
}

export function cancelReaderTraining(id: string) {
  const current = live.__readerTraining;
  if (!current || current.id !== id) {
    const run = getReaderTraining(id);
    if (!run) throw new WorkflowError("Training run not found", 404);
    return run;
  }
  current.abort.abort();
  const child = current.child;
  if (child?.pid) {
    try { process.kill(-child.pid, "SIGTERM"); } catch { /* exited */ }
    setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* exited */ } }, 3000).unref();
  }
  return getReaderTraining(id)!;
}

/** The running trainer or renderer, for the Hardware page. */
export function readerTrainingWorker() {
  const current = live.__readerTraining;
  return { running: Boolean(current?.child?.pid), pid: current?.child?.pid };
}

export async function stopReaderTraining() {
  const current = live.__readerTraining;
  if (current) cancelReaderTraining(current.id);
}

/** Delete a finished run's working files (crops and synthetic data); the report stays. */
export function deleteReaderTrainingFiles(id: string) {
  if (live.__readerTraining?.id === id) throw new WorkflowError("Cancel the run first", 409);
  rmSync(runDir(id), { recursive: true, force: true });
}

async function pipeline(id: string, seriesId: string, opts: ReaderTrainingOptions, signal: AbortSignal) {
  const dir = runDir(id);
  mkdirSync(dir, { recursive: true });
  const series = sqlite.prepare("SELECT slug, title AS name FROM series WHERE id=?").get(seriesId) as { slug: string; name: string };
  // Fonts are copied in, since a library font can be deleted while the run is going.
  // In the order chosen: the first font is the main lettering face and gets most samples.
  const library = listFonts(seriesId);
  const fonts = opts.fontIds.map((fontId) => library.find((font) => font.id === fontId)).filter((font) => font !== undefined);
  mkdirSync(join(dir, "fonts"), { recursive: true });
  const fontFiles = fonts.map((font, index) => {
    const path = join(dir, "fonts", `${index}-${font.hash.slice(0, 12)}`);
    copyFileSync(assetPath(font.hash), path);
    return { path, weight: index === 0 ? 0.6 : 0.3 / Math.max(1, fonts.length - 1), name: font.filename };
  });

  update(id, { log: `Exporting gold crops for ${series.name}` });
  const exported = await exportCrops(seriesId, series.slug, opts, dir, signal, (message) => update(id, { progress: { stage: "export", message } }));
  update(id, { log: `Exported ${exported.counts.train} training, ${exported.counts.val} validation, ${exported.counts.test} test and ${exported.counts.live} live crops` });
  // The lettering-mask worker would otherwise keep its model on a GPU the trainer needs.
  if (opts.masked) await retireWorkflowWorker().catch(() => {});

  signal.throwIfAborted();
  update(id, { state: "rendering", progress: { stage: "render", message: "Rendering synthetic crops", done: 0, total: opts.synthetic } });
  const rendered = await runScript(id, workflowPython(), dataScript(), {
    requestId: id, out: join(dir, "syn"), seed: 1, count: opts.synthetic, fonts: fontFiles,
    extraFonts: notoFonts(), texts: exported.texts, exclude: exported.exclude, glyphPx: exported.glyphPx,
    upscaledShare: exported.upscaledShare, maskedShare: 0.3, lineShare: 0.3, device: "auto",
  }, signal);
  update(id, { log: `Rendered ${rendered.count} synthetic crops` });

  signal.throwIfAborted();
  const readerId = fontReaderId(series.slug, id);
  update(id, { state: "training", progress: { stage: "train", message: "Loading the base reader", step: 0 } });
  const real = (name: string) => ({ labels: join(dir, "real", `${name}.jsonl`), root: join(dir, "real") });
  const report = await runScript(id, reviewPython(), trainScript(), {
    requestId: id, base: join(reviewModels(), BASE_READER), out: join(reviewModels(), readerId),
    // Real crops come twice (plain and masked); four repeats make them about a fifth of each batch.
    train: [{ ...real("train"), repeat: 4, real: true }, { labels: join(dir, "syn/labels.jsonl"), root: join(dir, "syn"), repeat: 1 }],
    val: real("val"), test: exported.counts.test ? real("test") : undefined, live: exported.counts.live ? real("live") : undefined,
    // Gentle rates: Nova already reads Korean, and higher ones traded real-page accuracy for synthetic fit.
    epochs: opts.epochs, batch: 32, evalEvery: 250, patience: 4, lrEncoder: 1e-5, lrDecoder: 3e-5, device: "auto", needGiB: 10,
    marker: { label: opts.label || `${series.name} font reader`, series: seriesId, run: id, fonts: fonts.map((f) => f.filename),
      languages: [exported.language] },
    decode: { ...decodeSettings(exported), fonts: fontFiles.map((font) => basename(font.path)) }, fontDir: join(dir, "fonts"),
    lineCrops: true,
  }, signal);
  update(id, { report: { ...report, export: exported.counts }, log: "Training finished" });

  signal.throwIfAborted();
  update(id, { state: "registering", progress: { stage: "register", message: "Adding the reader to the model list" } });
  await registerFontReader(readerId);
  update(id, { readerId, log: `Registered ${readerId}` });
}

/**
 * How the reader is served, and scored: dialogue bubbles read a line at a time, and a Korean
 * reader may not write kana, ideographs or loose jamo. Latin stays allowed when the series'
 * own text uses it (a few lines with a real word, not a stray OCR letter).
 */
export function decodeSettings(exported: Pick<Exported, "language" | "texts">) {
  const korean = exported.language === "korean";
  const latin = exported.texts.series.filter((text) => /[A-Za-z]{2,}/.test(text)).length >= 3;
  return { mask: korean, latin: !korean || latin, lines: true, edgeRetry: true };
}

function notoFonts() {
  const dirs = ["/usr/share/fonts/noto-cjk", "/usr/share/fonts/opentype/noto", "/usr/share/fonts/google-noto-cjk"];
  const names = ["NotoSansCJK-Regular.ttc", "NotoSerifCJK-Regular.ttc"];
  return dirs.flatMap((d) => names.map((n) => join(d, n))).filter((path) => existsSync(path))
    .slice(0, 2).map((path) => ({ path, weight: 0.05 }));
}

type Exported = {
  counts: Record<"train" | "val" | "test" | "live", number>;
  texts: { series: string[]; other: string[] };
  exclude: string[];
  glyphPx: number[];
  upscaledShare: number;
  language: "korean" | "japanese";
};

/**
 * Each gold line as the crop Transcribe reads: masked with the page's lettering mask when
 * that works, else the plain region. Training also gets the plain crop of every line.
 */
async function exportCrops(seriesId: string, seriesSlug: string, opts: ReaderTrainingOptions, dir: string,
  signal: AbortSignal, report: (message: string) => void): Promise<Exported> {
  const entries = seriesGold(seriesId).filter((entry) => entry.label && entry.imageId);
  const role = roleOf(opts);
  const pages = new Map<string, GoldEntry[]>();
  for (const entry of entries) pages.set(entry.imageId!, [...(pages.get(entry.imageId!) ?? []), entry]);
  const files = new Map((sqlite.prepare(`SELECT i.id, e.slug AS episode, i.filename FROM images i JOIN episodes e ON e.id=i.episode_id
    WHERE e.series_id=?`).all(seriesId) as { id: string; episode: string; filename: string }[]).map((row) => [row.id, row]));
  mkdirSync(join(dir, "real/img"), { recursive: true });
  const rows: Record<keyof Exported["counts"], string[]> = { train: [], val: [], test: [], live: [] };
  const glyphPx: number[] = [];
  let upscaled = 0, done = 0;
  for (const [imageId, pageEntries] of pages) {
    signal.throwIfAborted();
    const file = files.get(imageId);
    if (!file) continue;
    const raw = await readWorkingOrOrig(seriesSlug, file.episode, file.filename).catch(() => null);
    if (!raw) continue;
    const meta = await sharp(raw).metadata();
    const W = meta.width ?? 0, H = meta.height ?? 0;
    if (!W || !H) continue;
    const bubbles = pageEntries.map((entry) => bubbleFromNorm(W, H, entry.box.x, entry.box.y, entry.box.w, entry.box.h));
    let mask: Buffer | undefined;
    if (opts.masked) {
      try { mask = await detectLetteringMask(raw, pageEntries.map((entry) => regionRectangle(entry.box)), 3, signal); }
      catch (error) { if (signal.aborted) throw error; }
    }
    for (const [index, entry] of pageEntries.entries()) {
      const bubble = bubbles[index];
      if (bubble.width < 4 || bubble.height < 4) continue;
      const split = role(entry.chapter);
      const base = { text: entry.label, id: entry.lineId, page: imageId, chapter: entry.chapter, regime: W > 1000 ? "up" : "raw" };
      const plain = `img/${entry.lineId}.jpg`;
      writeFileSync(join(dir, "real", plain), await cropBubble(raw, bubble));
      let masked: string | undefined;
      if (mask) {
        try {
          masked = `img/${entry.lineId}.m.jpg`;
          writeFileSync(join(dir, "real", masked), await maskedBubbleCrop(raw, bubble, signal, mask));
        } catch (error) {
          if (signal.aborted) throw error;
          masked = undefined;
        }
      }
      if (split === "train") {
        rows.train.push(JSON.stringify({ ...base, image: plain, view: "plain" }));
        if (masked) rows.train.push(JSON.stringify({ ...base, image: masked, view: "masked" }));
      } else {
        // Held-out lines are scored on the crop Transcribe would send.
        rows[split].push(JSON.stringify({ ...base, image: masked ?? plain, view: masked ? "masked" : "plain" }));
      }
      const syllables = (entry.label!.match(/[가-힣]/g) || []).length;
      // The renderer draws at raw page scale; upscaled pages are measured back down to it.
      if (syllables >= 3) glyphPx.push(Math.sqrt((bubble.width * bubble.height) / syllables) * 0.53 * Math.min(1, 720 / W));
      if (W > 1000) upscaled++;
    }
    done++;
    if (done % 10 === 0) report(`Exported ${done} of ${pages.size} pages`);
  }
  for (const [split, list] of Object.entries(rows)) writeFileSync(join(dir, "real", `${split}.jsonl`), list.join("\n") + (list.length ? "\n" : ""));
  const heldOut = entries.filter((entry) => role(entry.chapter) !== "train");
  const other = (sqlite.prepare(`SELECT l.source FROM lines l JOIN episodes e ON e.id=l.episode_id
    WHERE e.series_id<>? AND l.source_state='read' AND l.source GLOB '*[가-힣]*' LIMIT 20000`).all(seriesId) as { source: string }[])
    .map((row) => row.source);
  return {
    counts: { train: rows.train.length, val: rows.val.length, test: rows.test.length, live: rows.live.length },
    texts: { series: entries.filter((entry) => role(entry.chapter) === "train").map((entry) => entry.label!), other },
    exclude: heldOut.flatMap((entry) => [entry.label!, entry.reply ?? "", entry.saved]).filter(Boolean),
    glyphPx,
    upscaledShare: entries.length ? Math.min(0.8, Math.max(0, upscaled / entries.length)) : 0,
    language: languageOf(entries.map((entry) => entry.label!).join("")),
  };
}

function languageOf(text: string): "korean" | "japanese" {
  const hangul = (text.match(/[\uac00-\ud7a3]/g) || []).length;
  const kana = (text.match(/[\u3040-\u30ff]/g) || []).length;
  return kana > hangul ? "japanese" : "korean";
}

/** One JSON request in, JSON-lines progress out, one result line at the end. */
function runScript(id: string, python: string, script: string, request: Record<string, unknown>, signal: AbortSignal): Promise<any> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(python, [script], {
      cwd: ROOT, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32",
      env: { ...process.env, PYTHONUNBUFFERED: "1", TOKENIZERS_PARALLELISM: "false" },
    });
    if (live.__readerTraining?.id === id) live.__readerTraining.child = child;
    let buffer = "", stderr = "", result: any;
    let lastLog = 0;
    const line = (text: string) => {
      if (!text.trim()) return;
      let event: any;
      try { event = JSON.parse(text); } catch { return; }
      if (event.protocol !== 1 || event.requestId !== id) return;
      if (event.type === "progress") {
        const { type: _t, protocol: _p, requestId: _r, ...progress } = event;
        const loggable = progress.stage !== "train" && progress.stage !== "render" || Date.now() - lastLog > 60_000;
        if (loggable) lastLog = Date.now();
        update(id, { progress, log: loggable ? progress.message : undefined });
      } else if (event.type === "result") result = event;
    };
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) { line(buffer.slice(0, index)); buffer = buffer.slice(index + 1); }
    });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-6000); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (live.__readerTraining?.child === child) live.__readerTraining.child = undefined;
      if (buffer.trim()) line(buffer);
      if (signal.aborted) return reject(signal.reason ?? new Error("Cancelled"));
      if (result?.ok) return resolve(result.output);
      const message = result?.error?.message || `${script.split("/").pop()} exited ${code}: ${stderr.split("\n").filter(Boolean).slice(-3).join(" ")}`;
      reject(new WorkflowError(message, 500));
    });
    child.stdin.end(JSON.stringify(request) + "\n");
  });
}

export const isTerminal = (state: ReaderTrainingState) => TERMINAL.has(state);
