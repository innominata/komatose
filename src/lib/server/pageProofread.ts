import { localizeRegionCrops } from './localizeCrops';
import { fontReaderHints, fontReaderPrompt } from './fontReaderHints';
import type { SessionUser } from './auth';
import { chapterName, localizeConversation, localizeReply, localizePrompt, resolveLocalizeChat } from './localizeRaw';
import { lockConversation } from './chatService';
import sharp from 'sharp';
import type { Episode, OcrLang, Series } from '../types';
import type { TaskEngine } from '../aiTasks';
import { isProofreaderId, proofreaderLabel, type ProofreaderId } from '../proofreaders';
import {
  proofreadAttach,
  unwrapProofreadCritique,
  type ProofreadCursor,
  type PageProofreadSnapshot,
  currentRawProofread,
} from '../pageProofread';
import { regionAiSettings } from '../regionAi';
import { rowHasOperation } from '../modelRegistry';
import { resolveLiveAssistant } from './assistantRoute';
import { preferences } from './workflowService';
import { advisoryModel, validateModel } from './regionAi';
import { proofreaderStatus } from './proofreadService';
import { proofreadWithService } from './proofreadService';
import { capturePageImages } from './pageImages';
import { applyCensors, pageCensors } from './censor';
import { createJob, updateJob, runWithJob, listJobs, pageResult } from './jobs';
import { directorAsset, directorContext, directorEvent } from './directorAudit';
import { readAsset, storeAsset, WorkflowError, getDoc } from './workflowStore';
import { loadChapterPack, formatChapterScript } from './proofread';
import { listImages, listLines, listComments } from './queries';
import { pageStepStamp, type PageData, type RegionData } from '../workflow';

export const PAGE_PROOFREAD_SYSTEM = `You are a Japanese/Korean scanlation proofreader and lettering editor. Compare two images of the SAME page: image 1 is the raw source lettering; image 2 is the current English typeset version. Critique translation accuracy, missing or invented meaning, omitted text/SFX, speaker/reading order, character voice, English grammar and punctuation, and visible typesetting problems (fit, clipping, line breaks, font choice, contrast, placement, cleaning remnants). Identify issues by panel/bubble position and quote the relevant text when legible. Distinguish clear errors from uncertain readings and stylistic preferences. Give practical corrections and priorities. Do not claim unreadable details as facts. The editor will make changes manually; do not edit files or use tools. Return JSON with one critique string, using readable paragraphs and bullets.`;
export const PAGE_PROOFREAD_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['critique'],
  properties: { critique: { type: 'string' } },
};
export const PAGE_PROOFREAD_FOLLOWUP_SYSTEM = `You are a Japanese/Korean scanlation proofreader and lettering editor continuing a conversation about the same page. The editor is asking a follow-up. Answer the follow-up directly. Quote the relevant lettering when you refer to it. Do not edit files or use tools. Return JSON with one critique string, using readable paragraphs and bullets.`;
export function rawProofreadSystem(lang: OcrLang): string {
  const language = lang === 'korean' ? 'Korean' : 'Japanese';
  return `You are a ${language} scanlation proofreader. Read the raw page image and give the exact ${language} source and a natural localized English line for every piece of lettering, including SFX. Be concise: follow the requested line format exactly, with no commentary, positions, speakers or headings beyond it. Do not claim unreadable details as facts. Return JSON with one critique string.`;
}

const runtime = globalThis as typeof globalThis & {
  __scanPageProofreads?: Map<string, AbortController>;
  __scanProofreadCursor?: ProofreadCursor;
  __scanProofreadCursors?: Partial<Record<ProofreaderId, ProofreadCursor>>;
};
const active = runtime.__scanPageProofreads ??= new Map();
const cursors = runtime.__scanProofreadCursors ??= {};
const activeBatches = new Map<string, { abort: AbortController; childId?: string }>();

export function cancelPageProofread(jobId: string) { active.get(jobId)?.abort(); }
export function cancelChapterRawProofread(jobId: string) {
  const batch = activeBatches.get(jobId);
  batch?.abort.abort();
  if (batch?.childId) cancelPageProofread(batch.childId);
}

export function proofreadCursor() {
  return runtime.__scanProofreadCursor ?? cursors['proofreader-a'];
}

export function proofreaderCursor(engine: string) {
  return isProofreaderId(engine) ? cursors[engine] : undefined;
}

/**
 * Ids that start with `proofreader-` are the service's names, but a saved model
 * can reuse that shape (a local row called `proofreader-fixture`). Only a row
 * the registry marks as a proofreader talks to the proofreading service.
 */
function serviceProofreader(engine: string): ProofreaderId | null {
  if (!isProofreaderId(engine)) return null;
  try {
    if (resolveLiveAssistant(engine).row.access !== 'proofreader') return null;
  } catch {
    /* No row to contradict the id, so the service still owns it. */
  }
  return engine;
}

export function rememberProofread(engine: ProofreaderId, imageId: string, conversation = "") {
  const cursor = { imageId, conversation };
  cursors[engine] = cursor;
  if (engine === 'proofreader-a') runtime.__scanProofreadCursor = cursor;
}

export function resetProofreadCursor() {
  runtime.__scanProofreadCursor = undefined;
  delete cursors['proofreader-a'];
}

export function resetProofreadCursorFor(engine?: ProofreaderId) {
  if (!engine) {
    runtime.__scanProofreadCursor = undefined;
    for (const key of Object.keys(cursors) as ProofreaderId[]) delete cursors[key];
    return;
  }
  delete cursors[engine];
  if (engine === 'proofreader-a') runtime.__scanProofreadCursor = undefined;
}

function runningProofread(episodeId: string, imageId: string) {
  return listJobs(episodeId).some(j => j.kind === 'page-proofread' && j.payload.imageId === imageId &&
    ['running', 'queued', 'cancelling'].includes(j.state));
}

async function pageProofreadApiPrompt(seriesId: string, episodeId: string, imageId: string, pageLabel: string, mode: 'raw' | 'critique' = 'critique') {
  if (mode === 'raw') {
    // Number regions as the canvas does (every region on the page, in sort order) so [3] here is region 3 there.
    const regions=(await listLines(episodeId)).filter(line=>line.imageId===imageId)
      .map((line,i)=>({n:i+1,box:[line.x,line.y,line.w,line.h],ignored:line.sourceState==='ignored'}))
      .filter(r=>!r.ignored).map(({n,box})=>({n,box}));
    return `${pageLabel}. Image 1: RAW source. Read the image, not an old draft.
Regions (n = region number; box = normalized [x, y, w, h]): ${JSON.stringify(regions)}

Reply in exactly this format, plain text, nothing else:
[n] source | Localized English
- One line per region that contains lettering, in region-number order. Join a bubble's lines with spaces. Keep the source's punctuation (ellipses, !, ?).
- A region with no lettering: [n] (none)
Then, if there is lettering outside every region (including SFX), add:
Unboxed:
[where on the page] source | Localized English
Then, only if you are unsure of any reading, add:
Uncertain: [n or where] — what is unclear, in one sentence.`;
  }
  const pack = await loadChapterPack({ seriesId, episodeId });
  const pageScript = formatChapterScript(pack.items.filter((_, i) => pack.targets[i].imageId === imageId));
  return `${pageLabel}. Image 1: RAW source. Image 2: WORKING TYPESET English. Critique this captured version.\n\nCanonical series names and terms:\n${pack.seriesGlossary}\n\nSaved page script with human-assigned speakers (speaker is not necessarily the person addressed):\n${pageScript}`;
}

/** Censor boxes are burned in again here, so a snapshot captured before they were drawn is covered too. */
async function jpegBuffers(hashes: string[], imageId?: string) {
  const censors = imageId ? pageCensors(imageId) : [];
  return Promise.all(hashes.map(async hash =>
    sharp(await applyCensors(await readAsset(hash), censors)).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer()));
}

async function storeJpegs(buffers: Buffer[]) {
  return Promise.all(buffers.map(async bytes =>
    storeAsset(await sharp(bytes).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer())));
}

function beginJob(episodeId: string, payload: Record<string, unknown>, conversationId?: string) {
  const releaseChat = conversationId ? lockConversation(conversationId) : undefined;
  try {
    const id = createJob(episodeId, 'page-proofread', payload);
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(15 * 60_000)]);
    active.set(id, abort);
    return { id, abort, signal, releaseChat };
  } catch (error) { releaseChat?.(); throw error; }
}

async function runServiceProofread(opts: {
  proofreader: ProofreaderId;
  images: Buffer[];
  prompt?: string;
  followUp?: boolean;
  signal: AbortSignal;
  mode?: 'raw' | 'critique';
}) {
  return proofreadWithService({
    proofreader: opts.proofreader,
    mode: opts.mode ?? 'critique',
    images: opts.images,
    prompt: opts.prompt,
    followUp: opts.followUp,
    abort: opts.signal,
  });
}

export function runPageProofread(opts: { series: Series; episode: Episode; imageId: string;
  model?: TaskEngine; snapshot?: PageProofreadSnapshot; mode?: 'raw' | 'critique'; localizeUser?: SessionUser }) {
  const localization = opts.localizeUser ? localizeConversation(opts.localizeUser, opts.series) : undefined;
  const model = localization ? { engine: localization.row.id, model: localization.row.slug } : validateModel(opts.model ?? regionAiSettings(preferences(opts.episode.id, opts.series.id).regionAi).proofread);
  const mode = opts.localizeUser || opts.mode === 'raw' ? 'raw' : 'critique';
  if (mode === 'raw' && !localization && !serviceProofreader(model.engine)) {
    const row = resolveLiveAssistant(model.engine, model.model).row;
    if (!rowHasOperation(row, 'vision') || !rowHasOperation(row, 'proofreadEnglish'))
      throw new WorkflowError('Proofread Raw needs a vision model that can proofread English.');
  }
  if (!opts.imageId) throw new WorkflowError('Select a page');
  if (runningProofread(opts.episode.id, opts.imageId))
    throw new WorkflowError('This page is already being proofread. Open its job to view progress.', 409);
  const { id, abort, signal, releaseChat } = beginJob(opts.episode.id, { imageId: opts.imageId, ...model, mode,
    ...(localization ? { method: 'localize', conversationId: localization.conversation.id } : {}) }, localization?.conversation.id);
  updateJob(id, 'running', { message: mode === 'raw' ? 'Capturing raw image…' : 'Capturing raw and typeset images…' });
  const completion = runWithJob({ jobId: id, imageId: opts.imageId, step: 'page-proofread', ...model }, async () => {
    try {
      let snapshot = opts.snapshot;
      let localizationRegions: Awaited<ReturnType<typeof listLines>> | undefined;
      let fontReaderText = '';
      if (!snapshot) {
        const capture = await capturePageImages(opts.series, opts.episode, opts.imageId, mode !== 'raw');
        signal.throwIfAborted();
        if (localization) localizationRegions = capture.page.regions.map(r => r.line);
        const [raw, typeset] = await Promise.all([storeAsset(capture.raw), capture.typeset ? storeAsset(capture.typeset) : undefined]);
        snapshot = { raw, typeset, capturedAt: capture.capturedAt, imageId: opts.imageId,
          script:capture.page.regions.filter(r=>r.line.sourceState!=='ignored'&&r.data.renderEnabled!==false).map(r=>({id:r.line.id,source:r.line.source||'',english:r.line.body})),
          pageLabel: `Page ${capture.page.image.pageNumber ?? capture.page.image.sortOrder + 1}` };
      }
      const images: Buffer[] = await jpegBuffers(mode === 'raw' ? [snapshot.raw] : [snapshot.raw, snapshot.typeset!], opts.imageId);
      if (localization) {
        const scriptIds = snapshot.script && new Set(snapshot.script.map(r => r.id));
        const regions = localizationRegions ?? (await listLines(opts.episode.id)).filter(line =>
          line.imageId === opts.imageId && (!scriptIds || scriptIds.has(line.id)));
        const previous = listJobs(opts.episode.id).filter(job => job.payload.imageId === opts.imageId &&
          !(job.progress?.pageGeometry as { stale?: boolean } | undefined)?.stale)
          .map(job => job.progress?.snapshot as PageProofreadSnapshot | undefined)
          .filter((saved): saved is PageProofreadSnapshot => !!saved);
        const crops = await localizeRegionCrops(await readAsset(snapshot.raw), regions, signal, pageCensors(opts.imageId),
          (done, total) => updateJob(id, 'running', { message: `Loading or upscaling region crops ${done}/${total}…` }),
          undefined, { episodeId: opts.episode.id, imageId: opts.imageId, previous });
        snapshot = { ...snapshot, regionCrops: await Promise.all(crops.map(async crop => ({ lineId: crop.lineId, key: crop.key, hash: crop.hash ?? await storeAsset(crop.image) }))) };
        images.push(...crops.map(crop => crop.image));
        // The series' font reader reads the same censored page, and its text goes with the close-ups.
        const cropLineIds = crops.map(crop => crop.lineId);
        if (crops.length) {
          updateJob(id, 'running', { message: 'Reading regions with the series font reader…' });
          const hints = await fontReaderHints({ seriesId: opts.series.id, episodeId: opts.episode.id,
            raw: await applyCensors(await readAsset(snapshot.raw), pageCensors(opts.imageId)),
            regions: regions.filter(region => cropLineIds.includes(region.id)),
            lang: preferences(opts.episode.id, opts.series.id).lang, signal });
          if (hints) {
            fontReaderText = fontReaderPrompt(hints, cropLineIds, `${chapterName(opts.episode.title)}, ${snapshot.pageLabel}`);
            snapshot = { ...snapshot, fontReader: hints };
          }
        }
      }
      const director = directorContext();
      signal.throwIfAborted();
      const site = serviceProofreader(model.engine);
      const conversation = site
        ? (await proofreaderStatus(site)).context
        : '';
      const attach = site && mode === 'critique'
        ? proofreadAttach(opts.imageId, conversation, proofreaderCursor(site))
        : 'both';
      const followUp = mode === 'critique' && attach === 'typeset';
      if (director) {
        const sent = await Promise.all((followUp ? [images[1]] : images).map(storeAsset));
        for (const hash of sent) directorAsset(director.runId, hash);
        for (const hash of [snapshot.raw, ...(mode === 'raw' ? [] : [snapshot.typeset!])]) directorAsset(director.runId, hash);
        directorEvent(director.runId, director.episodeId, opts.imageId, 'proofreader:images', {
          mode, raw: snapshot.raw, typeset: mode === 'raw' ? undefined : snapshot.typeset,
          sent, capturedAt: snapshot.capturedAt, followUp,
        });
      }
      updateJob(id, 'running', { snapshot, followUp, message: site
        ? followUp
          ? `Sending updated typeset as a ${proofreaderLabel(site)} follow-up…`
          : `Waiting on ${proofreaderLabel(site)}…`
        : mode === 'raw' ? 'Proofreader is reading the raw image…' : 'Proofreader is comparing both images…' });
      // Standard raw reading includes region numbers; localization uses the continuing chat.
      // Rendered critique keeps the proofreading service's usual image workflow.
      const result = (localization
        ? await localizeReply(opts.localizeUser!, localization.conversation.id,
            [localizePrompt(preferences(opts.episode.id, opts.series.id).lang, opts.episode.title, snapshot.pageLabel, localization.conversation.id), fontReaderText].filter(Boolean).join('\n\n'),
            await Promise.all(images.map(async (image, i) => ({ id: await storeAsset(image), mime: i === 0 ? 'image/jpeg' : 'image/png' }))), signal, opts.series,
            (message) => updateJob(id, 'running', { message }))
        : site
        ? await runServiceProofread({
            proofreader: site,
            images: followUp ? [images[1]] : images,
            followUp,
            mode,
            ...(mode==='raw' ? {prompt:await pageProofreadApiPrompt(opts.series.id,opts.episode.id,opts.imageId,snapshot.pageLabel,mode)} : {}),
            signal,
          })
        : await advisoryModel(model, mode === 'raw'
            ? rawProofreadSystem(preferences(opts.episode.id, opts.series.id).lang)
            : PAGE_PROOFREAD_SYSTEM,
            await pageProofreadApiPrompt(opts.series.id, opts.episode.id, opts.imageId, snapshot.pageLabel, mode), images, signal, PAGE_PROOFREAD_SCHEMA)
      ) as { critique?: unknown; notice?: string };
      signal.throwIfAborted();
      const critique = localization ? String(result?.critique || '') : unwrapProofreadCritique(String(result?.critique || ''));
      if (!critique) throw new WorkflowError('The proofreader returned no critique. Retry from Jobs.');
      if (site && mode === 'critique') rememberProofread(site, opts.imageId, conversation);
      updateJob(id, 'completed', { critique, message: result.notice || 'Critique saved · open it again from Jobs' });
    } catch (error) {
      updateJob(id, abort.signal.aborted ? 'cancelled' : 'failed', { message: abort.signal.aborted ? 'Cancelled' : 'Proofreading failed' },
        error instanceof Error ? error.message : String(error));
    } finally { active.delete(id); releaseChat?.(); }
  });
  return { jobId: id, completion };
}

export function startPageProofread(opts: Parameters<typeof runPageProofread>[0]) {
  return { jobId: runPageProofread(opts).jobId };
}

/** Unfinished Review pages with regions; `proofread` lists those already holding a current raw reply. */
export async function chapterRawProofreadPages(episodeId: string): Promise<string[]> {
  return (await chapterRawProofreadPlan(episodeId)).pending;
}

export async function chapterRawProofreadPlan(episodeId: string, localize = false): Promise<{ pending: string[]; proofread: string[] }> {
  const unfinished = localize ? (await listImages(episodeId)).map(image => image.id) : await unfinishedReviewPages(episodeId);
  const jobs = listJobs(episodeId);
  // Like the Director, a page with a current Proofread Raw reply is not read again.
  const proofread = unfinished.filter(id => currentRawProofread(jobs, id));
  return { pending: unfinished.filter(id => !proofread.includes(id)), proofread };
}

async function unfinishedReviewPages(episodeId: string): Promise<string[]> {
  const [images, lines, comments] = await Promise.all([
    listImages(episodeId), listLines(episodeId), listComments(episodeId),
  ]);
  return images.filter(image => {
    const pageLines = lines.filter(line => line.imageId === image.id);
    if (!pageLines.length) return false;
    const page = getDoc<PageData>(`page:${image.id}`, {}).data;
    const lineIds = new Set(pageLines.map(line => line.id));
    const regions = pageLines.map(line => ({ id: line.id, data: getDoc<RegionData>(`region:${line.id}`, {}).data }));
    return page.completed?.review !== pageStepStamp('review', page, pageLines,
      comments.filter(comment => lineIds.has(comment.lineId)), regions);
  }).map(image => image.id);
}

export async function startChapterRawProofread(opts: { series: Series; episode: Episode; model?: TaskEngine;
  imageIds?: string[]; completedIds?: string[]; localizeUser?: SessionUser }) {
  const localization = opts.localizeUser ? localizeConversation(opts.localizeUser, opts.series) : undefined;
  const plan = await chapterRawProofreadPlan(opts.episode.id, !!localization);
  const requested = opts.imageIds ? new Set(opts.imageIds) : null;
  const completed = new Set(opts.completedIds ?? []);
  const imageIds = plan.pending.filter(id => (!requested || requested.has(id)) && !completed.has(id));
  const skipped = plan.proofread.filter(id => !requested || requested.has(id)).length;
  if (!imageIds.length && localization) throw new WorkflowError(skipped ? 'Every chapter page already has a raw reply. Open a page to localize it again.' : 'No chapter pages to localize.', 400);
  if (!imageIds.length) throw new WorkflowError(skipped
    ? `All ${skipped} unfinished Review page${skipped === 1 ? ' already has' : 's already have'} a raw proofreading reply. Open a page's Replies tab, or proofread one page again from its Review toolbar.`
    : 'No unfinished Review pages with regions to proofread.', 400);
  const model = localization ? { engine: localization.row.id, model: localization.row.slug } : validateModel(opts.model ?? regionAiSettings(preferences(opts.episode.id, opts.series.id).regionAi).proofread);
  if (!localization && !serviceProofreader(model.engine)) {
    const row = resolveLiveAssistant(model.engine, model.model).row;
    if (!rowHasOperation(row, 'vision') || !rowHasOperation(row, 'proofreadEnglish'))
      throw new WorkflowError('Proofread Raw needs a vision model that can proofread English.');
  }
  if (listJobs(opts.episode.id).some(job => job.kind === 'page-proofread-batch' &&
    ['running', 'queued', 'cancelling'].includes(job.state)))
    throw new WorkflowError('A chapter Raw proofreading batch is already running.', 409);
  const jobId = createJob(opts.episode.id, 'page-proofread-batch', { imageIds, ...model, mode: 'raw', ...(localization ? { method: 'localize', conversationId: localization.conversation.id } : {}) });
  const batch = { abort: new AbortController(), childId: undefined as string | undefined };
  activeBatches.set(jobId, batch);
  for (const imageId of imageIds) pageResult(jobId, imageId, 'queued');
  updateJob(jobId, 'running', { completed: 0, total: imageIds.length, message: 'Waiting to proofread first page…' });
  void runWithJob({ jobId, step: 'page-proofread-batch', ...model }, async () => {
    let done = 0;
    let currentImageId = '';
    try {
      for (const imageId of imageIds) {
        if (batch.abort.signal.aborted) break;
        currentImageId = imageId;
        pageResult(jobId, imageId, 'running');
        updateJob(jobId, 'running', { completed: done, total: imageIds.length,
          message: `Waiting for page ${done + 1} of ${imageIds.length}…` });
        const child = runPageProofread({ series: opts.series, episode: opts.episode, imageId, model, mode: 'raw', localizeUser: opts.localizeUser });
        batch.childId = child.jobId;
        await child.completion;
        batch.childId = undefined;
        const result = listJobs(opts.episode.id).find(job => job.id === child.jobId);
        if (result?.state !== 'completed') {
          pageResult(jobId, imageId, result?.state || 'failed', result?.error || null);
          if (batch.abort.signal.aborted) break;
          throw new WorkflowError(result?.error || 'Page proofreading failed. Retry unfinished work from Jobs.');
        }
        pageResult(jobId, imageId, 'completed');
        currentImageId = '';
        done++;
        updateJob(jobId, 'running', { completed: done, total: imageIds.length,
          message: `${done} of ${imageIds.length} replies saved` });
      }
      updateJob(jobId, batch.abort.signal.aborted ? 'cancelled' : 'completed', {
        completed: done, total: imageIds.length,
        message: `${done} of ${imageIds.length} replies saved`,
      });
    } catch (error) {
      if (currentImageId) pageResult(jobId, currentImageId,
        batch.abort.signal.aborted ? 'cancelled' : 'failed', error instanceof Error ? error.message : String(error));
      updateJob(jobId, batch.abort.signal.aborted ? 'cancelled' : 'failed', {
        completed: done, total: imageIds.length,
        message: `${done} of ${imageIds.length} replies saved`,
      }, error instanceof Error ? error.message : String(error));
    } finally { activeBatches.delete(jobId); }
  });
  return { jobId, total: imageIds.length, skipped };
}


export function startPageProofreadFollowUp(opts: {
  series: Series;
  episode: Episode;
  parentJobId: string;
  user?: SessionUser;
  includeParentContext?: boolean;
  prompt: string;
  images?: Buffer[];
}) {
  const parent = listJobs(opts.episode.id).find((job) => job.id === opts.parentJobId);
  if (!parent || parent.kind !== 'page-proofread') throw new WorkflowError('Critique not found', 404);
  const imageId = String(parent.payload?.imageId || '');
  if (!imageId) throw new WorkflowError('Select a page');
  const prompt = opts.prompt.trim();
  const pasted = opts.images || [];
  if (!prompt && !pasted.length) throw new WorkflowError('Enter a follow-up or paste an image.');
  if (runningProofread(opts.episode.id, imageId))
    throw new WorkflowError('This page is already being proofread. Open its job to view progress.', 409);
  const conversationId = parent.payload?.method === 'localize' ? String(parent.payload.conversationId || '') : '';
  if (conversationId && !opts.user) throw new WorkflowError('Sign in to continue this localization chat.', 403);
  const savedModel = { engine: String(parent.payload?.engine || ''), model: String(parent.payload?.model || '') };
  const localization = conversationId ? resolveLocalizeChat(opts.user!, conversationId) : undefined;
  const model = localization ? { engine: localization.row.id, model: localization.row.slug } : validateModel(savedModel);
  const parentSnapshot = parent.progress?.snapshot as PageProofreadSnapshot | undefined;
  const { id, abort, signal, releaseChat } = beginJob(opts.episode.id, {
    imageId, ...model, mode:parent.payload.mode==='raw'?'raw':'critique', followUpOf: opts.parentJobId, prompt,
    ...(conversationId ? { method: 'localize', conversationId } : {}),
  }, conversationId || undefined);
  updateJob(id, 'running', { prompt, message: 'Sending follow-up…' });
  void runWithJob({ jobId: id, imageId, step: 'page-proofread-followup', ...model }, async () => {
    try {
      const followUpHashes = await storeJpegs(pasted);
      const snapshot: PageProofreadSnapshot | undefined = parentSnapshot
        ? { ...parentSnapshot, followUpImages: followUpHashes, capturedAt: Date.now() }
        : followUpHashes.length
          ? { raw: followUpHashes[0], typeset: followUpHashes[0], capturedAt: Date.now(), imageId, pageLabel: 'Follow-up', followUpImages: followUpHashes }
          : undefined;
      if (snapshot) updateJob(id, 'running', { snapshot, prompt });
      const site = serviceProofreader(model.engine);
      const pastedJpeg = await jpegBuffers(followUpHashes);
      const serviceImages=opts.includeParentContext && parentSnapshot
        ? [...await jpegBuffers([parentSnapshot.raw], imageId),...pastedJpeg] : pastedJpeg;
      const servicePrompt=opts.includeParentContext
        ? `This question follows your Proofread Raw of the same page. Image 1 is that whole raw page; subsequent images are the requested regions.\n\nYour prior raw reading:\n${String(parent.progress.critique||'')}\n\n${prompt}` : prompt;
      const director=directorContext();
      if(director) {
        const sent=await Promise.all((site?serviceImages:[...(parentSnapshot ? await jpegBuffers([parentSnapshot.raw,...(parentSnapshot.typeset?[parentSnapshot.typeset]:[])], imageId) : []),...pastedJpeg]).map(storeAsset));
        for(const hash of sent) directorAsset(director.runId,hash);
        directorEvent(director.runId,director.episodeId,imageId,'proofreader:images',{mode:'raw-follow-up',parentJobId:opts.parentJobId,sent});
      }
      updateJob(id, 'running', { message: site
        ? `Waiting on ${proofreaderLabel(site)}…`
        : 'Proofreader is answering the follow-up…' });
      const result = (conversationId
        ? await localizeReply(opts.user!, conversationId, prompt || '(see attached images)',
            followUpHashes.map(id => ({ id, mime: 'image/jpeg' })), signal, opts.series,
            (message) => updateJob(id, 'running', { message }))
        : site
        ? await runServiceProofread({
            proofreader: site,
            images: serviceImages,
            mode: parent.payload.mode==='raw'?'raw':'critique',
            prompt: servicePrompt || undefined,
            followUp: true,
            signal,
          })
        : await advisoryModel(
            model,
            PAGE_PROOFREAD_FOLLOWUP_SYSTEM,
            [
              parentSnapshot?.pageLabel ? `${parentSnapshot.pageLabel}.` : '',
              typeof parent.progress?.critique === 'string' && parent.progress.critique.trim()
                ? `Previous critique:\n${parent.progress.critique.trim()}`
                : '',
              `Editor follow-up:\n${prompt || '(see attached images)'}`,
            ].filter(Boolean).join('\n\n'),
            [
              ...(parentSnapshot ? await jpegBuffers([parentSnapshot.raw, ...(parentSnapshot.typeset ? [parentSnapshot.typeset] : [])], imageId) : []),
              ...pastedJpeg,
            ],
            signal,
            PAGE_PROOFREAD_SCHEMA,
          )
      ) as { critique?: unknown; notice?: string };
      signal.throwIfAborted();
      const critique = conversationId ? String(result?.critique || '') : unwrapProofreadCritique(String(result?.critique || ''));
      if (!critique) throw new WorkflowError('The proofreader returned no critique. Retry from Jobs.');
      updateJob(id, 'completed', { critique, prompt, message: result.notice || 'Follow-up saved · open it again from Jobs' });
    } catch (error) {
      updateJob(id, abort.signal.aborted ? 'cancelled' : 'failed', { message: abort.signal.aborted ? 'Cancelled' : 'Follow-up failed' },
        error instanceof Error ? error.message : String(error));
    } finally { active.delete(id); releaseChat?.(); }
  });
  return { jobId: id };
}
