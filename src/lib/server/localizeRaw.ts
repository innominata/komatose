import { directorContext, directorEvent } from './directorAudit';
import { setTimeout as delay } from 'node:timers/promises';
import type { Series, OcrLang } from '../types';
import type { SessionUser } from './auth';
import type { ModelRow } from '../modelRegistry';
import { chatModelsFor, chatRowFor, toChatModel } from './chatModels';
import { beginConversationReply, addMessage, createConversation, getConversation, listMessages, runChat, updateConversation, lockConversation, type ChatImage, type ConversationRow } from './chatService';
import { getDoc, putDoc, WorkflowError } from './workflowStore';

const CROP_GUIDANCE = "For page localization turns, the first image is the whole raw page; subsequent images are close-ups of its regions, padded by 20 original pixels and enhanced 2× with the upscaler. Use those close-ups to read small and handwritten lettering, matching them back to the whole page. They are additional views of the same lettering, not extra dialogue.";
export const LOCALIZE_SYSTEM = `You are a scanlation localizer working through a series with its editor. Your highest priority is readable, natural, localized English that carries the meaning, tone, character voice and emotional impact of the original. Avoid stiff literal phrasing. Use the conversation's context and the editor's corrections consistently across pages. ${CROP_GUIDANCE} Read every piece of lettering in the raw image, including dialogue, narration, asides and sound effects. Include the original source alongside your English so the editor can match each line to the page. Identify text by reading order or position when helpful. Flag genuinely uncertain readings instead of inventing details. Answer directly in readable prose or Markdown; your reply itself is the localization. You may discuss context or answer questions when the editor asks. Do not use tools or edit files.`;
export const COMPACT_PROMPT = `We are restarting this proofreading/localization session to make room for more pages. Summarize what you have been doing and all important context that should survive the restart: the series and story so far, characters and relationships, names and terminology, voices, localization choices, editor instructions and corrections, unresolved readings, and where we left off. Preserve concrete details and decisions needed to continue consistently. Return only the handoff summary; do not localize another page.`;
type Session = { thresholds?: Record<string, number>; modelId: string; compactionModelId?: string; conversationId?: string };
function sessionDoc(userId: string, seriesId: string) {
  return getDoc<Session>(`localize-raw:${userId}:${seriesId}`, { modelId: '' });
}
export function compactThreshold(modelId: string, settings: Session) {
  return settings.thresholds?.[modelId] ?? (/^strata(?:-\d+)?$/i.test(modelId) ? 200_000 : 0);
}

export function setCompactThreshold(user: SessionUser, series: Series, modelId: string, tokens: number) {
  if (!Number.isSafeInteger(tokens) || tokens < 0) throw new WorkflowError('Enter a non-negative whole token count.');
  const doc = sessionDoc(user.id, series.id);
  const current = doc.data.conversationId && getConversation(user.id, doc.data.conversationId);
  if (!modelId || (current && current.modelId || doc.data.modelId) !== modelId)
    throw new WorkflowError('Localization model changed. Refresh settings.', 409);
  const release = current ? lockConversation(current.id) : undefined;
  try {
    putDoc(null, doc.id, { ...doc.data, thresholds: { ...doc.data.thresholds, [modelId]: tokens } }, doc.revision);
  } finally { release?.(); }
}

export function localizeSettings(user: SessionUser, series: Series) {
  const doc = sessionDoc(user.id, series.id);
  const conversation = doc.data.conversationId ? getConversation(user.id, doc.data.conversationId) : undefined;
  const models = chatModelsFor(user);
  const modelId = conversation?.modelId || doc.data.modelId;
  return { modelId, compactAbove: compactThreshold(modelId, doc.data), compactionModelId: doc.data.compactionModelId || '', conversationId: conversation?.id,
    models: models.filter(m => m.vision), compactionModels: models };
}
export function setLocalizeCompactionModel(user: SessionUser, series: Series, modelId: string) {
  if (modelId) chatRowFor(user, modelId);
  const doc = sessionDoc(user.id, series.id);
  const release = doc.data.conversationId ? lockConversation(doc.data.conversationId) : undefined;
  try { putDoc(null, doc.id, { ...doc.data, compactionModelId: modelId }, doc.revision); }
  finally { release?.(); }
}
export function setLocalizeModel(user: SessionUser, series: Series, modelId: string) {
  const row = chatRowFor(user, modelId);
  if (!toChatModel(row).vision) throw new WorkflowError('Localize Raw needs a model that can see images.');
  const doc = sessionDoc(user.id, series.id);
  if (doc.data.conversationId && getConversation(user.id, doc.data.conversationId)) {
    const release = lockConversation(doc.data.conversationId);
    try { updateConversation(user.id, doc.data.conversationId, { modelId }); } finally { release(); }
  }
  putDoc(null, doc.id, { ...doc.data, modelId }, doc.revision);
}
export function localizeConversation(user: SessionUser, series: Series) {
  const doc = sessionDoc(user.id, series.id);
  let conversation = doc.data.conversationId ? getConversation(user.id, doc.data.conversationId) : undefined;
  const row = chatRowFor(user, conversation?.modelId || doc.data.modelId);
  if (!toChatModel(row).vision) throw new WorkflowError('Localize Raw needs a model that can see images.');
  if (!conversation) {
    conversation = createConversation(user.id, row.id);
    conversation = updateConversation(user.id, conversation.id, { title: `${series.title} - Proofreader`, system: `${LOCALIZE_SYSTEM}\n\nSeries: ${series.title}` })!;
    putDoc(null, doc.id, { ...doc.data, modelId: row.id, conversationId: conversation.id }, doc.revision);
  }
  return { conversation, row };
}

export function resolveLocalizeChat(user: SessionUser, conversationId: string) {
  const conversation = getConversation(user.id, conversationId);
  if (!conversation) throw new WorkflowError('Localization chat was deleted or belongs to another account.', 404);
  const row = chatRowFor(user, conversation.modelId);
  if (!toChatModel(row).vision) throw new WorkflowError('Localize Raw needs a model that can see images.');
  return { conversation, row };
}

/** Caller holds the conversation lock through capture, generation and saving. */
export async function localizeReply(user: SessionUser, conversationId: string, prompt: string, images: ChatImage[], signal: AbortSignal, series?: Series, onProgress?: (message: string) => void) {
  const { conversation, row } = resolveLocalizeChat(user, conversationId);
  const reply = await saveLocalizeReply(conversation, row, prompt, images, signal, true, onProgress ? () => onProgress('Proofreader is writing localization…') : undefined);
  if (!series) return reply;
  const settings = sessionDoc(user.id, series.id).data;
  const limit = compactThreshold(row.id, settings);
  // Follow-ups on archived pages must never replace the current session.
  if (!limit || settings.conversationId !== conversationId) return reply;
  if (!reply.contextTokens) return { ...reply, notice: 'Auto-compaction unavailable. The model did not report context usage.' };
  if (reply.contextTokens <= limit) return reply;
  try {
    onProgress?.('Compacting localization context…');
    await compactLocked(user, series, conversation, signal, onProgress);
    return { ...reply, notice: 'Localization session compacted at ' + reply.contextTokens + ' tokens.' };
  } catch (error) {
    // The page reply is already saved. Do not turn a failed summary into a duplicate page retry.
    return { ...reply, notice: 'Auto-compaction failed. ' + (error instanceof Error ? error.message : String(error)) };
  }
}

async function saveLocalizeReply(conversation: ConversationRow, row: ModelRow, prompt: string, images: ChatImage[], signal: AbortSignal, vision: boolean, onHeartbeat?: () => void) {
  signal.throwIfAborted();
  addMessage(conversation.id, { role: 'user', content: prompt, images });
  let stream = beginConversationReply(conversation.id, row.id);
  const system = conversation.system.includes(CROP_GUIDANCE) ? conversation.system : `${conversation.system}\n\n${CROP_GUIDANCE}`;
  let lastBeat = 0;
  let partialContent = '';
  let partialReasoning = '';
  try {
    // Failed handoffs and blank page turns stay in the audit trail only.
    const messages = listMessages(conversation.id);
    const failedTurn = (index:number) => messages[index]?.role === 'user' && messages[index+1]?.error &&
      (messages[index].content === COMPACT_PROMPT || messages[index+1].error === 'The localizer returned no reply.');
    const history = messages.filter((_, i) => !failedTurn(i) && !failedTurn(i-1));
    const send = () => runChat({
      row, vision, system, history, signal,
      emit(event) {
        if (event.type === 'delta') partialContent += event.text;
        else if (event.type === 'reasoning') partialReasoning += event.text;
        stream.emit(event);
        if (onHeartbeat && (event.type === 'delta' || event.type === 'reasoning')) {
          const now = Date.now();
          if (now - lastBeat >= 5_000) {
            lastBeat = now;
            onHeartbeat();
          }
        }
      },
    });
    // Retry the same in-memory turn under the same conversation lock. Neither
    // the page images nor a failed answer should appear twice in chat history.
    const director = vision && directorContext();
    let reply: Awaited<ReturnType<typeof send>>;
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      try {
        reply = await send();
        signal.throwIfAborted();
        if (!reply.content.trim()) throw new WorkflowError('The localizer returned no reply.');
        break;
      } catch (error) {
        signal.throwIfAborted();
        const message = error instanceof Error ? error.message : String(error);
        if (!director || attempt >= 3 || !/returned no reply|^terminated$|replied (429|50[0234])\b|ECONNRESET/i.test(message)) throw error;
        const delayMs = 500 * attempt;
        directorEvent(director.runId, director.episodeId, director.imageId ?? null, 'retry',
          {purpose:'localize-raw',attempt:attempt+1,delayMs,error:message});
        await delay(delayMs, undefined, {signal});
        partialContent = partialReasoning = '';
        stream.close();
        stream = beginConversationReply(conversation.id, row.id);
      }
    }
    const stats = vision && reply.contextTokens
      ? [reply.stats, reply.contextTokens.toLocaleString('en-US') + ' context tokens'].filter(Boolean).join(' · ')
      : reply.stats;
    const messageId = addMessage(conversation.id, { role: 'assistant', ...reply, stats, modelId: row.id });
    return { critique: reply.content, messageId, contextTokens: reply.contextTokens };
  } catch (error) {
    const partial = (error as { partial?: { content?: string; reasoning?: string } }).partial;
    addMessage(conversation.id, { role: 'assistant', content: partial?.content || partialContent, reasoning: partial?.reasoning || partialReasoning, modelId: row.id,
      error: signal.aborted ? 'Cancelled' : error instanceof Error ? error.message : String(error) });
    throw error;
  } finally { stream.close(); }
}
/** "Chapter 22" for a numbered chapter; a named chapter keeps its name. */
export function chapterName(title: string) {
  const name = title.trim();
  return /^\d+(\.\d+)?$/.test(name) ? `Chapter ${name}` : name;
}
export function localizePrompt(lang: OcrLang, chapter: string, page: string, conversationId?: string) {
  // Established chats (including compacted handoffs) already have their instructions,
  // but every page still says which chapter it is from.
  if (conversationId && listMessages(conversationId).length) return `${chapterName(chapter)}, ${page}.`;
  return `${chapterName(chapter)}, ${page}. Localize this raw ${lang === 'korean' ? 'Korean' : 'Japanese'} page into English. Prioritize readable, natural language. Include every piece of lettering, including SFX, and give the original source with each English line. Use our series context and any editor guidance above.`;
}
export async function compactLocalize(user: SessionUser, series: Series, signal: AbortSignal) {
  const { conversation } = localizeConversation(user, series);
  const release = lockConversation(conversation.id);
  try { return await compactLocked(user, series, conversation, signal); }
  finally { release(); }
}

async function compactLocked(user: SessionUser, series: Series, conversation: ConversationRow, signal: AbortSignal, onProgress?: (message: string) => void) {
  if (!listMessages(conversation.id).length) throw new WorkflowError('There is no localization context to compact yet.');
  const settings = sessionDoc(user.id, series.id).data;
  const summarizer = chatRowFor(user, settings.compactionModelId || conversation.modelId);
  const { critique: summary } = await saveLocalizeReply(conversation, summarizer, COMPACT_PROMPT, [], signal, false, onProgress ? () => onProgress('Compacting localization context…') : undefined);
  signal.throwIfAborted();
  // Keep the complete summary as a message: system prompts have an 8,000-character limit.
  const next = createConversation(user.id, conversation.modelId);
  updateConversation(user.id, next.id, { title: `${series.title} - Proofreader`, system: conversation.system });
  addMessage(next.id, { role: 'user', content: `Continue the series localization using this handoff from our previous session:\n\n${summary}` });
  const doc = sessionDoc(user.id, series.id);
  putDoc(null, doc.id, { ...doc.data, modelId: conversation.modelId, conversationId: next.id }, doc.revision);
  return { conversationId: next.id, previousConversationId: conversation.id };
}
