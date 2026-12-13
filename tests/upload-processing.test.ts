import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
process.env.SCAN_ROOT = await mkdtemp(join(tmpdir(), "komatose-upload-processing-"));
process.env.SCAN_DATA_DIR = join(process.env.SCAN_ROOT, "data");
process.env.DATABASE_URL = join(process.env.SCAN_DATA_DIR, "test.db");
const { sqlite } = await import("../src/lib/server/db");
const { getDoc } = await import("../src/lib/server/workflowStore");
const { getSeries, getEpisode, listImages } = await import("../src/lib/server/queries");
const { saveImageFile } = await import("../src/lib/server/storage");
const { listJobs } = await import("../src/lib/server/jobs");
const { saveSeriesUploadProcessing, preferences } = await import("../src/lib/server/workflowService");
const { startUploadProcessing, uploadSliceSize } = await import("../src/lib/server/uploadProcessing");

sqlite.exec(`INSERT INTO users(id,username,password_hash,role,created_at) VALUES('u','u','x','admin',1);
  INSERT INTO series(id,slug,title,created_at,updated_at) VALUES('s','s','Series',1,1);`);
const user = { id: "u", username: "u", role: "admin" } as any;

test("a fixed slice height is the page height after upscaling", () => {
  assert.deepEqual(uploadSliceSize({ sizing: "2500" }), { sizing: "2500" });
  assert.deepEqual(uploadSliceSize({ sizing: "2500" }, 2), { sizing: "custom", maxHeight: 1250 });
  assert.deepEqual(uploadSliceSize({ sizing: "custom", maxHeight: 3000 }, 4), { sizing: "custom", maxHeight: 750 });
  assert.deepEqual(uploadSliceSize({ sizing: "strips" }, 2), { sizing: "custom", maxHeight: 8000 });
  // Relative to the width, which upscaling scales the same way.
  assert.deepEqual(uploadSliceSize({ sizing: "pages" }, 4), { sizing: "pages" });
  // Never below the smallest slice.
  assert.deepEqual(uploadSliceSize({ sizing: "custom", maxHeight: 300 }, 4), { sizing: "custom", maxHeight: 200 });
});

test("upload settings are validated and either can be turned off", () => {
  const rev = () => getDoc<any>("series:s", {}).revision;
  assert.throws(() => saveSeriesUploadProcessing("s", rev(), { sizing: "huge" }), /Choose normal pages/);
  assert.throws(() => saveSeriesUploadProcessing("s", rev(), { sizing: "custom", maxHeight: "50" }), /whole-number slice height/);
  assert.throws(() => saveSeriesUploadProcessing("s", rev(), { upscale: "3" }), /Upscale by 1, 2 or 4/);
  saveSeriesUploadProcessing("s", rev(), { sizing: "custom", maxHeight: "2400", upscale: "2" });
  assert.deepEqual(getDoc<any>("series:s", {}).data.uploadSlice, { sizing: "custom", maxHeight: 2400 });
  assert.equal(getDoc<any>("series:s", {}).data.uploadUpscale, 2);
  // The studio's Settings › Series reads them from the chapter's preferences.
  assert.deepEqual(preferences("any-chapter", "s").uploadSlice, { sizing: "custom", maxHeight: 2400 });
  assert.equal(preferences("any-chapter", "s").uploadUpscale, 2);
  saveSeriesUploadProcessing("s", rev(), { sizing: "", upscale: "" });
  assert.equal(getDoc<any>("series:s", {}).data.uploadSlice, undefined);
  assert.equal(getDoc<any>("series:s", {}).data.uploadUpscale, undefined);
});

/** A strip with artwork bands separated by white gaps, as webtoon sites cut them. */
async function strip(width: number, height: number, band: number, gap: number) {
  const data = Buffer.alloc(width * height * 3, 255);
  for (let y = 0; y < height; y++)
    if (y % (band + gap) < band)
      for (let x = 0; x < width; x++) data.fill(40 + (y % 50), (y * width + x) * 3, (y * width + x) * 3 + 3);
  return sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

test("new uploads are sliced to the series page size; existing pages are left alone", async () => {
  sqlite.exec("INSERT INTO episodes(id,series_id,slug,title,created_at,updated_at) VALUES('e','s','e','E',1,1)");
  const series = (await getSeries("s"))!, episode = (await getEpisode("e"))!;
  const add = async (id: string, sort: number, bytes: Buffer) => {
    const file = await saveImageFile({ seriesSlug: "s", episodeSlug: "e", sortOrder: sort, originalName: `${id}.png`, bytes, mime: "image/png" });
    sqlite.prepare("INSERT INTO images(id,episode_id,filename,original_name,sort_order,width,height,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,1)")
      .run(id, "e", file.filename, `${id}.png`, sort, file.width, file.height);
  };
  await add("kept", 0, await strip(200, 900, 250, 40));
  await add("new-1", 1, await strip(200, 1400, 250, 40));
  await add("new-2", 2, await strip(200, 1400, 250, 40));
  assert.equal(startUploadProcessing({ series, episode, user }, ["new-1", "new-2"]), undefined, "nothing to do by default");
  saveSeriesUploadProcessing("s", getDoc<any>("series:s", {}).revision, { sizing: "custom", maxHeight: "600" });
  const started = startUploadProcessing({ series, episode, user }, ["new-1", "new-2"]);
  assert.ok(started);
  assert.match(started.summary, /600 px pages/);
  for (let i = 0; i < 200; i++) {
    const job = listJobs("e").find((j) => j.id === started.jobId);
    if (job && !["running", "queued"].includes(job.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const job = listJobs("e").find((j) => j.id === started.jobId)!;
  assert.equal(job.state, "completed", String(job.error ?? job.progress.message));
  const pages = await listImages("e");
  assert.ok(pages.some((p) => p.id === "kept" && p.height === 900), "pages already in the chapter are not recut");
  const sliced = pages.filter((p) => p.id !== "kept");
  assert.ok(sliced.length > 2, `${sliced.length} pages`);
  assert.ok(sliced.every((p) => p.height <= 660), sliced.map((p) => p.height).join(","));
  assert.equal(sliced.reduce((sum, p) => sum + p.height, 0), 2800, "no pixels lost");
});
