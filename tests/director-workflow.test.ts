import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, symlink, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import sharp from "sharp";
import { pageStepStamp, type PageData } from "../src/lib/workflow";

const repo = process.cwd();
process.env.SCAN_ROOT = await mkdtemp(join(tmpdir(), "scan-director-"));
process.env.DATABASE_URL = join(process.env.SCAN_ROOT, "data/test.db");
await symlink(join(repo, "ocr"), join(process.env.SCAN_ROOT, "ocr"));
process.env.SCAN_WORKFLOW_PYTHON = join(repo, ".venv-workflow/bin/python");
process.env.LLAMASWAP_URL = "http://director.fixture/v1";
// The read stage's region-extent check runs the real text detector; it is covered by
// director-region-extent.test.ts with a fake one, so these workflow fixtures turn it off.
process.env.SCAN_DIRECTOR_REGION_EXTENT = "0";
process.env.LLAMASWAP_API_KEY = "fixture";
const { sqlite } = await import("../src/lib/server/db");
const { getDoc, putDoc } = await import("../src/lib/server/workflowStore");
const {
  cleanComplete,
  cleanBlockers,
  snapshotPage,
  recordPageChange,
  undoDirectorChange,
  pageFingerprint,
  inDirectorLane,
} = await import("../src/lib/server/directorState");
const { directorOverview } = await import("../src/lib/server/directorService");
const { withDirector } = await import("../src/lib/server/directorAudit");
const { createJob, appendJobLog, listJobs, updateJob } =
  await import("../src/lib/server/jobs");

sqlite
  .prepare(
    "INSERT INTO users(id,username,password_hash,role,created_at) VALUES('u','User','x','admin',1)",
  )
  .run();
sqlite
  .prepare(
    "INSERT INTO series(id,slug,title,created_at,updated_at) VALUES('s','s','Series',1,1)",
  )
  .run();
sqlite
  .prepare(
    "INSERT INTO episodes(id,series_id,slug,title,created_at,updated_at) VALUES('e','s','e','Episode',1,1)",
  )
  .run();
for (const [id, role, order] of [
  ["p1", "page", 1],
  ["p2", "page", 2],
  ["credit", "post-credits", 3],
] as const)
  sqlite
    .prepare(
      "INSERT INTO images(id,episode_id,filename,original_name,sort_order,width,height,created_at,role) VALUES(?,?,?,?,?,?,?,?,?)",
    )
    .run(id, "e", `${id}.png`, `${id}.png`, order, 100, 100, 1, role);
const marked: PageData = { cleanApproved: true, cleaned: "asset" };
marked.completed = { clean: pageStepStamp("clean", marked, [], [], []) };
for (const id of ["p1", "credit"]) {
  const doc = getDoc<PageData>(`page:${id}`, {});
  putDoc("e", doc.id, marked, doc.revision);
}

test("page Clean gate and chapter Clean gate use independent story-page prerequisites", () => {
  assert.equal(cleanComplete("e", "p1"), true);
  assert.equal(cleanComplete("e", "p2"), false);
  assert.equal(cleanComplete("e", "credit"), false);
  assert.deepEqual(cleanBlockers("e"), ["p2"]);
  assert.deepEqual(cleanBlockers("e", "p1"), []);
  const overview = directorOverview("e");
  assert.deepEqual(
    overview.pages.map((p) => p.id),
    ["p1", "p2"],
  );
});

test("Director edit undo restores content and keeps human completion and revision history", () => {
  sqlite
    .prepare(
      `INSERT INTO lines(id,episode_id,image_id,body,line_type,status,placed,sort_order,updated_at,updated_by,source,source_state)
    VALUES('l','e','p1','Hello','plain','none',1,0,1,'u','こんにちは','read')`,
    )
    .run();
  const runId = createJob("e", "director", { engine: "fixture", model: "" });
  sqlite
    .prepare(
      `INSERT INTO director_runs(id,episode_id,user_id,scope,image_id,model,proofreader,state,page_ids,message,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      runId,
      "e",
      "u",
      "page",
      "p1",
      "{}",
      "{}",
      "completed",
      '["p1"]',
      "",
      1,
      1,
    );
  const before = snapshotPage("e", "p1");
  sqlite
    .prepare(
      "UPDATE lines SET body='Hi',source='やあ',updated_at=2 WHERE id='l'",
    )
    .run();
  const after = snapshotPage("e", "p1");
  const changeId = recordPageChange(
    runId,
    "e",
    "p1",
    "Edit translation",
    before,
    after,
  )!;
  const historyBefore = (
    sqlite
      .prepare(
        "SELECT count(*) AS n FROM workflow_revisions WHERE episode_id='e'",
      )
      .get() as any
  ).n;
  undoDirectorChange("e", changeId);
  const line = sqlite
    .prepare("SELECT body,source FROM lines WHERE id='l'")
    .get() as any;
  assert.deepEqual(line, { body: "Hello", source: "こんにちは" });
  assert.equal(
    getDoc<PageData>("page:p1", {}).data.completed?.clean,
    marked.completed?.clean,
  );
  assert.ok(
    (
      sqlite
        .prepare(
          "SELECT count(*) AS n FROM workflow_revisions WHERE episode_id='e'",
        )
        .get() as any
    ).n >= historyBefore,
  );
  assert.equal(
    (
      sqlite
        .prepare("SELECT undone FROM director_changes WHERE id=?")
        .get(changeId) as any
    ).undone,
    1,
  );
});

test("Director model audit retains complete prompts and responses independently of Jobs clipping", () => {
  const runId = (
    sqlite
      .prepare(
        "SELECT id FROM director_runs WHERE image_id='p1' ORDER BY created_at DESC LIMIT 1",
      )
      .get() as any
  ).id;
  const prompt = "P".repeat(12000),
    response = "R".repeat(12000);
  withDirector({ runId, episodeId: "e", imageId: "p1" }, () =>
    appendJobLog(runId, { request: prompt, response }),
  );
  const event = sqlite
    .prepare(
      "SELECT detail FROM director_events WHERE run_id=? AND kind='model' ORDER BY id DESC LIMIT 1",
    )
    .get(runId) as any;
  const full = JSON.parse(event.detail);
  assert.equal(full.request.length, 12000);
  assert.equal(full.response.length, 12000);
  const job = listJobs("e").find((item) => item.id === runId)!;
  assert.ok((job.progress.log as any[]).at(-1).request.length < 12000);
  updateJob(runId, "completed", { message: "Fixture complete" });
});

const { getSeries, getEpisode, listLines, listImages } =
  await import("../src/lib/server/queries");
const { saveImageFile } = await import("../src/lib/server/storage");
const { storeAsset } = await import("../src/lib/server/workflowStore");
const { uploadFont } = await import("../src/lib/server/typesetting");
const { createLocalHttpRow, updateRegistryRow } =
  await import("../src/lib/server/modelRegistryStore");
const { fixturePasses, localMaskFixture } = await import("./local-ocr-fixture");
const {
  startDirector: startDirectorActual,
  stopDirector,
  resumeDirector,
  undoDirector,
  directorOverviewAsync,
  resetDirectorPage,
  directorPreflight,
  recoverDirectorRuns,
} = await import("../src/lib/server/directorService");
const { ALL_DIRECTOR_TASKS } = await import("../src/lib/director");
// Most fixtures exercise the complete workflow; paid tasks are explicitly selected here.
const startDirector = (opts: Parameters<typeof startDirectorActual>[0]) =>
  startDirectorActual({...opts, policy: {tasks: [...ALL_DIRECTOR_TASKS], ...opts.policy}});

test('granular task defaults exclude every paid proofreading task and keep stages independent',async()=>{
  const {directorPolicy,directorTaskStages,SAVED_DIRECTOR_TASKS}=await import('../src/lib/director');
  assert.deepEqual(directorPolicy().tasks,SAVED_DIRECTOR_TASKS);
  assert.deepEqual([...directorTaskStages(['prepare'])],['prepare']);
  assert.deepEqual([...directorTaskStages(['regions'])],['read']);
  assert.deepEqual([...directorTaskStages(['classify'])],['classify']);
  assert.deepEqual([...directorTaskStages(['proofread-raw'])],['translate']);
  assert.deepEqual([...directorTaskStages(['request-raw'])],['raw-proofread']);
  assert.deepEqual([...directorTaskStages(['localize-raw'])],['raw-proofread']);
  assert.ok(!directorPolicy({tasks:['localize-raw'],savedProofreadsOnly:true}).tasks.length);
});

const {
  memorySettings,
  saveMemorySettings,
  referenceCandidates,
  loadSeriesMemory,
  memoryFingerprint,
  createDirectorType,
  summarizeTypeDescription,
} = await import("../src/lib/server/directorMemory");
const { directorModel } = await import("../src/lib/server/directorModel");
const { directorPolicy } = await import("../src/lib/director");
const model = createLocalHttpRow({
  name: "Director fixture",
  slug: "director-fixture",
});
await fixturePasses(model.id, [
  "director",
  "vision",
  "proofreadEnglish",
  "pageImageProofread",
]);
const font = (
  await uploadFont(
    "s",
    "Fixture.otf",
    await readFile(
      "/usr/share/fonts/julietaula-montserrat-fonts/Montserrat-Regular.otf",
    ),
  )
).font;
const settings = getDoc<any>("series:s", {});
putDoc(
  null,
  settings.id,
  {
    ...settings.data,
    regionKinds: [
      { id: "plain", label: "Dialogue", color: "#ffffff" },
      { id: "thought", label: "Thought", color: "#cccccc" },
    ],
    style: { fontId: font.id, size: 16, minSize: 8, autoContrast: false },
    regionAi: {
      proofread: { engine: model.id, model: model.slug },
      transcriptionModels: ["missing-reader"],
    },
  },
  settings.revision,
);
const selected = { engine: model.id, model: model.slug };
const user = { id: "u", username: "User", role: "admin" as const };
const requests: {
  purpose: string;
  correction?: string;
  data: any;
  imageCount: number;
  model: string;
  schema: any;
}[] = [];
let respond: (purpose: string, data: any) => any = (purpose, data) => {
  if (purpose === "verify-lettering")
    return { hasLettering: true, reason: "Lettering is visible in the target area." };
  if (purpose === "learn-region-example")
    return {
      cues: "Rounded balloon and short tail indicate dialogue.",
      conflicts: "",
    };
  if (purpose === "summarize-region-type")
    return {
      description:
        "Rounded speech balloon with a short tail; dialogue spoken by a character.",
      conflicts: "",
    };
  if (purpose === "inspect-region-presentation")
    return { observations: data.regions.map((line:any)=>({lineId:line.id,enclosure:"bubble",handwritten:false,letteringVisible:true,role:"speech",reason:"Visible surrounding speech balloon."})) };
  if (purpose === "classify-regions")
    return {
      classifications: data.regions.map((line: any) => ({
        lineId: line.id,
        typeId: "plain",
        newLabel: "",
        parentType: "",
        certain: true,
        reason: "Visible speech balloon.",
        candidateTypeIds: [],
        referenceIds: data.typeDescriptions
          .filter((item: any) => item.typeId === "plain")
          .map((item: any) => item.id),
      })),
    };
  if (purpose === "correct-text") {
    const entry=(line:any)=>data.priorProofread?.split('\n').findLast((text:string)=>text.includes(`Region ${line.id}: Original source: `));
    const missing=data.regions.filter((line:any)=>!entry(line) && !line.source?.trim());
    return {
      reason:"Mapped the raw proofreader's source and English",sourceReviewLineIds:missing.map((line:any)=>line.id),textComplete:!missing.length,
      edits:data.regions.filter((line:any)=>!missing.includes(line)).map((line:any)=>{
        const proof=entry(line);
        const source=proof?.split('Original source: ')[1]?.split('; English:')[0] || line.source || 'こんにちは';
        const later=data.priorProofread?.split('\n').findLast((text:string)=>text.includes(`Region ${line.id}: English shown: `));
        const english=later?.split('English shown: ')[1] || proof?.split('; English: ')[1] || line.english || 'Hello';
        return {lineId:line.id,source:line.source===source && line.sourceState==='read'?null:source,
          english:line.english===english?null:english,reason:'Apply the supplied proofreader answer'};
      }).filter((edit:any)=>edit.source!==null || edit.english!==null),
    };
  }
  if (purpose === "inspect-unreadable-regions")
    return {
      decisions: data.regions.map((line: any) => ({
        lineId: line.id,
        verdict: "text",
        certain: true,
        source: line.source || "こんにちは",
        duplicateOf: "",
        evidence: "Visible lettering in the source crop",
      })),
    };
  if (purpose === "inspect-region-coverage") return { regions: [] };
  if (purpose === "repair-lettering")
    return { needsGeometry: false, needsClassification: false, edits: [] };
  if (purpose === "check-page") return { findings: [] };
  if (purpose === "chapter-consistency") return { issues: [] };
  if (purpose === "plan-balloon-fills")
    return {decisions: data.regions.map((r: any) => ({lineId:r.id,eligible:false,plainBubble:false,borderIntact:false,borderCrossed:false,interiorArtwork:false,reason:"No enclosed balloon in this fixture"}))};
  if (purpose === "inspect-cleaning-mask")
    return {
      safe: true,
      editorSafe: true,
      problem: "none",
      lineIds: [],
      reason: "No damage.",
    };
  if (purpose === "inspect-cleaning")
    return { safe: true, problem: "none", reason: "No damage.", ...(data.scope==='region' && data.regions?.[0]?.bubbleToolsOnly===false ? {artworkDefects:[]} : {}) };
  throw new Error(`Unexpected Director purpose: ${purpose}`);
};
let proofreaderReply: ((mode:string,data:any)=>string)|undefined;
const proofreaderRequests: {mode:string;prompt:string;imageCount:number}[]=[];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith("/models")) return Response.json({ data: [] });
  if (!String(url).endsWith("/chat/completions"))
    return Response.json({}, { status: 503 });
  const payload = JSON.parse(String(init?.body));
  const content = payload.messages?.[1]?.content;
  let input: any;
  try {
    input = JSON.parse(Array.isArray(content) ? content[0].text : content);
  } catch {
    input = {};
  }
  if (input.purpose) {
    const imageCount = Array.isArray(content)
      ? content.filter((part: any) => part.type === "image_url").length
      : 0;
    requests.push({
      ...input,
      imageCount,
      model: payload.model,
      schema: payload.response_format?.json_schema?.schema,
    });
    if (input.purpose === "correct-text") {
      assert.equal(imageCount,0,"Director text correction must use proofreader text, never OCR images");
      assert.ok(input.data.chapter.length <= 12);
      assert.ok(JSON.stringify(input.data.chapter).length <= 6000);
      assert.ok(
        input.data.chapter.every(
          (line: any) =>
            !input.data.regions.some((target: any) => target.id === line.id),
        ),
      );
    }
    if (input.purpose === "classify-regions") {
      assert.equal(
        input.data.examples,
        undefined,
        "individual reference descriptions must not reach classification",
      );
      assert.equal(
        input.data.referenceImageIds,
        undefined,
        "historical crops must not reach classification",
      );
      assert.equal(imageCount, input.data.regions.length + 1);
      assert.ok(
        imageCount <= 5,
        "classification must keep current-page image batches small",
      );
      assert.equal(input.data.imageOrder.length, imageCount);
      assert.ok(
        input.data.imageOrder.every(
          (label: string) => !label.startsWith("reference "),
        ),
      );
      assert.equal(
        new Set(input.data.typeDescriptions.map((item: any) => item.typeId))
          .size,
        input.data.typeDescriptions.length,
      );
      for (const description of input.data.typeDescriptions) {
        assert.ok(description.description.length <= 700);
        assert.ok(description.conflicts.length <= 250);
        assert.equal(description.exampleIds, undefined);
        assert.equal(description.crop, undefined);
      }
    }
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify(await(async()=>{const response=await respond(input.purpose,input.data); /* Findings predate severities: an unmarked one is a blocker. */ if(input.purpose==="check-page" && Array.isArray(response?.findings)) return {...response,findings:response.findings.map((f:any)=>({severity:"blocker",...f}))}; if(input.purpose==="inspect-region-coverage" && response?.regions) return {...response,edits:response.edits||[],regions:response.regions.map(({x,y,w,h}:any)=>({x,y,w,h}))};return response;})()),
          },
        },
      ],
    });
  }
  return Response.json({
    choices: [
      {
        message: {
          content: JSON.stringify({
            critique: await (async()=>{
              const system=String(payload.messages?.[0]?.content||'');
              const mode=/continuing a conversation/.test(system)?'follow-up':/Read the raw page/.test(system)?'raw':'critique';
              const job=sqlite.prepare("SELECT payload FROM workflow_jobs WHERE kind='page-proofread' AND state='running' ORDER BY created_at DESC LIMIT 1").get() as any;
              const jobPayload=job?JSON.parse(job.payload):{};
              const rows=(await listLines(jobPayload.imageId ? (sqlite.prepare('SELECT episode_id FROM images WHERE id=?').get(jobPayload.imageId) as any)?.episode_id : 'e')).filter(l=>l.imageId===jobPayload.imageId);
              const prompt=typeof content==='string'?content:JSON.stringify(content);
              proofreaderRequests.push({mode,prompt,imageCount:Array.isArray(content)?content.filter((p:any)=>p.type==='image_url').length:0});
              return proofreaderReply?.(mode,{prompt,rows,jobPayload}) ?? (mode==='critique'?'Source and English are accurate. No visual defects.':rows.map(l=>`Region ${l.id}: Original source: ${l.source||'こんにちは'}; English: ${l.body||'Hello'}`).join('\n'));
            })(),
          }),
        },
      },
    ],
  });
};
async function seedChapter(
  id: string,
  order: number,
  status = "raws",
  fixture?: string,
) {
  sqlite
    .prepare(
      "INSERT INTO episodes(id,series_id,slug,title,sort_order,status,created_at,updated_at) VALUES(?,?,?,?,?,?,1,1)",
    )
    .run(id, "s", id, id, order, status);
  const bytes = fixture
    ? await sharp(await readFile(join(repo, fixture)))
        .resize({ width: 400 })
        .png()
        .toBuffer()
    : await sharp({
        create: { width: 400, height: 500, channels: 3, background: "white" },
      })
        .png()
        .toBuffer();
  const file = await saveImageFile({
    seriesSlug: "s",
    episodeSlug: id,
    sortOrder: 0,
    originalName: "page.png",
    bytes,
    mime: "image/png",
  });
  const imageId = `${id}-page`,
    lineId = `${id}-line`;
  sqlite
    .prepare(
      `INSERT INTO images(id,episode_id,filename,original_name,sort_order,width,height,created_at,updated_at,page_number,caption)
    VALUES(?,?,?,'page.png',0,?,?,1,1,1,'Two people talk')`,
    )
    .run(imageId, id, file.filename, file.width, file.height);
  sqlite
    .prepare(
      `INSERT INTO lines(id,episode_id,image_id,body,line_type,status,placed,x,y,w,h,sort_order,updated_at,updated_by,source,source_state)
    VALUES(?,?,?,'Hello','plain','none',1,.2,.2,.5,.3,0,1,'u','こんにちは','read')`,
    )
    .run(lineId, id, imageId);
  const artwork = await storeAsset(bytes);
  const page = getDoc<any>(`page:${imageId}`, {});
  putDoc(
    id,
    page.id,
    { prepared: artwork, preparedAt: 1, cleanBase: artwork },
    page.revision,
  );
  const region = getDoc<any>(`region:${lineId}`, {});
  putDoc(
    id,
    region.id,
    {
      polygon: [
        { x: 0.2, y: 0.2 },
        { x: 0.7, y: 0.2 },
        { x: 0.7, y: 0.5 },
        { x: 0.2, y: 0.5 },
      ],
      styleFromSeries: true,
    },
    region.revision,
  );
  return {
    episode: (await getEpisode(id))!,
    series: (await getSeries("s"))!,
    imageId,
    lineId,
    artwork,
  };
}
async function waitRun(id: string) {
  for (let i = 0; i < 1200; i++) {
    const row = sqlite
      .prepare("SELECT * FROM director_runs WHERE id=?")
      .get(id) as any;
    if (!["running", "pausing", "stopping", "recovering"].includes(row.state))
      return row;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Director run timed out ${id}`);
}
async function runPage(
  page: Awaited<ReturnType<typeof seedChapter>>,
  policy?: Partial<import("../src/lib/director").DirectorPolicy>,
) {
  const { runId } = await startDirector({
    ...page,
    user,
    scope: "page",
    imageId: page.imageId,
    model: selected,
    policy,
  });
  const run = await waitRun(runId);
  assert.equal(run.state, "completed", run.message);
  return {
    runId,
    overview: await directorOverviewAsync(page.episode.id, runId),
  };
}

test("Director records verified Clean completion without approving text or geometry", async () => {
  const page = await seedChapter("unattended", 2);
  const result = await runPage(page);
  assert.equal(
    result.overview.pages[0].state,
    "passed",
    result.overview.pages[0].detail,
  );
  const doc = getDoc<any>(`page:${page.imageId}`, {}).data;
  assert.equal(doc.cleanApproved, true);
  assert.equal(doc.completed.clean, pageStepStamp("clean", doc, [], [], []));
  assert.equal(doc.completed.typeset, undefined);
  assert.notEqual((await listLines(page.episode.id))[0].status, "approved");
  assert.notEqual(
    getDoc<any>(`region:${page.lineId}`, {}).data.geometryApproved,
    true,
  );
  assert.ok(getDoc<any>(`region:${page.lineId}`, {}).data.layout?.key);
  assert.equal(
    (
      sqlite
        .prepare(
          "SELECT count(*) n FROM director_stages WHERE run_id=? AND state=?",
        )
        .get(result.runId, "passed") as any
    ).n,
    (await import("../src/lib/director")).DIRECTOR_STAGES.length,
  );
  const before = requests.length;
  await directorOverviewAsync(page.episode.id);
  assert.equal(requests.length, before, "loading progress does not rerun AI");
});

test("memory uses only finished or handpicked earlier chapters and caches visual learning", async () => {
  const finished = await seedChapter(
    "finished",
    3,
    "done",
    "fixtures/test-pages/001.jpg",
  );
  const draft = await seedChapter(
    "draft",
    4,
    "raws",
    "fixtures/manhwa-pages/001.png",
  );
  const future = await seedChapter("future", 9, "done");
  const target = await seedChapter("memory-target", 5);
  let candidates = await referenceCandidates("s", target.episode);
  assert.ok(candidates.candidates.some((x) => x.id === finished.lineId));
  assert.ok(
    !candidates.candidates.some(
      (x) => x.id === draft.lineId || x.id === future.lineId,
    ),
  );
  const config = memorySettings("s");
  saveMemorySettings("s", config.revision, { episodeIds: [draft.episode.id] });
  candidates = await referenceCandidates("s", target.episode);
  assert.ok(candidates.candidates.some((x) => x.id === draft.lineId));
  const call = directorModel(
    selected,
    directorPolicy(),
    new AbortController().signal,
  );
  const start = requests.filter(
    (x) => x.purpose === "learn-region-example",
  ).length;
  const summaryStart = requests.filter(
    (x) => x.purpose === "summarize-region-type",
  ).length;
  const first = await loadSeriesMemory(
    target.series,
    target.episode,
    call,
    new AbortController().signal,
  );
  assert.equal(first.examples.length, 2, JSON.stringify(first.warnings));
  assert.ok(
    first.descriptions.some(
      (d) => d.typeId === "plain" && d.description && d.exampleIds.length === 2,
    ),
  );
  assert.equal(
    requests.filter((x) => x.purpose === "summarize-region-type").length,
    summaryStart + 1,
  );
  assert.equal(
    requests.filter((x) => x.purpose === "learn-region-example").length,
    start + 2,
  );
  await loadSeriesMemory(
    target.series,
    target.episode,
    call,
    new AbortController().signal,
  );
  assert.equal(
    requests.filter((x) => x.purpose === "learn-region-example").length,
    start + 2,
    "cached examples avoid repeated visual calls",
  );
  assert.equal(
    requests.filter((x) => x.purpose === "summarize-region-type").length,
    summaryStart + 1,
    "unchanged type descriptions are reused without another model call",
  );
  sqlite
    .prepare("UPDATE lines SET source='やあ' WHERE id=?")
    .run(finished.lineId);
  await loadSeriesMemory(
    target.series,
    target.episode,
    call,
    new AbortController().signal,
  );
  assert.equal(
    requests.filter((x) => x.purpose === "learn-region-example").length,
    start + 3,
    "only changed example is refreshed",
  );
  assert.equal(
    requests.filter((x) => x.purpose === "summarize-region-type").length,
    summaryStart + 2,
  );
  const before = await memoryFingerprint("s", target.episode);
  const cfg = memorySettings("s");
  saveMemorySettings("s", cfg.revision, {
    rules: { plain: "Round speech balloon with a tail." },
  });
  assert.notEqual(await memoryFingerprint("s", target.episode), before);
  assert.throws(
    () => saveMemorySettings("s", 0, { episodeIds: ["outside-series"] }),
    /changed/,
  );
  const current = memorySettings("s");
  assert.throws(
    () =>
      saveMemorySettings("s", current.revision, {
        episodeIds: ["outside-series"],
      }),
    /outside/,
  );
});

test("pages classified at once share one summary of the same type", async () => {
  const type = { id: "shared-summary", label: "Shared" };
  const examples = [{ id: "shared-1", episodeId: "e", imageId: "p", lineId: "shared-1", typeId: type.id, fingerprint: "f",
    crop: "", overview: "", rendered: "", cues: "Round border.", conflicts: "" }];
  let calls = 0;
  const call = (async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { description: "Round speech balloon", conflicts: "" };
  }) as unknown as import("../src/lib/server/directorModel").DirectorModelCall;
  const signal = new AbortController().signal;
  const [a, b] = await Promise.all([
    summarizeTypeDescription("s", type, "", examples, call, signal),
    summarizeTypeDescription("s", type, "", examples, call, signal),
  ]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
});

test("type descriptions compact large cached evidence in bounded text-only batches and refresh only on input changes", async () => {
  const type = { id: "summary-test", label: "Summary test" };
  const examples = Array.from({ length: 12 }, (_, index) => ({
    id: `summary-example-${index}`,
    episodeId: "e",
    imageId: "p1",
    lineId: `summary-example-${index}`,
    typeId: type.id,
    fingerprint: `source-${index}`,
    crop: "PRIVATE-CROP",
    overview: "PRIVATE-OVERVIEW",
    rendered: "PRIVATE-RENDERED",
    cues: "Observable bubble border and typography. ".repeat(45),
    conflicts: "Variant border. ".repeat(20),
  }));
  const calls: any[] = [];
  const call = (async (
    purpose: string,
    system: string,
    data: any,
    images: Buffer[],
    schema: any,
  ) => {
    assert.equal(purpose, "summarize-region-type");
    assert.deepEqual(images, []);
    assert.ok(data.examples.length <= 8);
    assert.ok(JSON.stringify(data).length < 12000);
    assert.ok(!JSON.stringify(data).includes("PRIVATE-"));
    assert.equal(schema.properties.description.maxLength, 1400);
    assert.equal(schema.properties.conflicts.maxLength, 1000);
    assert.match(system, /explicit user rule takes precedence/i);
    calls.push(data);
    return {
      description: `Merged description ${calls.length}`,
      conflicts: "Border varies between examples.",
    };
  }) as import("../src/lib/server/directorModel").DirectorModelCall;
  const signal = new AbortController().signal;
  const summary = await summarizeTypeDescription(
    "s",
    type,
    "Preserve the manual convention",
    examples,
    call,
    signal,
  );
  // Batches are bounded by text size: four of these long descriptions fit in one call.
  // The three batches are summarized at once, then one call merges their summaries.
  assert.equal(calls.length, 4);
  assert.ok(calls.every((c) => c.previousSummary === null));
  assert.deepEqual(
    calls[3].examples.map((e: any) => e.cues),
    ["Merged description 1", "Merged description 2", "Merged description 3"],
  );
  assert.ok(
    calls.every((c) => c.userRule === "Preserve the manual convention"),
  );
  assert.deepEqual(
    summary.exampleIds,
    examples.map((e) => e.id),
  );
  assert.equal(summary.description, "Merged description 4");
  assert.deepEqual(
    await summarizeTypeDescription(
      "s",
      type,
      "Preserve the manual convention",
      examples,
      call,
      signal,
    ),
    summary,
  );
  assert.equal(
    calls.length,
    4,
    "unchanged descriptions do not require model calls",
  );
  await summarizeTypeDescription(
    "s",
    type,
    "New manual convention",
    examples,
    call,
    signal,
  );
  assert.equal(
    calls.length,
    8,
    "manual rules invalidate the matching type summary",
  );
  await summarizeTypeDescription(
    "s",
    type,
    "New manual convention",
    examples.slice(1),
    call,
    signal,
  );
  assert.equal(
    calls.length,
    12,
    "excluded references invalidate the matching type summary",
  );
  const modified = examples
    .slice(1)
    .map((e, index) =>
      index === 0 ? { ...e, cues: "Changed source cues" } : e,
    );
  await summarizeTypeDescription(
    "s",
    type,
    "New manual convention",
    modified,
    call,
    signal,
  );
  assert.equal(
    calls.length,
    16,
    "changed cached example descriptions are not reused",
  );
  await assert.rejects(
    summarizeTypeDescription(
      "s",
      { id: "failed-summary", label: "Failed" },
      "",
      examples,
      (async () => {
        throw new Error("Summary unavailable");
      }) as import("../src/lib/server/directorModel").DirectorModelCall,
      signal,
    ),
    /Summary unavailable/,
  );
  assert.equal(
    sqlite
      .prepare(
        "SELECT 1 FROM director_type_descriptions WHERE type_id='failed-summary'",
      )
      .get(),
    undefined,
  );
  sqlite
    .prepare(
      "DELETE FROM director_type_descriptions WHERE series_id='s' AND type_id='summary-test'",
    )
    .run();
});

test("visually corrects an existing wrong type, preserves custom styles and supports undo", async () => {
  const page = await seedChapter("wrong-type", 6);
  sqlite
    .prepare("UPDATE lines SET line_type='thought' WHERE id=?")
    .run(page.lineId);
  const region = getDoc<any>(`region:${page.lineId}`, {});
  // Thought defaults to italic and plain dialogue to normal; the region's own fill and size are custom.
  const config = getDoc<any>("series:s", {});
  const savedStyles = config.data.styles;
  putDoc(null, config.id, {
    ...config.data,
    styles: { ...savedStyles, thought: { ...savedStyles?.thought, emphasis: "italic" }, plain: { ...savedStyles?.plain, emphasis: "normal" } },
  }, config.revision);
  const ownStyle = { fontId: font.id, size: 15, minSize: 8, fill: "#335577", emphasis: "italic" };
  putDoc(
    page.episode.id,
    region.id,
    { ...region.data, style: ownStyle, styleFromSeries: undefined },
    region.revision,
  );
  const result = await runPage(page);
  const restored = getDoc<any>("series:s", {});
  putDoc(null, restored.id, { ...restored.data, styles: savedStyles }, restored.revision);
  assert.equal(
    result.overview.pages[0].state,
    "passed",
    result.overview.pages[0].detail,
  );
  assert.equal((await listLines(page.episode.id))[0].lineType, "plain");
  const style = getDoc<any>(`region:${page.lineId}`, {}).data.style;
  assert.equal(style.fill, "#335577");
  assert.equal(style.size, 15);
  assert.equal(style.fontId, font.id);
  assert.equal(style.emphasis, "normal", "the thought default must not follow the region to dialogue");
  assert.ok(
    result.overview.events.some((event) => event.kind === "type:changed"),
  );
  undoDirector({ episodeId: page.episode.id, runId: result.runId });
  assert.equal((await listLines(page.episode.id))[0].lineType, "thought");
});

test("a region with no matching type is set to plain, and Director never creates a series type", async () => {
  const page = await seedChapter("new-type", 6);
  const before = JSON.stringify(getDoc<any>("series:s", {}).data.regionKinds);
  const normal = respond;
  respond = (purpose, data) =>
    purpose === "classify-regions"
      ? {
          classifications: data.regions.map((line: any) => ({
            lineId: line.id,
            typeId: "",
            newLabel: "Radio dialogue",
            parentType: "plain",
            certain: true,
            reason: "Visible jagged radio balloon.",
            referenceIds: [],
            candidateTypeIds: [],
          })),
        }
      : normal(purpose, data);
  try {
    const result = await runPage(page);
    assert.equal(result.overview.pages[0].state, "passed", result.overview.pages[0].detail);
    assert.equal((await listLines(page.episode.id))[0].lineType, "plain");
    assert.equal(JSON.stringify(getDoc<any>("series:s", {}).data.regionKinds), before, "no type was created");
    assert.equal((sqlite.prepare("SELECT count(*) n FROM director_created_types").get() as any).n, 0);
  } finally {
    respond = normal;
  }
});

test("ambiguous or locked classification becomes a blocker and never silently passes", async () => {
  const page = await seedChapter("locked-type", 6);
  sqlite
    .prepare("UPDATE lines SET line_type='thought' WHERE id=?")
    .run(page.lineId);
  const region = getDoc<any>(`region:${page.lineId}`, {});
  putDoc(
    page.episode.id,
    region.id,
    { ...region.data, locked: true },
    region.revision,
  );
  const result = await runPage(page);
  assert.equal(result.overview.pages[0].state, "unresolved");
  assert.match(result.overview.pages[0].detail, /locked|layout/i);
  assert.equal((await listLines(page.episode.id))[0].lineType, "thought");
  assert.ok(
    result.overview.pages[0].findings.some((f: any) => f.stage === "classify"),
  );
});

test("outside handwritten speech is corrected to Aside using physical evidence, never treated as bubble dialogue or SFX", async (t) => {
  const originalConfig=getDoc<any>('series:s',{}).data;
  const config=getDoc<any>('series:s',{});
  putDoc('s',config.id,{...config.data,regionKinds:[...config.data.regionKinds,
    {id:'//',label:'Aside'},{id:'::',label:'SFX'}],
    },config.revision);
  const normal=respond;
  try {
    for(const guessed of ['plain','::']) await t.test(guessed,async()=>{
      const page=await seedChapter(`outside-aside-${guessed==='plain'?'dialogue':'sfx'}`,30);
      const region=getDoc<any>(`region:${page.lineId}`,{});
      putDoc(page.episode.id,region.id,{...region.data,detectionKind:'free'},region.revision);
      let classifications=0;
      const start=requests.length;
      respond=(purpose,data)=>{
        const result=normal(purpose,data);
        if(purpose==='inspect-region-presentation') return {observations:[{lineId:page.lineId,enclosure:'none',handwritten:true,letteringVisible:true,role:'speech',reason:'Handwritten speech outside the adjacent bubble; short speaker leader only.'}]};
        if(purpose==='classify-regions') {
          classifications++;
          assert.equal(data.regions[0].detectionKind,'free');
          assert.equal(data.regions[0].presentation.enclosure,'none');
          if(classifications===2) assert.match(data.responseCorrection,/OUTSIDE.*Aside/);
          return {classifications:result.classifications.map((decision:any)=>({...decision,typeId:classifications===1?guessed:'//',referenceIds:[],reason:classifications===1?'Handwritten outside the bubble.':'Aside speech outside the bubble.'}))};
        }
        return result;
      };
      const result=await runPage(page);
      assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
      assert.equal(classifications,2);
      const line=(await listLines(page.episode.id))[0];
      assert.equal(line.lineType,'//');
      assert.equal(getDoc<any>(`region:${line.id}`,{}).data.directorPresentation.enclosure,'none');
      const inspection=requests.slice(start).find(r=>r.purpose==='inspect-region-presentation')!;
      assert.equal(inspection.imageCount,3,'Raw page plus context and exact-target crop');
      assert.equal(inspection.data.imageOrder.length,3);
    });
    await t.test('a contradictory certain classification stops before changing the region',async()=>{
      const page=await seedChapter('outside-aside-rejected',30);
      const region=getDoc<any>(`region:${page.lineId}`,{});
      putDoc(page.episode.id,region.id,{...region.data,detectionKind:'free'},region.revision);
      respond=(purpose,data)=>purpose==='inspect-region-presentation'
        ?{observations:[{lineId:page.lineId,enclosure:'none',handwritten:true,letteringVisible:true,role:'speech',reason:'Outside speech, no enclosing border.'}]}
        :normal(purpose,data);
      const result=await runPage(page);
      assert.equal(result.overview.pages[0].state,'unresolved');
      assert.match(result.overview.pages[0].detail,/OUTSIDE.*Aside/);
      assert.equal((await listLines(page.episode.id))[0].lineType,'plain');
      assert.equal(getDoc<any>(`region:${page.lineId}`,{}).data.directorPresentation,undefined);
    });
    await t.test('outside sound effects keep their own category',async()=>{
      const page=await seedChapter('outside-sfx',30);
      const region=getDoc<any>(`region:${page.lineId}`,{});
      putDoc(page.episode.id,region.id,{...region.data,detectionKind:'free'},region.revision);
      respond=(purpose,data)=>{
        const result=normal(purpose,data);
        if(purpose==='inspect-region-presentation') return {observations:[{lineId:page.lineId,enclosure:'none',handwritten:true,letteringVisible:true,role:'sfx',reason:'Sound effect of footsteps outside the balloons.'}]};
        if(purpose==='classify-regions') return {classifications:result.classifications.map((d:any)=>({...d,typeId:'::',referenceIds:[]}))};
        return result;
      };
      const result=await runPage(page);
      assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
      assert.equal((await listLines(page.episode.id))[0].lineType,'::');
    });
    await t.test('artwork the region check sees no lettering in is excluded before classification',async()=>{
      const page=await seedChapter('outside-shoelaces',30);
      const region=getDoc<any>(`region:${page.lineId}`,{});
      putDoc(page.episode.id,region.id,{...region.data,detectionKind:'free'},region.revision);
      const asked:string[]=[];
      respond=(purpose,data)=>{
        asked.push(purpose);
        if(purpose==='inspect-region-presentation') return {observations:[{lineId:page.lineId,enclosure:'none',handwritten:false,letteringVisible:false,role:'uncertain',reason:'The tight crop shows only shoelaces on a shoe.'}]};
        if(purpose==='verify-lettering') return {hasLettering:false,reason:'White shoelaces crossing a brown sneaker; no characters.'};
        return normal(purpose,data);
      };
      await runPage(page);
      assert.equal((await listLines(page.episode.id)).find(l=>l.id===page.lineId),undefined,'artwork is removed, not kept as an excluded region');
      assert.match(getDoc<any>(`page:${page.imageId}`,{}).data.directorRemovedArtwork?.[0]?.evidence??'',/shoelaces/i);
      // Reading checks every region for lettering, so the artwork is excluded before the
      // presentation check; without that, straight after it.
      const presented=asked.indexOf('inspect-region-presentation');
      assert.ok(asked.includes('verify-lettering') && (presented<0 || asked.indexOf('verify-lettering')<presented+2),'checked before classification');
      assert.ok(!asked.slice(asked.indexOf('verify-lettering')).includes('classify-regions'),'excluded artwork is never classified');
    });
    await t.test('a specific cited user rule can override the default aside category',async()=>{
      const page=await seedChapter('outside-explicit-rule',30);
      const region=getDoc<any>(`region:${page.lineId}`,{});
      putDoc(page.episode.id,region.id,{...region.data,detectionKind:'free'},region.revision);
      const saved=memorySettings('s');
      saveMemorySettings('s',saved.revision,{rules:{...saved.data.rules,plain:'All spoken words use Dialogue in this series, including handwritten speech outside balloons.'}});
      respond=(purpose,data)=>{
        const result=normal(purpose,data);
        if(purpose==='inspect-region-presentation') return {observations:[{lineId:page.lineId,enclosure:'none',handwritten:true,letteringVisible:true,role:'speech',reason:'Spoken aside outside any border.'}]};
        if(purpose==='classify-regions') return {classifications:result.classifications.map((d:any)=>({...d,ruleOverride:'plain',reason:'The explicit plain rule includes outside handwritten speech.'}))};
        return result;
      };
      try {
        const result=await runPage(page);
        assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
        assert.equal((await listLines(page.episode.id))[0].lineType,'plain');
        assert.equal(getDoc<any>(`region:${page.lineId}`,{}).data.directorPresentation.enclosure,'none','User style rules do not change the physical enclosure');
      } finally {saveMemorySettings('s',memorySettings('s').revision,{rules:saved.data.rules});}
    });
  } finally {
    respond=normal;
    const current=getDoc<any>('series:s',{});
    putDoc('s',current.id,originalConfig,current.revision);
  }
});

test("visual lettering defects stay blockers after bounded repairs", async () => {
  const page = await seedChapter("visual-blocker", 6);
  const normal = respond;
  let checks = 0;
  respond = (purpose, data) =>
    purpose === "check-page"
      ? (checks++,
        {
          findings: [
            {
              lineId: page.lineId,
              code: "clipped",
              message: "English is clipped",
              evidence: "Right edge is cut off",
              repair: "typeset",
            },
          ],
        })
      : normal(purpose, data);
  try {
    const result = await runPage(page);
    assert.equal(result.overview.pages[0].state, "unresolved");
    assert.equal(checks, 1, "a no-op repair must not trigger another review");
    assert.ok(
      result.overview.pages[0].findings.some((f: any) => f.code === "clipped"),
    );
  } finally {
    respond = normal;
  }
});

test("a chapter run directs pages in parallel, cleaning in its own lane", async () => {
  const page = await seedChapter("chapter-lookahead", 6);
  // A second page with its own region, copied from the first.
  const second = { imageId: "chapter-lookahead-page-2", lineId: "chapter-lookahead-line-2" };
  sqlite.prepare(`INSERT INTO images(id,episode_id,filename,original_name,sort_order,width,height,created_at,updated_at,page_number,caption)
    SELECT ?,episode_id,filename,original_name,1,width,height,created_at,updated_at,2,caption FROM images WHERE id=?`).run(second.imageId, page.imageId);
  sqlite.prepare(`INSERT INTO lines(id,episode_id,image_id,body,line_type,status,placed,x,y,w,h,sort_order,updated_at,updated_by,source,source_state)
    VALUES(?,?,?,'Hello','plain','none',1,.2,.2,.5,.3,0,1,'u','こんにちは','read')`).run(second.lineId, page.episode.id, second.imageId);
  for (const [from, to] of [[`page:${page.imageId}`, `page:${second.imageId}`], [`region:${page.lineId}`, `region:${second.lineId}`]]) {
    const doc = getDoc<any>(to, {});
    putDoc(page.episode.id, doc.id, getDoc<any>(from, {}).data, doc.revision);
  }
  const { runId } = await startDirector({ ...page, user, scope: "chapter", model: selected });
  await waitRun(runId);
  const result = await directorOverviewAsync(page.episode.id, runId);
  for (const id of [page.imageId, second.imageId])
    assert.equal(result.pages.find((p) => p.id === id)?.state, "passed", result.pages.find((p) => p.id === id)?.detail);
  const events = sqlite.prepare("SELECT id,image_id,kind,detail FROM director_events WHERE run_id=? ORDER BY id").all(runId) as any[];
  const sent = events.filter(e=>e.kind==="proofreader:images").map(e=>[e.image_id,JSON.parse(e.detail).mode]);
  assert.deepEqual(sent, [[page.imageId,"raw"],[page.imageId,"critique"],[second.imageId,"raw"],[second.imageId,"critique"]]);
  const firstRead = events.find((e) => e.image_id === second.imageId && e.kind === "stage" && JSON.parse(e.detail).stage === "read");
  const firstDone = events.find((e) => e.image_id === page.imageId && e.kind === "page" && JSON.parse(e.detail).state === "passed");
  assert.ok(firstRead && firstDone && firstRead.id < firstDone.id, "page 2 starts reading before page 1 finishes");
  const started = (imageId: string, stage: string) =>
    events.filter((e) => e.image_id === imageId && e.kind === "stage" && JSON.parse(e.detail).stage === stage).map((e) => e.id);
  for (const id of [page.imageId, second.imageId]) {
    // Each stage runs once: no second turn redoes a page's text work.
    assert.equal(started(id, "read").length, 1);
    assert.ok(started(id, "clean").length && started(id, "check").length);
    assert.ok(Math.max(...started(id, "clean")) < Math.min(...started(id, "check")), "the final check waits for cleaning");
  }
});

test("each Director lane ignores the other lane's edits to a page", async () => {
  const page = await seedChapter("lane-fingerprints", 6);
  const clean = () => inDirectorLane("clean", () => pageFingerprint(page.episode.id, page.imageId));
  const text = () => inDirectorLane("text", () => pageFingerprint(page.episode.id, page.imageId));
  const whole = () => pageFingerprint(page.episode.id, page.imageId);
  let before = { clean: clean(), text: text(), whole: whole() };
  // Translation and fitting: the cleaning lane does not care.
  sqlite.prepare("UPDATE lines SET body='Changed English' WHERE id=?").run(page.lineId);
  const region = getDoc<any>(`region:${page.lineId}`, {});
  putDoc(page.episode.id, region.id, { ...region.data, style: { size: 31 } }, region.revision);
  assert.equal(clean(), before.clean);
  assert.notEqual(text(), before.text);
  assert.notEqual(whole(), before.whole);
  before = { clean: clean(), text: text(), whole: whole() };
  // Cleaned artwork: the text lane does not care.
  const doc = getDoc<any>(`page:${page.imageId}`, {});
  putDoc(page.episode.id, doc.id, { ...doc.data, cleaned: "lane-test-artwork", directorCleaning: { raw: "r", artwork: "a", regions: {} } }, doc.revision);
  assert.equal(text(), before.text);
  assert.notEqual(clean(), before.clean);
  assert.notEqual(whole(), before.whole);
  before = { clean: clean(), text: text(), whole: whole() };
  // Geometry matters to both.
  sqlite.prepare("UPDATE lines SET w=w*0.9 WHERE id=?").run(page.lineId);
  assert.notEqual(clean(), before.clean);
  assert.notEqual(text(), before.text);
});

test("unreadable page does not stop other chapter pages", async () => {
  const page = await seedChapter("chapter-continues", 6);
  sqlite
    .prepare(
      `INSERT INTO images(id,episode_id,filename,original_name,sort_order,width,height,created_at,updated_at,page_number,caption)
    VALUES('missing-page',?,'missing.png','missing.png',1,100,100,1,1,2,'missing')`,
    )
    .run(page.episode.id);
  const { runId } = await startDirector({
    ...page,
    user,
    scope: "chapter",
    model: selected,
  });
  await waitRun(runId);
  const result = await directorOverviewAsync(page.episode.id, runId);
  assert.equal(
    result.pages.find((p) => p.id === page.imageId)?.state,
    "passed",
  );
  assert.equal(
    result.pages.find((p) => p.id === "missing-page")?.state,
    "unresolved",
  );
});

test("chapter consistency ignores a correction that repeats the saved English", async () => {
  const page = await seedChapter("chapter-identical", 6);
  const normal = respond;
  let checked = false;
  respond = (purpose, data) => {
    if (purpose !== "chapter-consistency") return normal(purpose, data);
    checked = true;
    const region = data.regions[0];
    return { issues: [{ lineId: region.id, english: region.english, reason: "Already matches. No issue." }] };
  };
  try {
    const { runId } = await startDirector({ ...page, user, scope: "chapter", model: selected });
    await waitRun(runId);
    const result = await directorOverviewAsync(page.episode.id, runId);
    assert.ok(checked);
    assert.equal(result.pages[0].state, "passed", result.pages[0].detail);
  } finally { respond = normal; }
});

test("a chapter run covers only the ticked pages", async () => {
  const page = await seedChapter("chapter-ticked", 6);
  sqlite.prepare(`INSERT INTO images(id,episode_id,filename,original_name,sort_order,width,height,created_at,updated_at,page_number,caption)
    VALUES('unticked-page',?,'missing.png','missing.png',1,100,100,1,1,2,'missing')`).run(page.episode.id);
  await assert.rejects(startDirector({ ...page, user, scope: "chapter", model: selected, imageIds: [] }), /Tick at least one page/);
  const { runId, pageIds } = await startDirector({ ...page, user, scope: "chapter", model: selected, imageIds: [page.imageId] });
  assert.deepEqual(pageIds, [page.imageId]);
  await waitRun(runId);
  const result = await directorOverviewAsync(page.episode.id, runId);
  assert.equal(result.pages.find((p) => p.id === page.imageId)?.state, "passed");
  assert.notEqual(result.pages.find((p) => p.id === "unticked-page")?.state, "unresolved", "the unticked page was not run");
});

test("a textless raw upload is visually checked and marked Clean done", async () => {
  const page = await seedChapter("blank-page", 6);
  sqlite.prepare("DELETE FROM lines WHERE episode_id=?").run(page.episode.id);
  const result = await runPage(page);
  assert.equal(
    result.overview.pages[0].state,
    "passed",
    result.overview.pages[0].detail,
  );
  assert.ok(
    result.overview.events.some((event) => event.kind === "page:empty"),
  );
  assert.equal(
    cleanComplete(page.episode.id, page.imageId),
    true,
  );
});

test("visual detection fills a raw page in series reading order and remains undoable", async () => {
  const masks = await localMaskFixture({ flatClean: true });
  const page = await seedChapter("visual-detection", 6);
  sqlite.prepare("DELETE FROM lines WHERE episode_id=?").run(page.episode.id);
  proofreaderReply=(mode,{rows})=>mode==='critique'?'Source and English are accurate. No visual defects.':rows.map((row:any)=>`Region ${row.id}: Original source: ${row.x!>.5?"右":"左"}; English: Hello`).join('\n');
  const normal = respond;
  respond = (purpose, data) =>
    purpose === "inspect-region-coverage"
      ? {
          regions: [
            { x: 0.1, y: 0.15, w: 0.3, h: 0.3, source: "左", uncertain: false },
            { x: 0.6, y: 0.15, w: 0.3, h: 0.3, source: "右", uncertain: false },
            { x: 0.6, y: 0.15, w: 0.3, h: 0.3, source: "右", uncertain: false },
          ],
        }
      : normal(purpose, data);
  try {
    const result = await runPage(page);
    assert.equal(
      result.overview.pages[0].state,
      "passed",
      result.overview.pages[0].detail,
    );
    const lines = await listLines(page.episode.id);
    assert.equal(
      lines.length,
      2,
      "repeated detections do not create duplicate regions",
    );
    assert.deepEqual(
      lines
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((line) => line.source),
      ["右", "左"],
    );
    assert.ok(
      lines.every(
        (line) =>
          line.body === "Hello" &&
          line.lineType === "plain" &&
          line.status !== "approved",
      ),
    );
    assert.equal(
      cleanComplete(page.episode.id, page.imageId),
      true,
    );
    undoDirector({ episodeId: page.episode.id, runId: result.runId });
    assert.equal((await listLines(page.episode.id)).length, 0);
  } finally {
    respond = normal;
    proofreaderReply=undefined;
    masks.restore();
  }
});

test("Director adds missed regions to a partially detected page, cleans them, and avoids overlapping duplicates", async () => {
  const masks = await localMaskFixture({ flatClean: true });
  const page = await seedChapter("partial-detection", 6);
  const oldLine = (await listLines(page.episode.id))[0];
  const oldRegion = getDoc<any>(`region:${oldLine.id}`, {}).data;
  sqlite
    .prepare(
      `INSERT INTO lines(id,episode_id,image_id,body,line_type,status,placed,x,y,w,h,sort_order,updated_at,updated_by,source,source_state,ignore_reason)
    VALUES('ignored-missed-text',?,?,'','plain','none',1,.75,.1,.15,.15,1,1,'u','SKIP','ignored','Decoration')`,
    )
    .run(page.episode.id, page.imageId);
  proofreaderReply=(mode,{rows})=>mode==='critique'?'Source and English are accurate. No visual defects.':rows.map((row:any)=>`Region ${row.id}: Original source: ${row.id===page.lineId?"こんにちは":"놓친 글자"}; English: Hello`).join('\n');
  const normal = respond;
  let scans = 0;
  respond = (purpose, data) => {
    if (purpose === "inspect-cleaning" && data.method === "existing" && data.scope === "region" &&
      data.regions.some((region:any) => region.id !== page.lineId))
      return {safe:false,problem:"remaining-text",reason:"New region still contains source lettering"};
    if (purpose === "inspect-region-coverage") {
      scans++;
      assert.ok(data.existing.some((r: any) => r.id === oldLine.id));
      assert.equal(data.ignored.length, 1);
      return {
        regions: [
          {
            x: 0.22,
            y: 0.22,
            w: 0.45,
            h: 0.25,
            source: "duplicate existing",
            uncertain: false,
          },
          {
            x: 0.77,
            y: 0.12,
            w: 0.1,
            h: 0.1,
            source: "ignored",
            uncertain: false,
          },
          {
            x: 0.1,
            y: 0.65,
            w: 0.3,
            h: 0.15,
            source: "놓친 글자",
            uncertain: false,
          },
          {
            x: 0.11,
            y: 0.66,
            w: 0.3,
            h: 0.15,
            source: "duplicate new",
            uncertain: false,
          },
        ],
      };
    }
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(
      result.overview.pages[0].state,
      "passed",
      result.overview.pages[0].detail,
    );
    const lines = await listLines(page.episode.id);
    assert.equal(
      lines.length,
      3,
      "only the uncovered lettering creates a new region",
    );
    const added = lines.find(
      (l) => l.id !== oldLine.id && l.sourceState !== "ignored",
    )!;
    assert.equal(added.source, "놓친 글자");
    assert.equal(added.body, "Hello");
    assert.equal(added.lineType, "plain");
    assert.ok(getDoc<any>(`region:${added.id}`, {}).data.layout);
    const existing = lines.find((l) => l.id === oldLine.id)!;
    assert.deepEqual(
      [existing.x, existing.y, existing.w, existing.h],
      [oldLine.x, oldLine.y, oldLine.w, oldLine.h],
    );
    assert.deepEqual(
      getDoc<any>(`region:${oldLine.id}`, {}).data.polygon,
      oldRegion.polygon,
    );
    assert.equal(
      lines.find((l) => l.id === "ignored-missed-text")?.sourceState,
      "ignored",
    );
    // Extent checks also run the detector (expansion 0, no placements); count only cleaning masks.
    const cleanCalls = (await masks.calls()).filter(p=>p.detect && p.regionPlacements);
    assert.equal(cleanCalls.length, 1);
    assert.equal(
      cleanCalls[0].regions.length,
      1,
      "clean only newly found text over the existing artwork",
    );
    assert.deepEqual(cleanCalls[0].regions[0][0], { x: added.x, y: added.y });
    const saved = getDoc<any>(`page:${page.imageId}`, {}).data;
    assert.ok(saved.cleaned);
    assert.equal(saved.previousArtwork, page.artwork);
    assert.equal(saved.pendingCleanRegions, undefined);
    assert.equal(saved.cleanApproved, true);
    assert.equal(cleanComplete(page.episode.id,page.imageId),true);
    assert.ok(
      result.overview.events.some(
        (e) => e.kind === "region:created" && e.detail.lineId === added.id,
      ),
    );
    const second = await runPage(page);
    assert.equal(
      second.overview.pages[0].state,
      "passed",
      second.overview.pages[0].detail,
    );
    assert.equal(scans, 2, "explicit page rechecks repeat coverage inspection");
    assert.equal((await listLines(page.episode.id)).length, 3);
    undoDirector({ episodeId: page.episode.id, runId: second.runId });
    undoDirector({ episodeId: page.episode.id, runId: result.runId });
    assert.equal((await listLines(page.episode.id)).length, 2);
    assert.equal(
      getDoc<any>(`page:${page.imageId}`, {}).data.cleanBase,
      page.artwork,
    );
  } finally {
    respond = normal;
    proofreaderReply=undefined;
    masks.restore();
  }
});

test("final QA can request creation of a missing region without inventing an existing ID", async () => {
  const masks = await localMaskFixture({ flatClean: true });
  const page = await seedChapter("late-missed-text", 6);
  proofreaderReply=(mode,{rows})=>mode==='critique'?'Source and English are accurate. No visual defects.':rows.map((row:any)=>`Region ${row.id}: Original source: ${row.id===page.lineId?"こんにちは":"효과음"}; English: Hello`).join('\n');
  const normal = respond;
  let scans = 0,
    checks = 0;
  respond = (purpose, data) => {
    if (purpose === "inspect-cleaning" && data.method === "existing" && data.scope === "region" &&
      data.regions.some((region:any) => region.id !== page.lineId))
      return {safe:false,problem:"remaining-text",reason:"New region still contains source lettering"};
    if (purpose === "inspect-region-coverage") {
      scans++;
      if (scans === 1) return { regions: [] };
      assert.equal(data.findings[0].repair, "detect");
      assert.equal(data.findings[0].lineId, "");
      return {
        regions: [
          {
            x: 0.1,
            y: 0.65,
            w: 0.3,
            h: 0.15,
            source: "효과음",
            uncertain: false,
          },
        ],
      };
    }
    if (purpose === "check-page" && ++checks === 1)
      return {
        findings: [
          {
            lineId: "",
            code: "missing-region",
            message: "Sound effect has no region",
            evidence: "Korean lettering at lower left",
            repair: "detect",
          },
        ],
      };
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(
      result.overview.pages[0].state,
      "passed",
      result.overview.pages[0].detail,
    );
    const added = (await listLines(page.episode.id)).find(
      (l) => l.source === "효과음",
    )!;
    assert.ok(added);
    assert.equal(added.body, "Hello");
    assert.ok(getDoc<any>(`region:${added.id}`, {}).data.layout);
    assert.equal(scans, 2);
    assert.equal(checks, 2);
    assert.equal((await masks.calls()).filter(p=>p.detect && p.regionPlacements).length, 1, 'one cleaning mask; extent checks are separate');
    assert.equal(
      getDoc<any>(`page:${page.imageId}`, {}).data.pendingCleanRegions,
      undefined,
    );
    undoDirector({ episodeId: page.episode.id, runId: result.runId });
    assert.equal((await listLines(page.episode.id)).length, 1);
  } finally {
    respond = normal;
    proofreaderReply=undefined;
    masks.restore();
  }
});

test("a missing region that coverage cannot find becomes a warning instead of failing the page", async () => {
  const page = await seedChapter("phantom-missed-text", 6);
  const normal = respond;
  let checks = 0;
  respond = (purpose, data) => {
    if (purpose === "inspect-region-coverage") return { regions: [], edits: [] };
    if (purpose === "check-page" && ++checks === 1)
      return {
        findings: [
          {
            lineId: "",
            code: "missing-region",
            message: "Speech bubble with an ellipsis has no region",
            evidence: "An ellipsis bubble on the left",
            severity: "blocker",
            repair: "detect",
          },
        ],
      };
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    const state = result.overview.pages[0];
    assert.notEqual(state.state, "unresolved", state.detail);
    assert.equal(checks, 1, "nothing changed, so the page is not reviewed again");
    assert.ok(result.overview.events.some((event) => event.kind === "finding:unconfirmed"));
    const findings = JSON.parse(
      (sqlite.prepare("SELECT findings FROM director_pages WHERE image_id=?").get(page.imageId) as any).findings,
    );
    assert.deepEqual(
      findings.filter((f: any) => f.code === "missing-region").map((f: any) => f.severity),
      ["warning"],
    );
  } finally {
    respond = normal;
  }
});

test("explicit rechecks refresh classification, cleaning and QA while reusing learned examples", async () => {
  const page = await seedChapter("explicit-recheck", 6);
  await runPage(page);
  const count = (purpose: string) =>
    requests.filter((request) => request.purpose === purpose).length;
  const before = {
    classify: count("classify-regions"),
    check: count("check-page"),
    clean: count("inspect-cleaning"),
    learn: count("learn-region-example"),
  };
  const { runId } = await startDirector({
    ...page,
    user,
    scope: "chapter",
    model: selected,
    recheckAll: true,
  });
  await waitRun(runId);
  assert.equal(
    (await directorOverviewAsync(page.episode.id, runId)).pages[0].state,
    "passed",
  );
  assert.equal(count("classify-regions"), before.classify + 1);
  assert.equal(count("check-page"), before.check + 1);
  assert.ok(count("inspect-cleaning") > before.clean, "A recheck cannot bypass cleaning by copying a previous passed stage");
  assert.equal(count("learn-region-example"), before.learn);
  const settings = getDoc<any>("series:s", {});
  putDoc(
    null,
    settings.id,
    { ...settings.data, style: { ...settings.data.style, padding: 9 } },
    settings.revision,
  );
  assert.equal(
    (await directorOverviewAsync(page.episode.id)).pages[0].state,
    "stale",
    "default style changes invalidate QA",
  );
  const current = getDoc<any>("series:s", {});
  putDoc(null, current.id, settings.data, current.revision);
});

test("a passed page that went stale is skipped by a chapter run until Recheck all or a reset", async () => {
  const page = await seedChapter("stale-skip", 41);
  await runPage(page);
  sqlite
    .prepare("UPDATE director_pages SET version=1 WHERE episode_id=?")
    .run(page.episode.id);
  assert.equal((await directorOverviewAsync(page.episode.id)).pages[0].state, "stale");
  await assert.rejects(
    startDirector({ ...page, user, scope: "chapter", model: selected }),
    /already passed Director/,
  );
  resetDirectorPage(page.episode.id, page.imageId);
  const { runId } = await startDirector({ ...page, user, scope: "chapter", model: selected });
  await waitRun(runId);
  assert.equal((await directorOverviewAsync(page.episode.id, runId)).pages[0].state, "passed");
});

test("pause and resume reuse saved stages, and recovery respects explicit stopped states", async () => {
  const page = await seedChapter("resume-page", 6);
  const normal = respond;
  let release!: () => void, entered!: () => void;
  const reached = new Promise<void>((resolve) => (entered = resolve));
  const hold = new Promise<void>((resolve) => (release = resolve));
  respond = async (purpose, data) => {
    if (purpose === "classify-regions") {
      entered();
      await hold;
    }
    return normal(purpose, data);
  };
  const { runId } = await startDirector({
    ...page,
    user,
    scope: "page",
    imageId: page.imageId,
    model: selected,
  });
  await reached;
  stopDirector(page.episode.id, runId);
  release();
  await waitRun(runId);
  assert.equal(
    (
      sqlite
        .prepare("SELECT state FROM director_runs WHERE id=?")
        .get(runId) as any
    ).state,
    "paused",
  );
  respond = normal;
  await resumeDirector({ ...page, user, runId });
  await waitRun(runId);
  const result = await directorOverviewAsync(page.episode.id, runId);
  assert.equal(result.pages[0].state, "passed", result.pages[0].detail);
  assert.ok(
    result.events.some(
      (event) =>
        event.kind === "stage:reused" && event.detail.stage === "prepare",
    ),
  );
  sqlite
    .prepare(
      "UPDATE director_runs SET state='recovering',current_index=0 WHERE id=?",
    )
    .run(runId);
  await recoverDirectorRuns();
  await waitRun(runId);
  assert.equal(
    (
      sqlite
        .prepare("SELECT count(*) n FROM lines WHERE episode_id=?")
        .get(page.episode.id) as any
    ).n,
    1,
  );
  sqlite
    .prepare("UPDATE director_runs SET state='paused' WHERE id=?")
    .run(runId);
  await recoverDirectorRuns();
  assert.equal(
    (
      sqlite
        .prepare("SELECT state FROM director_runs WHERE id=?")
        .get(runId) as any
    ).state,
    "paused",
  );
});

test("text correction keeps surrounding chapter context bounded and preserves complete target regions", async () => {
  const page = await seedChapter("bounded-text-context", 6);
  sqlite
    .prepare(
      `INSERT INTO images(id,episode_id,filename,original_name,sort_order,width,height,created_at,updated_at,page_number,caption)
    VALUES('context-only-page',?,'unused.png','unused.png',1,400,500,1,1,2,'Context only')`,
    )
    .run(page.episode.id);
  const insert =
    sqlite.prepare(`INSERT INTO lines(id,episode_id,image_id,body,line_type,status,placed,x,y,w,h,sort_order,updated_at,updated_by,source,source_state)
    VALUES(?,?,'context-only-page',?,'plain','none',1,.1,.1,.2,.2,?,1,'u',?,'read')`);
  for (let n = 0; n < 30; n++)
    insert.run(
      `context-line-${n}`,
      page.episode.id,
      "Long surrounding English. ".repeat(80),
      n,
      "Long surrounding source. ".repeat(80),
    );
  const normal = respond;
  let checked = false;
  respond = (purpose, data) => {
    if (purpose === "correct-text") {
      checked = true;
      assert.ok(data.chapter.length > 0 && data.chapter.length <= 12);
      assert.ok(JSON.stringify(data.chapter).length <= 6000);
      assert.ok(
        data.chapter.every(
          (item: any) =>
            item.source.length <= 300 &&
            item.english.length <= 300 &&
            item.truncated,
        ),
      );
      assert.equal(data.regions[0].source, "こんにちは");
      assert.equal(data.regions[0].english, "Hello");
    }
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(
      result.overview.pages.find((p) => p.id === page.imageId)?.state,
      "passed",
    );
    assert.ok(checked);
    assert.equal(
      (await listLines(page.episode.id)).find((l) => l.id === "context-line-0")
        ?.body,
      "Long surrounding English. ".repeat(80),
    );
  } finally {
    respond = normal;
  }
});

test("uncertain classification uses new evidence with the chosen Director, not a promoted fallback", async () => {
  const page = await seedChapter("primary-stage-retry", 6);
  const fallback = createLocalHttpRow({
    name: "Repair fallback",
    slug: "repair-fallback",
  });
  await fixturePasses(fallback.id, ["director"]);
  const normal = respond;
  const start = requests.length;
  let classifications = 0;
  respond = (purpose, data) => {
    const result = normal(purpose, data);
    if (purpose === "classify-regions" && ++classifications === 1)
      return {
        classifications: result.classifications.map((item: any) => ({
          ...item,
          certain: false,
          reason: "Needs another look",
        })),
      };
    return result;
  };
  try {
    const result = await runPage(page, {
      fallbacks: [{ engine: fallback.id, model: fallback.slug }],
    });
    assert.equal(
      result.overview.pages[0].state,
      "passed",
      result.overview.pages[0].detail,
    );
    assert.equal(classifications, 2);
    assert.deepEqual(
      requests
        .slice(start)
        .filter((r) => r.purpose === "classify-regions")
        .map((r) => r.model),
      [model.slug, model.slug],
    );
    assert.ok(requests.slice(start).every((r) => r.model !== fallback.slug));
  } finally {
    respond = normal;
  }
});

test("structured Director requests disable Qwen thinking through the HTTP adapter", async () => {
  const row = createLocalHttpRow({
    name: "Qwen request fixture",
    slug: "qwen-request-fixture",
  });
  updateRegistryRow(row.id, { requestPreset: "qwen-thinking" });
  await fixturePasses(row.id, ["director"]);
  const saved = globalThis.fetch;
  const bodies: any[] = [];
  globalThis.fetch = async (_url, init) => {
    const payload = JSON.parse(String(init?.body));
    bodies.push(payload);
    return Response.json({
      choices: [{ message: { content: '{"answer":"ok"}' } }],
    });
  };
  try {
    const call = directorModel(
      { engine: row.id, model: row.slug },
      directorPolicy(),
      new AbortController().signal,
    );
    const { objectSchema, requiredString } =
      await import("../src/lib/server/directorModel");
    await call(
      "thinking-test",
      "Return JSON",
      {},
      [],
      objectSchema({ answer: requiredString }),
    );
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].model, row.slug);
    assert.equal(bodies[0].temperature, 0);
    assert.deepEqual(bodies[0].chat_template_kwargs, {
      enable_thinking: false,
      reasoning_effort: "none",
    });
  } finally {
    globalThis.fetch = saved;
  }
});

test("Director distinguishes request timeouts from cancellation and only uses explicitly configured fallbacks", async () => {
  const fallback = createLocalHttpRow({
    name: "Timeout fallback",
    slug: "timeout-fallback",
  });
  await fixturePasses(fallback.id, ["director"]);
  const saved = globalThis.fetch;
  const models: string[] = [];
  let mode = "timeout";
  const controller = new AbortController();
  globalThis.fetch = async (_url, init) => {
    const payload = JSON.parse(String(init?.body));
    models.push(payload.model);
    if (mode === "cancel") controller.abort();
    if (payload.model === fallback.slug || mode === "success")
      return Response.json({
        choices: [{ message: { content: '{"answer":"ok"}' } }],
      });
    return new Promise((_resolve, reject) => {
      const abort = () =>
        reject(new DOMException("The operation was aborted", "AbortError"));
      if (init?.signal?.aborted) abort();
      else init?.signal?.addEventListener("abort", abort, { once: true });
    });
  };
  try {
    const { objectSchema, requiredString } =
      await import("../src/lib/server/directorModel");
    const schema = objectSchema({ answer: requiredString });
    const withoutFallback = directorModel(
      selected,
      directorPolicy({ requestTimeoutMs: 1000 }),
      new AbortController().signal,
    );
    await assert.rejects(
      withoutFallback("timeout-test", "Test", {}, [], schema),
      /timed out after 1 seconds during timeout-test/,
    );
    assert.deepEqual(
      models,
      [model.slug],
      "a timeout does not invent a provider or immediately repeat the same request",
    );
    models.length = 0;
    const call = directorModel(
      selected,
      directorPolicy({
        requestTimeoutMs: 1000,
        fallbacks: [{ engine: fallback.id, model: fallback.slug }],
      }),
      new AbortController().signal,
    );
    const result = await call<any>("timeout-fallback", "Test", {}, [], schema);
    assert.equal(result.answer, "ok");
    assert.deepEqual(models, [model.slug, fallback.slug]);
    mode = "success";
    await call("fresh-request", "Test", {}, [], schema);
    assert.deepEqual(
      models,
      [model.slug, fallback.slug, model.slug],
      "a new request starts with the selected Director",
    );
    models.length = 0;
    mode = "cancel";
    const cancelled = directorModel(
      selected,
      directorPolicy({
        fallbacks: [{ engine: fallback.id, model: fallback.slug }],
      }),
      controller.signal,
    );
    await assert.rejects(cancelled("cancel-test", "Test", {}, [], schema), {
      name: "AbortError",
    });
    assert.deepEqual(models, [model.slug], "Stop must never call a fallback");
  } finally {
    globalThis.fetch = saved;
  }
});

test("fallbacks are explicit and malformed outputs get a bounded correction", async () => {
  const fallback = createLocalHttpRow({
    name: "Fallback",
    slug: "fallback-fixture",
  });
  await fixturePasses(fallback.id, ["director"]);
  const saved = globalThis.fetch;
  const models: string[] = [];
  globalThis.fetch = async (url, init) => {
    const payload = JSON.parse(String(init?.body || "{}"));
    models.push(payload.model);
    if (payload.model === model.slug)
      return Response.json({
        choices: [{ message: { content: '{"wrong":true}' } }],
      });
    return Response.json({
      choices: [{ message: { content: '{"answer":"ok"}' } }],
    });
  };
  try {
    const call = directorModel(
      selected,
      directorPolicy({
        fallbacks: [{ engine: fallback.id, model: fallback.slug }],
      }),
      new AbortController().signal,
    );
    const { objectSchema, requiredString } =
      await import("../src/lib/server/directorModel");
    const result = await call<any>(
      "test",
      "Test",
      {},
      [],
      objectSchema({ answer: requiredString }),
    );
    assert.equal(result.answer, "ok");
    assert.deepEqual(models, [model.slug, model.slug, model.slug, fallback.slug]);
  } finally {
    globalThis.fetch = saved;
  }
});

test("a configured compatible fallback completes QA when the primary proofreader is unavailable", async () => {
  const page = await seedChapter("proofreader-fallback", 6);
  const settings = getDoc<any>("series:s", {});
  putDoc(
    null,
    settings.id,
    {
      ...settings.data,
      regionAi: {
        ...settings.data.regionAi,
        proofread: { engine: "missing-proofreader", model: "" },
      },
    },
    settings.revision,
  );
  try {
    const { runId } = await startDirector({
      ...page,
      user,
      scope: "page",
      imageId: page.imageId,
      model: selected,
      policy: { fallbacks: [selected] },
    });
    await waitRun(runId);
    const result = await directorOverviewAsync(page.episode.id, runId);
    assert.equal(result.pages[0].state, "passed", result.pages[0].detail);
    assert.equal(
      cleanComplete(page.episode.id, page.imageId),
      true,
    );
  } finally {
    const current = getDoc<any>("series:s", {});
    putDoc(null, current.id, settings.data, current.revision);
  }
});

test("final visual QA rejects findings attributed to a different page", async () => {
  const page = await seedChapter("invalid-qa-id", 6);
  const normal = respond;
  respond = (purpose, data) =>
    purpose === "check-page"
      ? {
          findings: [
            {
              lineId: "another-page-line",
              code: "wrong-type",
              message: "Wrong type",
              evidence: "Balloon shape",
              repair: "classify",
            },
          ],
        }
      : normal(purpose, data);
  try {
    const result = await runPage(page);
    assert.equal(result.overview.pages[0].state, "unresolved");
    assert.match(
      result.overview.pages[0].detail,
      /\$\.findings\[0\]\.lineId must match one of the allowed values/,
    );
  } finally {
    respond = normal;
  }
});

test("undo after an interrupted operation restores committed changes and preserves later edits", async () => {
  const page = await seedChapter("journal", 6);
  const result = await runPage(page);
  const before = snapshotPage(page.episode.id, page.imageId);
  sqlite
    .prepare(
      "INSERT INTO director_operations(run_id,episode_id,image_id,label,before_json) VALUES(?,?,?,?,?)",
    )
    .run(
      result.runId,
      page.episode.id,
      page.imageId,
      "Interrupted edit",
      JSON.stringify(before),
    );
  sqlite.prepare("UPDATE lines SET body='Changed' WHERE id=?").run(page.lineId);
  const { recoverDirectorOperations } =
    await import("../src/lib/server/directorState");
  recoverDirectorOperations(result.runId);
  const change = sqlite
    .prepare(
      "SELECT id FROM director_changes WHERE run_id=? AND label='Interrupted edit'",
    )
    .get(result.runId) as any;
  assert.ok(change);
  recoverDirectorOperations(result.runId);
  assert.equal(
    (
      sqlite
        .prepare(
          "SELECT count(*) n FROM director_changes WHERE run_id=? AND label='Interrupted edit'",
        )
        .get(result.runId) as any
    ).n,
    1,
  );
  sqlite
    .prepare("UPDATE lines SET body='Human correction' WHERE id=?")
    .run(page.lineId);
  assert.throws(
    () => undoDirectorChange(page.episode.id, change.id),
    /changed after Director/,
  );
});

test("cleaning uses a verified mask, preserves outside pixels and records Clean completion", async () => {
  await fixturePasses('lama-manga',['inpaint']);
  const page = await seedChapter("cleaning-pipeline", 7);
  const doc = getDoc<any>(`page:${page.imageId}`, {});
  putDoc(
    page.episode.id,
    doc.id,
    { prepared: page.artwork, preparedAt: 1, pendingCleanRegions: [page.lineId] },
    doc.revision,
  );
  const mask = await storeAsset(
    await sharp(
      Buffer.from(
        '<svg width="400" height="500"><rect width="400" height="500" fill="black"/><rect x="100" y="120" width="20" height="20" fill="white"/></svg>',
      ),
    )
      .png()
      .toBuffer(),
  );
  const candidate = await storeAsset(
    await sharp({
      create: { width: 400, height: 500, channels: 3, background: "red" },
    })
      .png()
      .toBuffer(),
  );
  const runId = createJob(page.episode.id, "director", {});
  sqlite
    .prepare(
      `INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy)
    VALUES(?,?,?,'page',?,?,'running',?,1,1,2,'{}')`,
    )
    .run(
      runId,
      page.episode.id,
      user.id,
      JSON.stringify(selected),
      JSON.stringify(selected),
      JSON.stringify([page.imageId]),
    );
  sqlite
    .prepare(
      "INSERT INTO director_pages(episode_id,image_id,state,run_id,updated_at) VALUES(?,?,'working',?,1)",
    )
    .run(page.episode.id, page.imageId, runId);
  const { runAutomationPage } =
    await import("../src/lib/server/directorAutomation");
  const previousRespond = respond;
  respond = (purpose, data) => purpose === "inspect-cleaning" && data.method === "existing" && data.scope === "region"
    ? { safe: false, problem: "remaining-text", reason: "Source lettering requires cleaning" }
    : previousRespond(purpose, data);
  let result;
  try {
    result = await withDirector(
    { runId, episodeId: page.episode.id, imageId: page.imageId },
    () =>
      runAutomationPage(
        {
          run: {
            id: runId,
            episode_id: page.episode.id,
            model: JSON.stringify(selected),
            proofreader: JSON.stringify(selected),
            policy: JSON.stringify({tasks: [...ALL_DIRECTOR_TASKS]}),
          },
          ...page,
          user,
          signal: new AbortController().signal,
          authorize: async () => {},
          transcribe: async () => {},
          translationBrief: async () => "Original source: こんにちは. English: Hello.",
          proofread: async () => "No defects",
          imageOperation: async (payload) => ({
            artifact: payload.cmd === "mask" ? mask : candidate,
            result: { method: "fixture" },
          }),
        },
        page.imageId,
      ),
  );
  } finally {
    respond = previousRespond;
  }
  assert.deepEqual(result.findings, []);
  const saved = getDoc<any>(`page:${page.imageId}`, {}).data;
  assert.equal(saved.cleanApproved, true);
  assert.equal(saved.maskApproved, false);
  assert.equal(saved.completed.clean, pageStepStamp("clean", saved, [], [], []));
  assert.equal(saved.completed.typeset, undefined);
  const { readAsset } = await import("../src/lib/server/workflowStore");
  const { data, info } = await sharp(await readAsset(saved.cleaned))
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pixel = (x: number, y: number) => [
    ...data.slice(
      (y * info.width + x) * info.channels,
      (y * info.width + x) * info.channels + 3,
    ),
  ];
  assert.deepEqual(pixel(0, 0), [255, 255, 255]);
  assert.deepEqual(pixel(105, 125), [255, 0, 0]);
  sqlite
    .prepare("UPDATE director_runs SET state='completed' WHERE id=?")
    .run(runId);
  updateJob(runId, "completed", {});
});

test("progressive cleaning fills balloons, checkpoints successes and escalates only failed regions", async (t) => {
  const {cleanDirectorPage} = await import('../src/lib/server/directorCleaning');
  const {readAsset,assetPath} = await import('../src/lib/server/workflowStore');
  const editor = 'qwen-image-edit-2511-lightning';
  await fixturePasses(editor,['cleaning']);
  // Nothing is built in: bubbles inpaint with the first model that passed Inpaint.
  await fixturePasses('lama-manga',['inpaint']);
  type Options = {batch?:number[];qwen?:number[];final?:number[];bubble?:boolean;crossed?:boolean;
    damageBubble?:boolean;contradictoryQwen?:boolean;failBatch?:boolean;locked?:boolean;cancelAfterFill?:boolean;noEditor?:boolean;finalDispute?:boolean;failPlan?:boolean;
    persistentFinalDispute?:boolean;finalRegionalSafe?:boolean;finalAffected?:number[];tightPolygon?:boolean;failFinalRegional?:boolean;finalProblem?:'remaining-text'|'artwork-damage';
    plainIndices?:number[];unknownIndices?:number[];typeIndices?:number[];visualPlain?:number[];primary?:string;legacyEditorBubble?:boolean;ghostQwen?:boolean;smudge?:boolean};
  let n=0;
  async function fixture(opts:Options={}) {
    const page=await seedChapter(`progressive-clean-${++n}`,7);
    const ids=[page.lineId,`${page.lineId}-second`,`${page.lineId}-third`];
    const boxes=[{x:.1,y:.1,w:.2,h:.12},{x:.1,y:.4,w:.2,h:.12},{x:.6,y:.7,w:.2,h:.12}];
    for(let i=0;i<ids.length;i++) {
      const b=boxes[i];
      if(i) sqlite.prepare("INSERT INTO lines(id,episode_id,image_id,body,line_type,status,placed,x,y,w,h,sort_order,updated_at,updated_by,source,source_state) VALUES(?,?,?,'Hello','plain','none',1,?,?,?,?,?,1,'u','こんにちは','read')")
        .run(ids[i],page.episode.id,page.imageId,b.x,b.y,b.w,b.h,i);
      else sqlite.prepare('UPDATE lines SET x=?,y=?,w=?,h=? WHERE id=?').run(b.x,b.y,b.w,b.h,ids[i]);
      const doc=getDoc<any>(`region:${ids[i]}`,{});
      const p=opts.tightPolygon?{x:b.x+.02,y:b.y+.02,w:b.w-.04,h:b.h-.04}:b;
      putDoc(page.episode.id,doc.id,{...doc.data,locked:opts.locked && i===2,
        detectionKind:opts.plainIndices?.includes(i)?'bubble':opts.unknownIndices?.includes(i)?'unknown':'free',
        polygon:[{x:p.x,y:p.y},{x:p.x+p.w,y:p.y},{x:p.x+p.w,y:p.y+p.h},{x:p.x,y:p.y+p.h}]},doc.revision);
      if(opts.typeIndices?.includes(i)) sqlite.prepare('UPDATE lines SET line_type=? WHERE id=?').run(i===1?'\"\"':'()',ids[i]);
    }
    const raw=await storeAsset(await sharp(Buffer.from(`<svg width="400" height="500"><rect width="400" height="500" fill="white"/>${boxes.map(b=>`<rect x="${(b.x+.04)*400}" y="${(b.y+.03)*500}" width="28" height="20" fill="black"/>`).join('')}</svg>`)).png().toBuffer());
    const doc=getDoc<any>(`page:${page.imageId}`,{});
    const legacy=opts.legacyEditorBubble?await storeAsset(await sharp({create:{width:400,height:500,channels:3,background:'white'}}).png().toBuffer()):undefined;
    // A region Director later deleted was cleaned in an earlier run and left a grey smear
    // where it was, clear of every region the page has now.
    const smudged=opts.smudge?await storeAsset(await sharp(await readAsset(raw)).composite([{input:{create:{width:20,height:30,channels:3,background:'#888'}},left:330,top:450}]).png().toBuffer()):undefined;
    putDoc(page.episode.id,doc.id,{prepared:raw,preparedAt:1,cleanBase:raw,
      ...(legacy?{cleaned:legacy,directorCleaning:{raw,artwork:legacy,regions:{[ids[0]]:{geometry:'legacy',method:editor}}}}:{}),
      ...(smudged?{cleaned:smudged,directorCleaning:{raw,artwork:smudged,regions:{}},directorGoneBoxes:[[.8,.88,.15,.1]]}:{})},doc.revision);
    const policy=directorPolicy({tasks:[...ALL_DIRECTOR_TASKS],cleanMethod:opts.primary||'lama-manga',cleanFallbackModel:opts.noEditor?'':editor,repairCycles:3});
    const runId=createJob(page.episode.id,'director',{});
    sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,2,?)")
      .run(runId,page.episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([page.imageId]),JSON.stringify(policy));
    const controller=new AbortController();
    const operations:any[]=[];
    const selections=new Map<string,{targets:number[];full:boolean;expansion?:number}>();
    let candidateStage='';
    let candidateExpansion=0,candidateFull=false;
    let allowRecovery=false;
    let finalRejected=false;
    const pixel=async (artifact:string,index:number) => {
      const {data,info}=await sharp(await readAsset(artifact)).removeAlpha().raw().toBuffer({resolveWithObject:true});
      const b=boxes[index],x=Math.round((b.x+.06)*400),y=Math.round((b.y+.05)*500);
      return [...data.subarray((y*info.width+x)*info.channels,(y*info.width+x)*info.channels+3)];
    };
    const imageOperation=async(payload:any)=>{
      operations.push(payload);
      controller.signal.throwIfAborted();
      if(opts.cancelAfterFill && payload.cmd==='mask') {controller.abort();controller.signal.throwIfAborted();}
      if(payload.cmd==='mask') {
        const targets=boxes.map((b,i)=>payload.regions.some((poly:any[])=>Math.min(...poly.map(p=>p.x))<=b.x+b.w+.001&&Math.max(...poly.map(p=>p.x))>=b.x-.001&&Math.min(...poly.map(p=>p.y))<=b.y+b.h+.001&&Math.max(...poly.map(p=>p.y))>=b.y-.001)?i:-1).filter(i=>i>=0);
        const svg=`<svg width="400" height="500"><rect width="400" height="500" fill="black"/>${targets.map(i=>{const b=boxes[i];return `<rect x="${b.x*400}" y="${b.y*500}" width="${b.w*400}" height="${b.h*500}" fill="white"/>`}).join('')}</svg>`;
        const artifact=await storeAsset(await sharp(Buffer.from(svg)).png().toBuffer());
        selections.set(assetPath(artifact),{targets,full:!!payload.regionMask,expansion:payload.expansion??0});
        return {artifact,result:{}};
      }
      const base=await readFile(payload.path);
      const selection=payload.cmd==='bubble-fill'?{targets:[0],full:true}:selections.get(payload.mask)!;
      const request=sqlite.prepare("SELECT detail FROM director_events WHERE run_id=? AND kind='clean:request' ORDER BY id DESC LIMIT 1").get(runId) as any;
      candidateExpansion=selection.expansion??0;candidateFull=!!selection.full;
      candidateStage=payload.cmd==='bubble-fill'?'bubble':payload.method===editor?'qwen':JSON.parse(request.detail).scope==='one-region'?'final':'batch';
      if(candidateStage==='batch' && opts.failBatch) throw new Error('LaMa worker failed');
      const successful=candidateStage==='bubble'?[0]:candidateStage==='batch'?(opts.batch??[1]):candidateStage==='qwen'?(allowRecovery?[2]:(opts.qwen??[2])):(opts.final??[]);
      // Deliberately alter the entire image: production must constrain model output to the selection.
      const svg=`<svg width="400" height="500"><rect width="400" height="500" fill="red"/>${selection.targets.filter(i=>successful.includes(i)).map(i=>{const b=boxes[i];return `<rect x="${b.x*400}" y="${b.y*500}" width="${b.w*400}" height="${b.h*500}" fill="white"/>`}).join('')}</svg>`;
      const generated=await storeAsset(await sharp(Buffer.from(svg)).png().toBuffer());
      // The real fill tool is local; emulate that locality for the human-click operation.
      let artifact=generated;
      if(payload.cmd==='bubble-fill') {
        const b=boxes[0];
        artifact=await storeAsset(await sharp(base).composite([{input:await sharp({create:{width:80,height:60,channels:3,background:opts.damageBubble?'red':'white'}}).png().toBuffer(),left:40,top:50}]).png().toBuffer());
        return {artifact,result:{changedBounds:b}};
      }
      return {artifact,result:{}};
    };
    const call=(async(purpose:string,_system:string,data:any,images?:Buffer[],schema?:any)=>{
      if(purpose==='plan-balloon-fills' && schema) {
        assert.equal(schema.properties.decisions.items.properties.px,undefined,'The model must not supply fill coordinates');
        assert.equal(schema.properties.decisions.items.properties.py,undefined);
      }
      if(purpose==='plan-balloon-fills' && opts.failPlan) throw new Error('Balloon assessment unavailable');
      if(purpose==='plan-balloon-fills') return {decisions:data.regions.map((r:any)=>({lineId:r.id,eligible:opts.bubble!==false && r.id===ids[0],plainBubble:!!opts.visualPlain?.includes(ids.indexOf(r.id)),borderIntact:true,borderCrossed:!!opts.crossed,interiorArtwork:false,reason:'Visual balloon assessment'}))};
      if(purpose==='verify-lettering')return {hasLettering:true,reason:'Lettering is visible in the target area.'};
      assert.equal(purpose,'inspect-cleaning');
      if(data.scope==='whole-page') {
        assert.deepEqual(data.imageOrder,['current cleaned artwork']);
        assert.ok(data.regions.every((r:any)=>r.source===undefined&&r.english===undefined),'Saved source must not prime the final visual verdict');
        if(images) {
          assert.equal(images.length,1,'The final check must not confuse raw lettering with the cleaned page');
          const saved=getDoc<any>(`page:${page.imageId}`,{}).data;
          assert.deepEqual(images[0],await readAsset(saved.cleaned||saved.cleanBase));
        }
      }
      if(data.method==='final-verification') {
        const reject=!!opts.finalDispute && (!finalRejected || !!opts.persistentFinalDispute);
        finalRejected=true;
        return {safe:!reject,problem:reject?(opts.finalProblem||'artwork-damage'):'none',reason:reject?'Third region needs cleaning review':'All source text removed',
          affectedLineIds:reject?opts.finalAffected?.map(i=>ids[i]):[]};
      }
      if(data.method==='final-regional-verification') {
        if(opts.failFinalRegional) throw new Error('Regional verification unavailable');
        return {safe:!!opts.finalRegionalSafe||data.regions[0].id!==ids[2],problem:!opts.finalRegionalSafe&&data.regions[0].id===ids[2]?'artwork-damage':'none',reason:'Final localized assessment'};
      }
      if(data.mode==='existing') {
        const preserved=(opts.legacyEditorBubble&&data.scope==='region'&&data.regions[0].id!==ids[0]) || (data.method==='existing-artwork-detail' && (await pixel(getDoc<any>(`page:${page.imageId}`,{}).data.cleaned,ids.indexOf(data.regions[0].id))).every(v=>v===255));
        return {safe:!!preserved,problem:preserved?'none':'remaining-text',reason:preserved?'Existing clean retained':'Original lettering remains'};
      }
      const i=ids.indexOf(data.regions[0].id);
      const success=candidateStage==='bubble'?!opts.damageBubble:candidateStage==='batch'?(opts.batch??[1]).includes(i):candidateStage==='qwen'?(allowRecovery?[2]:(opts.qwen??[2])).includes(i):(opts.final??[]).includes(i);
      // Ghosts: the editor leaves a fringe until the mask is grown past the first editor mask.
      // Ghosts sit just past the lettering: a mask grown past them, or the whole region, covers them.
      if(opts.ghostQwen && candidateStage==='qwen') { const covered=candidateFull||candidateExpansion>11;
        return {safe:covered,problem:covered?'none':'remaining-text',reason:covered?'Only source lettering removed':'Grey ghosts of the lettering remain'}; }
      return {safe:success || (candidateStage==='qwen' && opts.contradictoryQwen),problem:success?'none':candidateStage==='bubble'?'artwork-damage':'remaining-text',reason:success?'Only source lettering removed':'Candidate still contains source text or damages intact art'};
    }) as any;
    const ctx:any={run:{id:runId,episode_id:page.episode.id,user_id:user.id,model:JSON.stringify(selected),proofreader:JSON.stringify(selected),policy:JSON.stringify(policy)},series:page.series,episode:page.episode,user,signal:controller.signal,authorize:async()=>{},imageOperation};
    const execute=()=>withDirector({runId,episodeId:page.episode.id,imageId:page.imageId},()=>cleanDirectorPage(ctx,page.imageId,call,0));
    const runFull=async()=>{
      const {runAutomationPage}=await import('../src/lib/server/directorAutomation');
      const normal=respond;let proofreaderCalls=0;
      respond=(purpose,data)=>['inspect-cleaning','plan-balloon-fills'].includes(purpose)?call(purpose,'',data):normal(purpose,data);
      ctx.transcribe=async()=>{};ctx.translationBrief=async()=>"Original source: こんにちは. English: Hello. SFX.";ctx.proofread=async()=>{proofreaderCalls++;return 'No defects';};
      try {
        const result=await withDirector({runId,episodeId:page.episode.id,imageId:page.imageId},()=>runAutomationPage(ctx,page.imageId));
        return {result,proofreaderCalls};
      } finally {respond=normal;}
    };
    return {page,ids,raw,runId,operations,pixel,execute,runFull,recover(){allowRecovery=true},saved:()=>getDoc<any>(`page:${page.imageId}`,{}).data};
  }
  await t.test('the clean a deleted region left behind is undone, and the cleaner is never sent it',async()=>{
    const f=await fixture({smudge:true});await f.execute();
    const at=async(bytes:Buffer)=>{const {data,info}=await sharp(bytes).removeAlpha().raw().toBuffer({resolveWithObject:true});const i=(460*info.width+338)*info.channels;return [...data.subarray(i,i+3)];};
    for(const p of f.operations.filter(p=>p.cmd==='clean'))
      assert.deepEqual(await at(await readFile(p.path)),[255,255,255],'the cleaner is sent the original where no region is');
    assert.deepEqual(await at(await readAsset(f.saved().cleaned)),[255,255,255],'the smear is gone from the saved clean');
    assert.equal(f.saved().directorGoneBoxes,undefined,'recorded once restored');
    assert.ok(sqlite.prepare("SELECT 1 FROM director_changes WHERE label='Undo cleaning left by removed regions'").get(),'audited so Undo can bring it back');
  });
  await t.test('human order: fill, batch LaMa, one Qwen on grown lettering; never edit saved balloons again',async()=>{
    const f=await fixture();await f.execute();
    const click=f.operations.find(p=>p.cmd==='bubble-fill');
    assert.equal(click.px,.2,'Use the app-computed normalized region centre');
    assert.equal(click.py,.16,'Never ask the model for page-pixel coordinates');
    assert.deepEqual(f.operations.filter(p=>p.cmd!=='mask'&&!p.touchUp).map(p=>p.cmd==='bubble-fill'?'bubble':p.method),['bubble','lama-manga',editor]);
    const batch=f.operations.find(p=>p.cmd==='mask'&&p.detect);
    assert.equal(batch.regions.length,2);
    const qwen=f.operations.find(p=>p.method===editor);
    assert.equal(qwen.task,'cleaning');assert.match(qwen.prompt,/Erase all lettering and sound effects/);
    assert.equal(f.saved().pendingCleanRegions,undefined);
    for(let i=0;i<3;i++) assert.deepEqual(await f.pixel(f.saved().cleaned,i),[255,255,255]);
    const rawPixel=await f.pixel(f.raw,2);assert.deepEqual(rawPixel,[0,0,0]);
    const {data}=await sharp(await readAsset(f.saved().cleaned)).removeAlpha().raw().toBuffer({resolveWithObject:true});
    assert.deepEqual([...data.subarray(0,3)],[255,255,255],'pixels outside selections survive red model output');
    const checkpoint=f.saved().directorCleaning;
    assert.equal(checkpoint.regions[f.ids[0]].method,'bubble-fill');
    assert.equal(checkpoint.regions[f.ids[1]].method,'lama-manga');
    assert.equal(checkpoint.regions[f.ids[2]].method,editor);
    sqlite.prepare("UPDATE director_runs SET state='completed' WHERE id=?").run(f.runId);
    updateJob(f.runId,"completed",{});
    undoDirector({episodeId:f.page.episode.id,runId:f.runId});
    assert.equal(f.saved().cleaned,undefined,'regional saves are undoable');
  });
  await t.test('failed Qwen is discarded before single-region LaMa',async()=>{
    const f=await fixture({qwen:[],final:[2]});await f.execute();
    const attempts=f.operations.filter(p=>p.cmd==='clean'&&!p.touchUp);
    // A residue failure earns one wider editor retry before LaMa.
    assert.deepEqual(attempts.map(p=>p.method),['lama-manga',editor,editor,'lama-manga']);
    assert.equal(attempts[1].path,attempts[3].path,'every retry starts from the last verified artwork');
    assert.equal(f.saved().directorCleaning.regions[f.ids[2]].method,'lama-manga');
  });
  await t.test('lettering ghosts: LaMa touches them up, and the editor\'s whole region covers them',async()=>{
    const f=await fixture({ghostQwen:true});await f.execute();
    const attempts=f.operations.filter(p=>p.cmd==='clean'&&!p.touchUp);
    // Ghosts past a text mask are inside the whole region: the editor's first try cleans them.
    assert.deepEqual(attempts.map(p=>p.method),['lama-manga',editor]);
    // Before reaching for the editor, LaMa touches up only what batch LaMa left behind.
    const touchUps=f.operations.filter(p=>p.touchUp);
    assert.ok(touchUps.length>=1&&touchUps.every(p=>p.method==='lama-manga'&&p.cmd==='clean'));
    assert.ok(f.operations.findIndex(p=>p.touchUp)<f.operations.findIndex(p=>p.method===editor),'touch-up comes before the editor');
    const masks=f.operations.filter(p=>p.cmd==='mask'&&p.detect&&p.regions.length===1).map(p=>p.expansion);
    assert.ok(masks.includes(13),`LaMa's ghost retry grows its mask: ${masks}`);
    assert.ok(f.operations.some(p=>p.cmd==='mask'&&p.regionMask&&p.regions.length===1),'the editor first gets the whole region');
    assert.equal(f.saved().directorCleaning.regions[f.ids[2]].method,editor);
  });
  await t.test('partial failure retains successful pixels and retries only unresolved regions',async()=>{
    const f=await fixture({qwen:[]});await assert.rejects(f.execute(),/Verified regions were saved/);
    assert.deepEqual(f.saved().pendingCleanRegions,[f.ids[2]]);
    assert.deepEqual(await f.pixel(f.saved().cleaned,0),[255,255,255]);
    assert.deepEqual(await f.pixel(f.saved().cleaned,1),[255,255,255]);
    assert.deepEqual(await f.pixel(f.saved().cleaned,2),[0,0,0]);
    const start=f.operations.length;f.recover();await f.execute();
    assert.ok(f.operations.slice(start).filter(p=>p.cmd==='mask').every(p=>p.regions.length===1));
    assert.equal(f.operations.slice(start).filter(p=>p.cmd==='bubble-fill').length,0);
    assert.equal(f.saved().pendingCleanRegions,undefined);
  });
  await t.test('crossed border rejects balloon fill even when marked eligible',async()=>{
    const f=await fixture({crossed:true,batch:[0,1]});await f.execute();
    assert.equal(f.operations.filter(p=>p.cmd==='bubble-fill').length,0);
  });
  await t.test('damaging balloon fill is not saved and is retried with LaMa',async()=>{
    const f=await fixture({damageBubble:true,batch:[0,1],tightPolygon:true});await f.execute();
    const start = f.operations.findIndex(p=>p.cmd==='bubble-fill');
    assert.ok(start >= 0);
    const [selection, retry] = f.operations.slice(start+1);
    assert.equal(selection.regionMask,true);
    assert.equal(selection.detect,false);
    assert.equal(selection.regions.length,1);
    assert.deepEqual(selection.regions[0][0],{x:.1,y:.1});
    assert.equal(retry.method,'lama-manga');
    assert.equal(retry.path,assetPath(f.raw),'Discard the damaged fill before whole-region inpainting');
    assert.equal(f.saved().directorCleaning.regions[f.ids[0]].method,'lama-manga');
  });
  await t.test('an unavailable balloon assessment falls through to detected-text cleaning',async()=>{
    const f=await fixture({failPlan:true,batch:[0,1]});await f.execute();
    assert.equal(f.operations.filter(p=>p.cmd==='bubble-fill').length,0);
    assert.equal(f.saved().pendingCleanRegions,undefined);
  });
  await t.test('all batch regions pass without requesting Qwen',async()=>{
    const f=await fixture({bubble:false,batch:[0,1,2]});await f.execute();
    assert.equal(f.operations.filter(p=>p.method===editor).length,0);
  });
  await t.test('a primary model error still escalates each uncleaned region',async()=>{
    const f=await fixture({failBatch:true,qwen:[1,2]});await f.execute();
    assert.equal(f.operations.filter(p=>p.method===editor).length,2);
  });
  await t.test('contradictory safe verdict cannot approve remaining source text',async()=>{
    const f=await fixture({qwen:[],contradictoryQwen:true,final:[2]});await f.execute();
    assert.equal(f.saved().directorCleaning.regions[f.ids[2]].method,'lama-manga');
  });
  await t.test('locked raw region stays untouched while other regions are saved',async()=>{
    const f=await fixture({locked:true});await assert.rejects(f.execute(),/still needs attention/);
    assert.deepEqual(await f.pixel(f.saved().cleaned,2),[0,0,0]);
    assert.equal(f.saved().directorCleaning.regions[f.ids[0]].method,'bubble-fill');
    assert.equal(f.saved().directorCleaning.regions[f.ids[1]].method,'lama-manga');
    assert.equal(f.operations.filter(p=>p.method===editor).length,0);
  });
  await t.test('cancellation retains saved fill and does not invoke fallback',async()=>{
    const f=await fixture({cancelAfterFill:true});await assert.rejects(f.execute(),/abort/i);
    assert.equal(f.saved().directorCleaning.regions[f.ids[0]].method,'bubble-fill');
    assert.equal(f.operations.filter(p=>p.method===editor).length,0);
  });
  await t.test('unfinished regional cleaning saves progress and stops before rendered proofreading',async()=>{
    const f=await fixture({qwen:[]});
    const {result,proofreaderCalls}=await f.runFull();
    assert.ok(result.findings.some(f=>f.stage==='clean'));
    assert.equal(proofreaderCalls,0);
    assert.deepEqual(f.saved().pendingCleanRegions,[f.ids[2]]);
  });
  await t.test('final page failure restores the disputed region then sends its whole mask to the editor',async()=>{
    const f=await fixture({finalDispute:true});
    await f.execute();
    assert.equal(f.saved().pendingCleanRegions,undefined);
    assert.equal(f.operations.filter(p=>p.method===editor).length,2,'Initial hard-region repair and final-page repair both use Qwen');
    assert.deepEqual(await f.pixel(f.saved().cleaned,2),[255,255,255]);
    assert.equal(f.saved().directorCleaning.regions[f.ids[0]].method,'bubble-fill');
    assert.equal(f.saved().directorCleaning.regions[f.ids[1]].method,'lama-manga');
    assert.equal(f.saved().directorCleaning.regions[f.ids[2]].method,editor);
  });
  await t.test('a whole-page failure with all regional rechecks passing still invokes the editor',async()=>{
    const f=await fixture({bubble:false,batch:[0,1,2],qwen:[0,1,2],finalDispute:true,finalRegionalSafe:true});
    await f.execute();
    assert.equal(f.operations.filter(p=>p.method===editor).length,3,'Unlocalized final failure retries every editable region once');
    assert.equal(f.saved().pendingCleanRegions,undefined);
  });
  await t.test('whole-page affected IDs override passing local rechecks and preserve other checkpoints',async()=>{
    const f=await fixture({bubble:false,batch:[0,1,2],qwen:[0,2],finalDispute:true,finalRegionalSafe:true,finalAffected:[0,2]});
    await f.execute();
    assert.equal(f.operations.filter(p=>p.method===editor).length,2);
    assert.equal(f.saved().directorCleaning.regions[f.ids[1]].method,'lama-manga');
    assert.equal(f.saved().directorCleaning.regions[f.ids[0]].method,editor);
    assert.equal(f.saved().directorCleaning.regions[f.ids[2]].method,editor);
  });
  await t.test('failed regional localization still escalates the final-page cleaning failure',async()=>{
    const f=await fixture({bubble:false,batch:[0,1,2],qwen:[0,1,2],finalDispute:true,failFinalRegional:true});
    await f.execute();
    assert.equal(f.operations.filter(p=>p.method===editor).length,3);
    assert.equal(f.saved().pendingCleanRegions,undefined);
  });
  await t.test('the editor first gets the whole region, not the text mask, which is often the artwork',async()=>{
    const f=await fixture({bubble:false,batch:[0,1],qwen:[2],tightPolygon:true});
    await f.execute();
    const qwen=f.operations.find(p=>p.method===editor)!;
    const before=f.operations[f.operations.indexOf(qwen)-1];
    assert.equal(before.cmd,'mask');
    assert.equal(before.regionMask,true,'The whole region, sized to its lettering when the page was read');
    assert.equal(before.detect,false);
    assert.equal(before.regions.length,1);
    assert.equal(f.saved().directorCleaning.regions[f.ids[2]].method,editor);
    assert.equal(f.operations.filter(p=>p.method===editor).length,1,'A whole-region clean that passes review needs no text-mask retry');
  });
  await t.test('a persistent final failure stops after one recovery pass and restores the disputed region',async()=>{
    const f=await fixture({finalDispute:true,persistentFinalDispute:true});
    await assert.rejects(f.execute(),/Final cleaning verification/);
    assert.deepEqual(f.saved().pendingCleanRegions,[f.ids[2]]);
    assert.deepEqual(await f.pixel(f.saved().cleaned,2),[0,0,0]);
    assert.deepEqual(await f.pixel(f.saved().cleaned,0),[255,255,255]);
    assert.deepEqual(await f.pixel(f.saved().cleaned,1),[255,255,255]);
    assert.equal(f.saved().directorCleaning.regions[f.ids[2]],undefined);
    assert.equal(f.operations.filter(p=>p.method===editor).length,2,'No unbounded final-check retry loop');
  });
  await t.test('a persistent remaining-text verdict retains all saved cleans while flagging verification',async()=>{
    const f=await fixture({bubble:false,batch:[0,1,2],qwen:[0,1,2],finalDispute:true,persistentFinalDispute:true,
      finalRegionalSafe:true,finalAffected:[0,1,2],finalProblem:'remaining-text'});
    await assert.rejects(f.execute(),/Final cleaning verification/);
    for(let i=0;i<3;i++) assert.deepEqual(await f.pixel(f.saved().cleaned,i),[255,255,255],'Final text uncertainty must never paste raw lettering over a saved clean');
    assert.deepEqual(f.saved().pendingCleanRegions,f.ids);
    assert.notEqual(f.saved().cleaned,f.raw);
    const events=sqlite.prepare("SELECT detail FROM director_events WHERE run_id=? AND kind='clean:retry'").all(f.runId) as any[];
    assert.ok(events.some(e=>JSON.parse(e.detail).method==='verification-review'));
    assert.equal(events.some(e=>JSON.parse(e.detail).method==='raw-recovery'),false);
  });
  await t.test('without an editor, try single-region LaMa after batch failure',async()=>{
    const f=await fixture({noEditor:true,final:[2]});await f.execute();
    assert.equal(f.operations.filter(p=>p.method===editor).length,0);
    assert.equal(f.operations.filter(p=>p.cmd==='clean'&&!p.touchUp).length,2);
  });
  await t.test('plain bubbles never reach the editor when fill planning and primary cleaning fail',async()=>{
    const f=await fixture({plainIndices:[0,1,2],failPlan:true,failBatch:true,final:[0,1,2],qwen:[0,1,2]});
    await f.execute();
    const cleans=f.operations.filter(p=>p.cmd==='clean'&&!p.touchUp);
    assert.equal(cleans.length,4);
    assert.ok(cleans.every(p=>p.method==='lama-manga'));
    assert.equal(f.operations.filter(p=>p.cmd==='mask'&&p.regionMask).length,0,'Bubble retries mask only detected lettering');
    for(const id of f.ids) assert.equal(f.saved().directorCleaning.regions[id].method,'lama-manga');
  });
  await t.test('a selected primary image editor is overridden for bubbles but retained for free lettering',async()=>{
    const f=await fixture({plainIndices:[0,1],primary:editor,bubble:false,batch:[0,1],qwen:[2]});
    await f.execute();
    assert.deepEqual(f.operations.filter(p=>p.cmd==='clean'&&!p.touchUp).map(p=>p.method),['lama-manga',editor]);
    assert.equal(f.saved().directorCleaning.regions[f.ids[0]].method,'lama-manga');
    assert.equal(f.saved().directorCleaning.regions[f.ids[1]].method,'lama-manga');
    assert.equal(f.saved().directorCleaning.regions[f.ids[2]].method,editor);
  });
  await t.test('an artwork editor mask protects neighbouring bubbles even before they are cleaned',async()=>{
    const f=await fixture({plainIndices:[1,2],primary:editor,bubble:false,batch:[1,2],qwen:[0]});
    await f.execute();
    const edits=f.operations.filter(p=>p.cmd==='clean'&&!p.touchUp);
    assert.deepEqual(edits.map(p=>p.method),[editor,'lama-manga']);
    const firstMask=f.operations.find(p=>p.cmd==='mask');
    assert.equal(firstMask.excludeRegions.length,2,'Uncleaned bubbles must also be protected from artwork editor masks');
    assert.equal(f.saved().directorCleaning.regions[f.ids[1]].method,'lama-manga');
    assert.equal(f.saved().directorCleaning.regions[f.ids[2]].method,'lama-manga');
  });
  await t.test('dialogue and thought labels protect bubbles even when the detector calls them free text',async()=>{
    const f=await fixture({typeIndices:[1,2],bubble:false,batch:[0],final:[1,2],qwen:[1,2]});
    await f.execute();
    assert.ok(f.operations.filter(p=>p.cmd==='clean'&&!p.touchUp).every(p=>p.method==='lama-manga'));
  });
  await t.test('confirmed outside lettering cannot be flood-filled or trapped by an old bubble classification',async()=>{
    const f=await fixture({typeIndices:[0],batch:[1,2],qwen:[0]});
    const line=(await listLines(f.page.episode.id)).find(l=>l.id===f.ids[0])!;
    const region=getDoc<any>(`region:${line.id}`,{});
    putDoc(f.page.episode.id,region.id,{...region.data,directorPresentation:{raw:f.raw,box:JSON.stringify([line.x,line.y,line.w,line.h]),source:line.source,
      enclosure:'none',handwritten:true,role:'speech',reason:'Aside outside any balloon.'}},region.revision);
    await f.execute();
    assert.equal(f.operations.filter(p=>p.cmd==='bubble-fill').length,0,'The fill planner must never receive a confirmed outside target');
    assert.equal(f.saved().directorCleaning.regions[line.id].method,editor,'Outside lettering may use the artwork fallback');
    assert.equal(f.saved().directorCleaning.regions[line.id].bubbleToolsOnly,false);
    assert.equal(f.saved().directorCleaning.regions[f.ids[1]].method,'lama-manga');
  });
  await t.test('unknown region geometry stays on LaMa if balloon planning is unavailable',async()=>{
    const f=await fixture({unknownIndices:[0,1,2],failPlan:true,batch:[],final:[0,1,2],qwen:[0,1,2]});
    await f.execute();
    assert.equal(f.operations.filter(p=>p.method===editor).length,0);
  });
  await t.test('a visually identified plain bubble gets a strict trial before inpainting',async()=>{
    const f=await fixture({visualPlain:[0],primary:editor,bubble:false,batch:[0],qwen:[1,2]});
    await f.execute();
    assert.equal(f.saved().directorCleaning.regions[f.ids[0]].method,'bubble-fill');
    assert.equal(f.saved().directorCleaning.regions[f.ids[0]].bubbleToolsOnly,true,'Remember visual bubble protection across resumed runs');
  });
  await t.test('a final-page rejection cannot escalate plain bubbles to an image editor',async()=>{
    const f=await fixture({plainIndices:[0,1,2],bubble:false,batch:[0,1,2],final:[0,1,2],qwen:[0,1,2],
      finalDispute:true,finalAffected:[0,1,2],finalRegionalSafe:true});
    await f.execute();
    assert.equal(f.operations.filter(p=>p.method===editor).length,0);
    for(const id of f.ids) assert.equal(f.saved().directorCleaning.regions[id].method,'lama-manga');
  });
  await t.test('a plain bubble LaMa leaves ghosts in goes to the selected image editor last',async()=>{
    const f=await fixture({plainIndices:[0,1,2],bubble:false,batch:[0,1],final:[],qwen:[2]});
    await f.execute();
    const attempts=f.operations.filter(p=>p.cmd==='clean'&&!p.touchUp).map(p=>p.method);
    assert.ok(attempts.indexOf(editor)>attempts.lastIndexOf('lama-manga'),`LaMa before the editor: ${attempts}`);
    assert.equal(f.saved().directorCleaning.regions[f.ids[2]].method,editor);
    assert.equal(f.saved().pendingCleanRegions,undefined);
  });
  await t.test('legacy editor-cleaned bubbles restore their original borders before bubble-tool cleaning',async()=>{
    const f=await fixture({plainIndices:[0],legacyEditorBubble:true,batch:[1,2]});
    await f.execute();
    assert.equal(f.saved().directorCleaning.regions[f.ids[0]].method,'bubble-fill');
    assert.equal(f.operations.filter(p=>p.method===editor).length,0);
    assert.ok((sqlite.prepare("SELECT detail FROM director_events WHERE run_id=? AND kind='clean:retry'").all(f.runId) as any[])
      .some(e=>JSON.parse(e.detail).method==='bubble-recovery'));
  });
});


test("a final-check critique rewords a region once; the corrected rendering is checked without asking for another critique",async()=>{
  const page=await seedChapter('critique-settles',34);
  let round=0;const normal=respond;
  proofreaderReply=(mode,{rows})=>mode==='critique'?`Region ${page.lineId}: polish the wording (round ${++round}).`:rows.map((l:any)=>`Region ${l.id}: Original source: ${l.source||'こんにちは'}; English: ${l.body||'Hello'}`).join('\n');
  respond=(purpose,data)=>purpose==='correct-text'&&data.phase==='critique'
    ?{reason:'Apply the critique',sourceReviewLineIds:[],textComplete:true,exclusions:[],edits:[{lineId:page.lineId,source:null,english:`Hello, version ${round}`,reason:'Follow the latest critique'}]}
    :normal(purpose,data);
  try{
    const result=await runPage(page);
    assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
    const edits=(sqlite.prepare("SELECT detail FROM director_events WHERE run_id=? AND kind='edit'").all(result.runId) as any[]).map(r=>JSON.parse(r.detail)).filter(e=>e.phase==='critique');
    assert.equal(edits.length,1,'only the first final check rewords the region');
    // The applied critique is reused for the visual re-check: a fresh one would only propose another wording.
    assert.equal(round,1,'the proofreader is asked for one final critique');
    assert.equal((await listLines(page.episode.id)).find(l=>l.id===page.lineId)!.body,'Hello, version 1');
  }finally{respond=normal;proofreaderReply=undefined;}
});

test("punctuation-only lettering the series keeps is set aside as drawn: never cleaned, lettered or reported",async()=>{
  const {PUNCTUATION_KEPT_REASON}=await import('../src/lib/server/directorAutomation');
  const page=await seedChapter('punctuation-kept',33);
  sqlite.prepare("UPDATE lines SET source='?',body='?',line_type='::' WHERE id=?").run(page.lineId);
  const chapter=getDoc<any>(`chapter:${page.episode.id}`,{});
  putDoc(page.episode.id,chapter.id,{...chapter.data,punctuationOnly:'keep'},chapter.revision);
  const asked:any[]=[];const normal=respond;
  respond=(purpose,data)=>{asked.push({purpose,data});return normal(purpose,data);};
  try{
    await runPage(page);
    const line=()=>sqlite.prepare('SELECT source_state,ignore_reason FROM lines WHERE id=?').get(page.lineId) as any;
    assert.equal(line().source_state,'ignored');assert.equal(line().ignore_reason,PUNCTUATION_KEPT_REASON);
    assert.ok(!asked.some(r=>r.purpose==='inspect-cleaning'&&JSON.stringify(r.data).includes(page.lineId)),'kept punctuation is never cleaned');
    const qa=requests.filter(r=>r.purpose==='check-page').at(-1);
    if((qa as any)?.system)assert.match((qa as any).system,/keeps them exactly as drawn/);
    assert.ok(sqlite.prepare("SELECT 1 FROM director_events WHERE kind='region:punctuation' AND detail LIKE ?").get(`%${page.lineId}%"kept":true%`));
  }finally{respond=normal;}
});

test("a copy stacked on an identical sound effect is moved back to where it was detected, not hidden",async()=>{
  const {restoreStackedCopies}=await import('../src/lib/server/directorAutomation');
  const page=await seedChapter('stacked-sfx',35);
  const copy=`${page.lineId}-copy`;
  sqlite.prepare("UPDATE lines SET source='유큭',body='Click',line_type='::' WHERE id=?").run(page.lineId);
  sqlite.prepare(`INSERT INTO lines(id,episode_id,image_id,body,line_type,status,placed,x,y,w,h,sort_order,updated_at,updated_by,source,source_state)
    SELECT ?,episode_id,image_id,body,line_type,status,placed,x,y,w,h,1,updated_at,updated_by,source,source_state FROM lines WHERE id=?`).run(copy,page.lineId);
  const runId=createJob(page.episode.id,'director',{});
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,10,?)")
    .run(runId,page.episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([page.imageId]),JSON.stringify(directorPolicy({})));
  // Detection first found the copy to the right; a later repair stacked it on the original.
  sqlite.prepare("INSERT INTO director_events(run_id,episode_id,image_id,kind,detail,created_at) VALUES(?,?,?,'region:created',?,1)")
    .run(runId,page.episode.id,page.imageId,JSON.stringify({lineId:copy,box:[.75,.2,.2,.3],source:''}));
  // The duplicate review flagged and hid the original; the copy is the one that moved.
  const original=getDoc<any>(`region:${page.lineId}`,{});
  putDoc(page.episode.id,original.id,{...original.data,renderEnabled:false},original.revision);
  const ctx:any={run:{id:runId,policy:JSON.stringify(directorPolicy({}))},series:page.series,episode:page.episode,user,signal:new AbortController().signal,authorize:async()=>{}};
  const restored=await withDirector({runId,episodeId:page.episode.id,imageId:page.imageId},()=>restoreStackedCopies(ctx,page.imageId,[page.lineId]));
  assert.deepEqual([...restored].sort(),[copy,page.lineId].sort());
  assert.notEqual(getDoc<any>(`region:${page.lineId}`,{}).data.renderEnabled,false,'the original renders again');
  const line=sqlite.prepare('SELECT x,y,w,h FROM lines WHERE id=?').get(copy) as any;
  assert.deepEqual([line.x,line.y,line.w,line.h],[.75,.2,.2,.3]);
  assert.notEqual(getDoc<any>(`region:${copy}`,{}).data.renderEnabled,false,'the copy keeps rendering');
  assert.ok(getDoc<any>(`page:${page.imageId}`,{}).data.pendingCleanRegions.includes(copy),'its lettering at the restored place is queued for cleaning');
  // Once apart, neither is a stacked copy any more.
  assert.equal((await withDirector({runId,episodeId:page.episode.id,imageId:page.imageId},()=>restoreStackedCopies(ctx,page.imageId,[page.lineId,copy]))).size,0);
});

test("artwork boxed as text is excluded only when a neutral lettering check agrees, and undo restores it",async()=>{
  const {excludeIfNotLettering}=await import('../src/lib/server/directorLettering');
  const page=await seedChapter('shoelace-artwork',32);
  sqlite.prepare('UPDATE lines SET x=?,y=?,w=?,h=?,source=?,body=? WHERE id=?').run(.3,.3,.2,.1,'조사','Investigation',page.lineId);
  const raw=await sharp({create:{width:400,height:300,channels:3,background:'#8a5a3c'}}).png().toBuffer();
  const runId=createJob(page.episode.id,'director',{});
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,10,?)")
    .run(runId,page.episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([page.imageId]),JSON.stringify(directorPolicy({})));
  const ctx:any={run:{id:runId},series:page.series,episode:page.episode,user,signal:new AbortController().signal,authorize:async()=>{}};
  const doubt={stage:'Cleaning verification',reason:'Cleaning erased the white shoelaces.'};
  const line=()=>sqlite.prepare('SELECT * FROM lines WHERE id=?').get(page.lineId) as any;
  const asked:string[]=[];
  const answer=(hasLettering:boolean)=>(async(purpose:string,system:string)=>{
    asked.push(purpose);assert.match(system,/Do not assume the target contains text/);
    return {hasLettering,reason:hasLettering?'Hangul strokes are visible.':'Only white shoelaces crossing a brown shoe.'};
  }) as any;
  const toLine=(row:any)=>({...row,imageId:row.image_id,sourceState:row.source_state});
  // Real lettering survives a mistaken doubt.
  assert.equal(await withDirector({runId,episodeId:page.episode.id,imageId:page.imageId},()=>excludeIfNotLettering(ctx,page.imageId,answer(true),raw,toLine(line()),doubt)),false);
  assert.equal(line().source_state,'read');
  // Artwork both checks agree on is removed; its box is remembered and undo restores it.
  assert.equal(await withDirector({runId,episodeId:page.episode.id,imageId:page.imageId},()=>excludeIfNotLettering(ctx,page.imageId,answer(false),raw,toLine(line()),doubt)),true);
  assert.deepEqual(asked,['verify-lettering','verify-lettering']);
  assert.equal(line(),undefined);
  const removed=getDoc<any>(`page:${page.imageId}`,{}).data.directorRemovedArtwork;
  assert.deepEqual(removed[0].box,[.3,.3,.2,.1]);assert.match(removed[0].evidence,/shoelaces/);
  assert.ok(sqlite.prepare("SELECT 1 FROM director_events WHERE run_id=? AND kind='region:non-text'").get(runId));
  assert.ok(sqlite.prepare("SELECT 1 FROM director_events WHERE run_id=? AND kind='region:removed'").get(runId));
  sqlite.prepare("UPDATE director_runs SET state='completed' WHERE id=?").run(runId);
  undoDirector({episodeId:page.episode.id,runId});
  assert.equal(line().source_state,'read');assert.equal(line().source,'조사');
  assert.equal(getDoc<any>(`page:${page.imageId}`,{}).data.directorRemovedArtwork,undefined);
});

test("neutral lettering check explicitly counts ellipses and comic punctuation inside balloons as lettering",async()=>{
  const {regionHasLettering}=await import('../src/lib/server/directorLettering');
  const raw=await sharp({create:{width:400,height:300,channels:3,background:'#ffffff'}}).png().toBuffer();
  const seen:string[]=[];
  const call=(async(purpose:string,system:string)=>{
    seen.push(`${purpose}:${system}`);
    return {hasLettering:true,reason:'Ellipsis dots inside a speech balloon.'};
  }) as any;
  const line={id:'ellipsis-line',x:.3,y:.3,w:.1,h:.05} as any;
  const result=await regionHasLettering(call,raw,line);
  assert.equal(result.hasLettering,true);
  assert.equal(seen.length,1);
  assert.match(seen[0],/ellipses '\.\.\.'/);
  assert.match(seen[0],/speech or thought balloon/);
  assert.match(seen[0],/hasLettering=true/);
});

test("outside-lettering close-ups revoke cached halos and invented lines before a passing page verdict",async(t)=>{
  const {cleanDirectorPage}=await import('../src/lib/server/directorCleaning');
  const {readAsset}=await import('../src/lib/server/workflowStore');
  const {digest}=await import('../src/lib/server/directorMemory');
  const editor='qwen-image-edit-2511-lightning';await fixturePasses(editor,['cleaning']);
  await fixturePasses('lama-manga',['inpaint']);
  for(const mode of ['repair','unstamped','border','reject','wider','preservation','locked'])await t.test(mode,async()=>{
    const page=await seedChapter(`outside-artifact-${mode}`,31);
    const box=[.3,.3,.3,.2], [x,y,w,h]=box;
    sqlite.prepare('UPDATE lines SET x=?,y=?,w=?,h=?,line_type=? WHERE id=?').run(x,y,w,h,'//',page.lineId);
    const polygon=[{x,y},{x:x+w,y},{x:x+w,y:y+h},{x,y:y+h}];
    const region=getDoc<any>(`region:${page.lineId}`,{});
    putDoc(page.episode.id,region.id,{...region.data,detectionKind:'free',polygon,locked:mode==='locked'},region.revision);
    const svg=(content:string)=>Buffer.from(`<svg width="400" height="300"><rect width="400" height="300" fill="#aaccdd"/><path d="M230 185 L240 210 M${mode==='border'?245:350} 0 V300" stroke="black" stroke-width="3"/>${content}</svg>`);
    const raw=await storeAsset(await sharp(svg('<rect x="116" y="86" width="128" height="68" rx="8" fill="white"/><text x="125" y="132" font-size="36">HEY</text>')).png().toBuffer());
    putDoc(page.episode.id,region.id,{...getDoc<any>(region.id,{}).data,directorPresentation:{enclosure:'none',handwritten:true,role:'speech',reason:'Open sky lettering',raw,box:JSON.stringify(box),source:'こんにちは'}},getDoc<any>(region.id,{}).revision);
    const partial=await storeAsset(await sharp(svg((mode==='border'?'<rect x="243" y="90" width="5" height="60" fill="#aaccdd"/>':'')+'<rect x="116" y="86" width="128" height="68" rx="8" fill="#e6f2f6"/><path d="M130 135 L235 95" stroke="black" stroke-width="3"/>')).png().toBuffer());
    const clean=await storeAsset(await sharp(svg('')).png().toBuffer());
    const doc=getDoc<any>(`page:${page.imageId}`,{});
    putDoc(page.episode.id,doc.id,{prepared:raw,cleaned:partial,directorCleaning:mode==='unstamped'?undefined:{raw,artwork:partial,regions:{[page.lineId]:{geometry:digest({box,polygon}),method:'lama-manga',bubbleToolsOnly:true}}}},doc.revision);
    const policy=directorPolicy({tasks:[...ALL_DIRECTOR_TASKS],cleanMethod:'lama-manga',cleanFallbackModel:editor});
    const runId=createJob(page.episode.id,'director',{});
    sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,10,?)")
      .run(runId,page.episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([page.imageId]),JSON.stringify(policy));
    const operations:any[]=[],reviews:any[]=[];
    const call=(async(purpose:string,system:string,data:any,images:Buffer[],schema:any)=>{
      if(purpose==='verify-lettering')return {hasLettering:true,reason:'Lettering is visible in the target area.'};
      assert.equal(purpose,'inspect-cleaning');reviews.push(data);
      if(data.scope==='whole-page')return {safe:true,problem:'none',reason:'Tall-page preview appears clear'};
      assert.equal(data.regions[0].source,undefined);assert.equal(data.repairFinding,undefined);assert.equal(data.findings,undefined);
      if(data.check==='residue'){
        assert.equal(images.length,2);
        assert.match(system,/No raw source/);
        assert.match(system,/surrounding artwork/);
        assert.ok((await sharp(images[0]).metadata()).width! >= 270, 'show the wider pattern around the 120px target');
        assert.ok(!schema.properties.artworkDefects.items.enum.includes('invented-stroke'));}
      else {assert.equal(data.check,'artwork-preservation');assert.equal(images.length,3);assert.match(system,/Fail only a stroke that continues nothing visible outside the covered area/);assert.ok((await sharp(images[2]).metadata()).width!>700);assert.deepEqual(schema.properties.problem.enum,['none','artwork-damage']);assert.ok(!schema.properties.artworkDefects.items.enum.includes('remaining-lettering'));}
      const bad=data.check==='artwork-preservation'?mode==='preservation':mode==='preservation'?false:data.method==='existing-artwork-detail'||mode==='reject'||mode==='wider';
      return {safe:true,problem:mode==='wider'?'remaining-text':'none',artworkDefects:bad?[data.check==='residue'?'lettering-outline':'invented-stroke']:[],reason:bad?'Pale lettering halo or new diagonal black streak':'Background continuous; original short speaker leader preserved'};
    })as any;
    const imageOperation=async(payload:any)=>{
      operations.push(payload);
      if(payload.cmd==='mask'){
        // Restoring from raw covers the whole region; the editor repair masks only grown lettering.
        if(!payload.regionMask)assert.equal(payload.detect,true);
        const p=payload.regions[0];
        const artifact=await storeAsset(await sharp(Buffer.from(`<svg width="400" height="300"><rect width="400" height="300" fill="black"/><polygon points="${p.map((q:any)=>`${q.x*400},${q.y*300}`).join(' ')}" fill="white"${payload.detect?` stroke="white" stroke-width="${2*payload.expansion}" stroke-linejoin="round" shape-rendering="crispEdges"`:''}/></svg>`)).png().toBuffer());
        return { artifact, result: mode === 'wider' ? { pixels: 200 } : {} };
      }
      assert.equal(payload.cmd,'clean');
      assert.deepEqual(await readFile(payload.path),await readAsset(raw),'Repair starts from original lettering rather than its invented streak');
      if(payload.task)assert.match(payload.prompt,/Erase all lettering and sound effects/);
      return {artifact:['reject','preservation'].includes(mode)?partial:clean,result:{}};
    };
    const ctx:any={run:{id:runId,episode_id:page.episode.id,policy:JSON.stringify(policy)},series:page.series,episode:page.episode,user,signal:new AbortController().signal,authorize:async()=>{},imageOperation};
    const execute=()=>withDirector({runId,episodeId:page.episode.id,imageId:page.imageId},()=>cleanDirectorPage(ctx,page.imageId,call,0));
    if(['repair','unstamped','border'].includes(mode))await execute();else await assert.rejects(execute(),/still needs attention/);
    const saved=getDoc<any>(`page:${page.imageId}`,{}).data;
    // The halo-and-streak artwork may be caught by the measured blotch check before any model review.
    const measured=sqlite.prepare("SELECT detail FROM director_events WHERE run_id=? AND kind='clean:damage' AND detail LIKE '%structure%' ORDER BY id LIMIT 1").get(runId) as {detail:string}|undefined;
    if(mode!=='border'&&measured)assert.match(measured.detail,/"method":"existing-artwork-detail"/,'Full-page green cannot skip pixel and close-up verification');
    else assert.equal(reviews[0].method,mode==='border'?editor:'existing-artwork-detail','Full-page green cannot skip pixel and close-up verification');
    if(mode==='border')assert.ok(sqlite.prepare("SELECT 1 FROM director_events WHERE run_id=? AND kind='clean:damage'").get(runId),'Erased borders veto a passing visual verdict');
    if(['repair','unstamped','border'].includes(mode)){
      assert.equal(saved.pendingCleanRegions,undefined);assert.equal(saved.directorCleaning.regions[page.lineId].method,editor);
      const actual=await sharp(await readAsset(saved.cleaned)).removeAlpha().raw().toBuffer(),expected=await sharp(await readAsset(clean)).removeAlpha().raw().toBuffer();
      assert.ok(actual.reduce((n,v,i)=>Math.max(n,Math.abs(v-expected[i])),0)<=1,'Halo margins cleaned while original leader and panel survive; permit one level of alpha rounding');
    }else{
      assert.equal(saved.cleaned,partial,'Rejected output never overwrites saved pixels');assert.deepEqual(saved.pendingCleanRegions,[page.lineId]);assert.equal(saved.directorCleaning.regions[page.lineId],undefined);
      if(mode==='locked')assert.equal(operations.length,0);
      if(mode==='wider') {
        assert.equal(operations.filter(op=>op.task==='cleaning').length,2);
        const attempts=sqlite.prepare("SELECT detail FROM director_events WHERE run_id=? AND kind='clean:request' AND json_extract(detail,'$.maskMode')='grown-lettering'").all(runId);
        assert.equal(attempts.length,1,'do not repeat a rejected wider repaint for each editor variant');
      }
    }
  });
});

test("pixel residue revokes an old clean checkpoint and rechecks connected lobes despite a passing visual verdict",async(t)=>{
  const {cleanDirectorPage}=await import('../src/lib/server/directorCleaning');
  const {cleaningResidueInspector}=await import('../src/lib/server/directorCleaningResidue');
  const {runWorkflowPng}=await import('../src/lib/server/workflowImages');
  const {readAsset}=await import('../src/lib/server/workflowStore');
  const {digest}=await import('../src/lib/server/directorMemory');
  const svg=(content:string)=>Buffer.from(`<svg width="500" height="360"><rect width="500" height="360" fill="#8099aa"/><path d="M220 115 C170 55 60 90 60 170 C60 250 180 285 230 225 C300 285 400 250 400 170 C400 90 290 65 220 115Z" fill="white" stroke="black" stroke-width="4"/>${content}</svg>`);
  for(const mode of ['repair','refused','pending','reject','locked','artwork','crossed'])await t.test(`${mode}: ${mode==='locked'?'a locked remnant becomes pending without editing either lobe':mode==='reject'?'a bad candidate stays rejected even if the visual model says safe':mode==='refused'?'measured geometry permits a strict fill when the model falsely rejects a connected neck':mode==='artwork'||mode==='crossed'?'explicit artwork and border-crossing warnings veto a measured fill':'both overlapping lobes are reverified and saved together'}`,async()=>{
    const fail=!['repair','refused','pending'].includes(mode),locked=mode==='locked';
    const page=await seedChapter(`residue-repair-${mode}`,31);
    const ids=[page.lineId,`${page.lineId}-right`],boxes=[[.17,.36,.22,.16],[.53,.36,.22,.16]];
    const raw=await storeAsset(await sharp(svg('<text x="90" y="180" font-size="28">HELLO</text><text x="270" y="180" font-size="28">OH</text>')).png().toBuffer());
    const partial=await storeAsset(await sharp(svg('<path d="M284 154 Q307 153 306 172 M279 178 Q300 193 320 180" fill="none" stroke="#333" stroke-width="2"/>')).png().toBuffer());
    const checkpoints:any={};
    for(let i=0;i<2;i++){
      const [x,y,w,h]=boxes[i];
      if(i)sqlite.prepare("INSERT INTO lines(id,episode_id,image_id,body,line_type,status,placed,x,y,w,h,sort_order,updated_at,updated_by,source,source_state) VALUES(?,?,?,'Hey','plain','needs_work',1,?,?,?,?,1,1,'u','OH','read')").run(ids[i],page.episode.id,page.imageId,x,y,w,h);
      else sqlite.prepare('UPDATE lines SET x=?,y=?,w=?,h=? WHERE id=?').run(x,y,w,h,ids[i]);
      // The saved left polygon overlaps the right lettering: separate repairs
      // would permanently preserve part of the fragment.
      const polygon=i?[{x,y},{x:x+w,y},{x:x+w,y:y+h},{x,y:y+h}]:[{x,y},{x:.68,y},{x:.68,y:y+h},{x,y:y+h}];
      const doc=getDoc<any>(`region:${ids[i]}`,{});
      putDoc(page.episode.id,doc.id,{...doc.data,detectionKind:'bubble',polygon,locked:locked&&i===1},doc.revision);
      checkpoints[ids[i]]={geometry:digest({box:[x,y,w,h],polygon}),method:'lama-manga',bubbleToolsOnly:true};
    }
    const doc=getDoc<any>(`page:${page.imageId}`,{});
    putDoc(page.episode.id,doc.id,{prepared:raw,preparedAt:1,cleaned:partial,pendingCleanRegions:mode==='pending'?[ids[1]]:undefined,directorCleaning:{raw,artwork:partial,regions:checkpoints}},doc.revision);
    const runId=createJob(page.episode.id,'director',{});
    sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,9,'{}')")
      .run(runId,page.episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([page.imageId]));
    const operations:any[]=[],reviews:any[]=[];
    const white=await storeAsset(await sharp({create:{width:500,height:360,channels:3,background:'white'}}).png().toBuffer());
    const imageOperation=async(payload:any)=>{
      operations.push(payload);
      if(payload.cmd==='bubble-fill'&&!fail){assert.equal(payload.excludeRegions.length,0,'Recheck overlapping connected lobes as one group');return runWorkflowPng(payload);}
      return {artifact:payload.cmd==='mask'?white:partial,result:{}};
    };
    const call=(async(purpose:string,_system:string,data:any,images:Buffer[])=>{
      if(purpose==='plan-balloon-fills')return{decisions:data.regions.map((r:any)=>({lineId:r.id,eligible:!['refused','pending'].includes(mode),plainBubble:!['refused','pending'].includes(mode),borderIntact:!['refused','pending'].includes(mode),borderCrossed:mode==='crossed',interiorArtwork:mode==='artwork',reason:mode==='refused'?'Connected neck is mistakenly called an open boundary':'Closed uniform connected bubble'}))};
      if(purpose==='verify-lettering')return {hasLettering:true,reason:'Lettering is visible in the target area.'};
      assert.equal(purpose,'inspect-cleaning');reviews.push(data);
      if(data.scope==='region'){
        assert.equal(images.length,4);assert.equal(data.imageOrder.length,4);
        assert.equal((await sharp(images[3]).metadata()).width,700,'Inspect an enlarged cleaned-only view of the text area');
      }
      return{safe:true,problem:'none',reason:'Visual fixture always says clean'};
    }) as any;
    const ctx:any={run:{id:runId,episode_id:page.episode.id,policy:'{}'},series:page.series,episode:page.episode,user,signal:new AbortController().signal,authorize:async()=>{},imageOperation};
    const execute=()=>withDirector({runId,episodeId:page.episode.id,imageId:page.imageId},()=>cleanDirectorPage(ctx,page.imageId,call,0));
    if(fail)await assert.rejects(execute(),/still needs attention/);else await execute();
    const saved=getDoc<any>(`page:${page.imageId}`,{}).data;
    const check=cleaningResidueInspector(await readAsset(raw),ids.map((id,i)=>({id,box:boxes[i] as [number,number,number,number]})));
    if(fail){
      assert.equal(saved.cleaned,partial);assert.deepEqual(saved.pendingCleanRegions,[ids[1]]);
      assert.equal(saved.directorCleaning.regions[ids[1]],undefined,'A rejected old checkpoint cannot remain trusted');
      assert.equal((await check(await readAsset(saved.cleaned))).length,1);
      if(locked)assert.equal(operations.length,0,'Locked ink cannot trigger an edit through its connected neighbour');
    }else{
      assert.deepEqual(await check(await readAsset(saved.cleaned)),[]);
      assert.equal(saved.pendingCleanRegions,undefined);
      for(const id of ids)assert.equal(saved.directorCleaning.regions[id].method,'bubble-fill');
      assert.equal(operations.filter(p=>p.cmd==='bubble-fill').length,1);
      assert.equal(operations.filter(p=>p.cmd==='clean'&&!p.touchUp).length,0,'Use the safe shared fill before LaMa');
    }
    assert.ok((sqlite.prepare("SELECT detail FROM director_events WHERE run_id=? AND kind='clean:residue'").all(runId) as any[]).some(e=>JSON.parse(e.detail).findings[0].lineId===ids[1]));
    assert.ok(reviews.every(r=>r.method!=='existing'||r.scope!=='whole-page'),'The initial false-positive pass is vetoed by pixels before invoking the visual model');
    sqlite.prepare("UPDATE director_runs SET state='completed' WHERE id=?").run(runId);updateJob(runId,'completed',{});
  });
});

test("a manual clean after Director's last clean is checked before anything is repainted",async()=>{
  const {cleanDirectorPage}=await import('../src/lib/server/directorCleaning');
  const {readAsset}=await import('../src/lib/server/workflowStore');
  const {digest}=await import('../src/lib/server/directorMemory');
  const svg=(content:string)=>Buffer.from(`<svg width="500" height="360"><rect width="500" height="360" fill="#8099aa"/><path d="M220 115 C170 55 60 90 60 170 C60 250 180 285 230 225 C300 285 400 250 400 170 C400 90 290 65 220 115Z" fill="white" stroke="black" stroke-width="4"/>${content}</svg>`);
  const page=await seedChapter('manual-clean-pending',34);
  const box=[.17,.36,.22,.16];
  sqlite.prepare('UPDATE lines SET x=?,y=?,w=?,h=? WHERE id=?').run(...box,page.lineId);
  const region=getDoc<any>(`region:${page.lineId}`,{});
  putDoc(page.episode.id,region.id,{...region.data,detectionKind:'bubble'},region.revision);
  const raw=await storeAsset(await sharp(svg('<text x="90" y="180" font-size="28">HELLO</text>')).png().toBuffer());
  // Director's last pass left the lettering half cleaned and the region pending...
  const directorArtwork=await storeAsset(await sharp(svg('<text x="90" y="180" font-size="28">HE</text>')).png().toBuffer());
  // ...then a person cleaned it by hand.
  const manual=await storeAsset(await sharp(svg('')).png().toBuffer());
  const doc=getDoc<any>(`page:${page.imageId}`,{});
  putDoc(page.episode.id,doc.id,{prepared:raw,preparedAt:1,cleaned:manual,pendingCleanRegions:[page.lineId],
    directorCleaning:{raw,artwork:directorArtwork,regions:{}}},doc.revision);
  const runId=createJob(page.episode.id,'director',{});
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,9,'{}')")
    .run(runId,page.episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([page.imageId]));
  const operations:any[]=[],purposes:string[]=[];
  const imageOperation=async(payload:any)=>{operations.push(payload);return {artifact:manual,result:{pixels:0}};};
  const call=(async(purpose:string)=>{
    purposes.push(purpose);
    if(purpose==='inspect-cleaning')return{safe:true,problem:'none',reason:'Clean'};
    throw new Error(`Unexpected ${purpose}`);
  }) as any;
  const ctx:any={run:{id:runId,episode_id:page.episode.id,policy:'{}'},series:page.series,episode:page.episode,user,signal:new AbortController().signal,authorize:async()=>{},imageOperation};
  await withDirector({runId,episodeId:page.episode.id,imageId:page.imageId},()=>cleanDirectorPage(ctx,page.imageId,call,0));
  assert.ok(!purposes.includes('plan-balloon-fills'),'Clean artwork is never planned for a balloon fill');
  assert.equal(operations.filter(p=>p.cmd==='bubble-fill'||p.cmd==='clean').length,0,'Clean artwork is never repainted');
  const saved=getDoc<any>(`page:${page.imageId}`,{}).data;
  assert.equal(saved.cleaned,manual);
  assert.equal(saved.pendingCleanRegions,undefined,'The disproved pending list is cleared');
  assert.equal(saved.directorCleaning.artwork,manual);
  assert.equal(saved.directorCleaning.regions[page.lineId].method,'existing');
  assert.equal(cleanComplete(page.episode.id,page.imageId),true);
  assert.equal(digest(await readAsset(saved.cleaned)),digest(await readAsset(manual)));
  sqlite.prepare("UPDATE director_runs SET state='completed' WHERE id=?").run(runId);updateJob(runId,'completed',{});
});

test("adopted generated types prevent destructive undo and roll back the whole undo transaction", async () => {
  const page = await seedChapter("adopted-type", 8);
  const result = await runPage(page);
  const id = createDirectorType(
    "s",
    result.runId,
    page.imageId,
    "Electronic display",
    "plain",
    "Visible screen text",
  );
  const other = await seedChapter("other-adopted", 8);
  sqlite
    .prepare("UPDATE lines SET line_type=? WHERE id=?")
    .run(id, other.lineId);
  const before = snapshotPage(page.episode.id, page.imageId);
  assert.throws(
    () => undoDirector({ episodeId: page.episode.id, runId: result.runId }),
    /adopted elsewhere/,
  );
  assert.deepEqual(snapshotPage(page.episode.id, page.imageId), before);
});

test("concurrent starts claim only one chapter run and changing approval alone does not stale checks", async () => {
  const page = await seedChapter("concurrent-start", 8);
  const results = await Promise.allSettled(
    [1, 2].map(() =>
      startDirector({
        ...page,
        user,
        scope: "page",
        imageId: page.imageId,
        model: selected,
      }),
    ),
  );
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );
  const run = (
    results.find(
      (result) => result.status === "fulfilled",
    ) as PromiseFulfilledResult<any>
  ).value;
  await waitRun(run.runId);
  const before = (await directorOverviewAsync(page.episode.id)).pages[0].state;
  assert.equal(before, "passed");
  const doc = getDoc<any>(`page:${page.imageId}`, {});
  putDoc(
    page.episode.id,
    doc.id,
    { ...doc.data, cleanApproved: true, completed: { clean: "human-stamp" } },
    doc.revision,
  );
  assert.equal(
    (await directorOverviewAsync(page.episode.id)).pages[0].state,
    "passed",
  );
});

test("deleting a chapter removes Director evidence without blocking chapter deletion", async () => {
  const page = await seedChapter("delete-director-chapter", 10);
  const { runId } = await runPage(page);
  createDirectorType(
    "s",
    runId,
    page.imageId,
    "Handwritten note",
    "plain",
    "Handwritten letter in a panel",
  );
  const before = sqlite
    .prepare("SELECT * FROM director_created_types WHERE run_id=?")
    .get(runId);
  const { migrateDirectorAutomation } =
    await import("../src/lib/server/directorMigration");
  sqlite.prepare("DELETE FROM schema_versions WHERE version=12").run();
  migrateDirectorAutomation(sqlite);
  migrateDirectorAutomation(sqlite);
  assert.deepEqual(
    sqlite
      .prepare("SELECT * FROM director_created_types WHERE run_id=?")
      .get(runId),
    before,
    "upgrade retains existing evidence and is idempotent",
  );
  assert.doesNotThrow(() =>
    sqlite.prepare("DELETE FROM episodes WHERE id=?").run(page.episode.id),
  );
  assert.equal(
    sqlite.prepare("SELECT 1 FROM director_runs WHERE id=?").get(runId),
    undefined,
  );
  assert.equal(
    sqlite
      .prepare("SELECT 1 FROM director_created_types WHERE run_id=?")
      .get(runId),
    undefined,
  );
  assert.equal(
    sqlite
      .prepare("SELECT 1 FROM director_classifications WHERE run_id=?")
      .get(runId),
    undefined,
  );
});

test("compact description cache upgrades existing Director databases without losing examples", async () => {
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE schema_versions(version INTEGER PRIMARY KEY, applied_at INTEGER);
      INSERT INTO schema_versions VALUES(11,1),(12,1);
      CREATE TABLE series(id TEXT PRIMARY KEY);
      INSERT INTO series VALUES('upgrade-series');
      CREATE TABLE director_examples(id TEXT PRIMARY KEY,data TEXT);
      INSERT INTO director_examples VALUES('saved-example','trusted evidence');`);
    const { migrateDirectorAutomation } =
      await import("../src/lib/server/directorMigration");
    migrateDirectorAutomation(db);
    assert.deepEqual(db.prepare("SELECT * FROM director_examples").all(), [
      { id: "saved-example", data: "trusted evidence" },
    ]);
    db.prepare(
      "INSERT INTO director_type_descriptions VALUES('upgrade-series','plain','fingerprint','{}',1)",
    ).run();
    migrateDirectorAutomation(db);
    assert.equal(
      (
        db
          .prepare("SELECT count(*) AS n FROM director_type_descriptions")
          .get() as any
      ).n,
      1,
    );
    assert.ok(
      db.prepare("SELECT 1 FROM schema_versions WHERE version=13").get(),
    );
    db.exec("DELETE FROM series WHERE id='upgrade-series'");
  } finally {
    db.close();
  }
});

const letteringPatch = (patch: Record<string, unknown>) => ({
  fontId: null,
  size: null,
  leading: null,
  padding: null,
  align: null,
  emphasis: null,
  rotation: null,
  outlineWidth: null,
  fill: null,
  outline: null,
  ...patch,
});

test("lettering QA applies a concrete style repair before requesting a second review", async () => {
  const page = await seedChapter("lettering-style-repair", 6);
  const normal = respond;
  let checks = 0,
    repairs = 0;
  respond = (purpose, data) => {
    if (purpose === "check-page" && ++checks === 1)
      return {
        findings: [
          {
            lineId: page.lineId,
            code: "weak-shout",
            message: "Shout needs larger bold lettering",
            evidence: "Source is a prominent shout",
            repair: "typeset",
          },
        ],
      };
    if (purpose === "repair-lettering") {
      repairs++;
      assert.ok(data.fonts.some((item: any) => item.id === font.id));
      return {
        needsGeometry: false,
        needsClassification: false,
        edits: [
          {
            lineId: page.lineId,
            style: letteringPatch({ size: 20, emphasis: "bold" }),
            reason: "Match the source shout",
          },
        ],
      };
    }
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(
      result.overview.pages[0].state,
      "passed",
      result.overview.pages[0].detail,
    );
    const region = getDoc<any>(`region:${page.lineId}`, {}).data;
    assert.equal(region.style.emphasis, "bold");
    assert.equal(region.layout.size, 20);
    assert.notEqual(region.style.minSize, 20, "Director changed the minimum size");
    assert.equal(checks, 2);
    assert.equal(repairs, 1);
    // The passing check stage records no warnings (warnings never block, so they are kept apart).
    assert.deepEqual(
      JSON.parse(
        (
          sqlite
            .prepare(
              "SELECT detail FROM director_stages WHERE run_id=? AND stage='check'",
            )
            .get(result.runId) as any
        ).detail,
      ).warnings ?? [],
      [],
    );
    undoDirector({ episodeId: page.episode.id, runId: result.runId });
    assert.equal(
      getDoc<any>(`region:${page.lineId}`, {}).data.style,
      undefined,
    );
  } finally {
    respond = normal;
  }
});

test("an unchanged lettering result stays blocked instead of accepting a stochastic second pass", async () => {
  const page = await seedChapter("lettering-no-progress", 6);
  const normal = respond;
  let checks = 0;
  respond = (purpose, data) => {
    if (purpose === "check-page")
      return {
        findings:
          ++checks === 1
            ? [
                {
                  lineId: page.lineId,
                  code: "placement",
                  message: "Lettering is misplaced",
                  evidence: "Text is too close to the edge",
                  repair: "typeset",
                },
              ]
            : [],
      };
    if (purpose === "repair-lettering")
      return {
        needsGeometry: false,
        needsClassification: false,
        edits: [
          {
            lineId: page.lineId,
            style: letteringPatch({ size: 16 }),
            reason: "No actual change",
          },
        ],
      };
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(result.overview.pages[0].state, "unresolved");
    assert.equal(checks, 1);
    assert.ok(
      result.overview.pages[0].findings.some(
        (finding: any) => finding.code === "placement",
      ),
    );
    assert.equal(
      listJobs(page.episode.id).filter((job) => job.kind === "page-proofread" && job.payload.mode === "critique")
        .length,
      1,
    );
    // Simulate a crash after checkpointing the failure but before marking the
    // stage blocked. Recovery must also honor that terminal working checkpoint.
    sqlite
      .prepare(
        "UPDATE director_stages SET state='working' WHERE run_id=? AND stage='check'",
      )
      .run(result.runId);
    sqlite
      .prepare(
        "UPDATE director_runs SET state='interrupted',current_index=0 WHERE id=?",
      )
      .run(result.runId);
    await resumeDirector({ ...page, user, runId: result.runId });
    await waitRun(result.runId);
    assert.equal(checks, 1);
    sqlite
      .prepare(
        "UPDATE director_runs SET state='interrupted',current_index=0 WHERE id=?",
      )
      .run(result.runId);
    await resumeDirector({ ...page, user, runId: result.runId });
    await waitRun(result.runId);
    const resumed = await directorOverviewAsync(page.episode.id, result.runId);
    assert.equal(resumed.pages[0].state, "unresolved");
    assert.ok(
      resumed.pages[0].findings.some(
        (finding: any) => finding.code === "placement",
      ),
    );
    assert.equal(
      checks,
      1,
      "recovery must retain a terminal no-progress finding",
    );
    assert.equal(
      listJobs(page.episode.id).filter((job) => job.kind === "page-proofread" && job.payload.mode === "critique")
        .length,
      1,
    );
  } finally {
    respond = normal;
  }
});

for (const stage of ["translate", "typeset"] as const) {
  test(`failed ${stage} stops before final proofreading without repeating identical work`, async () => {
    const page = await seedChapter(`prerequisite-${stage}`, 6);
    const normal = respond;
    const start = requests.length;
    if (stage === "translate") sqlite.prepare("UPDATE lines SET body='' WHERE id=?").run(page.lineId);
    if (stage === "typeset") {
      const region = getDoc<any>(`region:${page.lineId}`, {});
      putDoc(
        page.episode.id,
        region.id,
        { ...region.data, locked: true, style: { fontId: "missing-font" } },
        region.revision,
      );
    }
    respond = (purpose, data) =>
      purpose === "correct-text" && stage === "translate"
        ? {
            reason: "Unable to verify the source",
            sourceReviewLineIds: [page.lineId],
            textComplete: false,
            edits: [],
          }
        : normal(purpose, data);
    try {
      const result = await runPage(page);
      assert.equal(result.overview.pages[0].state, "unresolved");
      assert.ok(
        result.overview.pages[0].findings.some(
          (finding: any) => finding.stage === stage,
        ),
      );
      assert.equal(
        listJobs(page.episode.id).filter((job) => job.kind === "page-proofread" && job.payload.mode === "critique")
          .length,
        0,
      );
      assert.equal(
        requests
          .slice(start)
          .filter((request) => request.purpose === "check-page").length,
        0,
      );
      const row = sqlite
        .prepare(
          "SELECT attempts FROM director_stages WHERE run_id=? AND stage=?",
        )
        .get(result.runId, stage) as any;
      assert.equal(row.attempts, 1);
    } finally {
      respond = normal;
    }
  });
}

test("Director reuses saved scene context without a separate scene-description request", async () => {
  const page = await seedChapter("saved-scene-context", 6);
  const normal = respond;
  let scene = "";
  respond = (purpose, data) => {
    if (purpose === "correct-text") scene = data.scene;
    assert.notEqual(purpose, "describe-scene");
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(result.overview.pages[0].state, "passed");
    assert.equal(scene, "Two people talk");
    sqlite.prepare("UPDATE images SET caption='' WHERE id=?").run(page.imageId);
    const second = await runPage(page);
    assert.equal(
      second.overview.pages[0].state,
      "passed",
      second.overview.pages[0].detail,
    );
    assert.equal(
      (
        sqlite
          .prepare("SELECT caption FROM images WHERE id=?")
          .get(page.imageId) as any
      ).caption,
      "",
    );
  } finally {
    respond = normal;
  }
});

test("rebuilding learned memory relearns every referenced type on the next run, once", async () => {
  const config = getDoc<any>("series:s", {});
  putDoc(null, config.id, {
    ...config.data,
    regionKinds: [...config.data.regionKinds, { id: "relearn-test", label: "Relearn caption", color: "#cccccc" }],
  }, config.revision);
  const reference = await seedChapter("relearn-reference", 30, "done");
  sqlite.prepare("UPDATE lines SET line_type='relearn-test' WHERE id=?").run(reference.lineId);
  const page = await seedChapter("relearn-target", 31);
  const settings = memorySettings("s");
  saveMemorySettings("s", settings.revision, {}, true);
  const learned = (from: number) =>
    requests.slice(from).filter((request) => request.purpose === "learn-region-example");
  const start = requests.length;
  await runPage(page);
  assert.ok(
    learned(start).some((request) => request.data.type.id === "relearn-test"),
    "a type nobody was unsure about is still learned after a rebuild",
  );
  const { relearnPending } = await import("../src/lib/server/directorMemory");
  assert.equal(relearnPending("s"), false, "the rebuild request is used once");
});

test("uncertain classification learns only relevant conventions and rechecks only uncertain regions", async () => {
  const config = getDoc<any>("series:s", {});
  putDoc(
    null,
    config.id,
    {
      ...config.data,
      regionKinds: [
        ...config.data.regionKinds,
        { id: "lazy-test", label: "Rare caption", color: "#eeeeee" },
        { id: "unused-test", label: "Unrelated type", color: "#dddddd" },
      ],
    },
    config.revision,
  );
  for (const [name, type] of [
    ["lazy-a", "lazy-test"],
    ["lazy-b", "lazy-test"],
    ["unused-a", "unused-test"],
  ]) {
    const reference = await seedChapter(name, 20, "done");
    sqlite
      .prepare("UPDATE lines SET line_type=? WHERE id=?")
      .run(type, reference.lineId);
  }
  const page = await seedChapter("lazy-classification-target", 21);
  sqlite
    .prepare("UPDATE lines SET line_type='lazy-test' WHERE id=?")
    .run(page.lineId);
  sqlite
    .prepare(
      `INSERT INTO lines(id,episode_id,image_id,body,line_type,status,placed,x,y,w,h,sort_order,updated_at,updated_by,source,source_state)
    VALUES(?,?,?,'Hello','plain','none',1,.2,.6,.5,.2,1,1,'u','こんにちは','read')`,
    )
    .run(`${page.lineId}-certain`, page.episode.id, page.imageId);
  const normal = respond;
  const start = requests.length;
  const batches: string[][] = [];
  respond = (purpose, data) => {
    if (purpose === "classify-regions") {
      batches.push(data.regions.map((line: any) => line.id));
      const result = normal(purpose, data);
      return {
        classifications: result.classifications.map((decision: any) =>
          decision.lineId === data.regions.find((r: any) => r.existingType === "lazy-test").id
            ? {
                ...decision,
                typeId: "lazy-test",
                certain: batches.length > 1,
                candidateTypeIds: ["lazy-test"],
                referenceIds: data.typeDescriptions
                  .filter(
                    (description: any) => description.typeId === "lazy-test",
                  )
                  .map((description: any) => description.id),
                reason: "Needs the rare-caption convention",
              }
            : decision,
        ),
      };
    }
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(
      result.overview.pages[0].state,
      "passed",
      result.overview.pages[0].detail,
    );
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[1], ["r1"]);
    const learning = requests
      .slice(start)
      .filter((request) => request.purpose === "learn-region-example");
    assert.equal(learning.length, 2);
    assert.ok(
      learning.every((request) => request.data.type.id === "lazy-test"),
    );
    const count = learning.length;
    await runPage(page);
    assert.equal(
      requests
        .slice(start)
        .filter((request) => request.purpose === "learn-region-example").length,
      count,
    );
  } finally {
    respond = normal;
    const current = getDoc<any>(config.id, {});
    putDoc(null, config.id, config.data, current.revision);
  }
});

test("mixed review findings produce one text pass, classification pass, cleaning pass and refit", async () => {
  const masks = await localMaskFixture({ flatClean: true });
  const page = await seedChapter("mixed-repair-plan", 22);
  proofreaderReply=(mode,{rows})=>mode==='critique'?'Specific source/render discrepancy':rows.map((r:any)=>`Region ${r.id}: Original source: ${r.source||'こんにちは'}; English: ${r.body||'Hello'}`).join('\n');
  const normal = respond;
  let checks = 0,
    scans = 0;
  const afterReview: Record<string, number> = {};
  respond = (purpose, data) => {
    if (checks > 0) afterReview[purpose] = (afterReview[purpose] || 0) + 1;
    if (purpose === "inspect-region-coverage" && ++scans > 1) return { regions: [] };
    if (purpose === "repair-geometry")
      return {
        edits: [
          {
            lineId: page.lineId,
            x: 0.25,
            y: 0.2,
            w: 0.45,
            h: 0.3,
            polygon: [
              { x: 0.25, y: 0.2 },
              { x: 0.7, y: 0.2 },
              { x: 0.7, y: 0.5 },
              { x: 0.25, y: 0.5 },
            ],
            reason: "Tighten the region around lettering",
          },
        ],
      };
    if (purpose === "check-page" && ++checks === 1)
      return {
        textChanges: false,
        findings: ["text", "classify", "geometry", "detect", "typeset"].map(
          (repair) => ({
            lineId: repair === "detect" ? "" : page.lineId,
            code: repair,
            message: `Repair ${repair}`,
            evidence: "Specific source/render discrepancy",
            repair,
          }),
        ),
      };
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(
      result.overview.pages[0].state,
      "passed",
      result.overview.pages[0].detail,
    );
    assert.equal(afterReview["correct-text"], 2, "One planned repair plus direct application of the next frontier critique");
    assert.equal(afterReview["classify-regions"], 1);
    assert.equal(afterReview["repair-geometry"], 1);
    assert.equal(afterReview["inspect-cleaning-mask"], undefined);
    assert.equal(afterReview["inspect-cleaning"], 2, "Verify existing region and final page without recleaning already clear artwork");
    assert.equal(checks, 2);
    assert.equal(
      (
        sqlite
          .prepare(
            "SELECT count(*) n FROM director_events WHERE run_id=? AND kind='typeset:result'",
          )
          .get(result.runId) as any
      ).n,
      2,
    );
  } finally {
    respond = normal;
    proofreaderReply=undefined;
    masks.restore();
  }
});

test("English-only repairs do not reclassify unchanged source regions", async () => {
  const page = await seedChapter("english-only-repair", 23);
  proofreaderReply=(mode,{rows})=>mode==='critique'?'Omitted greeting':rows.map((r:any)=>`Region ${r.id}: Original source: ${r.source||'こんにちは'}; English: ${r.body||'Hello'}`).join('\n');
  const normal = respond;
  let checks = 0,
    classifications = 0;
  respond = (purpose, data) => {
    if (purpose === "classify-regions") classifications++;
    if (purpose === "check-page" && ++checks === 1)
      return {
        findings: [
          {
            lineId: page.lineId,
            code: "english",
            message: "English needs correction",
            evidence: "Omitted greeting",
            repair: "text",
          },
        ],
      };
    if (purpose === "correct-text" && checks > 0)
      return {
        sourceReviewLineIds: [],
        textComplete: true,
        reason: "Corrected greeting",
        edits: [
          {
            lineId: page.lineId,
            source: null,
            english: "Hello there",
            reason: "Complete the English",
          },
        ],
      };
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(
      result.overview.pages[0].state,
      "passed",
      result.overview.pages[0].detail,
    );
    assert.equal(classifications, 1);
    assert.equal(checks, 2);
    assert.equal((await listLines(page.episode.id))[0].body, "Hello there");
  } finally {
    respond = normal;
    proofreaderReply=undefined;
  }
});

test("classification uncertainty without new reference evidence blocks without an identical retry", async () => {
  const config = getDoc<any>("series:s", {});
  putDoc(
    null,
    config.id,
    {
      ...config.data,
      regionKinds: [
        ...config.data.regionKinds,
        {
          id: "empty-memory-test",
          label: "No references yet",
          color: "#eeeeee",
        },
      ],
    },
    config.revision,
  );
  const page = await seedChapter("classification-no-evidence", 24);
  const normal = respond;
  const start = requests.length;
  respond = (purpose, data) => {
    const result = normal(purpose, data);
    if (purpose === "classify-regions")
      return {
        classifications: result.classifications.map((item: any) => ({
          ...item,
          typeId: "empty-memory-test",
          certain: false,
          candidateTypeIds: ["empty-memory-test"],
          reason: "No trusted convention",
        })),
      };
    return result;
  };
  try {
    const result = await runPage(page);
    assert.equal(result.overview.pages[0].state, "unresolved");
    assert.equal(
      requests
        .slice(start)
        .filter((request) => request.purpose === "classify-regions").length,
      1,
    );
    assert.equal(
      requests
        .slice(start)
        .filter((request) => request.purpose === "learn-region-example").length,
      0,
    );
    assert.equal(
      listJobs(page.episode.id).filter((job) => job.kind === "page-proofread" && job.payload.mode === "critique")
        .length,
      0,
    );
  } finally {
    respond = normal;
    const current = getDoc<any>(config.id, {});
    putDoc(null, config.id, config.data, current.revision);
  }
});

test("invalid lettering edits roll back the whole repair and retain the original finding", async () => {
  const page = await seedChapter("lettering-atomic-repair", 25);
  const normal = respond;
  let checks = 0;
  respond = (purpose, data) => {
    if (purpose === "check-page")
      return {
        findings:
          ++checks === 1
            ? [
                {
                  lineId: page.lineId,
                  code: "bold",
                  message: "Shout needs emphasis",
                  evidence: "Bold source lettering",
                  repair: "typeset",
                },
              ]
            : [],
      };
    if (purpose === "repair-lettering")
      return {
        needsGeometry: false,
        needsClassification: false,
        edits: [page.lineId, "another-page-line"].map((lineId) => ({
          lineId,
          style: letteringPatch({ emphasis: "bold" }),
          reason: "Add emphasis",
        })),
      };
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(result.overview.pages[0].state, "unresolved");
    assert.equal(
      getDoc<any>(`region:${page.lineId}`, {}).data.style,
      undefined,
    );
    assert.ok(
      result.overview.pages[0].findings.some(
        (finding: any) => finding.code === "bold",
      ),
    );
    assert.equal(checks, 1);
  } finally {
    respond = normal;
  }
});

test("previous Director passes become stale, while interrupted v2 runs still resume through automation", async () => {
  const page = await seedChapter("previous-director-version", 26);
  const first = await runPage(page);
  sqlite
    .prepare("UPDATE director_pages SET version=2 WHERE episode_id=?")
    .run(page.episode.id);
  assert.equal(
    (await directorOverviewAsync(page.episode.id, first.runId)).pages[0].state,
    "stale",
  );
  sqlite
    .prepare(
      "UPDATE director_runs SET version=2,state='interrupted',current_index=0 WHERE id=?",
    )
    .run(first.runId);
  // Interrupted before its check: the page was still in progress, so the resumed run takes it up.
  sqlite
    .prepare("UPDATE director_pages SET state='working' WHERE episode_id=?")
    .run(page.episode.id);
  sqlite
    .prepare("DELETE FROM director_stages WHERE run_id=? AND stage='check'")
    .run(first.runId);
  await resumeDirector({ ...page, user, runId: first.runId });
  await waitRun(first.runId);
  const result = await directorOverviewAsync(page.episode.id, first.runId);
  assert.equal(result.pages[0].state, "passed", result.pages[0].detail);
  assert.equal(
    getDoc<any>(`page:${page.imageId}`, {}).data.cleanApproved,
    true,
  );
});

test("lettering QA can route a wrongly typed region through one targeted classification repair", async () => {
  const page = await seedChapter("lettering-type-route", 27);
  sqlite
    .prepare("UPDATE lines SET line_type='thought' WHERE id=?")
    .run(page.lineId);
  const normal = respond;
  let checks = 0,
    classifications = 0;
  respond = (purpose, data) => {
    if (purpose === "check-page" && ++checks === 1)
      return {
        findings: [
          {
            lineId: page.lineId,
            code: "wrong-style",
            message: "Spoken dialogue uses a thought style",
            evidence: "A speaker tail is visible",
            repair: "typeset",
          },
        ],
      };
    if (purpose === "repair-lettering")
      return { needsGeometry: false, needsClassification: true, edits: [] };
    if (purpose === "classify-regions") {
      classifications++;
      const result = normal(purpose, data);
      return classifications === 1
        ? {
            classifications: result.classifications.map((item: any) => ({
              ...item,
              typeId: "thought",
              referenceIds: [],
            })),
          }
        : result;
    }
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(
      result.overview.pages[0].state,
      "passed",
      result.overview.pages[0].detail,
    );
    assert.equal((await listLines(page.episode.id))[0].lineType, "plain");
    assert.equal(classifications, 2);
    assert.equal(checks, 2);
  } finally {
    respond = normal;
  }
});

async function addDubiousDetection(
  page: Awaited<ReturnType<typeof seedChapter>>,
  options: { body?: string; separate?: boolean } = {},
) {
  const id = `${page.imageId}-dubious`;
  const x = options.separate ? 0.1 : 0.4,
    y = options.separate ? 0.65 : 0.22;
  const w = 0.4,
    h = 0.28;
  sqlite
    .prepare(
      `INSERT INTO lines(id,episode_id,image_id,body,line_type,status,placed,x,y,w,h,sort_order,updated_at,updated_by,source,source_state)
    VALUES(?,?,?,?,'plain','needs_work',1,?,?,?,?,1,1,'u','','unreadable')`,
    )
    .run(id, page.episode.id, page.imageId, options.body || "", x, y, w, h);
  const region = getDoc<any>(`region:${id}`, {});
  putDoc(
    page.episode.id,
    region.id,
    {
      polygon: [
        { x, y },
        { x: x + w, y },
        { x: x + w, y: y + h },
        { x, y: y + h },
      ],
      styleFromSeries: true,
    },
    region.revision,
  );
  return id;
}

async function savedRawProofread(page:Awaited<ReturnType<typeof seedChapter>>,critique:string,mode:'raw'|'critique'='raw') {
  const {capturePageImages}=await import('../src/lib/server/pageImages');
  const capture=await capturePageImages(page.series,page.episode,page.imageId,false);
  const raw=await storeAsset(capture.raw);
  const id=createJob(page.episode.id,'page-proofread',{imageId:page.imageId,mode,...selected});
  updateJob(id,'completed',{snapshot:{raw,imageId:page.imageId,pageLabel:'Page 1',capturedAt:Date.now()},critique});
  return id;
}

test('saved Proofread Raw resolves unreadable ellipsis without Director OCR or overlapping rediscovery',async()=>{
  const masks=await localMaskFixture({flatClean:true});
  const page=await seedChapter('frontier-cached-ellipsis',40);
  sqlite.prepare("UPDATE lines SET source='',body='',source_state='unreadable' WHERE id=?").run(page.lineId);
  const parent=await savedRawProofread(page,`Region ${page.lineId}: Original source: …; English: ...`);
  const normal=respond,start=requests.length,pstart=proofreaderRequests.length;
  respond=(purpose,data)=>purpose==='inspect-region-coverage'?{regions:[{x:.3,y:.25,w:.2,h:.1}]}:normal(purpose,data);
  try {
    const result=await runPage(page);
    assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
    const lines=await listLines(page.episode.id);
    assert.equal(lines.length,1,'A tighter box inside an existing region must not create a duplicate');
    assert.equal(lines[0].source,'…');assert.equal(lines[0].body,'...');assert.equal(lines[0].sourceState,'read');
    assert.ok(result.overview.events.some(e=>e.kind==='critique:reused'&&e.detail.jobId===parent));
    assert.deepEqual(proofreaderRequests.slice(pstart).map(r=>r.mode),['critique']);
    assert.equal(requests.slice(start).filter(r=>r.purpose==='inspect-unreadable-regions'||r.purpose==='detect-and-read').length,0);
    assert.ok(requests.slice(start).filter(r=>r.purpose==='correct-text').every(r=>r.imageCount===0));
  } finally {respond=normal;masks.restore();}
});

test('a Director cannot classify a frontier-read sound effect as non-text artwork',async()=>{
  const masks=await localMaskFixture({flatClean:true});
  const page=await seedChapter('frontier-sfx-not-artwork',40);
  const id=await addDubiousDetection(page,{separate:true});
  const evidence="The sound effect 스윽 is a stylized onomatopoeia with motion lines.";
  await savedRawProofread(page,`Region ${page.lineId}: Original source: こんにちは; English: Hello\nRegion ${id}: ${evidence} English: Slide...`);
  const normal=respond;let mappings=0;
  proofreaderReply=()=>`Region ${id}: Original source: 스윽; English: Slide...`;
  respond=(purpose,data)=>purpose==='correct-text' && ++mappings===1?{textComplete:true,sourceReviewLineIds:[],reason:'Wrong motion-line interpretation',edits:[],exclusions:[{lineId:id,verdict:'non-text',duplicateOf:'',evidence}]}:normal(purpose,data);
  try {
    const result=await runPage(page);
    assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
    const line=(await listLines(page.episode.id)).find(l=>l.id===id)!;
    assert.equal(line.sourceState,'read');assert.equal(line.source,'스윽');assert.equal(line.body,'Slide...');
    assert.equal(result.overview.events.filter(e=>e.kind==='region:excluded'&&e.detail.lineId===id).length,0);
    assert.ok(result.overview.events.some(e=>e.kind==='proofreader:question'&&e.detail.lineId===id));
  } finally {respond=normal;proofreaderReply=undefined;masks.restore();}
});

test('an English critique cannot replace mandatory raw proofreading even for a populated draft',async()=>{
  const page=await seedChapter('frontier-raw-required',40);
  await savedRawProofread(page,'Old English critique only','critique');
  const pstart=proofreaderRequests.length;
  proofreaderReply=(mode,{rows})=>mode==='critique'?'The translation is accurate.':rows.map((r:any)=>`Region ${r.id}: Original source: 덜컥; English: Clunk!`).join('\n');
  try {
    const result=await runPage(page);
    assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
    assert.deepEqual(proofreaderRequests.slice(pstart).map(r=>r.mode),['raw','critique']);
    const line=(await listLines(page.episode.id))[0];assert.equal(line.source,'덜컥');assert.equal(line.body,'Clunk!');
    const events=result.overview.events;
    assert.ok(events.findIndex(e=>e.kind==='proofreader:images'&&e.detail.mode==='raw')<events.findIndex(e=>e.kind==='automation:request'&&e.detail.purpose==='correct-text'));
  } finally {proofreaderReply=undefined;}
});

test('proofreader context crops preserve balloon context on tall pages and clamp page edges',async()=>{
  const {proofreaderRegionCrop}=await import('../src/lib/server/directorMemory');
  const raw=await sharp({create:{width:400,height:2000,channels:3,background:'white'}}).png().toBuffer();
  const crop=await proofreaderRegionCrop(raw,{x:0.69,y:0.19,w:0.11,h:0.012});
  const meta=await sharp(crop).metadata();
  assert.ok(meta.width!>=140,'A narrow text box needs room for the whole balloon');
  assert.ok(meta.height!>=120,'A punctuation row needs vertical balloon context too');
  assert.ok(meta.height!<200,'Padding must use pixels, not a large fraction of a tall page');
  for(const x of [0,0.99]) {
    const edge=await sharp(await proofreaderRegionCrop(raw,{x,y:0.99,w:0.01,h:0.01})).metadata();
    assert.ok(edge.width!>0 && edge.height!>0,'Context crops must stay within the page');
  }
});

test('an unlabelled page transcript with one labelled follow-up does not trigger crop questions for other regions',async()=>{
  const page=await seedChapter('frontier-mixed-transcript',40);
  const id=await addDubiousDetection(page,{separate:true});
  sqlite.prepare("UPDATE lines SET source='스윽',body='Swish.',source_state='read' WHERE id=?").run(id);
  const parent=await savedRawProofread(page,'Top bubble: こんにちは → Hello\nLower sound effect: 스윽 → Swish.');
  const follow=createJob(page.episode.id,'page-proofread',{imageId:page.imageId,followUpOf:parent,prompt:`Confirm region ${page.lineId}`,...selected});
  updateJob(follow,'completed',{critique:`Region ${page.lineId}: Original source: こんにちは; English: Hello`});
  const normal=respond,pstart=proofreaderRequests.length;
  try {
    const result=await runPage(page);
    assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
    assert.deepEqual(proofreaderRequests.slice(pstart).map(r=>r.mode),['critique']);
    assert.equal(result.overview.events.filter(e=>e.kind==='proofreader:question').length,0);
    assert.equal((await listLines(page.episode.id)).find(line=>line.id===id)!.source,'스윽');
  } finally {respond=normal;}
});

test('normal region transcription supplies competing readings for page-transcript correlation before any crop follow-up',async()=>{
  const {localOcrFixture}=await import('./local-ocr-fixture');
  const restoreOcr=await localOcrFixture();
  const masks=await localMaskFixture({flatClean:true});
  const page=await seedChapter('frontier-ocr-correlation',40);
  sqlite.prepare("UPDATE lines SET source='',body='',source_state='unreadable' WHERE id=?").run(page.lineId);
  const doc=getDoc<any>(`series:${page.series.id}`,{});
  putDoc(null,doc.id,{...doc.data,regionAi:{...doc.data.regionAi,
    transcriptionModels:['hayai-ocr-v2','paddleocr-vl-1.6'],transcriptionDecider:null,translate:selected}},doc.revision);
  await fixturePasses(model.id,['translate']);
  await savedRawProofread(page,'Top panel sound effect: Korean 스윽. Suggested English: SWOOSH or SLIDE.');
  const normal=respond,fetchBefore=globalThis.fetch,pstart=proofreaderRequests.length;
  const reads:string[]=[];
  let mappings=0;
  globalThis.fetch=async(url,init)=>{
    if(String(url).startsWith('http://ocr.fixture/')) {
      const paddle=String(url).includes('paddleocr');
      reads.push(paddle?'paddle':'hayai');
      return Response.json(paddle?{choices:[{message:{content:'스윽!'}}]}:{source:'스윽'});
    }
    const payload=JSON.parse(String(init?.body||'{}'));
    if(payload.response_format?.json_schema?.name==='ocr_translate')
      return Response.json({choices:[{message:{content:JSON.stringify({translation:'Swish.'})}}]});
    return fetchBefore(url,init);
  };
  respond=(purpose,data)=>{
    if(purpose!=='correct-text') return normal(purpose,data);
    mappings++;
    if(data.phase==='critique') return {textComplete:true,sourceReviewLineIds:[],reason:'No text defects',edits:[]};
    assert.deepEqual(reads.slice().sort(),['hayai','paddle'],'Both normal recognizers run before transcript mapping');
    const region=data.regions.find((r:any)=>r.id===page.lineId);
    assert.deepEqual(region.transcriptionCandidates.map((c:any)=>c.source).sort(),['스윽','스윽!']);
    assert.match(data.priorProofread,/스윽/);
    if(mappings===1) return {textComplete:false,sourceReviewLineIds:[page.lineId],reason:'Need to correlate the unlabelled sound effect',edits:[]};
    assert.match(data.critique,/ENTIRE saved page transcript/);
    return {textComplete:true,sourceReviewLineIds:[],reason:'OCR locates the reading in the saved transcript',edits:[
      {lineId:page.lineId,source:'스윽',english:'SLIDE',reason:'Select the proofreader reading and suggested English'}]};
  };
  try {
    const result=await runPage(page);
    assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail+' '+JSON.stringify(result.overview.events.filter(e=>e.kind==='transcription:fallback'))+' '+JSON.stringify(listJobs(page.episode.id).filter(j=>j.kind==='region-ocr')));
    const job=listJobs(page.episode.id).find(j=>j.kind==='region-ocr');
    assert.equal(job?.state,'completed',job?.error||JSON.stringify(job?.progress));
    assert.deepEqual(proofreaderRequests.slice(pstart).map(r=>r.mode),['critique']);
    assert.equal(result.overview.events.filter(e=>e.kind==='text:correlate').length,1);
    assert.equal(result.overview.events.filter(e=>e.kind==='proofreader:question').length,0);
    const line=(await listLines(page.episode.id))[0];
    assert.equal(line.source,'스윽');assert.equal(line.body,'SLIDE');assert.equal(line.sourceState,'read');
  } finally {
    respond=normal;globalThis.fetch=fetchBefore;masks.restore();restoreOcr();
    putDoc(null,doc.id,doc.data,getDoc(doc.id,{}).revision);
  }
});

test('a missing raw reading is queried as a region follow-up, then frontier translation critique is applied and refitted',async()=>{
  const masks=await localMaskFixture({flatClean:true});
  const page=await seedChapter('frontier-region-question',40);
  const id=await addDubiousDetection(page,{separate:true});
  const parent=await savedRawProofread(page,`Region ${page.lineId}: Original source: こんにちは; English: Hello`);
  const normal=respond,pstart=proofreaderRequests.length;
  let checks=0,critiques=0;
  proofreaderReply=(mode)=>mode==='follow-up'?`Region ${id}: Original source: 스윽; English: Swish.`:
    mode==='critique'?(++critiques===1?`In region ${id}, replace Swish. with Slide...`:'The adjusted translation is accurate.'):'unexpected raw request';
  respond=(purpose,data)=>{
    if(purpose==='correct-text' && data.critique.includes('replace Swish.')) return {textComplete:true,sourceReviewLineIds:[],reason:'Apply frontier critique',edits:[{lineId:id,source:null,english:'Slide...',reason:'The proofreader requested this localization'}]};
    if(purpose==='check-page') {checks++;if(data.critique.includes('replace Swish.')) return {findings:[],textChanges:true};assert.equal(data.regions.find((r:any)=>r.id===id).english,'Slide...','Apply the frontier correction before the final visual QA');return {findings:[],textChanges:false};}
    return normal(purpose,data);
  };
  try {
    const result=await runPage(page);
    assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
    const line=(await listLines(page.episode.id)).find(l=>l.id===id)!;
    assert.equal(line.source,'스윽');assert.equal(line.body,'Slide...');
    const follow=listJobs(page.episode.id).find(j=>j.payload.followUpOf===parent)!;
    assert.ok(follow);assert.match(String(follow.payload.prompt),/source and your recommended English translation/);
    assert.match(String(follow.payload.prompt),new RegExp(id));
    // Neutral: the question must not assume the detected region holds text.
    assert.match(String(follow.payload.prompt),/Is there lettering inside that target area, or is it artwork/);
    assert.doesNotMatch(String(follow.payload.prompt),/Clarification needed|unreadable|empty|normalized|Current proofreader guidance/);
    const sent=proofreaderRequests.slice(pstart);
    // The applied critique is reused for the re-check; the proofreader is not asked again.
    assert.deepEqual(sent.map(r=>r.mode),['follow-up','critique']);
    assert.equal(sent[0].imageCount,2,'Follow-up API gets the whole raw page and the region crop');
    assert.match(sent[0].prompt,/Previous critique/);
    assert.ok(result.overview.events.some(e=>e.kind==='proofreader:question'&&e.detail.lineId===id&&e.detail.parentJobId===parent&&e.detail.crop));
    assert.equal(result.overview.events.filter(e=>e.kind==='typeset:result').length,2);
    assert.equal(checks,2,'The first critique is applied directly; the visual QA only says it asks for a text change');
    assert.equal((await listLines(page.episode.id)).length,2);
    const again=await runPage(page);
    assert.equal(again.overview.pages[0].state,'passed',again.overview.pages[0].detail);
    assert.equal((await listLines(page.episode.id)).find(l=>l.id===id)!.body,'Slide...',
      'A later run must retain the proofreader-approved revision instead of reverting to the first raw translation');
  } finally {respond=normal;proofreaderReply=undefined;masks.restore();}
});

test('a genuinely unreadable frontier answer stops after one question without Director OCR or rendered critique',async()=>{
  const page=await seedChapter('frontier-cannot-read',40);
  const id=await addDubiousDetection(page,{separate:true});
  await savedRawProofread(page,`Region ${page.lineId}: Original source: こんにちは; English: Hello\nRegion ${id}: I cannot read the source.`);
  const normal=respond,pstart=proofreaderRequests.length,start=requests.length;
  proofreaderReply=()=>`Region ${id}: I cannot read this source reliably. Do not guess.`;
  respond=(purpose,data)=>purpose==='correct-text'?{textComplete:false,sourceReviewLineIds:[id],reason:'The frontier proofreader cannot read this source',edits:[]}:normal(purpose,data);
  try {
    const result=await runPage(page);
    assert.equal(result.overview.pages[0].state,'unresolved');
    assert.ok(result.overview.pages[0].findings.some((f:any)=>f.stage==='translate'));
    assert.deepEqual(proofreaderRequests.slice(pstart).map(r=>r.mode),['follow-up']);
    assert.equal((await listLines(page.episode.id)).find(l=>l.id===id)!.source,'');
    assert.equal(requests.slice(start).filter(r=>r.purpose==='inspect-unreadable-regions').length,0);
    assert.equal(requests.slice(start).filter(r=>r.purpose==='check-page').length,0);
  } finally {respond=normal;proofreaderReply=undefined;}
});

test('a Director-generated source not quoted by the proofreader is corrected by local correlation before a crop question',async()=>{
  const page=await seedChapter('frontier-no-invented-source',40);
  await savedRawProofread(page,`Region ${page.lineId}: Original source: 덜컥; English: Clunk!`);
  const normal=respond;let mappings=0;
  proofreaderReply=()=>`Region ${page.lineId}: Original source: 덜컥; English: Clunk!`;
  respond=(purpose,data)=>purpose==='correct-text'?{textComplete:true,sourceReviewLineIds:[],reason:'Map the original',edits:[{lineId:page.lineId,source:++mappings===1?'없는글':'덜컥',english:'Clunk!',reason:'Source mapping'}]}:normal(purpose,data);
  try {
    const result=await runPage(page);
    assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
    assert.equal(mappings,3, "Initial mapping, local correlation, and direct critique application");
    assert.equal((await listLines(page.episode.id))[0].source,'덜컥');
    assert.ok(result.overview.events.some(e=>e.kind==='text:correlate'));
    assert.equal(result.overview.events.filter(e=>e.kind==='proofreader:question').length,0);
    assert.equal(result.overview.events.filter(e=>e.kind==='edit'&&e.detail.after?.source==='없는글').length,0);
  } finally {respond=normal;proofreaderReply=undefined;}
});

for(const verdict of ['non-text','duplicate'] as const) {
  test(`only explicit frontier evidence can exclude an empty ${verdict} detection`,async()=>{
    const page=await seedChapter(`frontier-exclude-${verdict}`,40);
    const id=await addDubiousDetection(page);
    const evidence=verdict==='non-text'?'This region is non-text artwork.':`This region is a duplicate of ${page.lineId}.`;
    await savedRawProofread(page,`Region ${page.lineId}: Original source: こんにちは; English: Hello\nRegion ${id}: ${evidence}`);
    const normal=respond;
    respond=(purpose,data)=>purpose==='correct-text'?{textComplete:true,sourceReviewLineIds:[],reason:'Apply proofreader classification',edits:[],exclusions:[{lineId:id,verdict,duplicateOf:verdict==='duplicate'?page.lineId:'',evidence}]}:normal(purpose,data);
    try {
      const result=await runPage(page);
      assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
      const line=(await listLines(page.episode.id)).find(l=>l.id===id);
      if(verdict==='non-text') {
        assert.equal(line,undefined,'artwork the proofreader names is removed');
        assert.equal((await listLines(page.episode.id)).length,1);
      } else {
        assert.equal(line!.sourceState,'ignored');assert.match(line!.ignoreReason||'',/Proofreader/);
        assert.equal((await listLines(page.episode.id)).length,2);
      }
      assert.equal(getDoc<any>(`page:${page.imageId}`,{}).data.pendingCleanRegions,undefined);
      undoDirector({episodeId:page.episode.id,runId:result.runId});
      assert.equal((await listLines(page.episode.id)).find(l=>l.id===id)!.sourceState,'unreadable');
    } finally {respond=normal;}
  });
}


test('a machine-excluded mark the mapping model confirms as artwork is removed and does not block the page',async()=>{
  const page=await seedChapter('machine-excluded-mark',40);
  const id=await addDubiousDetection(page,{separate:true,body:'Tsk.'});
  const machine='read: A hand-drawn sparkle, not a character of any script.';
  sqlite.prepare("UPDATE lines SET source='쯧',source_state='ignored',ignore_reason=?,revision=revision+1 WHERE id=?").run(`Director non-text: ${machine}`,id);
  const revision=(sqlite.prepare("SELECT revision FROM lines WHERE id=?").get(id) as any).revision;
  const doc=getDoc<any>(`region:${id}`,{});
  putDoc(page.episode.id,doc.id,{...doc.data,directorDetectionReview:{runId:'earlier',lineRevision:revision,verdict:'non-text',duplicateOf:'',evidence:machine}},doc.revision);
  await savedRawProofread(page,`Region ${page.lineId}: Original source: こんにちは; English: Hello`);
  const normal=respond;
  // The mapping model reconfirms the exclusion with the machine's evidence, not the proofreader's.
  respond=(purpose,data)=>purpose==='correct-text'?{textComplete:true,sourceReviewLineIds:[],reason:'The ignored region is a confirmed non-text mark',edits:[],
    exclusions:[{lineId:id,verdict:'non-text',duplicateOf:'',evidence:machine}]}:normal(purpose,data);
  try {
    const result=await runPage(page);
    assert.notEqual(result.overview.pages[0].state,'unresolved',result.overview.pages[0].detail);
    assert.equal((await listLines(page.episode.id)).find(l=>l.id===id),undefined);
    assert.equal(getDoc<any>(`page:${page.imageId}`,{}).data.directorRemovedArtwork?.length,1);
    assert.equal(result.overview.events.filter(e=>e.kind==='proofreader:question').length,0);
  } finally {respond=normal;}
});

test("invalid classification IDs are rejected by the request schema and corrected before applying decisions", async () => {
  const page = await seedChapter("classification-bound-ids", 29);
  const normal = respond;
  const start = requests.length;
  let calls = 0;
  respond = (purpose, data) => {
    const result = normal(purpose, data);
    return purpose === "classify-regions" && ++calls === 1
      ? {
          classifications: result.classifications.map((decision: any) => ({
            ...decision,
            lineId: "}, {",
          })),
        }
      : result;
  };
  try {
    const result = await runPage(page);
    assert.equal(
      result.overview.pages[0].state,
      "passed",
      result.overview.pages[0].detail,
    );
    assert.equal(calls, 2);
    const request = requests
      .slice(start)
      .find((request) => request.purpose === "classify-regions")!;
    assert.deepEqual(
      request.schema.properties.classifications.items.properties.lineId.enum,
      ["r1"],
    );
    assert.equal(request.schema.properties.classifications.minItems, 1);
  } finally {
    respond = normal;
  }
});

test('an empty Dialogue type ID gets a targeted correction before it can roll back other classifications',async()=>{
  const page=await seedChapter('empty-dialogue-id',30);
  const other=await addDubiousDetection(page);
  sqlite.prepare("UPDATE lines SET source='はい',body='Yes',source_state='read' WHERE id=?").run(other);
  sqlite.prepare("UPDATE lines SET line_type='thought' WHERE id=?").run(page.lineId);
  const config=getDoc<any>('series:s',{}),original=config.data;
  putDoc('s',config.id,{...original,regionKinds:[...original.regionKinds,{id:'\"\"',label:'Bubble dialogue'}]},config.revision);
  const normal=respond,start=requests.length;
  let calls=0;
  respond=(purpose,data)=>{
    const result=normal(purpose,data);
    if(purpose!=='classify-regions')return result;
    calls++;
    if(calls===2)assert.match(data.responseCorrection,/empty typeId is only valid.*two literal quote/);
    return {classifications:result.classifications.map((decision:any)=>({...decision,
      typeId:decision.lineId===data.regions.find((r:any)=>r.english==='Yes').id?(calls===1?'':'\"\"'):'plain',referenceIds:[]}))};
  };
  try {
    const result=await runPage(page);
    assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
    assert.equal(calls,2);
    const lines=await listLines(page.episode.id);
    assert.equal(lines.find(l=>l.id===page.lineId)!.lineType,'plain','Keep the valid decision from the same batch');
    assert.equal(lines.find(l=>l.id===other)!.lineType,'\"\"');
    const contract=requests.slice(start).find(r=>r.purpose==='classify-regions')!.schema;
    assert.ok(contract.properties.classifications.items.properties.typeId.enum.includes('\"\"'));
  } finally {
    respond=normal;
    const current=getDoc<any>('series:s',{});putDoc('s',current.id,original,current.revision);
  }
});

test('Director schema diagnostics identify the exact nested field and repair the response once',async()=>{
  const {validateTaskOutput}=await import('../src/lib/modelTasks');
  const {contractViolation,matchesContract}=await import('../src/lib/jsonContract');
  const {directorModel,objectSchema}=await import('../src/lib/server/directorModel');
  const {directorPolicy,currentDirectorPresentation}=await import('../src/lib/director');
  const coordinates=objectSchema({decisions:{type:'array',minItems:1,items:objectSchema({px:{type:'number',minimum:0,maximum:1}})}});
  const pixels={decisions:[{px:300}]};
  assert.equal(contractViolation(pixels,coordinates),'$.decisions[0].px must be <= 1; received 300');
  assert.equal(matchesContract(pixels,coordinates),false);
  assert.throws(()=>validateTaskOutput('director',pixels,coordinates),/\$\.decisions\[0\]\.px.*<= 1.*300/);
  assert.match(contractViolation({decisions:[{}]},coordinates)!,/\$\.decisions\[0\]\.px is required/);
  assert.match(contractViolation({decisions:[{px:.3,py:.4}]},coordinates)!,/\$\.decisions\[0\]\.py is not allowed/);
  assert.doesNotThrow(()=>validateTaskOutput('director',{decisions:[{px:.3}]},coordinates));
  const normal=respond,start=requests.length;
  let calls=0;
  respond=(purpose,data)=>purpose==='fill-contract-regression'?{decisions:[{px:++calls===1?300:.3}]}:normal(purpose,data);
  try {
    const call=directorModel(selected,directorPolicy(),new AbortController().signal);
    assert.deepEqual(await call('fill-contract-regression','Test',{},[],coordinates),{decisions:[{px:.3}]});
    const correction=requests.slice(start).find(r=>r.correction)!;
    assert.match(correction.correction!,/\$\.decisions\[0\]\.px.*<= 1.*300/);
    assert.equal(calls,2);
  } finally {respond=normal;}
  const page=await seedChapter('presentation-validity',30);
  const line=(await listLines(page.episode.id))[0];
  const evidence:any={raw:page.artwork,box:JSON.stringify([line.x,line.y,line.w,line.h]),source:line.source,enclosure:'none',handwritten:true,role:'speech',reason:'Outside lettering'};
  assert.equal(currentDirectorPresentation({...line,source:'Corrected OCR'}, {directorPresentation:evidence},page.artwork),evidence,'OCR corrections do not change the physical enclosure');
  assert.equal(currentDirectorPresentation({...line,x:line.x!+.1},{directorPresentation:evidence},page.artwork),undefined,'Moving a region invalidates its observation');
  assert.equal(currentDirectorPresentation(line,{directorPresentation:evidence},'other-raw'),undefined);
});

test("duplicate classification IDs receive one explicit correction, never positional reassignment", async () => {
  const page = await seedChapter("classification-duplicate-ids", 29);
  const id = await addDubiousDetection(page);
  sqlite
    .prepare(
      "UPDATE lines SET source='はい',body='Yes',source_state='read' WHERE id=?",
    )
    .run(id);
  const normal = respond;
  let calls = 0;
  respond = (purpose, data) => {
    const result = normal(purpose, data);
    if (purpose === "classify-regions") {
      calls++;
      if (calls === 1)
        return {
          classifications: result.classifications.map((decision: any) => ({
            ...decision,
            lineId: data.regions[0].id,
          })),
        };
      assert.match(data.responseCorrection, /without duplicates/);
    }
    return result;
  };
  try {
    const result = await runPage(page);
    assert.equal(
      result.overview.pages[0].state,
      "passed",
      result.overview.pages[0].detail,
    );
    assert.equal(calls, 2);
    assert.equal(
      (await listLines(page.episode.id)).find((line) => line.id === id)!.source,
      "はい",
    );
  } finally {
    respond = normal;
  }
});

test("empty text edits are corrected by the schema instead of raising a misleading erasure error", async () => {
  const page = await seedChapter("text-nonempty-contract", 29);
  const normal = respond;
  const start = requests.length;
  let calls = 0;
  respond = (purpose, data) =>
    purpose === "correct-text" && ++calls === 1
      ? {
          sourceReviewLineIds: [],
          textComplete: true,
          reason: "Blank edit",
          edits: [
            {
              lineId: page.lineId,
              source: "",
              english: "",
              reason: "No change",
            },
          ],
        }
      : normal(purpose, data);
  try {
    const result = await runPage(page);
    assert.equal(
      result.overview.pages[0].state,
      "passed",
      result.overview.pages[0].detail,
    );
    assert.equal(calls, 3, "The final frontier critique also receives a text-only mapping pass");
    assert.equal((await listLines(page.episode.id))[0].source, "こんにちは");
    const request = requests
      .slice(start)
      .find((request) => request.purpose === "correct-text")!;
    assert.equal(
      request.schema.properties.edits.items.properties.source.minLength,
      1,
    );
    assert.deepEqual(
      request.schema.properties.edits.items.properties.lineId.enum,
      [page.lineId],
    );
  } finally {
    respond = normal;
  }
});

test("false textComplete claims get a correction and leave genuine missing translations blocked", async () => {
  const page = await seedChapter("text-false-completion", 29);
  sqlite.prepare("UPDATE lines SET body='' WHERE id=?").run(page.lineId);
  const normal = respond;
  let calls = 0;
  respond = (purpose, data) => {
    if (purpose === "correct-text") {
      if (++calls === 2)
        assert.match(data.responseCorrection, /textComplete=true contradicts/);
      return {
        sourceReviewLineIds: [],
        textComplete: calls === 1,
        reason: "Cannot verify English",
        edits: [],
      };
    }
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(result.overview.pages[0].state, "unresolved");
    assert.equal(calls, 4, "One schema correction, local correlation, and mapping of the frontier follow-up");
    assert.equal((await listLines(page.episode.id))[0].body, "");
    assert.equal(
      listJobs(page.episode.id).filter((job) => job.kind === "page-proofread" && job.payload.mode === "critique")
        .length,
      0,
    );
  } finally {
    respond = normal;
  }
});

test('a provisional machine exclusion is restored from the raw proofreader before cleaning',async()=>{
  const masks=await localMaskFixture({flatClean:true});
  const page=await seedChapter('frontier-restore-machine',40);
  sqlite.prepare("UPDATE lines SET source='',body='',source_state='ignored',ignore_reason='Old machine mistake' WHERE id=?").run(page.lineId);
  const row=(await listLines(page.episode.id))[0];
  const doc=getDoc<any>(`region:${page.lineId}`,{});
  putDoc(page.episode.id,doc.id,{...doc.data,directorDetectionReview:{runId:'old',lineRevision:row.revision,verdict:'non-text',duplicateOf:'',evidence:'Old machine mistake'}},doc.revision);
  await savedRawProofread(page,`Region ${page.lineId}: Original source: 스윽; English: Slide...`);
  const normal=respond;
  respond=(purpose,data)=>purpose==='inspect-cleaning' && data.method==='existing' && data.scope==='region'
    ? {safe:false,problem:'remaining-text',reason:'Restored source lettering requires cleaning'}
    : normal(purpose,data);
  try {
    const result=await runPage(page);
    assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
    const restored=(await listLines(page.episode.id))[0];
    assert.equal(restored.id,page.lineId);assert.equal(restored.sourceState,'read');assert.equal(restored.source,'스윽');assert.equal(restored.body,'Slide...');
    assert.equal(getDoc<any>(`region:${page.lineId}`,{}).data.directorDetectionReview,undefined);
    assert.equal((await listLines(page.episode.id)).length,1);
    assert.equal((await masks.calls()).filter(p=>p.detect).length,1);
  } finally {respond=normal;masks.restore();}
});

test('a human exclusion remains protected when the proofreader reports text there',async()=>{
  const page=await seedChapter('frontier-human-exclusion',40);
  const id=await addDubiousDetection(page,{separate:true});
  sqlite.prepare("UPDATE lines SET source_state='ignored',ignore_reason='Human decision',revision=revision+1 WHERE id=?").run(id);
  await savedRawProofread(page,`Region ${page.lineId}: Original source: こんにちは; English: Hello\nRegion ${id}: Original source: 스윽; English: Slide...`);
  const normal=respond;let checks=0;
  respond=(purpose,data)=>purpose==='check-page' && ++checks===1?{findings:[{lineId:id,code:'source',repair:'detect',message:'Frontier sees lettering',evidence:'Visible lettering in this region'}]}:normal(purpose,data);
  try {
    const result=await runPage(page);
    assert.equal(result.overview.pages[0].state,'unresolved');
    assert.equal((await listLines(page.episode.id)).find(l=>l.id===id)!.sourceState,'ignored');
    assert.match(result.overview.pages[0].detail,/human-ignored/);
  } finally {respond=normal;}
});

test('granular saved-text tasks apply source and English without OCR, cleaning or proofreading',async()=>{
  const page=await seedChapter('saved-only-typeset',40);
  sqlite.prepare("UPDATE lines SET source='',body='',source_state='unreadable' WHERE id=?").run(page.lineId);
  const parent=await savedRawProofread(page,`Region ${page.lineId}: Original source: こんにちは; English: Hello`);
  const before=getDoc<any>(`page:${page.imageId}`,{}).data;
  const start=proofreaderRequests.length;
  const result=await runPage(page,{tasks:['prepare','regions','classify','proofread-raw','typeset']});
  assert.equal(result.overview.pages[0].state,'partial',result.overview.pages[0].detail);
  const line=(await listLines(page.episode.id)).find(l=>l.id===page.lineId)!;
  assert.equal(line.source,'こんにちは');
  assert.equal(line.body,'Hello');
  assert.equal(line.sourceState,'read');
  assert.ok(getDoc<any>(`region:${line.id}`,{}).data.layout);
  assert.equal(getDoc<any>(`page:${page.imageId}`,{}).data.cleanBase,before.cleanBase);
  assert.equal(proofreaderRequests.length,start);
  assert.ok(result.overview.events.some(e=>e.kind==='critique:reused'&&e.detail.jobId===parent));
  assert.equal(result.overview.events.some(e=>['clean:request','transcription:attempt','proofreader:question'].includes(e.kind)),false);
  assert.equal(listJobs(page.episode.id).filter(j=>['page-proofread','region-ocr','clean'].includes(j.kind)).length,1);
});

test('request-raw task reuses identical pixels encoded differently and does not apply text',async()=>{
  const page=await seedChapter('raw-task-reencoded',40);
  const parent=await savedRawProofread(page,'Original source: こんにちは; English: Hello');
  const {capturePageImages}=await import('../src/lib/server/pageImages');
  const capture=await capturePageImages(page.series,page.episode,page.imageId,false);
  const encoded=await storeAsset(await sharp(capture.raw).png({compressionLevel:0}).toBuffer());
  assert.notEqual(encoded,await storeAsset(capture.raw));
  const job=listJobs(page.episode.id).find(j=>j.id===parent)!;
  updateJob(parent,'completed',{...job.progress,snapshot:{...(job.progress.snapshot as any),raw:encoded}});
  sqlite.prepare("UPDATE lines SET source='',body='',source_state='unreadable' WHERE id=?").run(page.lineId);
  const start=proofreaderRequests.length;
  for(let i=0;i<2;i++) {
    const result=await runPage(page,{tasks:['request-raw']});
    assert.equal(result.overview.pages[0].state,'partial',result.overview.pages[0].detail);
  }
  assert.equal(proofreaderRequests.length,start);
  assert.equal((await listLines(page.episode.id)).find(l=>l.id===page.lineId)!.body,'');
});

test('request-raw task buys a missing reading once and reuses it on subsequent runs',async()=>{
  const page=await seedChapter('raw-task-once',40);
  const start=proofreaderRequests.length;
  for(let i=0;i<2;i++) {
    const result=await runPage(page,{tasks:['request-raw']});
    assert.equal(result.overview.pages[0].state,'partial',result.overview.pages[0].detail);
  }
  assert.deepEqual(proofreaderRequests.slice(start).map(r=>r.mode),['raw']);
});

test('applying raw text without the paid task never commissions a missing reading',async()=>{
  const page=await seedChapter('apply-only-no-raw',40);
  const start=proofreaderRequests.length;
  const result=await runPage(page,{tasks:['proofread-raw']});
  assert.equal(result.overview.pages[0].state,'unresolved');
  assert.match(result.overview.pages[0].detail,/Select Request missing raw proofreads/);
  assert.equal(proofreaderRequests.length,start);
});

test('preparation, geometry, classification and typesetting alone never request a raw proofread',async()=>{
  const start=proofreaderRequests.length;
  for(const task of ['prepare','regions','classify','typeset'] as const) {
    const page=await seedChapter(`independent-${task}`,40);
    const result=await runPage(page,{tasks:[task]});
    assert.equal(result.overview.pages[0].state,'partial',result.overview.pages[0].detail);
  }
  assert.equal(proofreaderRequests.length,start);
});

test('resliced pages retain stale raw readings and cannot trigger duplicate paid raw requests',async()=>{
  const page=await seedChapter('resliced-stale-proofread',40);
  const parent=await savedRawProofread(page,'Original source: こんにちは; English: Hello');
  const image=(await listImages(page.episode.id)).find(i=>i.id===page.imageId)!;
  sqlite.prepare(`INSERT INTO images(id,episode_id,filename,original_name,sort_order,width,height,created_at,updated_at,page_number) VALUES(?,?,?,'neighbor.png',1,?,?,1,1,2)`)
    .run(`${page.imageId}-neighbor`,page.episode.id,image.filename,image.width,image.height);
  const doc=getDoc<any>(`page:${page.imageId}`,{});
  putDoc(page.episode.id,`page:${page.imageId}-neighbor`,doc.data,0);
  const {previewBoundary,moveBoundary}=await import('../src/lib/server/pageBoundary');
  const preview=await previewBoundary({...page,user},page.imageId,400);
  await moveBoundary({...page,user},page.imageId,400,preview.revisionToken);
  assert.equal((listJobs(page.episode.id).find(j=>j.id===parent)!.progress.pageGeometry as any).stale,true);
  const start=proofreaderRequests.length;
  const result=await runPage(page,{tasks:['request-raw']});
  assert.equal(result.overview.pages[0].state,'unresolved');
  assert.match(result.overview.pages[0].detail,/no duplicate raw proofread was requested/);
  assert.equal(proofreaderRequests.length,start);
});

test('saved-only Director reports a missing raw reading without requesting one',async()=>{
  const page=await seedChapter('saved-only-missing',40);
  const start=proofreaderRequests.length;
  const result=await runPage(page,{savedProofreadsOnly:true,tasks:['proofread-raw','typeset']});
  assert.equal(result.overview.pages[0].state,'unresolved');
  assert.match(result.overview.pages[0].detail,/no completed saved raw proofread matches/);
  assert.equal(proofreaderRequests.length,start);
});

test('saved-only Director leaves ambiguous mapping for manual review without a follow-up',async()=>{
  const page=await seedChapter('saved-only-ambiguous',40);
  await savedRawProofread(page,`Region ${page.lineId}: Original source: こんにちは; English: Hello`);
  const normal=respond,start=proofreaderRequests.length;
  respond=(purpose,data)=>purpose==='correct-text'
    ? {textComplete:false,sourceReviewLineIds:[page.lineId],reason:'Ambiguous mapping',edits:[]}
    : normal(purpose,data);
  try {
    const result=await runPage(page,{savedProofreadsOnly:true,tasks:['proofread-raw','typeset']});
    assert.equal(result.overview.pages[0].state,'unresolved');
    assert.match(result.overview.pages[0].detail,/manual review; no proofreader follow-up was requested/);
    assert.equal(proofreaderRequests.length,start);
    // The region carries a note so the studio can badge it for manual entry.
    const note=getDoc<any>(`region:${page.lineId}`,{}).data.directorUnresolved;
    assert.equal(note?.runId,result.runId);
    assert.match(note?.message,/saved proofreads only/);
  } finally {respond=normal;}
});

test('saved-only Director refuses a saved reading for different source pixels without requesting another',async()=>{
  const page=await seedChapter('saved-only-stale',40);
  await savedRawProofread(page,'A reading of the old raw');
  const changed=await storeAsset(await sharp({create:{width:400,height:500,channels:3,background:'#fafafa'}}).png().toBuffer());
  const doc=getDoc<any>(`page:${page.imageId}`,{});
  putDoc(page.episode.id,doc.id,{...doc.data,prepared:changed,cleanBase:changed},doc.revision);
  const start=proofreaderRequests.length;
  const result=await runPage(page,{savedProofreadsOnly:true,tasks:['proofread-raw']});
  assert.equal(result.overview.pages[0].state,'unresolved');
  assert.match(result.overview.pages[0].detail,/saved raw proofread exists/);
  assert.equal(proofreaderRequests.length,start);
});

test('an old raw response for different source pixels blocks a duplicate paid raw request',async()=>{
  const page=await seedChapter('frontier-stale-raw',40);
  await savedRawProofread(page,'Old raw page reading');
  const changed=await storeAsset(await sharp({create:{width:400,height:500,channels:3,background:'#fafafa'}}).png().toBuffer());
  const doc=getDoc<any>(`page:${page.imageId}`,{});
  putDoc(page.episode.id,doc.id,{...doc.data,prepared:changed,cleanBase:changed},doc.revision);
  const start=proofreaderRequests.length;
  const result=await runPage(page);
  assert.equal(result.overview.pages[0].state,'unresolved');
  assert.match(result.overview.pages[0].detail,/no duplicate raw proofread was requested/);
  assert.equal(proofreaderRequests.length,start);
});

test('a page without regions is transcribed first, and a textless one needs no raw proofreading',async()=>{
  const page=await seedChapter('frontier-blank-page',40);
  sqlite.prepare('DELETE FROM lines WHERE episode_id=?').run(page.episode.id);
  const start=proofreaderRequests.length;
  const result=await runPage(page);
  assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
  assert.equal(proofreaderRequests.slice(start).length,0);
  assert.ok(result.overview.events.some(e=>e.kind==='page:empty'));
  // As Transcribe chapter would, before any coverage check. This fixture has no reader installed.
  const transcribed=result.overview.events.filter(e=>e.kind==='read:fallback');
  assert.equal(transcribed.length,1);
  assert.match(JSON.stringify(transcribed[0].detail),/Transcription models are not available/);
});

test('a page whose regions were only guessed is detected, and the guesses are replaced',async()=>{
  const {runAutomationPage}=await import('../src/lib/server/directorAutomation');
  const {directorPolicy}=await import('../src/lib/director');
  const page=await seedChapter('guessed-regions',40);
  const guessed=page.lineId;
  const runId=createJob(page.episode.id,'director',{});
  const policy=directorPolicy({tasks:['regions']});
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,18,?)")
    .run(runId,page.episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([page.imageId]),JSON.stringify(policy));
  // An earlier run guessed this region from the whole page: detection never ran here.
  sqlite.prepare("INSERT INTO director_events(run_id,episode_id,image_id,kind,detail,created_at) VALUES(?,?,?,'region:created',?,1)")
    .run(runId,page.episode.id,page.imageId,JSON.stringify({lineId:guessed,box:[.1,.1,.2,.2],source:''}));
  let detectedId='';
  const ctx:any={run:{id:runId,episode_id:page.episode.id,user_id:user.id,model:JSON.stringify(selected),proofreader:JSON.stringify(selected),policy:JSON.stringify(policy)},
    series:page.series,episode:page.episode,user,signal:new AbortController().signal,authorize:async()=>{},
    transcribe:async()=>{
      // As Transcribe would: new regions, and the page's detection record.
      detectedId=`${page.imageId}-detected`;
      sqlite.prepare(`INSERT INTO lines(id,episode_id,image_id,body,line_type,status,placed,x,y,w,h,sort_order,updated_at,updated_by,source,source_state)
        VALUES(?,?,?,'Hello','plain','needs_work',1,.2,.2,.2,.1,5,1,'u','こんにちは','read')`).run(detectedId,page.episode.id,page.imageId);
      sqlite.prepare("INSERT INTO detection_runs(id,series_id,episode_id,image_id,setup,conf,width,height,outputs,prior_lines,fusion,created_at) VALUES(?,?,?,?,'{}',0.5,400,300,'[]',1,'{}',1)")
        .run(`det-${page.imageId}`,page.series.id,page.episode.id,page.imageId);
    }};
  await withDirector({runId,episodeId:page.episode.id,imageId:page.imageId},()=>runAutomationPage(ctx,page.imageId,{stages:['read']}));
  const ids=(await listLines(page.episode.id)).filter(l=>l.imageId===page.imageId).map(l=>l.id);
  assert.ok(ids.includes(detectedId),'detected regions are kept');
  assert.ok(!ids.includes(guessed),'the guessed region is replaced');
  assert.ok(sqlite.prepare("SELECT 1 FROM director_events WHERE run_id=? AND kind='read:redetected'").get(runId));
});

test('a tall page is checked for coverage strip by strip, and a strip proposal lands where it was drawn',async()=>{
  const {runAutomationPage}=await import('../src/lib/server/directorAutomation');
  const {directorPolicy}=await import('../src/lib/director');
  const page=await seedChapter('coverage-strips',41);
  // 400 × 2400 with three panels between white gutters.
  const tall=await sharp({create:{width:400,height:2400,channels:3,background:'white'}})
    .composite([[50,750],[850,1550],[1650,2350]].map(([top,bottom])=>({input:{create:{width:360,height:bottom-top,channels:3 as const,background:'#999'}},left:20,top})))
    .png().toBuffer();
  const asset=await storeAsset(tall);
  sqlite.prepare('UPDATE images SET width=400,height=2400 WHERE id=?').run(page.imageId);
  const doc=getDoc<any>(`page:${page.imageId}`,{});
  putDoc(page.episode.id,doc.id,{...doc.data,prepared:asset,cleanBase:asset},doc.revision);
  // The existing region sits in the first panel.
  sqlite.prepare('UPDATE lines SET x=.2,y=.05,w=.5,h=.1 WHERE id=?').run(page.lineId);
  const region=getDoc<any>(`region:${page.lineId}`,{});
  putDoc(page.episode.id,region.id,{...region.data,polygon:[{x:.2,y:.05},{x:.7,y:.05},{x:.7,y:.15},{x:.2,y:.15}]},region.revision);
  const runId=createJob(page.episode.id,'director',{});
  const policy=directorPolicy({tasks:['regions']});
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,18,?)")
    .run(runId,page.episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([page.imageId]),JSON.stringify(policy));
  const seen:any[]=[];
  const normal=respond;
  respond=(purpose,data)=>{
    if(purpose!=='inspect-region-coverage') return normal(purpose,data);
    seen.push(data);
    // Lettering missed in the last strip, drawn in that strip's own fractions.
    return seen.length===3 ? {regions:[{x:.25,y:.25,w:.5,h:.1}],edits:[]} : {regions:[],edits:[]};
  };
  const ctx:any={run:{id:runId,episode_id:page.episode.id,user_id:user.id,model:JSON.stringify(selected),proofreader:JSON.stringify(selected),policy:JSON.stringify(policy)},
    series:page.series,episode:page.episode,user,signal:new AbortController().signal,authorize:async()=>{},transcribe:async()=>{}};
  try {
    await withDirector({runId,episodeId:page.episode.id,imageId:page.imageId},()=>runAutomationPage(ctx,page.imageId,{stages:['read']}));
  } finally {respond=normal;}
  assert.equal(seen.length,3,'one request a strip');
  // The strip is kept in the log, not sent: a model given its fractions put them in its answer.
  assert.ok(seen.every(d=>d.tile===undefined),'the strip position is not sent to the model');
  const requests=sqlite.prepare("SELECT detail FROM director_events WHERE run_id=? AND kind='automation:request' AND detail LIKE '%inspect-region-coverage%' ORDER BY id").all(runId).map((r:any)=>JSON.parse(r.detail));
  assert.ok(requests.every(r=>r.tile&&r.tile.height<.5));
  assert.deepEqual(seen.map(d=>d.existing.map((e:any)=>e.id)),[[page.lineId],[],[]],'each region goes to its own strip');
  assert.deepEqual(requests.map(r=>r.lineIds),[[page.lineId],[],[]]);
  // The existing region is drawn on its strip as a blue box (not just listed), and the others carry none.
  const {readAsset}=await import('../src/lib/server/workflowStore');
  const blue=async(r:any)=>{const {data,info}=await sharp(await readAsset(r.input.images[0].imageAsset)).removeAlpha().raw().toBuffer({resolveWithObject:true});let n=0;for(let i=0;i<data.length;i+=3)if(data[i]<30&&data[i+1]>80&&data[i+1]<125&&data[i+2]>220)n++;return n;};
  assert.ok(await blue(requests[0])>100,'the region is drawn on the strip it is in');
  assert.equal(await blue(requests[1]),0);
  const last=requests[2].tile;
  const created=(await listLines(page.episode.id)).find(l=>l.imageId===page.imageId&&l.id!==page.lineId);
  assert.ok(created,'the proposal is kept without a text detector check');
  assert.ok(Math.abs(created!.y!-(last.top+.25*last.height))<1e-6,'placed in page fractions');
  assert.ok(Math.abs(created!.h!-.1*last.height)<1e-6);
});

for (const outcome of ['refit','same box','oversized','unconfirmed'] as const)
test(`Director overlay checks a clipped region: ${outcome}`,async()=>{
  const {checkRegionOverlay}=await import('../src/lib/server/directorAutomation');
  const {directorPolicy}=await import('../src/lib/director');
  const page=await seedChapter(`overlay-refit-${outcome.replace(' ','-')}`,42);
  // The region boxes only the right half of its lettering.
  sqlite.prepare('UPDATE lines SET x=.5,y=.4,w=.2,h=.1 WHERE id=?').run(page.lineId);
  const runId=createJob(page.episode.id,'director',{});
  const policy=directorPolicy({tasks:['regions']});
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,18,?)")
    .run(runId,page.episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([page.imageId]),JSON.stringify(policy));
  const ctx:any={run:{id:runId,episode_id:page.episode.id,user_id:user.id,model:JSON.stringify(selected),proofreader:JSON.stringify(selected),policy:JSON.stringify(policy)},
    series:page.series,episode:page.episode,user,signal:new AbortController().signal,authorize:async()=>{}};
  const asked:string[]=[];
  const call=(async(purpose:string,system:string,data:any,images:Buffer[],schema:any,log:any)=>{
    asked.push(purpose);
    if(purpose==='verify-region-overlay')
      // Cut at first; once redrawn the box is complete.
      return {regions:[outcome==='unconfirmed'||asked.filter(p=>p===purpose).length===1?{number:1,verdict:'cuts-lettering',reason:'The first two words lie past the left edge'}:{number:1,verdict:'complete',reason:'All the lettering is inside'}]};
    assert.equal(purpose,'refit-region-box');
    assert.match(system,/first two words lie past the left edge/);
    assert.equal(images.length,1);
    // The box is only drawn on the close-up, never sent as numbers for the model to copy back.
    assert.deepEqual(data,{});
    // The close-up reaches log.reach times the box's width (at least .1) and 1.5 times that of its height (at least .04) past it.
    const padX=Math.max(.2*log.reach,.1),padY=Math.max(.1*log.reach*1.5,.04);
    const closeLeft=Math.max(0,.5-padX),closeW=Math.min(1,.7+padX)-closeLeft,closeTop=Math.max(0,.4-padY),closeH=Math.min(1,.5+padY)-closeTop;
    const [cx,cy,cw,ch]=[(.5-closeLeft)/closeW,(.4-closeTop)/closeH,.2/closeW,.1/closeH];
    // A tight line crosses the left edge but occupies only 18% of the old box.
    if (outcome==='oversized'||outcome==='unconfirmed')
      return {x:(.46-closeLeft)/closeW,y:cy,w:.16/closeW,h:.03/closeH};
    // The whole line is x .4-.7 of the page.
    return outcome==='refit'?{x:(.4-closeLeft)/closeW,y:cy,w:.3/closeW,h:ch}:{x:cx,y:cy,w:cw,h:ch};
  })as any;
  const run=()=>withDirector({runId,episodeId:page.episode.id,imageId:page.imageId},()=>checkRegionOverlay(ctx,page.imageId,call));
  if(outcome==='same box'||outcome==='unconfirmed') {
    await assert.rejects(run(),/could not be refit/);
    assert.equal((sqlite.prepare("SELECT count(*) n FROM director_events WHERE run_id=? AND kind='region:fit-rejected'").get(runId) as any).n,2,'asked again with a wider close-up before giving up');
    return;
  }
  await run();
  const line=(await listLines(page.episode.id)).find(l=>l.id===page.lineId)!;
  if (outcome==='oversized') {
    assert.ok(Math.abs(line.x!-.46)<.01 && line.h!<.04);
    assert.equal(asked.filter(p=>p==='verify-region-overlay').length,3,'preview before saving, then check saved geometry');
    return;
  }
  assert.ok(line.x!<.41&&line.x!+line.w!>.69,`refit to the whole line, got ${line.x}-${line.x!+line.w!}`);
  assert.equal(asked.filter(p=>p==='verify-region-overlay').length,2,'the redrawn box is judged again');
  const {fittedToLettering}=await import('../src/lib/server/directorAutomation');
  const data=getDoc<any>(`region:${page.lineId}`,{}).data;
  assert.ok(fittedToLettering(data,{x:line.x!,y:line.y!,w:line.w!,h:line.h!}),'marked as the Director\'s own box');
});

test('a box the Director drew on the lettering is not moved by the text detector',async()=>{
  const {relocateEmptyRegions}=await import('../src/lib/server/directorAutomation');
  const {directorPolicy}=await import('../src/lib/director');
  const page=await seedChapter('director-drawn-box',43);
  const line=(await listLines(page.episode.id))[0];
  const runId=createJob(page.episode.id,'director',{});
  const policy=directorPolicy({tasks:['regions']});
  let asked=0;
  const ctx:any={run:{id:runId,episode_id:page.episode.id,user_id:user.id,policy:JSON.stringify(policy)},series:page.series,episode:page.episode,user,
    signal:new AbortController().signal,authorize:async()=>{},imageOperation:async()=>{asked++;throw new Error('the detector was asked');}};
  const region=getDoc<any>(`region:${line.id}`,{});
  putDoc(page.episode.id,region.id,{...region.data,directorFittedBox:[line.x,line.y,line.w,line.h]},region.revision);
  assert.deepEqual(await relocateEmptyRegions(ctx,page.imageId,[line]),[]);
  assert.equal(asked,0,'a detector that finds no lettering in the Director\'s box is not asked');
  // Moved by hand since, it is the detector's to check again.
  const moved={...line,x:line.x!+.05};
  await relocateEmptyRegions(ctx,page.imageId,[moved]).catch(()=>{});
  assert.ok(asked>0);
});

test('initial visual coverage can repair region geometry without reading or translating text',async()=>{
  const page=await seedChapter('frontier-initial-geometry',40);
  const normal=respond;
  respond=(purpose,data)=>purpose==='inspect-region-coverage'?{regions:[],edits:[{lineId:page.lineId,x:.25,y:.22,w:.4,h:.2,
    polygon:[{x:.25,y:.22},{x:.65,y:.22},{x:.65,y:.42},{x:.25,y:.42}],reason:'Exclude a decorative face while enclosing the lettering'}]}:normal(purpose,data);
  try {
    const result=await runPage(page);
    assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
    const line=(await listLines(page.episode.id))[0];
    assert.equal(line.x,.25);assert.equal(line.w,.4);assert.equal(line.source,'こんにちは');
    assert.ok(result.overview.changes.some((c:any)=>c.label==='Repair region geometry'));
  } finally {respond=normal;}
});


for (const fontId of ["", "missing-font"]) {
  test(`Director repairs ${fontId ? "unavailable" : "empty"} font choices and can undo them`, async () => {
    const page = await seedChapter(`repair-font-${fontId || "empty"}`, 32);
    const region = getDoc<any>(`region:${page.lineId}`, {});
    const style = { fontId, size: 14, minSize: 8, fill: "#123456" };
    putDoc(
      page.episode.id,
      region.id,
      { ...region.data, style, styleFromSeries: undefined },
      region.revision,
    );
    const result = await runPage(page);
    assert.equal(
      result.overview.pages[0].state,
      "passed",
      result.overview.pages[0].detail,
    );
    const repaired = getDoc<any>(region.id, {}).data;
    assert.equal(repaired.style.fontId, font.id);
    assert.equal(repaired.style.size, 14);
    assert.equal(repaired.style.fill, "#123456");
    assert.ok(
      result.overview.events.some((e) => e.kind === "lettering:changed"),
    );
    undoDirector({ episodeId: page.episode.id, runId: result.runId });
    // Undo restores every original value; the repair may leave the style's defaults spelled out.
    const restored = getDoc<any>(region.id, {}).data.style;
    for (const [key, value] of Object.entries(style)) assert.equal(restored[key], value, key);
  });
}

test("unsupported ellipsis uses equivalent dots in the selected font and is undoable", async () => {
  const punctuationFont = (
    await uploadFont(
      "s",
      "Symbols.otf",
      await readFile("/usr/share/fonts/urw-base35/StandardSymbolsPS.otf"),
    )
  ).font;
  const page = await seedChapter("repair-punctuation", 32);
  sqlite.prepare("UPDATE lines SET body='Hello…' WHERE id=?").run(page.lineId);
  const region = getDoc<any>(`region:${page.lineId}`, {});
  putDoc(
    page.episode.id,
    region.id,
    {
      ...region.data,
      style: { fontId: punctuationFont.id },
      styleFromSeries: undefined,
    },
    region.revision,
  );
  const result = await runPage(page);
  assert.equal(
    result.overview.pages[0].state,
    "passed",
    result.overview.pages[0].detail,
  );
  assert.equal((await listLines(page.episode.id))[0].body, "Hello...");
  assert.equal(
    getDoc<any>(region.id, {}).data.style.fontId,
    punctuationFont.id,
  );
  undoDirector({ episodeId: page.episode.id, runId: result.runId });
  assert.equal((await listLines(page.episode.id))[0].body, "Hello…");
});

for (const persistent of [false, true]) {
  test(`invalid QA IDs are ${persistent ? "bounded and blocked" : "corrected without another proofreader call"}`, async () => {
    const page = await seedChapter(`qa-invalid-${persistent}`, 32);
    const normal = respond,
      start = requests.length;
    let checks = 0;
    respond = (purpose, data) =>
      purpose === "check-page" && (++checks === 1 || persistent)
        ? {
            findings: [
              {
                lineId: "not-a-page-region",
                code: "translation",
                message: "Needs correction",
                evidence: "Wrong wording",
                repair: "text",
              },
            ],
          }
        : normal(purpose, data);
    try {
      const result = await runPage(page);
      assert.equal(
        result.overview.pages[0].state,
        persistent ? "unresolved" : "passed",
      );
      assert.equal(checks, persistent ? 3 : 2);
      assert.equal(
        listJobs(page.episode.id).filter((job) => job.kind === "page-proofread" && job.payload.mode === "critique")
          .length,
        1,
      );
      const calls = requests
        .slice(start)
        .filter((request) => request.purpose === "check-page");
      assert.ok(calls[1].correction || calls[1].data.responseCorrection);
      assert.ok(
        calls[0].schema.properties.findings.items.properties.lineId.enum.includes(
          page.lineId,
        ),
      );
      assert.equal(calls[0].schema.properties.findings.maxItems, 200);
    } finally {
      respond = normal;
    }
  });
}

test("partial cleaning verifies aligned crops of pending regions before committing pixels", async () => {
  const masks = await localMaskFixture({ flatClean: true });
  const page = await seedChapter("partial-mask-scope", 33);
  const id = await addDubiousDetection(page);
  const freeDoc=getDoc<any>(`region:${id}`,{});
  putDoc(page.episode.id,freeDoc.id,{...freeDoc.data,detectionKind:'free'},freeDoc.revision);
  const normal = respond, start=requests.length;
  let inspections=0;
  respond=(purpose,data)=>{
    if(purpose==='inspect-cleaning' && data.method==='existing' && data.scope==='region' && data.regions.some((r:any)=>r.id===id))
      return {safe:false,problem:'remaining-text',reason:'The newly found region contains lettering'};
    if(purpose==='inspect-cleaning' && data.mode==='candidate') {
      inspections++;
      assert.deepEqual(data.regions.map((r:any)=>r.id),[id]);
      assert.equal(data.regions[0].source,'こんにちは');
      assert.equal(data.scope,'region');
      assert.deepEqual(data.imageOrder,['raw source','last verified working artwork','candidate cleaned artwork','enlarged candidate text area — must contain no lettering fragments']);
    }
    return normal(purpose,data);
  };
  try {
    const result=await runPage(page);
    assert.equal(result.overview.pages[0].state,'passed',result.overview.pages[0].detail);
    // The batch candidate and the pixels to commit are checked; identical pixels are one check, reused.
    assert.ok(inspections>=1&&inspections<=2,`inspections ${inspections}`);
    assert.ok(requests.slice(start).filter(r=>r.purpose==='inspect-cleaning' && r.data.mode==='candidate').every(r=>r.imageCount===4));
    assert.equal((await masks.calls()).filter(p=>p.detect).length,1);
  } finally {respond=normal;masks.restore();}
});

test("an empty font and unsupported punctuation can be repaired together", async () => {
  const punctuationFont = (
    await uploadFont(
      "s",
      "Symbols.otf",
      await readFile("/usr/share/fonts/urw-base35/StandardSymbolsPS.otf"),
    )
  ).font;
  const page = await seedChapter("repair-combined-font", 34);
  sqlite.prepare("UPDATE lines SET body='Hello…' WHERE id=?").run(page.lineId);
  const region = getDoc<any>(`region:${page.lineId}`, {});
  putDoc(
    page.episode.id,
    region.id,
    { ...region.data, style: { fontId: "" }, styleFromSeries: undefined },
    region.revision,
  );
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO series(id,slug,title,created_at,updated_at) VALUES('font-other','font-other','Other',1,1)",
    )
    .run();
  sqlite
    .prepare("UPDATE font_assets SET series_id='font-other' WHERE id=?")
    .run(font.id);
  try {
    const result = await runPage(page);
    assert.equal(
      result.overview.pages[0].state,
      "passed",
      result.overview.pages[0].detail,
    );
    assert.equal((await listLines(page.episode.id))[0].body, "Hello...");
    assert.equal(
      getDoc<any>(region.id, {}).data.style.fontId,
      punctuationFont.id,
    );
  } finally {
    sqlite
      .prepare("UPDATE font_assets SET series_id='s' WHERE id=?")
      .run(font.id);
  }
});

test("explicit translation-only uncertainty does not trigger source rereading", async () => {
  const page = await seedChapter("translation-only-uncertain", 34);
  const normal = respond;
  let readings = 0,
    translations = 0;
  respond = (purpose, data) => {
    if (purpose === "correct-text") {
      translations++;
      return {
        reason: "Source is verified; English remains ambiguous",
        sourceReviewLineIds: [],
        textComplete: false,
        edits: [],
      };
    }
    if (purpose === "inspect-unreadable-regions") readings++;
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(result.overview.pages[0].state, "passed", result.overview.pages[0].detail);
    assert.equal(readings, 0);
    assert.equal(translations, 2);
    assert.equal(
      listJobs(page.episode.id).filter((job) => job.kind === "page-proofread" && job.payload.mode === "critique")
        .length,
      1,
    );
  } finally {
    respond = normal;
  }
});

async function populatedRenderingDuplicate(
  page: Awaited<ReturnType<typeof seedChapter>>,
) {
  const id = await addDubiousDetection(page);
  sqlite
    .prepare(
      "UPDATE lines SET source='こんにちは',body='Hello',source_state='read',x=.3,y=.25,w=.2,h=.1 WHERE id=?",
    )
    .run(id);
  const doc = getDoc<any>(`region:${id}`, {});
  putDoc(
    page.episode.id,
    doc.id,
    {
      ...doc.data,
      polygon: [
        { x: 0.3, y: 0.25 },
        { x: 0.5, y: 0.25 },
        { x: 0.5, y: 0.35 },
        { x: 0.3, y: 0.35 },
      ],
    },
    doc.revision,
  );
  return id;
}

test("Director turns duplicate rendering off, retains text/layout and supports undo", async () => {
  const page = await seedChapter("duplicate-rendering", 40);
  const id = await populatedRenderingDuplicate(page);
  const normal = respond,
    start = requests.length;
  let checks = 0;
  respond = (purpose, data) => {
    if (purpose === "check-page" && ++checks === 1)
      return {
        findings: [
          {
            lineId: id,
            code: "duplicate-region",
            message: "Duplicate English appears twice",
            evidence: "The source contains this utterance once",
            repair: "text",
          },
        ],
      };
    if (purpose === "check-page") {
      assert.equal(
        data.regions.find((r: any) => r.id === id).renderEnabled,
        false,
      );
      return { findings: [] };
    }
    if (purpose === "review-region-rendering")
      return {
        decisions: [
          {
            lineId: id,
            certain: true,
            duplicateOf: page.lineId,
            evidence:
              "Both boxes cover the same single utterance; keeper is complete",
          },
        ],
      };
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(
      result.overview.pages[0].state,
      "passed",
      result.overview.pages[0].detail,
    );
    assert.equal(checks, 2);
    const line = (await listLines(page.episode.id)).find(
      (line) => line.id === id,
    )!;
    assert.equal(line.source, "こんにちは");
    assert.equal(line.body, "Hello");
    assert.equal(line.sourceState, "read");
    const doc = getDoc<any>(`region:${id}`, {});
    assert.equal(doc.data.renderEnabled, false);
    assert.ok(
      doc.data.layout?.svg,
      "Keep the original layout for review/restoration",
    );
    assert.equal(doc.data.directorRenderingReview.duplicateOf, page.lineId);
    assert.equal(doc.data.directorRenderingReview.reviewed, false);
    const { capturePageImages } = await import("../src/lib/server/pageImages");
    const { renderPage, finishedPsd } =
      await import("../src/lib/server/finishedExport");
    const { readPsd } = await import("ag-psd");
    const capture = await capturePageImages(
      page.series,
      page.episode,
      page.imageId,
    );
    assert.equal(capture.page.regions.length, 2);
    const rendered = await renderPage(capture.page);
    assert.equal(
      rendered.layouts.length,
      1,
      "PNG, previews and PSD must all omit hidden lettering",
    );
    const psd = readPsd(
      await finishedPsd(
        {
          ...capture.page,
          source: {
            ...capture.page.source,
            original: capture.page.source.prepared,
          },
        },
        rendered,
      ),
      {
        skipLayerImageData: true,
        skipCompositeImageData: true,
        skipThumbnail: true,
      },
    );
    assert.equal(psd.children!.filter((layer) => layer.text && !layer.name?.startsWith("Komatose export data")).length, 1);
    const { readiness } = await import("../src/lib/server/workflowService");
    const issues = readiness(
      page.series,
      page.episode,
      await listImages(page.episode.id),
      await listLines(page.episode.id),
    );
    assert.ok(
      issues.some(
        (issue) => issue.lineId === id && issue.code === "render-review",
      ),
    );
    assert.ok(
      !issues.some(
        (issue) =>
          issue.lineId === id &&
          ["layout", "font", "glyphs", "overflow"].includes(issue.code),
      ),
    );
    assert.equal(
      requests.slice(start).filter((r) => r.purpose === "correct-text" && r.data.phase !== "critique").length,
      1,
      "Duplicate rendering must not trigger an extra translation repair",
    );
    undoDirector({ episodeId: page.episode.id, runId: result.runId });
    assert.notEqual(getDoc<any>(`region:${id}`, {}).data.renderEnabled, false);
    assert.equal(
      (await listLines(page.episode.id)).find((line) => line.id === id)!.body,
      "Hello",
    );
  } finally {
    respond = normal;
  }
});

for (const protection of [
  "locked",
  "human-reviewed",
  "different-source",
  "separate-utterance",
  "uncertain",
  "self-keeper",
] as const) {
  test(`duplicate rendering protects ${protection} regions`, async () => {
    const page = await seedChapter(`duplicate-protected-${protection}`, 40);
    const id = await populatedRenderingDuplicate(page);
    const doc = getDoc<any>(`region:${id}`, {});
    if (protection === "locked") {
      const { fitRegion } = await import("../src/lib/server/workflowService");
      await fitRegion(page.series, page.episode, id, doc.revision);
      const fitted = getDoc<any>(doc.id, {});
      putDoc(
        page.episode.id,
        doc.id,
        { ...fitted.data, locked: true },
        fitted.revision,
      );
    }
    if (protection === "human-reviewed")
      putDoc(
        page.episode.id,
        doc.id,
        {
          ...doc.data,
          renderEnabled: true,
          directorRenderingReview: {
            runId: "old",
            duplicateOf: page.lineId,
            evidence: "Earlier review",
            reviewed: true,
          },
        },
        doc.revision,
      );
    if (protection === "different-source")
      sqlite.prepare("UPDATE lines SET source='別の文' WHERE id=?").run(id);
    if (protection === "separate-utterance")
      sqlite.prepare("UPDATE lines SET x=.75,y=.75 WHERE id=?").run(id);
    const normal = respond;
    respond = (purpose, data) => {
      if (purpose === "check-page")
        return {
          findings: [
            {
              lineId: id,
              code: "duplicate-region",
              message: "Suspected duplicate",
              evidence: "Needs verification",
              repair: "render",
            },
          ],
        };
      if (purpose === "review-region-rendering")
        return {
          decisions: [
            {
              lineId: id,
              certain: protection !== "uncertain",
              duplicateOf:
                protection === "uncertain"
                  ? ""
                  : protection === "self-keeper"
                    ? id
                    : page.lineId,
              evidence: "Review result",
            },
          ],
        };
      return normal(purpose, data);
    };
    try {
      const result = await runPage(page);
      assert.equal(result.overview.pages[0].state, "unresolved");
      assert.notEqual(
        getDoc<any>(`region:${id}`, {}).data.renderEnabled,
        false,
      );
      assert.equal((await listLines(page.episode.id)).length, 2);
      assert.equal(
        (await listLines(page.episode.id)).find((line) => line.id === id)!.body,
        "Hello",
      );
    } finally {
      respond = normal;
    }
  });
}


for (const previouslyHidden of [false, true]) {
  test(`duplicate review can keep the smaller correct region (previously hidden: ${previouslyHidden})`, async () => {
    const page = await seedChapter(`duplicate-better-keeper-${previouslyHidden}`, 40);
    const smaller = await populatedRenderingDuplicate(page);
    if (previouslyHidden) {
      const doc = getDoc<any>(`region:${smaller}`, {});
      putDoc(page.episode.id, doc.id, {...doc.data, renderEnabled: false,
        directorRenderingReview: {runId: "old", duplicateOf: page.lineId,
          evidence: "Wrong previous choice", reviewed: false}}, doc.revision);
    }
    const normal = respond;
    let checks = 0;
    respond = (purpose, data) => {
      if (purpose === "check-page") {
        if (++checks === 1) return {findings: [{lineId: previouslyHidden ? page.lineId : smaller,
          code: previouslyHidden ? "placement" : "duplicate-region", repair: "render", message: "Wrong member cited",
          evidence: "Large box includes a chibi face; smaller box covers lettering"}]};
        return {findings: []};
      }
      if (purpose === "review-region-rendering") {
        assert.equal(data.candidates.length, 2);
        assert.ok(data.candidates.every((r: any) => r.box && r.polygon));
        return {decisions: [{lineId: page.lineId, duplicateOf: smaller,
          certain: true, evidence: "Keep tight lettering region; hide large decorated region"}]};
      }
      return normal(purpose, data);
    };
    try {
      const result = await runPage(page);
      assert.equal(result.overview.pages[0].state, "passed", result.overview.pages[0].detail);
      assert.equal(getDoc<any>(`region:${page.lineId}`, {}).data.renderEnabled, false);
      assert.notEqual(getDoc<any>(`region:${smaller}`, {}).data.renderEnabled, false);
      assert.equal((await listLines(page.episode.id)).length, 2);
      assert.equal((await listLines(page.episode.id)).find(l => l.id === smaller)!.body, "Hello");
    } finally { respond = normal; }
  });
}

for (const mode of ["raw", "critique"] as const) {
  test(`translation uses matching saved ${mode} proofreading and defers readable uncertainty`, async () => {
    const page = await seedChapter(`translation-guidance-${mode}`, 40);
    const { capturePageImages } = await import("../src/lib/server/pageImages");
    const capture = await capturePageImages(page.series, page.episode, page.imageId, false);
    const {storeAsset} = await import("../src/lib/server/workflowStore");
    const raw = await storeAsset(capture.raw);
    const job = createJob(page.episode.id, "page-proofread", {imageId: page.imageId, mode, ...selected});
    updateJob(job, "completed", {snapshot: {raw}, critique: "The top sound effect TAP is acceptable. Preserve it."});
    const normal = respond;
    let translations = 0, sourceReviews = 0;
    respond = (purpose, data) => {
      if (purpose === "correct-text") {
        translations++;
        if(mode==="raw") assert.match(data.priorProofread, /TAP is acceptable/);
        else assert.match(data.priorProofread, /こんにちは/);
        return {textComplete: false, sourceReviewLineIds: translations===1?[page.lineId]:[],
          reason: "Could be Tap or Tap tap; wording needs proofreading", edits: []};
      }
      if (purpose === "inspect-unreadable-regions") sourceReviews++;
      if (purpose === "check-page") assert.match(data.translationReview.reason, /Tap tap/);
      return normal(purpose, data);
    };
    try {
      const result = await runPage(page);
      assert.equal(result.overview.pages[0].state, "passed", result.overview.pages[0].detail);
      assert.equal(translations, mode==="raw"?4:3, "Retry correlation locally before any necessary region question");
      assert.equal(sourceReviews, 0);
      assert.equal(listJobs(page.episode.id).filter(j => j.kind === "page-proofread").length, 3,
        "Reuse initial guidance and request exactly one rendered-page proofread");
    } finally {respond = normal;}
  });
}

test("first translation requests raw proofreading once and uses it before rendered review", async () => {
  const page = await seedChapter("translation-first-raw-proofread", 40);
  sqlite.prepare("UPDATE lines SET body='' WHERE id=?").run(page.lineId);
  const normal = respond;
  let translated = false;
  respond = (purpose, data) => {
    if (purpose === "correct-text") {
      assert.ok(data.priorProofread && data.priorProofread !== "No matching saved proofreading");
      assert.equal(listJobs(page.episode.id).filter(j => j.kind === "page-proofread" && j.state === "completed" && j.payload.mode === "raw").length, 1);
      translated = true;
      return {textComplete: true, sourceReviewLineIds: [], reason: "Draft based on raw proofread",
        edits: [{lineId: page.lineId, source: null, english: "Hello", reason: "Translate the original"}]};
    }
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(result.overview.pages[0].state, "passed", result.overview.pages[0].detail);
    assert.equal(translated, true);
    assert.deepEqual(listJobs(page.episode.id).filter(j => j.kind === "page-proofread").map(j => j.payload.mode).sort(), ["critique", "raw"]);
  } finally { respond = normal; }
});


test('Director Localize Raw reads chapter pages in order, including regionless pages, and reuses saved replies', async () => {
  const { setLocalizeModel } = await import('../src/lib/server/localizeRaw');
  const { saveCapabilityResults } = await import('../src/lib/server/modelRegistryStore');
  const page = await seedChapter('director-localize-raw', 40);
  const secondId = `${page.imageId}-second`;
  sqlite.prepare(`INSERT INTO images(id,episode_id,filename,original_name,sort_order,width,height,created_at,updated_at,page_number)
    SELECT ?,episode_id,filename,original_name,1,width,height,created_at,updated_at,2 FROM images WHERE id=?`).run(secondId,page.imageId);
  const row = createLocalHttpRow({ name: 'Director localizer', slug: 'director-localizer' });
  saveCapabilityResults(row.id, ['conversation', 'imageUnderstanding'].map(capability => ({
    capability, operation: capability, ok: true, outcome: 'passed', fingerprint: 'fixture', at: Date.now(),
  })) as any);
  setLocalizeModel(user, page.series, row.id);
  const upscaler = await localMaskFixture({ upscale: true });
  const originalFetch = globalThis.fetch;
  let calls = 0, attempts = 0;
  const paidBefore = proofreaderRequests.length;
  globalThis.fetch = async (_url, init) => {
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.model, row.slug);
    assert.equal(payload.response_format, undefined);
    if (++attempts <= 2) {
      assert.match(payload.messages.at(-1).content[0].text, /Page 1/);
      return new Response('data: [DONE]\n\n', {headers: {'content-type':'text/event-stream'}});
    }
    assert.equal(payload.messages.filter((m:any)=>m.role==='user' && JSON.stringify(m.content).includes('Page 1')).length,1);
    if (calls === 0) assert.match(payload.messages.at(-1).content[0].text, /Page 1/);
    else {
      assert.match(payload.messages.at(-1).content[0].text, /Page 2/);
      assert.ok(payload.messages.some((m: any) => m.role === 'assistant' && m.content === 'こんにちは | Hello'));
    }
    calls++;
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'こんにちは | Hello' } }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    for (let i = 0; i < 2; i++) {
      const { runId } = await startDirector({ ...page, user, scope: 'chapter', model: selected, policy: { tasks: ['localize-raw'], threads: 8 } });
      const run = await waitRun(runId);
      assert.equal(run.state, 'completed', run.message);
      const overview = await directorOverviewAsync(page.episode.id, runId);
      assert.equal(overview.pages.length, 2);
      for (const result of overview.pages) assert.equal(result.state, 'partial', result.detail);
    }
    assert.equal(attempts, 4, 'two blanks retry the first page without repeating a saved turn');
    assert.equal(calls, 2);
    assert.equal(proofreaderRequests.length, paidBefore);
    const jobs = listJobs(page.episode.id).filter(j => j.kind === 'page-proofread');
    assert.equal(jobs.length, 2);
    assert.equal(jobs[0].payload.conversationId, jobs[1].payload.conversationId);
    assert.equal(jobs[0].payload.method, 'localize');
    assert.equal(jobs[0].progress.critique, 'こんにちは | Hello');
  } finally { globalThis.fetch = originalFetch; upscaler.restore(); }
});

test("cleaning rechecks a question-mark-shaped weapon without repainting nearby dialogue", async () => {
  const { cleanDirectorPage } = await import("../src/lib/server/directorCleaning");
  const page = await seedChapter("cleaning-confirmed-artwork", 60);
  const render = (raw: boolean) => sharp(Buffer.from(`<svg width="400" height="500">
    <rect width="400" height="500" fill="white"/>
    <path d="M220 380 V340 Q240 315 207 317" stroke="black" fill="none" stroke-width="5"/>
    ${raw ? '<text x="120" y="200" font-size="36">HELLO</text><rect x="40" y="340" width="5" height="5"/>' : ""}
    </svg>`)).png().toBuffer();
  const raw = await storeAsset(await render(true)), cleaned = await storeAsset(await render(false));
  const runId = createJob(page.episode.id, "director", {});
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,18,'{}')")
    .run(runId,page.episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([page.imageId]));
  const doc = getDoc<PageData>(`page:${page.imageId}`, {});
  const hook = { box: [.5,.6,.1,.1], evidence: "Proofreader: Not text. A hooked weapon." };
  putDoc(page.episode.id, doc.id, { prepared: raw, cleaned, directorRemovedArtwork: [
    { ...hook, runId },
    { box: [.1,.65,.05,.05], evidence: "Changed pixels", runId },
    { box: [.21,.21,.02,.02], evidence: "New active text region", runId },
    { box: [.8,.6,.1,.1], evidence: "Previous page geometry", runId, raw: "old" },
  ] }, doc.revision);
  const region = getDoc<any>(`region:${page.lineId}`, {});
  putDoc(page.episode.id, region.id, { ...region.data, detectionKind: "bubble" }, region.revision);
  const ctx:any = {run:{id:runId,episode_id:page.episode.id,policy:"{}"},series:page.series,episode:page.episode,user,
    signal:new AbortController().signal,authorize:async()=>{},imageOperation:async()=>{throw new Error("Must not repaint");}};
  let whole = 0, local = 0;
  const call = (async (purpose:string, _system:string, data:any, images:Buffer[]) => {
    assert.equal(purpose, "inspect-cleaning");
    if (data.scope === "whole-page") {
      assert.deepEqual(data.removedArtwork, [hook]);
      const pixels = await sharp(images[0]).removeAlpha().raw().toBuffer();
      const pixel = (x:number, y:number) => pixels[(y * 400 + x) * 3];
      assert.equal(pixel(220, 365), 0, "The handle outside the confirmed box must stay visible");
      if (++whole === 1) {
        assert.equal(pixel(220, 344), 0, "Review the whole artwork first");
        return {safe:false, problem:"remaining-text", reason:"A question mark by the stakes", affectedLineIds:[page.lineId]};
      }
      assert.equal(pixel(220, 344), 128, "Only the confirmed detail is covered for the recheck");
    } else {
      assert.equal(data.method, "artwork-recheck");
      assert.equal(data.regions[0].id, page.lineId);
      local++;
    }
    return {safe:true, problem:"none", reason:"No text remains"};
  }) as any;
  await withDirector({runId,episodeId:page.episode.id,imageId:page.imageId},()=>cleanDirectorPage(ctx,page.imageId,call,0));
  assert.deepEqual([whole, local], [2, 1]);
  assert.equal(getDoc<PageData>(doc.id,{}).data.cleaned, cleaned, "Do not change the saved pixels");
  assert.equal(cleanComplete(page.episode.id,page.imageId), true);
  sqlite.prepare("UPDATE director_runs SET state='completed' WHERE id=?").run(runId);
  updateJob(runId, "completed", {});
});

test("already-clean artwork with dense edges is checked before repainting and completes Clean", async (t) => {
  const { cleanDirectorPage } = await import('../src/lib/server/directorCleaning');
  const { cleaningArtworkBounds, cleaningDetailCrop, repaintStructure, BLOTCH_RATIO } = await import('../src/lib/server/directorCleaningResidue');
  for (const mode of ['unstamped', 'pending', 'partial-scope', 'textless', 'failed-recheck']) await t.test(mode, async () => {
    const page = await seedChapter(`no-clean-needed-${mode}`, 60);
    const box = [.3, .3, .3, .2];
    const [x,y,w,h] = box;
    sqlite.prepare('UPDATE lines SET x=?,y=?,w=?,h=?,line_type=? WHERE id=?').run(x,y,w,h,'::',page.lineId);
    const polygon = [{x,y},{x:x+w,y},{x:x+w,y:y+h},{x,y:y+h}];
    const region = getDoc<any>(`region:${page.lineId}`, {});
    putDoc(page.episode.id, region.id, {...region.data, polygon, detectionKind:'free'}, region.revision);
    // Lettering covers detailed line art; removing it reveals more edges than the
    // smooth surrounding sky. Edge density alone cannot call that a failed clean.
    const svg = (text: boolean) => Buffer.from(`<svg width="400" height="300"><rect width="400" height="300" fill="#aaccdd"/><path d="M130 135 L235 95 M130 145 L235 105 M130 155 L235 115" stroke="black" stroke-width="3"/>${text ? '<rect x="116" y="86" width="128" height="68" fill="white"/><text x="125" y="132" font-size="36">HEY</text>' : ''}</svg>`);
    const rawBytes = await sharp(svg(true)).png().toBuffer();
    const cleanBytes = await sharp(svg(false)).png().toBuffer();
    const raw = await storeAsset(rawBytes), clean = await storeAsset(cleanBytes);
    const detail = {id:page.lineId,box:Object.values(cleaningArtworkBounds({x,y,w,h},{width:400,height:300})) as [number,number,number,number]};
    const structure = await repaintStructure(await cleaningDetailCrop(rawBytes, detail), await cleaningDetailCrop(cleanBytes, detail));
    assert.ok(structure.ratio >= BLOTCH_RATIO, `Exercise the density false positive: ${structure.ratio}`);
    if (mode === 'textless') sqlite.prepare('DELETE FROM lines WHERE episode_id=?').run(page.episode.id);
    const doc = getDoc<any>(`page:${page.imageId}`, {});
    putDoc(page.episode.id, doc.id, {prepared:raw,preparedAt:1,cleaned:clean,
      pendingCleanRegions:mode==='pending'?[page.lineId]:undefined,
      directorCleaning:mode==='pending'?{raw,artwork:clean,regions:{}}:undefined,
      completed:{typeset:'preserve-other-completion'}}, doc.revision);
    const runId = createJob(page.episode.id,'director',{});
    sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,18,'{}')")
      .run(runId,page.episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([page.imageId]));
    const reviews:any[] = [];
    const call = (async (purpose:string,_system:string,data:any) => {
      assert.equal(purpose,'inspect-cleaning','Passing pixels must never reach a cleaning planner');
      reviews.push(data);
      return {safe:true,problem:'none',artworkDefects:[],reason:'No lettering or smears; original line art is intact'};
    }) as any;
    const ctx:any = {run:{id:runId,episode_id:page.episode.id,policy:'{}'},series:page.series,episode:page.episode,user,
      signal:new AbortController().signal,authorize:async()=>{},imageOperation:async()=>{throw new Error('Already-clean artwork must not invoke image tools');}};
    await withDirector({runId,episodeId:page.episode.id,imageId:page.imageId},()=>cleanDirectorPage(ctx,page.imageId,call,0,undefined,
      mode==='partial-scope'?{easy:false,hard:false,sfx:true}:undefined));
    const saved = getDoc<any>(doc.id,{}).data;
    assert.equal(saved.cleaned,clean);
    assert.equal(saved.pendingCleanRegions,undefined);
    assert.equal(cleanComplete(page.episode.id,page.imageId),true);
    assert.equal(saved.completed.typeset,'preserve-other-completion');
    assert.ok(reviews.some(r=>r.scope==='whole-page'),'No-clean verdict must cover the whole page');
    if(mode!=='textless')assert.ok(reviews.some(r=>r.check==='residue'),'Review current pixels independently of raw lettering');
    if(mode==='failed-recheck') {
      sqlite.prepare("UPDATE director_runs SET state='completed' WHERE id=?").run(runId); updateJob(runId,'completed',{});
      // A new run has no cached passing verdict for these pixels.
      const recheckId=createJob(page.episode.id,'director',{});
      sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) SELECT ?,episode_id,user_id,scope,model,proofreader,'running',page_ids,created_at,updated_at,version,policy FROM director_runs WHERE id=?").run(recheckId,runId);
      const recheckCtx={...ctx,run:{...ctx.run,id:recheckId}};
      await assert.rejects(withDirector({runId:recheckId,episodeId:page.episode.id,imageId:page.imageId},()=>cleanDirectorPage(recheckCtx,page.imageId,
        (async()=>{throw new Error('Inspection unavailable');}) as any,1)),/Inspection unavailable/);
      assert.equal(cleanComplete(page.episode.id,page.imageId),false,'An unsuccessful recheck cannot retain automatic completion');
      assert.equal(getDoc<any>(doc.id,{}).data.cleaned,clean);
      sqlite.prepare("UPDATE director_runs SET state='failed' WHERE id=?").run(recheckId); updateJob(recheckId,'failed',{},'Inspection unavailable');
      undoDirector({episodeId:page.episode.id,runId:recheckId});
    }
    sqlite.prepare("UPDATE director_runs SET state='completed' WHERE id=?").run(runId); updateJob(runId,'completed',{});
    undoDirector({episodeId:page.episode.id,runId});
    assert.equal(getDoc<any>(doc.id,{}).data.cleanApproved,undefined,'Automatic completion remains undoable');
  });
});

test("replacement assets hide existing regions and block new Director boxes", async () => {
  const page = await seedChapter("replacement-card", 11);
  const { directorLines, captureDirectorPage } = await import("../src/lib/server/directorAssets");
  const doc = getDoc<any>(`page:${page.imageId}`, {});
  const hash = await storeAsset(
    await sharp({ create: { width: 400, height: 260, channels: 3, background: "red" } })
      .png()
      .toBuffer(),
  );
  const card = {
    id: "card",
    assetId: "title",
    name: "Title",
    hash,
    x: 200,
    y: 130,
    width: 400,
    height: 260,
    opacity: 1,
    rotation: 0,
  };
  putDoc(page.episode.id, doc.id, { ...doc.data, placedAssets: [card] }, doc.revision);
  assert.equal((await directorLines(page.episode.id)).length, 0);
  const capture = await captureDirectorPage(page.series, page.episode, page.imageId, false);
  assert.equal(capture.page.regions.length, 0);
  const original = respond;
  let scans = 0;
  respond = (purpose, data) => {
    if (purpose !== "inspect-region-coverage") return original(purpose, data);
    scans++;
    return {
      regions: [
        { x: 0.1, y: 0.04, w: 0.25, h: 0.1, source: "Title", uncertain: false },
        { x: 0.1, y: 0.75, w: 0.25, h: 0.1, source: "Dialogue", uncertain: false },
      ],
    };
  };
  try {
    await runPage(page, { tasks: ["regions"] });
    assert.ok(scans > 0);
    const lines = await listLines(page.episode.id);
    assert.equal(lines.length, 2);
    assert.equal(lines.find((l) => l.id === page.lineId)?.body, "Hello");
    assert.ok(lines.some((l) => (l.y ?? 0) > 0.6));
    const saved = getDoc<any>(doc.id, {});
    putDoc(
      page.episode.id,
      doc.id,
      { ...saved.data, placedAssets: [{ ...card, y: 250, height: 500 }] },
      saved.revision,
    );
    const before = scans;
    await runPage(page, { tasks: ["regions"] });
    assert.equal(scans, before);
  } finally {
    respond = original;
  }
});

for (const fill of [false, true])
  test(`Director retries a touching remnant after ${fill ? "bubble fill" : "batch inpainting"} with a local LaMa Manga circle`, async () => {
    const { cleanDirectorPage } = await import("../src/lib/server/directorCleaning");
    const { readAsset } = await import("../src/lib/server/workflowStore");
    await fixturePasses("lama-manga", ["inpaint"]);
    const page = await seedChapter("circle-repair-" + fill, 12);
    const render = (extra: string) =>
      sharp(
        Buffer.from(`<svg width="400" height="500"><rect width="400" height="500" fill="#aaa"/>
    <rect x="45" y="98" width="270" height="200" rx="26" fill="white" stroke="black" stroke-width="4"/>${extra}</svg>`),
      )
        .png()
        .toBuffer();
    const glyph = '<path d="M150 100v18h12v-5h-7v-13z"/>';
    const raw = await storeAsset(await render(glyph + '<rect x="180" y="170" width="30" height="20"/>'));
    const partial = await storeAsset(await render(glyph));
    const expected = await render("");
    const doc = getDoc<any>(`page:${page.imageId}`, {});
    putDoc(page.episode.id, doc.id, { prepared: raw, preparedAt: 1, cleanBase: raw }, doc.revision);
    const region = getDoc<any>(`region:${page.lineId}`, {});
    putDoc(page.episode.id, region.id, { ...region.data, detectionKind: "bubble" }, region.revision);
    const runId = createJob(page.episode.id, "director", {});
    const policy = directorPolicy({ tasks: [...ALL_DIRECTOR_TASKS], cleanMethod: "lama-manga" });
    sqlite
      .prepare(
        "INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,2,?)",
      )
      .run(
        runId,
        page.episode.id,
        user.id,
        JSON.stringify(selected),
        JSON.stringify(selected),
        JSON.stringify([page.imageId]),
        JSON.stringify(policy),
      );
    const white = await storeAsset(
      await sharp({ create: { width: 400, height: 500, channels: 3, background: "white" } })
        .png()
        .toBuffer(),
    );
    let circles = 0;
    const imageOperation = async (payload: any) => {
      if (payload.cmd === "mask") return { artifact: white, result: { pixels: 600 } };
      if (fill && payload.cmd === "bubble-fill") return { artifact: partial, result: {} };
      assert.equal(payload.cmd, "clean");
      if (fill) assert.ok(payload.touchUp, "Go directly from the partial fill to a circle");
      if (!payload.touchUp) return { artifact: partial, result: {} };
      assert.equal(payload.method, "lama-manga");
      assert.deepEqual(await readFile(payload.path), await readAsset(partial));
      circles++;
      return { artifact: white, result: {} };
    };
    const call = async (purpose: string, _system: string, data: any) => {
      if (purpose === "plan-balloon-fills")
        return {
          decisions: [
            {
              lineId: page.lineId,
              plainBubble: fill,
              eligible: false,
              borderIntact: false,
              borderCrossed: true,
              interiorArtwork: false,
              reason: "Touches edge",
            },
          ],
        };
      const safe = ["lama-manga-circles", "final-verification"].includes(data.method);
      return {
        safe,
        problem: safe ? "none" : "remaining-text",
        reason: "Check glyph",
        affectedLineIds: safe ? [] : [page.lineId],
      };
    };
    const ctx: any = {
      run: {
        id: runId,
        episode_id: page.episode.id,
        user_id: user.id,
        model: JSON.stringify(selected),
        policy: JSON.stringify(policy),
      },
      ...page,
      user,
      signal: new AbortController().signal,
      authorize: async () => {},
      imageOperation,
    };
    await withDirector({ runId, episodeId: page.episode.id, imageId: page.imageId }, () =>
      cleanDirectorPage(ctx, page.imageId, call as any, 0),
    );
    assert.equal(circles, 1);
    const saved = getDoc<any>(doc.id, {}).data;
    const rgb = (bytes: Buffer) => sharp(bytes).removeAlpha().raw().toBuffer();
    assert.deepEqual(await rgb(await readAsset(saved.cleaned)), await rgb(expected));
  });

test("Director splits a saved mask across two balloons before reusing coverage", async () => {
  const { splitMergedDialogue } = await import("../src/lib/server/directorAutomation");
  const page = await seedChapter("split-dialogue", 992);
  const { imageId, lineId, episode } = page;
  const runId = createJob(episode.id, "director", {});
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,18,?)")
    .run(runId,episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([imageId]),JSON.stringify(directorPolicy()));
  const ctx:any = { run:{id:runId}, series:page.series, episode, user, signal:new AbortController().signal, authorize:async()=>{} };
  const outputs = {
    rtdetr: [
      {cls:"bubble",score:.98,box:[0,0,190,190]},
      {cls:"text_bubble",score:.97,box:[20,40,170,140]},
      {cls:"bubble",score:.98,box:[180,300,400,500]},
      {cls:"text_bubble",score:.97,box:[210,350,370,450]},
    ],
    "sam-ts-l":[{cls:"text",score:.8,box:[0,50,400,450]}],
  };
  sqlite.prepare("INSERT INTO detection_runs(id,series_id,episode_id,image_id,setup,width,height,outputs,fusion,created_at) VALUES(?,'s',?,?,'test',400,500,?,?,1)")
    .run(runId,episode.id,imageId,JSON.stringify(outputs),JSON.stringify({rtdetrAlone:false}));
  sqlite.prepare("INSERT INTO detection_regions(id,run_id,series_id,episode_id,image_id,line_id,x,y,w,h,kind,score,outcome,created_at) VALUES(?,?,'s',?,?,?,0,.1,1,.8,'free',.5,'placed',1)")
    .run(lineId,runId,episode.id,imageId,lineId);
  sqlite.prepare("UPDATE lines SET body=?,x=0,y=.1,w=1,h=.8 WHERE id=?").run("First\nSecond",lineId);
  const doc = getDoc<any>("region:"+lineId,{});
  const data = { ...doc.data, detectionKind:"free", detectionProvenance:{sources:["sam-ts-l"]} };
  putDoc(episode.id,doc.id,{...data,locked:true},doc.revision);
  await splitMergedDialogue(ctx,imageId);
  const rows = () => sqlite.prepare("SELECT id,body,source,y FROM lines WHERE image_id=? ORDER BY sort_order").all(imageId) as any[];
  assert.equal(rows().length,1);
  putDoc(episode.id,doc.id,data,getDoc(doc.id,{}).revision);
  await splitMergedDialogue(ctx,imageId);
  await splitMergedDialogue(ctx,imageId);
  assert.deepEqual(rows().map(r=>r.body),["First","Second"]);
  assert.ok(rows()[0].y < .2 && rows()[1].y > .6);
  assert.ok(rows().every(r=>!r.source && getDoc<any>("region:"+r.id,{}).data.bubbleBounds));
});

test("Director rejoins a detached glyph and preserves both readings in one balloon", async () => {
  const { mergeBubbleFragments } = await import("../src/lib/server/directorAutomation");
  const page = await seedChapter("merge-dialogue", 993);
  const { imageId, lineId, episode } = page;
  const runId = createJob(episode.id, "director", {});
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,18,?)")
    .run(runId,episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([imageId]),JSON.stringify(directorPolicy()));
  const ctx:any = { run:{id:runId}, series:page.series, episode, user, signal:new AbortController().signal, authorize:async()=>{} };
  const outputs = {
    rtdetr: [
      {cls:"bubble",score:.98,box:[10,10,390,290]},
      {cls:"text_bubble",score:.97,box:[100,50,360,250]},
    ],
    "sam-ts-l":[{cls:"text",score:.8,box:[65,60,98,100]}],
  };
  const { composeDetections } = await import("../src/lib/server/detect");
  const bubbleBounds = composeDetections(outputs as any,400,500)[0].bubble;
  sqlite.prepare("INSERT INTO detection_runs(id,series_id,episode_id,image_id,setup,width,height,outputs,fusion,created_at) VALUES(?,'s',?,?,'test',400,500,?,'{}',1)")
    .run(runId,episode.id,imageId,JSON.stringify(outputs));
  sqlite.prepare("UPDATE lines SET body='Second!',source='둘',sort_order=1,x=.25,y=.1,w=.65,h=.4 WHERE id=?").run(lineId);
  const glyph = lineId+"-glyph";
  sqlite.prepare("INSERT INTO lines(id,episode_id,image_id,body,source,source_state,placed,x,y,w,h,sort_order,updated_at) VALUES(?,?,?,'First!','하나','read',1,.15,.1,.1,.11,0,1)")
    .run(glyph,episode.id,imageId);
  for (const id of [lineId,glyph]) {
    sqlite.prepare("INSERT INTO detection_regions(id,run_id,series_id,episode_id,image_id,line_id,x,y,w,h,kind,score,outcome,created_at) SELECT ?,?,'s',?,?,id,x,y,w,h,'bubble',.5,'placed',1 FROM lines WHERE id=?")
      .run(id,runId,episode.id,imageId,id);
    const doc = getDoc<any>("region:"+id,{});
    putDoc(episode.id,doc.id,{bubbleBounds,locked:id===glyph,detectionProvenance:{sources:[id===glyph?"sam-ts-l":"rtdetr"]}},doc.revision);
  }
  const rows = () => sqlite.prepare("SELECT id,body,source,x FROM lines WHERE image_id=?").all(imageId) as any[];
  await mergeBubbleFragments(ctx,imageId);
  assert.equal(rows().length,2);
  const doc = getDoc<any>("region:"+glyph,{});
  putDoc(episode.id,doc.id,{...doc.data,locked:false},doc.revision);
  await mergeBubbleFragments(ctx,imageId);
  await mergeBubbleFragments(ctx,imageId);
  assert.deepEqual(rows().map(r=>[r.id,r.body,r.source]),[[lineId,"First! Second!","하나 둘"]]);
  assert.ok(rows()[0].x < .17);
  const change = sqlite.prepare("SELECT id FROM director_changes WHERE run_id=?").get(runId) as any;
  undoDirectorChange(episode.id,change.id);
  assert.equal(rows().length,2);
});

test("Director merges adjacent mask pieces only with a matching full line in the raw reading", async () => {
  const { mergeBubbleFragments } = await import("../src/lib/server/directorAutomation");
  const page = await seedChapter("merge-row", 994);
  const { imageId, lineId, episode } = page;
  const runId = createJob(episode.id, "director", {});
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,18,?)")
    .run(runId,episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([imageId]),JSON.stringify(directorPolicy()));
  const ctx:any = { run:{id:runId}, series:page.series, episode, user, signal:new AbortController().signal, authorize:async()=>{} };
  const examples = [
    [["소리","SOUND!"],["소리","SOUND!"]],
    [["하나","First"],["둘","second"],["셋","third"],["넷","fourth."]],
    [["어디","WHERE?"],["어디야","WHERE?!"]],
    [["안녕","Hi"],["안녕","Hi"]],
  ];
  sqlite.prepare("DELETE FROM lines WHERE id=?").run(lineId);
  for (const [row,parts] of examples.entries()) {
    for (const [i,[source,body]] of parts.entries()) {
      const id = lineId+"-"+row+"-"+i;
      sqlite.prepare("INSERT INTO lines(id,episode_id,image_id,body,source,source_state,placed,x,y,w,h,sort_order,updated_at) VALUES(?,?,?,?,?,'read',1,?,?,.12,.07,?,1)")
        .run(id,episode.id,imageId,body,source,.1+i*.14,.1+row*.2,row*10+i);
      putDoc(episode.id,"region:"+id,{detectionProvenance:{sources:["sam-ts-l"]}},0);
    }
  }
  const rows = () => sqlite.prepare("SELECT body FROM lines WHERE image_id=? ORDER BY sort_order").pluck().all(imageId);
  await mergeBubbleFragments(ctx,imageId);
  assert.equal(rows().length,10);
  await savedRawProofread(page,"소리\n하나 둘 셋 넷\n어디야?\n안녕\n안녕");
  await mergeBubbleFragments(ctx,imageId);
  assert.deepEqual(rows(),["SOUND!","First second third fourth.","WHERE?!","Hi","Hi"]);
});

test("Director combines stacked text in reading order within a single detected bubble", async () => {
  const { mergeBubbleFragments } = await import("../src/lib/server/directorAutomation");
  const page = await seedChapter("merge-stack", 995);
  const { imageId, lineId, episode } = page;
  const runId = createJob(episode.id, "director", {});
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,18,?)")
    .run(runId,episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([imageId]),JSON.stringify(directorPolicy()));
  const ctx:any = { run:{id:runId}, series:page.series, episode, user, signal:new AbortController().signal, authorize:async()=>{} };
  sqlite.prepare("DELETE FROM lines WHERE id=?").run(lineId);
  for (const i of [2,0,3,1]) {
    const id = lineId+"-"+i;
    sqlite.prepare("INSERT INTO lines(id,episode_id,image_id,body,source,source_state,placed,x,y,w,h,sort_order,updated_at) VALUES(?,?,?,?,?,'read',1,.2,?,.3,.1,?,1)")
      .run(id,episode.id,imageId,"Part"+i,"원"+i,.1+i*.2,i);
    putDoc(episode.id,"region:"+id,{
      detectionKind:"bubble", detectionProvenance:{sources:["rtdetr"]},
      bubbleBounds:{x:.1,y:i===3?.65:.05,w:.5,h:i===3?.25:.58},
    },0);
  }
  await mergeBubbleFragments(ctx,imageId);
  await mergeBubbleFragments(ctx,imageId);
  const rows = sqlite.prepare("SELECT body,source,h FROM lines WHERE image_id=? ORDER BY sort_order").all(imageId);
  assert.deepEqual(rows,[{body:"Part0 Part1 Part2",source:"원0 원1 원2",h:.5},{body:"Part3",source:"원3",h:.1}]);
});

test("Director retries incomplete JSON from a looping model once with a correction", async () => {
  const saved = globalThis.fetch;
  const prompts: any[] = [];
  globalThis.fetch = async (_, init) => {
    const payload = JSON.parse(String(init?.body));
    prompts.push(JSON.parse(payload.messages[1].content[0].text));
    const content = prompts.length === 1
      ? '{"lineId":"a6350d36-f584-4cf6-9070-4cf6-9070-4cf6-9070'
      : '{"lineId":"r1"}';
    return Response.json({ choices: [{ message: { content } }] });
  };
  try {
    const { objectSchema, requiredString } = await import("../src/lib/server/directorModel");
    const call = directorModel(selected, directorPolicy(), new AbortController().signal);
    const result = await call("classify-regions", "Test", {}, [], objectSchema({ lineId: requiredString }));
    assert.deepEqual(result, { lineId: "r1" });
    assert.equal(prompts.length, 2);
    assert.match(prompts[1].correction, /Model did not return JSON/);
  } finally {
    globalThis.fetch = saved;
  }
});

test("Director deletes an automatically hidden free-text copy inside its bubble and preserves the fitted keeper", async () => {
  const { mergeBubbleFragments } = await import("../src/lib/server/directorAutomation");
  const page = await seedChapter("hidden-copy", 996);
  const { imageId, lineId, episode } = page;
  const runId = createJob(episode.id, "director", {});
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,18,?)")
    .run(runId,episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([imageId]),JSON.stringify(directorPolicy()));
  const ctx:any = { run:{id:runId}, series:page.series, episode, user, signal:new AbortController().signal, authorize:async()=>{} };
  const copy = await populatedRenderingDuplicate(page);
  const keeper = getDoc<any>("region:"+lineId,{});
  putDoc(episode.id,keeper.id,{...keeper.data,bubbleBounds:{x:.1,y:.1,w:.7,h:.6},
    detectionKind:"bubble",detectionProvenance:{sources:["rtdetr"]}},keeper.revision);
  const original = getDoc<any>(keeper.id,{}).data;
  const small = getDoc<any>("region:"+copy,{});
  const hidden = {...small.data,detectionKind:"free",bubbleBounds:undefined,detectionProvenance:{sources:["sam-ts-l"]},
    renderEnabled:false,directorRenderingReview:{duplicateOf:lineId,reviewed:false}};
  sqlite.prepare("UPDATE lines SET body='Another translation' WHERE id=?").run(copy);
  putDoc(episode.id,small.id,{...hidden,locked:true},small.revision);
  await mergeBubbleFragments(ctx,imageId);
  assert.equal((await listLines(episode.id)).length,2);
  putDoc(episode.id,small.id,hidden,getDoc(small.id,{}).revision);
  await mergeBubbleFragments(ctx,imageId);
  const lines = await listLines(episode.id);
  assert.deepEqual(lines.map(l=>[l.id,l.source,l.body]),[[lineId,"こんにちは","Hello"]]);
  assert.deepEqual(getDoc(keeper.id,{}).data,original);
  const change = sqlite.prepare("SELECT id FROM director_changes WHERE run_id=?").get(runId) as any;
  undoDirectorChange(episode.id,change.id);
  assert.equal((await listLines(episode.id)).length,2);
});

for (const stretched of [false,true]) test(stretched
  ? "Director recovers both lobes when fusion stretches one box and the second text score is 0.81"
  : "Director separates touching double balloons and preserves the exact text of both lobes", async () => {
  const { splitMergedDialogue } = await import("../src/lib/server/directorAutomation");
  const page = await seedChapter(stretched ? "split-stretched" : "split-joined", stretched ? 998 : 997);
  const { imageId, lineId, episode } = page;
  const runId = createJob(episode.id, "director", {});
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,18,?)")
    .run(runId,episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([imageId]),JSON.stringify(directorPolicy()));
  const ctx:any = { run:{id:runId}, series:page.series, episode, user, signal:new AbortController().signal, authorize:async()=>{} };
  const outputs = stretched ? {
    rtdetr: [
      {cls:"bubble",score:.95,box:[10,10,390,265]},
      {cls:"text_bubble",score:.91,box:[35,95,360,260]},
      {cls:"bubble",score:.89,box:[100,255,395,420]},
      {cls:"text_bubble",score:.81,box:[160,265,330,370]},
    ],
    ctd:[{cls:"text",score:.81,box:[40,95,355,264]}],
    "sam-ts-l":[{cls:"text",score:.8,box:[45,100,350,369]}],
  } : {
    rtdetr: [
      {cls:"bubble",score:.98,box:[0,0,250,270]},
      {cls:"text_bubble",score:.97,box:[20,40,170,140]},
      {cls:"bubble",score:.98,box:[180,230,400,500]},
      {cls:"text_bubble",score:.97,box:[210,350,370,450]},
    ],
    "sam-ts-l":[{cls:"text",score:.8,box:[0,50,400,450]}],
  };
  sqlite.prepare("INSERT INTO detection_runs(id,series_id,episode_id,image_id,setup,width,height,outputs,fusion,created_at) VALUES(?,'s',?,?,'test',400,500,?,?,1)")
    .run(runId,episode.id,imageId,JSON.stringify(outputs),JSON.stringify({rtdetrAlone:false}));
  sqlite.prepare("INSERT INTO detection_regions(id,run_id,series_id,episode_id,image_id,line_id,x,y,w,h,kind,score,outcome,created_at) VALUES(?,?,'s',?,?,?,0,.1,1,.8,'free',.5,'placed',1)")
    .run(lineId,runId,episode.id,imageId,lineId);
  sqlite.prepare("UPDATE lines SET source='하나 둘',body=?,x=0,y=.1,w=1,h=.8 WHERE id=?").run("First Second",lineId);
  if (stretched) {
    const { composeDetections } = await import("../src/lib/server/detect");
    const [combined,second] = composeDetections(outputs as any,400,500,{rtdetrAlone:false});
    assert.equal(combined.bubble,undefined);
    assert.ok(combined.place.y + combined.place.h > second.place.y + second.place.h/2);
    const {x,y,w,h} = combined.place;
    sqlite.prepare("UPDATE lines SET x=?,y=?,w=?,h=? WHERE id=?").run(x,y,w,h,lineId);
    sqlite.prepare("UPDATE detection_regions SET x=?,y=?,w=?,h=? WHERE line_id=?").run(x,y,w,h,lineId);
  }
  const doc = getDoc<any>("region:"+lineId,{});
  const data = { ...doc.data, detectionKind:"free", detectionProvenance:{sources:["sam-ts-l"]} };
  putDoc(episode.id,doc.id,{...data,locked:true},doc.revision);
  await splitMergedDialogue(ctx,imageId);
  const rows = () => sqlite.prepare("SELECT id,body,source,y FROM lines WHERE image_id=? ORDER BY sort_order").all(imageId) as any[];
  assert.equal(rows().length,1);
  putDoc(episode.id,doc.id,data,getDoc(doc.id,{}).revision);
  await splitMergedDialogue(ctx,imageId,(async (_purpose:string,_system:string,_data:unknown,images:Buffer[]) => {
    assert.equal(images.length,2);
    for (const image of images) assert.ok((await sharp(image).metadata()).height! < 200);
    return {firstSource:"하나",secondSource:"둘",firstEnglish:"First",secondEnglish:"Second"};
  }) as any);
  const { mergeBubbleFragments } = await import("../src/lib/server/directorAutomation");
  await mergeBubbleFragments(ctx,imageId);
  assert.deepEqual(rows().map(r=>r.body),["First","Second"]);
  assert.ok(rows()[0].y < .2 && rows()[1].y > .5);
  assert.deepEqual(rows().map(r=>r.source),["하나","둘"]);
});

test("checkRegionOverlay refit takes the union with the existing box so expanding one edge never shrinks another", async () => {
  const { checkRegionOverlay } = await import("../src/lib/server/directorAutomation");
  const { directorPolicy } = await import("../src/lib/director");
  const page = await seedChapter("overlay-refit-union", 44);
  // Original box covers x=.3..0.7, y=.2..0.5.
  sqlite.prepare("UPDATE lines SET x=.3,y=.2,w=.4,h=.3 WHERE id=?").run(page.lineId);
  const runId = createJob(page.episode.id, "director", {});
  const policy = directorPolicy({ tasks: ["regions"] });
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,19,?)")
    .run(runId, page.episode.id, user.id, JSON.stringify(selected), JSON.stringify(selected), JSON.stringify([page.imageId]), JSON.stringify(policy));
  const ctx: any = {
    run: { id: runId, episode_id: page.episode.id, user_id: user.id, model: JSON.stringify(selected), proofreader: JSON.stringify(selected), policy: JSON.stringify(policy) },
    series: page.series, episode: page.episode, user, signal: new AbortController().signal, authorize: async () => {},
  };
  let checks = 0;
  const call = (async (purpose: string, _system: string, _data: any, _images: Buffer[], _schema: any, log: any) => {
    if (purpose === "verify-region-overlay") {
      checks++;
      return { regions: [checks === 1 ? { number: 1, verdict: "cuts-lettering", reason: "Leftmost stroke crosses the left edge" } : { number: 1, verdict: "complete", reason: "All strokes inside" }] };
    }
    assert.equal(purpose, "refit-region-box");
    const padX = Math.max(.4 * log.reach, .1), padY = Math.max(.3 * log.reach * 1.5, .04);
    const closeLeft = Math.max(0, .3 - padX), closeW = Math.min(1, .7 + padX) - closeLeft;
    const closeTop = Math.max(0, .2 - padY), closeH = Math.min(1, .5 + padY) - closeTop;
    // Model expands left to x=.2 but mistakenly drops top edge y=.2 -> .28 and shrinks right edge .7 -> .62.
    return { x: (.2 - closeLeft) / closeW, y: (.28 - closeTop) / closeH, w: .42 / closeW, h: .22 / closeH };
  }) as any;
  await withDirector({ runId, episodeId: page.episode.id, imageId: page.imageId }, () => checkRegionOverlay(ctx, page.imageId, call));
  const line = (await listLines(page.episode.id)).find((l) => l.id === page.lineId)!;
  assert.ok(line.x! <= .21, `expanded left edge, got x=${line.x}`);
  assert.ok(line.y! <= .205, `preserved original top edge, got y=${line.y}`);
  assert.ok(line.x! + line.w! >= .695, `preserved original right edge, got right=${line.x! + line.w!}`);
});

test("Director resamples automatic lettering colours when the cleaned artwork changes", async () => {
  const page = await seedChapter("contrast-after-clean", 45);
  const dark = await storeAsset(await sharp({
    create: { width: 400, height: 500, channels: 3, background: "black" },
  }).png().toBuffer());
  const setArtwork = (cleaned: string) => {
    const doc = getDoc<PageData>(`page:${page.imageId}`, {});
    putDoc(page.episode.id, doc.id, { ...doc.data, cleaned }, doc.revision);
  };
  const region = () => getDoc<any>(`region:${page.lineId}`, {});
  const initial = region();
  putDoc(page.episode.id, initial.id, {
    ...initial.data, style: { autoContrast: true, fill: "#ffffff", outlineWidth: 0, rotation: 7 },
  }, initial.revision);
  const fit = async () => {
    const result = await runPage(page, { tasks: ["typeset"] });
    assert.equal(result.overview.pages[0].state, "partial", result.overview.pages[0].detail);
    return region();
  };
  setArtwork(dark);
  const before = await fit();
  assert.equal(before.data.layout.style.fill, "#ffffff");
  assert.equal((await fit()).revision, before.revision, "unchanged artwork reuses the saved layout");
  setArtwork(page.artwork);
  const after = await fit();
  assert.equal(after.data.style.fill, "#000000");
  assert.equal(after.data.style.outline, "#ffffff");
  assert.match(after.data.layout.svg, /fill="#000000"/);
  assert.equal(after.data.style.rotation, 7);
  assert.equal(after.data.styleFromSeries, true);
  putDoc(page.episode.id, after.id, { ...after.data, locked: true }, after.revision);
  const locked = region();
  setArtwork(dark);
  assert.equal((await fit()).revision, locked.revision, "a locked layout remains untouched");
  putDoc(page.episode.id, locked.id, {
    ...locked.data, locked: false, style: { ...locked.data.style, autoContrast: false, fill: "#123456" },
  }, locked.revision);
  assert.equal((await fit()).data.layout.style.fill, "#123456", "explicit colours are preserved");
});

test("typeset overflow at minimum size records a warning without blocking the page", async () => {
  const { runAutomationPage } = await import("../src/lib/server/directorAutomation");
  const { directorPolicy } = await import("../src/lib/director");
  const page = await seedChapter("typeset-overflow-warning", 45);
  // Tiny 16px-wide box with a long English string that cannot fit even at minSize.
  sqlite.prepare("UPDATE lines SET x=.5,y=.5,w=.04,h=.03,body='THUNDEROUS EXPLOSION' WHERE id=?").run(page.lineId);
  const reg = getDoc<any>(`region:${page.lineId}`, {});
  putDoc(page.episode.id, reg.id, { ...reg.data, polygon: undefined }, reg.revision);
  const runId = createJob(page.episode.id, "director", {});
  const policy = directorPolicy({ tasks: ["typeset"] });
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,19,?)")
    .run(runId, page.episode.id, user.id, JSON.stringify(selected), JSON.stringify(selected), JSON.stringify([page.imageId]), JSON.stringify(policy));
  const ctx: any = {
    run: { id: runId, episode_id: page.episode.id, user_id: user.id, model: JSON.stringify(selected), proofreader: JSON.stringify(selected), policy: JSON.stringify(policy) },
    series: page.series, episode: page.episode, user, signal: new AbortController().signal, authorize: async () => {},
  };
  const result = await withDirector({ runId, episodeId: page.episode.id, imageId: page.imageId }, () =>
    runAutomationPage(ctx, page.imageId, { stages: ["typeset"] }),
  );
  assert.equal(result.halted, false, "overflow at minSize should not halt the page");
  assert.ok(result.findings.some((f) => f.code === "overflow" && f.severity === "warning" && f.stage === "typeset"));
});

test("loadSeriesMemory honors options.limit when learning new examples for uncertain types", async () => {
  const ref = await seedChapter("mem-limit-ref", 1);
  const target = await seedChapter("mem-limit-target", 2);
  for (let i = 0; i < 6; i++) {
    const id = `mem-limit-line-${i}`;
    sqlite.prepare("INSERT INTO lines(id,episode_id,image_id,source,body,line_type,source_state,status,placed,x,y,w,h,sort_order,updated_at,updated_by) VALUES(?,?,?,?,?,'plain','read','approved',1,.1,.1,.3,.1,?,1,'u')")
      .run(id, ref.episode.id, ref.imageId, `안녕 ${i}`, `Hi ${i}`, i + 1);
  }
  const cfg = memorySettings("s");
  saveMemorySettings("s", cfg.revision, { episodeIds: [...new Set([...cfg.data.episodeIds, ref.episode.id])] });
  const call = directorModel(selected, directorPolicy(), new AbortController().signal);
  const start = requests.filter((x) => x.purpose === "learn-region-example").length;
  await loadSeriesMemory(target.series, target.episode, call, new AbortController().signal, { learnTypes: ["plain"], limit: 2 });
  const learned = requests.filter((x) => x.purpose === "learn-region-example").length - start;
  assert.ok(learned <= 2, `expected at most 2 new examples learned with limit=2, got ${learned}`);
});

test("a clipped second reading of the same balloon is suppressed only with visual confirmation", async () => {
  const { checkRegionOverlay } = await import("../src/lib/server/directorAutomation");
  const { directorPolicy } = await import("../src/lib/director");
  const page = await seedChapter("clipped-copy", 51);
  const keeper = page.lineId, copy = "loose-dialogue";
  sqlite.prepare("UPDATE lines SET source='저 종소리는… 아침인가…????',body='The bell... Morning...????',line_type=?,x=.245,y=.114,w=.358,h=.068 WHERE id=?")
    .run('""', keeper);
  sqlite.prepare(`INSERT INTO lines(id,episode_id,image_id,body,line_type,status,placed,x,y,w,h,sort_order,updated_at,source,source_state)
    VALUES(?,?,?,'A bell... Morning...',?,'needs_work',1,.315,.1205,.498,.191,1,1,'종소리는??? 아침인가...','read')`)
    .run(copy,page.episode.id,page.imageId,'""');
  for (const id of [keeper,copy]) {
    const doc=getDoc<any>(`region:${id}`,{});
    putDoc(page.episode.id,doc.id,{ detectionKind:id===keeper?'bubble':'unknown', detectionProvenance:{backend:'test'} },doc.revision);
  }
  const runId=createJob(page.episode.id,'director',{});
  const policy=directorPolicy({tasks:['regions']});
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,19,?)")
    .run(runId,page.episode.id,user.id,JSON.stringify(selected),JSON.stringify(selected),JSON.stringify([page.imageId]),JSON.stringify(policy));
  const ctx:any={run:{id:runId,episode_id:page.episode.id,user_id:user.id,model:JSON.stringify(selected),proofreader:JSON.stringify(selected),policy:JSON.stringify(policy)},
    series:page.series,episode:page.episode,user,signal:new AbortController().signal,authorize:async()=>{}};
  let confirmed=false, reviews=0;
  const call=(async(purpose:string,_system:string,_data:any,images:Buffer[],_schema:any,log:any)=>{
    if(purpose==='verify-region-overlay') return {regions:log.lineIds.map((id:string,index:number)=>({
      number:index+1,verdict:id===keeper?'complete':'cuts-lettering',reason:'Left edge cuts the first character'}))};
    if(purpose==='refit-region-box') return {x:.21,y:.15,w:.38,h:.11};
    assert.equal(purpose,'verify-overlapping-dialogue');
    assert.equal(images.length,2);
    reviews++;
    return {duplicate:confirmed,evidence:'One balloon with one utterance'};
  }) as any;
  const execute=()=>withDirector({runId,episodeId:page.episode.id,imageId:page.imageId},()=>checkRegionOverlay(ctx,page.imageId,call));
  await assert.rejects(execute(),/could not be refit/);
  assert.equal(reviews,1,"a wider refit must not repeat the same confirmation");
  assert.equal(getDoc<any>(`region:${copy}`,{}).data.renderEnabled,undefined);
  confirmed=true;
  await execute();
  const saved=getDoc<any>(`region:${copy}`,{}).data;
  assert.equal(saved.renderEnabled,false);
  assert.equal(saved.directorRenderingReview.duplicateOf,keeper);
  assert.equal((await listLines(page.episode.id)).length,2,"the draft remains available to review");
});

test("the glossary fallback requires a unique exact source pair and a misapplied translation", async () => {
  const { savedGlossaryCorrection }=await import('../src/lib/server/directorService');
  const glossary=[{source:'달빛 바람 숲',translation:'Wind Wood'}];
  const brief='**Title**\n- Original: 바람숲\n- English: **Wind Forest**';
  assert.equal(savedGlossaryCorrection('바람숲','Wind Wood',glossary,brief),'Wind Forest');
  assert.equal(savedGlossaryCorrection('달빛 바람 숲','Wind Wood',glossary,brief),undefined);
  assert.equal(savedGlossaryCorrection('바람숲','Other name',glossary,brief),undefined);
  assert.equal(savedGlossaryCorrection('바람숲','Wind Wood',glossary,brief+'\n- Original: 바람숲\n- English: Wind Grove'),undefined);
});

for (const [code, repair, detectionKind] of [
  ["misplaced-render", "geometry", "free"],
  ["duplicate_sfx", "render", undefined],
] as const) {
  test(`aligned crops verify ${code} before moving or hiding a real effect`, async () => {
    const page = await seedChapter(`free-effect-${code}`, 52);
    const doc = getDoc<any>(`region:${page.lineId}`, {});
    putDoc(page.episode.id, doc.id, { ...doc.data, detectionKind }, doc.revision);
    sqlite.prepare("UPDATE lines SET line_type='::',source='ドン',body='BANG!' WHERE id=?").run(page.lineId);
    const normal = respond;
    let checked = 0;
    respond = (purpose, data) => {
      if (purpose === "check-page") return { textChanges: false, findings: [{
        lineId: page.lineId, code, repair, message: "Unexpected effect above the panel", evidence: "Above the border",
      }] };
      if (purpose === "verify-effect-placement") {
        checked++;
        return { matches: true, evidence: "Source and English are both above this border" };
      }
      return normal(purpose, data);
    };
    try {
      const { runId } = await startDirector({ ...page, user, scope: "page", model: selected, tasks: ["typeset", "proof"] });
      await waitRun(runId);
      const result = await directorOverviewAsync(page.episode.id, runId);
      assert.equal(checked, 1, result.pages[0].detail);
      assert.equal(result.pages[0].findings.find(f => f.code === code)?.severity, "warning");
      assert.equal(requests.filter(r => r.purpose === "verify-effect-placement").at(-1)?.imageCount, 2);
      assert.notEqual(getDoc<any>(doc.id, {}).data.renderEnabled, false);
    } finally { respond = normal; }
  });
}

test("an empty free effect layout gets a wider centred shape without moving the source",async()=>{
  const page=await seedChapter('free-effect-empty',53);
  const doc=getDoc<any>(`region:${page.lineId}`,{});
  putDoc(page.episode.id,doc.id,{...doc.data,detectionKind:'free',polygon:undefined,style:{minSize:6,padding:2}},doc.revision);
  sqlite.prepare("UPDATE lines SET line_type='::',source='ドン',body='BOOM!',x=.45,y=.4,w=.04,h=.2 WHERE id=?").run(page.lineId);
  const {runId}=await startDirector({...page,user,scope:'page',model:selected,tasks:['typeset']});
  await waitRun(runId);
  const layout=getDoc<any>(doc.id,{}).data.layout;
  const result=await directorOverviewAsync(page.episode.id,runId);
  assert.ok(layout?.rows.length,result.pages[0].detail);
  assert.equal(layout.overflow,false);
  assert.ok(result.events.some(e=>e.kind==='lettering:widened'));
  assert.equal((await listLines(page.episode.id))[0].w,.04);
});

test("chapter consistency refits the saved proofreader title without translating it again", async () => {
  const page = await seedChapter("chapter-title", 54);
  const update = sqlite.prepare("UPDATE series SET glossary=? WHERE id=?");
  update.run(JSON.stringify([{ source: "달빛 바람 숲", translation: "Wind Wood" }]), page.series.id);
  const series = (await getSeries(page.series.id))!;
  sqlite.prepare("UPDATE lines SET source='바람숲',body='Wind Wood' WHERE id=?").run(page.lineId);
  const normal = respond;
  let reviewed = false, retranslated = false;
  proofreaderReply = mode => mode === "critique" ? "No visual defects." : "- Original: 바람숲\n- English: **Wind Forest**";
  respond = (purpose, data) => {
    if (purpose === "chapter-consistency") {
      reviewed = true;
      return { issues: [{ lineId: page.lineId, english: "", reason: "Glossary translation belongs to a different title." }] };
    }
    if (purpose === "correct-text") {
      if (reviewed && data.phase !== "critique") retranslated = true;
      return { textComplete: true, edits: [], reason: "No further changes.", sourceReviewLineIds: [] };
    }
    if (purpose === "check-page") return { textChanges: false, findings: [] };
    return normal(purpose, data);
  };
  try {
    const { runId } = await startDirector({ ...page, series, user, scope: "chapter", model: selected });
    await waitRun(runId);
    const result = await directorOverviewAsync(page.episode.id, runId);
    assert.equal(result.pages[0].state, "passed", result.pages[0].detail);
    assert.ok(reviewed);
    assert.equal(retranslated, false);
    assert.equal(result.events.filter(e=>e.kind==="proofreader:images" && e.detail.mode==="critique").length,1,
      "chapter terminology rechecks must not send old pages back to the proofreader");
    assert.equal((await listLines(page.episode.id))[0].body, "Wind Forest");
    assert.ok(getDoc<any>(`region:${page.lineId}`, {}).data.layout?.rows.length);
  } finally {
    respond = normal;
    update.run(JSON.stringify(page.series.glossary), page.series.id);
    proofreaderReply = undefined;
  }
});

test("issue review loads aligned previews and retries only the original chapter page", async () => {
  const { directorIssues, directorIssuePreview, retryDirectorIssue } = await import("../src/lib/server/directorService");
  const page = await seedChapter("issue-retry", 55);
  sqlite.prepare(`INSERT INTO images(id,episode_id,filename,original_name,sort_order,width,height,created_at,updated_at,page_number,caption)
    VALUES('issue-other',?,'missing.png','missing.png',1,100,100,1,1,2,'untouched')`).run(page.episode.id);
  const normal = respond;
  let checks = 0;
  respond = (purpose, data) => {
    if (purpose === "check-page") return {textChanges:false,findings:[]};
    if (purpose !== "chapter-consistency") return normal(purpose, data);
    checks++;
    return { issues: checks===1 ? [{lineId:page.lineId,english:"",reason:"Review spelling"}] : [] };
  };
  try {
    const {runId} = await startDirector({...page,user,scope:"chapter",model:selected,tasks:["typeset","proof"],imageIds:[page.imageId]});
    await waitRun(runId);
    const summary = directorIssues(page.episode.id);
    assert.equal(summary.active,null);
    assert.equal(summary.pages.length,1);
    assert.equal(summary.pages[0].findings[0].code,"chapter-consistency");
    assert.deepEqual(summary.pages[0].tasks,["typeset","proof"]);
    assert.equal(summary.pages[0].model,selected.model);
    assert.ok(!("events" in summary));
    const preview = await directorIssuePreview(page.series,page.episode,page.imageId,page.lineId);
    const sizes = await Promise.all([preview.raw,preview.rendered].map(async src=>{
      const {width,height} = await sharp(Buffer.from(src.split(",")[1],"base64")).metadata();
      return [width,height];
    }));
    assert.deepEqual(sizes[0],sizes[1]);
    await assert.rejects(directorIssuePreview(page.series,page.episode,page.imageId,"removed"),/unavailable/);
    const retry = (id:string) => retryDirectorIssue(page.series,page.episode,user,page.imageId,id);
    await assert.rejects(retry("old-run"),/result changed/);
    const changeModel = sqlite.prepare("UPDATE director_runs SET model=? WHERE id=?");
    changeModel.run(JSON.stringify({engine:"not-installed",model:"missing"}),runId);
    await assert.rejects(retry(runId));
    changeModel.run(JSON.stringify(selected),runId);
    const started = await retry(runId);
    assert.equal(directorIssues(page.episode.id).active?.id, started.runId);
    await assert.rejects(retry(runId), /already running|result changed/);
    assert.deepEqual(started.pageIds,[page.imageId]);
    const rerun = await waitRun(started.runId);
    assert.equal(rerun.state,"completed",rerun.message);
    assert.equal(checks,2);
    assert.deepEqual(JSON.parse(rerun.policy).tasks,["typeset","proof"]);
    assert.deepEqual(directorIssues(page.episode.id).pages,[]);
    assert.equal(sqlite.prepare("SELECT state FROM director_pages WHERE image_id='issue-other'").get(),undefined);
    await assert.rejects(retry(runId),/result changed/);
  } finally { respond = normal; }
});

test("empty localization pauses before later pages and resumes in raw then critique order with one thread", async () => {
  const { setLocalizeModel } = await import("../src/lib/server/localizeRaw");
  const { saveCapabilityResults } = await import("../src/lib/server/modelRegistryStore");
  const page = await seedChapter("ordered-chat", 56);
  const second = "ordered-chat-next";
  sqlite.prepare(`INSERT INTO images(id,episode_id,filename,original_name,sort_order,width,height,created_at,updated_at,page_number)
    SELECT ?,episode_id,filename,original_name,1,width,height,created_at,updated_at,2 FROM images WHERE id=?`).run(second,page.imageId);
  sqlite.prepare(`INSERT INTO lines(id,episode_id,image_id,body,line_type,status,placed,x,y,w,h,sort_order,updated_at,updated_by,source,source_state)
    VALUES('ordered-chat-other',?,?,'Hello','plain','none',1,.2,.2,.5,.3,0,1,'u','こんにちは','read')`).run(page.episode.id,second);
  for (const [from,to] of [[`page:${page.imageId}`,`page:${second}`],[`region:${page.lineId}`,"region:ordered-chat-other"]])
    putDoc(page.episode.id,to,getDoc<any>(from,{}).data,0);
  const row = createLocalHttpRow({name:"Ordered chat",slug:"ordered-chat-reader"});
  saveCapabilityResults(row.id, ["conversation","imageUnderstanding"].map(capability=>({
    capability,operation:capability,ok:true,outcome:"passed",fingerprint:"fixture",at:Date.now(),
  })) as any);
  setLocalizeModel(user,page.series,row.id);
  const {fitRegion} = await import("../src/lib/server/workflowService");
  for (const id of [page.lineId, "ordered-chat-other"])
    await fitRegion(page.series,page.episode,id,getDoc<any>("region:"+id,{}).revision);
  const upscaler = await localMaskFixture({upscale:true});
  const originalFetch = globalThis.fetch, normal = respond;
  const pages:string[] = [];
  respond = (purpose,data) => purpose==="check-page" ? {textChanges:false,findings:[]} : normal(purpose,data);
  globalThis.fetch = async (url,init) => {
    const payload = JSON.parse(String(init?.body||"{}"));
    if (payload.model!==row.slug) return originalFetch(url,init);
    const prompt = payload.messages.at(-1).content[0].text;
    pages.push(prompt.includes("Page 1") ? "one" : "two");
    assert.equal(payload.messages.filter((m:any)=>m.role==="user" && JSON.stringify(m.content).includes("ordered-chat, Page 1")).length,1);
    const content = pages.length<=3 ? "" : "こんにちは | Hello";
    return new Response(`data: ${JSON.stringify({choices:[{delta:{content}}]})}\n\ndata: [DONE]\n\n`,{headers:{"content-type":"text/event-stream"}});
  };
  try {
    const {runId} = await startDirector({...page,user,scope:"chapter",model:selected,
      policy:{tasks:["localize-raw","proof"],threads:1,repairCycles:1}});
    const paused=await waitRun(runId);
    assert.equal(paused.state,"paused",paused.message);
    assert.match(paused.message,/Page 1.*three attempts/);
    assert.deepEqual(pages,["one","one","one"]);
    await resumeDirector({...page,user,runId});
    const finished=await waitRun(runId);
    assert.equal(finished.state,"completed",finished.message);
    assert.equal((await directorOverviewAsync(page.episode.id,runId)).pages.filter(p=>p.state==="unresolved").length,0);
    assert.deepEqual(pages,["one","one","one","one","two"]);
    const sent = sqlite.prepare("SELECT image_id,detail FROM director_events WHERE run_id=? AND kind='proofreader:images' ORDER BY id").all(runId) as any[];
    assert.deepEqual(sent.map(e=>[e.image_id,JSON.parse(e.detail).mode]),[
      [page.imageId,"raw"],[page.imageId,"raw"],[page.imageId,"critique"],[second,"raw"],[second,"critique"],
    ]);
  } finally {globalThis.fetch=originalFetch;respond=normal;upscaler.restore();}
});

test("Director recovers on the third answer after a malformed HTTP body and an invalid region ID",async()=>{
  const saved=globalThis.fetch;
  const prompts:any[]=[];
  globalThis.fetch=async (_url,init)=>{
    const payload=JSON.parse(String(init?.body));
    prompts.push(JSON.parse(payload.messages[1].content[0].text));
    if(prompts.length===1) return new Response("{");
    const lineId=prompts.length===2?"wrong":"target";
    return Response.json({choices:[{message:{content:JSON.stringify({edits:[{lineId}]})}}]});
  };
  try {
    const {objectSchema}=await import("../src/lib/server/directorModel");
    const call=directorModel(selected,directorPolicy(),new AbortController().signal);
    const schema=objectSchema({edits:{type:"array",items:objectSchema({lineId:{type:"string",enum:["target"]}})}});
    assert.deepEqual(await call("repair-ids","Test",{},[],schema),{edits:[{lineId:"target"}]});
    assert.equal(prompts.length,3);
    assert.match(prompts[2].correction,/edits.*target/);
  } finally {globalThis.fetch=saved;}
});

test("an invalid evidence quote and wrong ID share the retry limit and reuse one critique", async () => {
  const page = await seedChapter("mixed-response-errors",57);
  const normal = respond;
  let checks = 0;
  respond = (purpose,data) => {
    if (purpose!=="check-page") return normal(purpose,data);
    checks++;
    if (checks===2) assert.match(data.responseCorrection,/verbatim/);
    if (checks===3) return {textChanges:false,findings:[]};
    return {textChanges:false,findings:[{
      code:"translation",lineId:checks===1?page.lineId:"unrelated",repair:"text",
      message:"Incorrect wording",evidence:"The reviewer never said this",
    }]};
  };
  try {
    const {runId} = await startDirector({...page,user,scope:"page",model:selected,tasks:["typeset","proof"]});
    await waitRun(runId);
    const result = await directorOverviewAsync(page.episode.id,runId);
    assert.equal(result.pages[0].state,"partial",result.pages[0].detail);
    assert.equal(checks,3);
    assert.equal(result.events.filter(e=>e.kind==="proofreader:images").length,1);
    assert.deepEqual(result.events.filter(e=>e.kind==="retry").map(e=>e.detail.attempt),[2,3]);
    assert.equal((await listLines(page.episode.id))[0].body,"Hello");
  } finally { respond=normal; }
});

test("Director compares both crops before excluding a truncated machine reading and keeps its original OCR", async () => {
  const page = await seedChapter("proofreader-fragment", 60);
  const part = await addDubiousDetection(page);
  sqlite.prepare("UPDATE lines SET x=.204,y=.21,w=.21,h=.27,source='こんにも',source_state='read' WHERE id=?").run(part);
  for (const id of [page.lineId, part]) {
    const doc = getDoc<any>(`region:${id}`, {});
    putDoc(page.episode.id, doc.id, { ...doc.data, polygon: undefined, bubbleBounds: {x:.1,y:.1,w:.8,h:.6},
      detectionProvenance: { backend: "fixture" } }, doc.revision);
  }
  await savedRawProofread(page, `Region ${page.lineId}: Original source: こんにちは; English: Hello`);
  const normal = respond, start = proofreaderRequests.length;
  proofreaderReply = (mode) => mode === "follow-up" ? "DUPLICATE" : "No changes needed.";
  respond = (purpose, data) => {
    if (purpose !== "correct-text") return normal(purpose, data);
    assert.doesNotMatch(data.priorProofread, /DUPLICATE/, "a pair-specific answer cannot be reused as evidence about another region");
    if (!data.regions.some((r: any) => r.id === part)) return normal(purpose, data);
    return { textComplete: true, sourceReviewLineIds: [], reason: "A fragment of the other reading", edits: [],
      exclusions: [{ lineId: part, verdict: "duplicate", duplicateOf: page.lineId, evidence: "こんにちは" }] };
  };
  try {
    const { overview } = await runPage(page);
    assert.equal(overview.pages[0].state, "passed", overview.pages[0].detail);
    const follow = proofreaderRequests.slice(start).filter((request) => request.mode === "follow-up");
    assert.equal(follow.length, 1);
    assert.equal(follow[0].mode, "follow-up");
    assert.equal(follow[0].imageCount, 3, "whole page and both raw crops");
    assert.match(follow[0].prompt, /DUPLICATE/);
    const saved = getDoc<any>(`region:${part}`, {}).data;
    assert.equal(saved.renderEnabled, false);
    assert.equal(saved.directorRenderingReview.duplicateOf, page.lineId);
    assert.equal((await listLines(page.episode.id)).find((line) => line.id === part)?.source, "こんにも");
  } finally { respond = normal; proofreaderReply = undefined; }
});

test("the duplicate verdict must be an affirmative answer, not a quote or a denial", async () => {
  const { duplicateComparisonAnswer } = await import("../src/lib/server/directorAutomation");
  assert.equal(duplicateComparisonAnswer(" **DUPLICATE**. "), true);
  assert.equal(duplicateComparisonAnswer("Not a duplicate."), false);
  assert.equal(duplicateComparisonAnswer("If so, reply with the single word DUPLICATE."), false);
  assert.equal(duplicateComparisonAnswer("DUPLICATE? Uncertain."), false);
});

test("nested caption detections are compared before fitting, with independent guides when uncertain", async () => {
  const { checkRegionOverlay } = await import("../src/lib/server/directorAutomation");
  const { directorPolicy } = await import("../src/lib/director");
  const page = await seedChapter("nested-caption", 61);
  const part = await addDubiousDetection(page);
  sqlite.prepare("UPDATE lines SET x=.07,y=.79,w=.88,h=.13,source='abcdef ghijk lmnop',body='' WHERE id=?").run(page.lineId);
  sqlite.prepare("UPDATE lines SET x=.36,y=.795,w=.48,h=.117,source='cdef lmn',source_state='read',line_type='thought' WHERE id=?").run(part);
  for (const id of [page.lineId, part]) {
    const doc = getDoc<any>(`region:${id}`, {});
    putDoc(page.episode.id, doc.id, { detectionKind: id === part ? "bubble" : "free", detectionProvenance: { backend: "fixture" } }, doc.revision);
  }
  const runId = createJob(page.episode.id, "director", {});
  const policy = JSON.stringify(directorPolicy({ tasks: ["regions"] }));
  sqlite.prepare("INSERT INTO director_runs(id,episode_id,user_id,scope,model,proofreader,state,page_ids,created_at,updated_at,version,policy) VALUES(?,?,?,'page',?,?,'running',?,1,1,19,?)")
    .run(runId, page.episode.id, user.id, JSON.stringify(selected), JSON.stringify(selected), JSON.stringify([page.imageId]), policy);
  const ctx: any = { run: { id: runId, policy }, series: page.series, episode: page.episode, user, signal: new AbortController().signal, authorize: async () => {} };
  let confirmed = false;
  const checked: string[] = [];
  const call = (async (purpose: string, _system: string, _data: any, images: Buffer[], _schema: any, log: any) => {
    if (purpose === "verify-overlapping-dialogue") {
      assert.equal(images.length, 2);
      checked.push("compare");
      return { duplicate: confirmed, evidence: "The smaller crop is the middle of the same two rows." };
    }
    assert.equal(purpose, "verify-region-overlay");
    assert.equal(log.lineIds.length, 1, "never stack confusing overlapping guides");
    checked.push(log.lineIds[0]);
    return { regions: [{ number: 1, verdict: "complete", reason: "All strokes inside." }] };
  }) as any;
  const execute = () => withDirector({ runId, episodeId: page.episode.id, imageId: page.imageId }, () => checkRegionOverlay(ctx, page.imageId, call));
  await execute();
  assert.deepEqual(checked, ["compare", page.lineId, part]);
  assert.equal(getDoc<any>(`region:${part}`, {}).data.renderEnabled, undefined);
  checked.length = 0;
  sqlite.prepare("UPDATE lines SET source_by='manual' WHERE id=?").run(part);
  confirmed = true;
  await execute();
  assert.deepEqual(checked, [page.lineId, part], "a manual reading cannot be suppressed");
  checked.length = 0;
  sqlite.prepare("UPDATE lines SET source_by='fixture' WHERE id=?").run(part);
  await execute();
  assert.deepEqual(checked, ["compare", page.lineId]);
  assert.equal(getDoc<any>(`region:${part}`, {}).data.directorRenderingReview.duplicateOf, page.lineId);
});

test("QA resolves numbered proofreader citations and exact nonconsecutive lines, rejecting unsupported evidence", async () => {
  const { critiqueEvidence } = await import("../src/lib/server/directorAutomation");
  const lines = ["Final wording", "Bubble 1:", "The tide is turning.", "Bubble 2:", "Let's sail!"];
  assert.equal(critiqueEvidence(lines, "[L5]"), lines[4]);
  assert.equal(critiqueEvidence(lines, "[L8]"), undefined);
  assert.equal(critiqueEvidence(lines, "Final wording\nBubble 2:\nLet's sail!"), "Final wording\n…\nBubble 2:\nLet's sail!");
  assert.equal(critiqueEvidence(lines, "[L1] Final wording\n...\n[L5] Let's sail!"), "Final wording\n…\nLet's sail!");
  assert.equal(critiqueEvidence(lines, "[L5] Let's run!"), undefined);
  assert.equal(critiqueEvidence(lines, "[L5]\n[L3]"), undefined);
  assert.equal(critiqueEvidence(lines, "Final wording\nBubble 2:\nLet's run!"), undefined);
  assert.equal(critiqueEvidence(lines, "Let's sail!\nBubble 1:"), undefined);
});

for (const saved of [false, true]) {
  test(`Director distributes a ${saved ? "previously duplicated" : "new combined"} translation without hiding dialogue`, async () => {
    const page = await seedChapter(`distribute-${saved}`, 58);
    const second = await addDubiousDetection(page, { separate: true });
    const parts = ["LOOK HOW FAR", "WE'VE COME!"];
    const sentence = parts.join(" ");
    sqlite.prepare("UPDATE lines SET source='ここまで',source_state='read',body=? WHERE id=?")
      .run(saved ? sentence : "This far!", second);
    if (saved) sqlite.prepare("UPDATE lines SET body=? WHERE id=?").run(sentence, page.lineId);
    const normal = respond;
    let checks = 0, splits = 0;
    const critique = `Final wording\nBubble 1:\nLook!\nBubble 2:\nThis far!\nCombine across both bubbles:\n${sentence}`;
    proofreaderReply = mode => mode === "critique" ? critique :
      `こんにちは | ${saved ? sentence : "Hello"}\nここまで | ${saved ? sentence : "This far!"}`;
    respond = (purpose, data) => {
      if (purpose === "check-page") {
        if (++checks > 1) return { textChanges: false, findings: [] };
        assert.match(data.critique, /\[L7\] LOOK HOW FAR/);
        if (saved) return { textChanges: false, findings: [{
          lineId: second, code: "duplicate-region", repair: "render",
          message: "Hide the repeated translation", evidence: "The second line repeats the first",
        }] };
        return { textChanges: true, findings: [
          { lineId: page.lineId, code: "translation", repair: "text", message: "Combine", evidence: "[L7]" },
          { lineId: second, code: "translation", repair: "text", message: "Use the recommendation", evidence: "Final wording\nBubble 2:\nThis far!" },
        ] };
      }
      if (purpose === "correct-text" && data.phase === "critique")
        return { textComplete: true, sourceReviewLineIds: [], reason: "Combined translation",
          edits: saved ? [] : [page.lineId, second].map(lineId => ({ lineId, source: null, english: sentence, reason: "Apply combined sentence" })) };
      if (purpose === "split-dialogue") {
        assert.deepEqual(data.bubbles.map((item:any) => item.id), [page.lineId, second]);
        assert.equal(data.sentence, sentence);
        if (++splits === 1) return { parts: ["LOOK", "WE'VE COME!"] };
        assert.match(data.responseCorrection, /each word exactly once/);
        return { parts };
      }
      return normal(purpose, data);
    };
    try {
      const result = await runPage(page);
      assert.equal(result.overview.pages[0].state, "passed", result.overview.pages[0].detail);
      assert.equal(checks, 2);
      assert.equal(splits, 2);
      const lines = await listLines(page.episode.id);
      assert.deepEqual(lines.map(line => line.body), parts);
      for (const line of lines) assert.notEqual(getDoc<any>(`region:${line.id}`, {}).data.renderEnabled, false);
      assert.equal(result.overview.events.filter(event => event.kind === "critique" && event.detail.mode === "critique").length, 1);
    } finally {
      respond = normal;
      proofreaderReply = undefined;
    }
  });
}

test("missing English on an active region goes to lettering repair", async () => {
  const page = await seedChapter("missing-render", 59);
  const normal = respond;
  let checks = 0, repairs = 0;
  respond = (purpose, data) => {
    if (purpose === "check-page" && ++checks === 1)
      return { textChanges: false, findings: [{
        lineId: page.lineId, code: "missing_english", repair: "render",
        message: "Title blends into the background", evidence: "Title is unreadable",
      }] };
    if (purpose === "repair-lettering") {
      repairs++;
      return { needsGeometry: false, needsClassification: false, edits: [{
        lineId: page.lineId, reason: "Make the title stand out", style: {
          fontId: null, size: null, leading: null, padding: null, align: null, emphasis: null,
          rotation: null, outlineWidth: 2, fill: null, outline: null,
        },
      }] };
    }
    return normal(purpose, data);
  };
  try {
    const result = await runPage(page);
    assert.equal(result.overview.pages[0].state, "passed", result.overview.pages[0].detail);
    assert.equal(checks, 2);
    assert.equal(repairs, 1);
    assert.notEqual(getDoc<any>(`region:${page.lineId}`, {}).data.renderEnabled, false);
  } finally { respond = normal; }
});
