/**
 * Trained font readers: Hayai Nova checkpoints in data/models/review/reader-* with a
 * komatose-reader.json marker. They run through the same review worker as Nova
 * (ocr/hayai_review.py --arch nova) and are offered wherever local readers are.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { isFontReaderId, type FontReaderId } from "../localReviewModels";
import { DATA_DIR } from "./paths";

export type FontReader = {
  id: FontReaderId;
  label: string;
  dir: string;
  port: number;
  series?: string;
  run?: string;
  fonts?: string[];
  languages: string[];
  createdAt?: number;
  metrics?: Record<string, any>;
};

export const FONT_READER_FILES = ["model.safetensors", "config.json", "modeling_hayai.py", "configuration_hayai.py", "tokenizer.json"];
/** GPU-mode ports for font readers; static review models use 18081–18099. */
const PORT_BASE = 18120;
const PORT_SPAN = 60;

const reviewModels = () => process.env.SCAN_REVIEW_MODELS_DIR || join(DATA_DIR, "models/review");
const packagesDir = () => join(process.env.SCAN_DATA_DIR || DATA_DIR, "model-packages");

let cache: { at: number; mtime: number; readers: FontReader[] } | undefined;

function readMarker(id: FontReaderId): FontReader | undefined {
  const dir = join(reviewModels(), id);
  try {
    const marker = JSON.parse(readFileSync(join(dir, "komatose-reader.json"), "utf8"));
    if (!FONT_READER_FILES.every((file) => existsSync(join(dir, file)))) return undefined;
    return {
      id, dir, label: String(marker.label || id),
      port: Number.isInteger(marker.port) ? marker.port : PORT_BASE,
      series: marker.series, run: marker.run, fonts: marker.fonts, createdAt: marker.createdAt, metrics: marker.metrics,
      languages: Array.isArray(marker.languages) && marker.languages.length ? marker.languages : ["korean"],
    };
  } catch {
    return undefined;
  }
}

/** Every complete font reader on disk, newest first. Rescanned when the folder changes. */
export function listFontReaders(): FontReader[] {
  const root = reviewModels();
  let mtime = 0;
  try { mtime = statSync(root).mtimeMs; } catch { return []; }
  if (cache && cache.mtime === mtime && Date.now() - cache.at < 5_000) return cache.readers;
  const readers = readdirSync(root)
    .filter((name): name is FontReaderId => isFontReaderId(name))
    .map(readMarker)
    .filter((reader): reader is FontReader => Boolean(reader))
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  cache = { at: Date.now(), mtime, readers };
  return readers;
}

export function fontReader(id: string): FontReader | undefined {
  return isFontReaderId(id) ? listFontReaders().find((reader) => reader.id === id) : undefined;
}

export function fontReaderPort(id: string): number | undefined {
  return fontReader(id)?.port;
}

/** `reader-<series slug>-<run>`: unique, and readable in model lists and logs. */
export function fontReaderId(seriesSlug: string, runId: string): FontReaderId {
  const slug = seriesSlug.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "series";
  return `reader-${slug}-${runId.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase()}`;
}

function nextPort(id: FontReaderId) {
  const taken = new Set(listFontReaders().filter((reader) => reader.id !== id).map((reader) => reader.port));
  for (let port = PORT_BASE; port < PORT_BASE + PORT_SPAN; port++) if (!taken.has(port)) return port;
  throw new Error("Too many font readers: delete one first");
}

/**
 * Make a freshly trained reader usable: a GPU-mode port, a model package (so it is
 * a registry row with the native OCR adapter), and its languages.
 */
export async function registerFontReader(id: FontReaderId) {
  const dir = join(reviewModels(), id);
  const markerPath = join(dir, "komatose-reader.json");
  const marker = JSON.parse(readFileSync(markerPath, "utf8"));
  marker.port = Number.isInteger(marker.port) ? marker.port : nextPort(id);
  writeFileSync(markerPath, JSON.stringify(marker, null, 1));
  cache = undefined;
  const label = String(marker.label || id);
  const pkgDir = join(packagesDir(), id);
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, "model.json"), JSON.stringify({
    version: 1, id, name: label, revision: String(marker.createdAt || 1), model: id, access: "local_http",
    adapter: { id: "native-ocr" }, config: { fontReader: true, languages: marker.languages ?? ["korean"] },
    service: { id }, dependencies: ["env-review"],
    environment: ["SCAN_REVIEW_MODELS_DIR", "SCAN_REVIEW_PYTHON"],
    artifactDirectories: [{ path: "{root}/data/models/review", rootEnv: "SCAN_REVIEW_MODELS_DIR", subdirectory: id }],
  }, null, 2));
  const { discoverModelPackages } = await import("./modelPackages");
  const { invalidateRegistryCache, findRegistryRow, upsertRegistryRow } = await import("./modelRegistryStore");
  discoverModelPackages(true);
  invalidateRegistryCache();
  const row = findRegistryRow(id);
  if (row && (row.name !== label || row.runtime !== "hayai")) upsertRegistryRow({ ...row, name: label, runtime: "hayai" });
  return fontReader(id);
}

export async function renameFontReader(id: string, label: string) {
  const reader = fontReader(id);
  if (!reader) throw Object.assign(new Error("Font reader not found"), { status: 404 });
  const clean = label.trim().slice(0, 80);
  if (!clean) throw Object.assign(new Error("Name the reader"), { status: 400 });
  const markerPath = join(reader.dir, "komatose-reader.json");
  const marker = JSON.parse(readFileSync(markerPath, "utf8"));
  writeFileSync(markerPath, JSON.stringify({ ...marker, label: clean }, null, 1));
  cache = undefined;
  return registerFontReader(reader.id);
}

/** Remove a reader's weights, package and registry row. The caller stops its server first. */
export async function deleteFontReader(id: string) {
  const reader = fontReader(id);
  if (!reader) throw Object.assign(new Error("Font reader not found"), { status: 404 });
  rmSync(reader.dir, { recursive: true, force: true });
  rmSync(join(packagesDir(), reader.id), { recursive: true, force: true });
  cache = undefined;
  const { discoverModelPackages } = await import("./modelPackages");
  const { invalidateRegistryCache, listRegistryRows, saveRegistryRows } = await import("./modelRegistryStore");
  discoverModelPackages(true);
  invalidateRegistryCache();
  saveRegistryRows(listRegistryRows(true).filter((row) => row.id !== reader.id));
}
