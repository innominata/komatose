import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ModelRow } from "../modelRegistry";
import { sqlite } from "./db";
import { advisoryWithCli } from "./cliTranslate";
import { fitMessageImages } from "./imageLimits";
import { modelHttpConfig } from "./modelConnection";
import { redactSecret } from "./envKeyPolicy";
import {
  appAttributionHeaders, messagesHaveImages, openaiMaxTokens, reasoningFields, requestedMaxTokens,
} from "./openaiHttp";
import { assetPath, storeAsset } from "./workflowStore";

export type ChatImage = { id: string; mime: string };
export type ChatMessageRow = {
  id: number; role: "user" | "assistant"; content: string; reasoning: string; images: ChatImage[];
  modelId: string; error: string; stats: string; createdAt: number;
};
export type ConversationRow = { id: string; title: string; modelId: string; system: string; createdAt: number; updatedAt: number };

const busyConversations = new Set<string>();
/** Shared by chat, Localize Raw and compaction to prevent interleaved turns. */
export function lockConversation(id: string): () => void {
  if (busyConversations.has(id)) throw Object.assign(new Error("This conversation is busy. Wait for its reply before continuing."), { status: 409 });
  busyConversations.add(id);
  return () => { busyConversations.delete(id); };
}

export type LiveChatReply = { id: string; modelId: string; content: string; reasoning: string; stats: string };
export type ConversationEvent = { type: "snapshot" } | { type: "chunk"; replyId: string; event: ChatEvent };
const liveReplies = new Map<string, LiveChatReply>();
const conversationListeners = new Map<string, Set<(event: ConversationEvent) => void>>();
function publishConversation(id: string, event: ConversationEvent = { type: "snapshot" }) {
  for (const listener of conversationListeners.get(id) ?? []) listener(event);
}
export function subscribeConversation(id: string, listener: (event: ConversationEvent) => void) {
  let listeners = conversationListeners.get(id);
  if (!listeners) conversationListeners.set(id, listeners = new Set());
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) conversationListeners.delete(id);
  };
}
/** Snapshot plus accumulated partial reply lets a tab join or reconnect mid-generation. */
export function conversationSnapshot(userId: string, id: string) {
  const conversation = getConversation(userId, id);
  if (!conversation) return undefined;
  const messages = listMessages(id);
  const live = messages.at(-1)?.role === "user" ? liveReplies.get(id) : undefined;
  return { conversation, messages, liveReply: live ? { ...live } : undefined };
}
/** Call after adding the user turn; close after saving the reply or failure. */
export function beginConversationReply(id: string, modelId: string) {
  const reply: LiveChatReply = { id: randomUUID(), modelId, content: "", reasoning: "", stats: "" };
  liveReplies.set(id, reply);
  publishConversation(id);
  return {
    emit(event: ChatEvent) {
      if (event.type === "delta") reply.content += event.text;
      else if (event.type === "reasoning") reply.reasoning += event.text;
      else reply.stats = event.text;
      publishConversation(id, { type: "chunk", replyId: reply.id, event });
    },
    close() {
      if (liveReplies.get(id) !== reply) return;
      liveReplies.delete(id);
      publishConversation(id);
    },
  };
}

export const MAX_CHAT_IMAGES = 6;
export const MAX_CHAT_IMAGE_BYTES = 12 * 1024 * 1024;
const IMAGE_MIME = /^image\/(png|jpeg|webp|gif)$/;

type ConvDb = { id: string; title: string; model_id: string; system: string; created_at: number; updated_at: number };
const toConversation = (r: ConvDb): ConversationRow => ({
  id: r.id, title: r.title, modelId: r.model_id, system: r.system, createdAt: r.created_at, updatedAt: r.updated_at,
});

export function listConversations(userId: string): ConversationRow[] {
  return (sqlite.prepare("SELECT * FROM chat_conversations WHERE user_id=? ORDER BY updated_at DESC LIMIT 500").all(userId) as ConvDb[]).map(toConversation);
}

export function getConversation(userId: string, id: string): ConversationRow | undefined {
  const row = sqlite.prepare("SELECT * FROM chat_conversations WHERE id=? AND user_id=?").get(id, userId) as ConvDb | undefined;
  return row && toConversation(row);
}

export function createConversation(userId: string, modelId: string): ConversationRow {
  const id = randomUUID(), now = Date.now();
  sqlite.prepare("INSERT INTO chat_conversations(id,user_id,title,model_id,system,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
    .run(id, userId, "", modelId, "", now, now);
  return getConversation(userId, id)!;
}

export function updateConversation(userId: string, id: string, patch: { title?: string; modelId?: string; system?: string }) {
  const conv = getConversation(userId, id);
  if (!conv) return undefined;
  sqlite.prepare("UPDATE chat_conversations SET title=?,model_id=?,system=? WHERE id=?").run(
    (patch.title ?? conv.title).slice(0, 200), patch.modelId ?? conv.modelId, (patch.system ?? conv.system).slice(0, 8000), id);
  publishConversation(id);
  return getConversation(userId, id);
}

export function deleteConversation(userId: string, id: string): boolean {
  const deleted = sqlite.prepare("DELETE FROM chat_conversations WHERE id=? AND user_id=?").run(id, userId).changes > 0;
  if (deleted) publishConversation(id);
  return deleted;
}

type MsgDb = { id: number; role: "user" | "assistant"; content: string; reasoning: string; images: string; model_id: string; error: string; stats: string; created_at: number };
const toMessage = (r: MsgDb): ChatMessageRow => ({
  id: r.id, role: r.role, content: r.content, reasoning: r.reasoning, images: JSON.parse(r.images || "[]"),
  modelId: r.model_id, error: r.error, stats: r.stats, createdAt: r.created_at,
});

export function listMessages(conversationId: string): ChatMessageRow[] {
  return (sqlite.prepare("SELECT * FROM chat_messages WHERE conversation_id=? ORDER BY id").all(conversationId) as MsgDb[]).map(toMessage);
}

export function addMessage(conversationId: string, m: Partial<ChatMessageRow> & { role: "user" | "assistant" }): number {
  const id = Number(sqlite.prepare(
    "INSERT INTO chat_messages(conversation_id,role,content,reasoning,images,model_id,error,stats,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(conversationId, m.role, m.content ?? "", m.reasoning ?? "", JSON.stringify(m.images ?? []), m.modelId ?? "", m.error ?? "", m.stats ?? "", Date.now()).lastInsertRowid);
  sqlite.prepare("UPDATE chat_conversations SET updated_at=? WHERE id=?").run(Date.now(), conversationId);
  publishConversation(conversationId);
  return id;
}

/** Drop a message and everything after it, so a reply can be regenerated or an earlier turn edited. */
export function truncateFrom(conversationId: string, messageId: number) {
  sqlite.prepare("DELETE FROM chat_messages WHERE conversation_id=? AND id>=?").run(conversationId, messageId);
  publishConversation(conversationId);
}

export function setTitleIfEmpty(conversationId: string, text: string) {
  const title = text.replace(/\s+/g, " ").trim().slice(0, 60) || "New chat";
  sqlite.prepare("UPDATE chat_conversations SET title=? WHERE id=? AND title=''").run(title, conversationId);
}

/** Decode `data:` URLs sent by the browser and keep the bytes as assets. */
export async function storeChatImages(urls: unknown): Promise<ChatImage[]> {
  if (!Array.isArray(urls)) return [];
  if (urls.length > MAX_CHAT_IMAGES) throw Object.assign(new Error(`At most ${MAX_CHAT_IMAGES} images per message`), { status: 400 });
  const out: ChatImage[] = [];
  for (const url of urls) {
    const m = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(url));
    if (!m || !IMAGE_MIME.test(m[1])) throw Object.assign(new Error("Only PNG, JPEG, WebP or GIF images can be attached"), { status: 400 });
    const bytes = Buffer.from(m[2], "base64");
    if (bytes.length > MAX_CHAT_IMAGE_BYTES) throw Object.assign(new Error("An image is over 12 MB"), { status: 413 });
    out.push({ id: await storeAsset(bytes), mime: m[1] });
  }
  return out;
}

export async function readChatImage(id: string): Promise<Buffer> {
  return readFile(assetPath(id));
}

/** Whether a user's conversation holds this image, so image links are never open to other accounts. */
export function userOwnsChatImage(userId: string, id: string): boolean {
  return !!sqlite.prepare(`SELECT 1 FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id
    WHERE c.user_id=? AND m.images LIKE ? LIMIT 1`).get(userId, `%"${id}"%`);
}

type Part = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
type OutMessage = { role: "system" | "user" | "assistant"; content: string | Part[] };

async function toOutgoing(system: string, history: ChatMessageRow[], vision: boolean): Promise<OutMessage[]> {
  const out: OutMessage[] = [];
  if (system.trim()) out.push({ role: "system", content: system.trim() });
  for (const m of history) {
    if (m.role === "assistant") {
      if (m.content) out.push({ role: "assistant", content: m.content });
      continue;
    }
    if (!m.images.length || !vision) {
      out.push({ role: "user", content: m.content });
      continue;
    }
    const parts: Part[] = [{ type: "text", text: m.content || " " }];
    for (const image of m.images) {
      const bytes = await readChatImage(image.id);
      parts.push({ type: "image_url", image_url: { url: `data:${image.mime};base64,${bytes.toString("base64")}` } });
    }
    out.push({ role: "user", content: parts });
  }
  return out;
}

export type ChatEvent =
  | { type: "delta"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "stats"; text: string };

/**
 * Run one reply. Streams text through `emit` for HTTP models; a CLI agent answers
 * in one piece. Returns what was produced, even when cancelled part-way.
 */
export async function runChat(opts: {
  row: ModelRow; vision: boolean; system: string; history: ChatMessageRow[];
  signal: AbortSignal; emit: (event: ChatEvent) => void;
}): Promise<{ content: string; reasoning: string; stats: string; contextTokens?: number }> {
  const { row, signal, emit } = opts;
  let messages = await toOutgoing(opts.system, opts.history, opts.vision);
  if (row.access === "cli") return runCli(opts, messages);
  messages = await fitMessageImages(messages as never) as OutMessage[];
  const config = modelHttpConfig(row);
  if (!config) throw new Error("This model has no chat endpoint");
  if (config.requireApiKey !== false && !config.apiKey && row.access === "remote_http")
    throw new Error(`Set ${config.apiKeyEnv || "the API key"} to use this model`);
  const { holdManagedModel } = await import("./managedModels");
  const release = await holdManagedModel(row.id, Boolean(row.managedLaunch), signal);
  let content = "", reasoning = "", stats = "";
  const started = Date.now();
  try {
    const body: Record<string, unknown> = {
      model: config.model, messages, stream: true, stream_options: { include_usage: true },
      max_tokens: openaiMaxTokens(config.baseUrl, requestedMaxTokens(config, 16384)),
      ...reasoningFields(config, { jsonMode: false, thinking: true, imageRequest: messagesHaveImages(messages as never) }),
    };
    if (config.profile === "llamacpp") body.cache_prompt = true;
    const res = await fetch(`${config.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST", signal,
      headers: { ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}), ...appAttributionHeaders(config.baseUrl), "content-type": "application/json" },
      body: JSON.stringify(body),
    }).catch((error: Error) => {
      if (signal.aborted) throw error;
      throw new Error(`Could not reach ${row.name} at ${config.baseUrl}. Is its server running? (${(error.cause as Error | undefined)?.message || error.message})`);
    });
    if (!res.ok || !res.body) throw new Error(`${row.name} replied ${res.status}: ${redactSecret(await res.text().catch(() => ""), config.apiKey).slice(0, 400)}`);
    const reader = res.body.getReader(), decoder = new TextDecoder();
    let buffer = "", usage: { completion_tokens?: number; prompt_tokens?: number; total_tokens?: number } | undefined, timings: { predicted_per_second?: number } | undefined;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          let chunk: any;
          try { chunk = JSON.parse(data); } catch { continue; }
          if (chunk.error) throw new Error(String(chunk.error.message || JSON.stringify(chunk.error)).slice(0, 400));
          if (chunk.usage) usage = chunk.usage;
          if (chunk.timings) timings = chunk.timings;
          const delta = chunk.choices?.[0]?.delta;
          const think = delta?.reasoning_content ?? delta?.reasoning;
          if (typeof think === "string" && think) { reasoning += think; emit({ type: "reasoning", text: think }); }
          if (typeof delta?.content === "string" && delta.content) { content += delta.content; emit({ type: "delta", text: delta.content }); }
        }
      }
    } finally {
      reader.cancel().catch(() => {});
    }
    const seconds = (Date.now() - started) / 1000;
    const tokens = usage?.completion_tokens;
    stats = [tokens != null ? `${tokens} tokens` : "", timings?.predicted_per_second ? `${timings.predicted_per_second.toFixed(1)} tok/s` : tokens ? `${(tokens / Math.max(seconds, 0.1)).toFixed(1)} tok/s` : "", `${seconds.toFixed(1)}s`].filter(Boolean).join(" · ");
    emit({ type: "stats", text: stats });
    // This request already includes prior turns and images. Never sum across turns.
    const contextTokens = usage?.total_tokens || (usage?.prompt_tokens ? usage.prompt_tokens + (tokens ?? 0) : undefined);
    return { content, reasoning, stats, contextTokens };
  } catch (error) {
    if (signal.aborted) return { content, reasoning, stats: "stopped" };
    (error as Error & { partial?: unknown }).partial = { content, reasoning };
    throw error;
  } finally {
    release();
  }
}

async function runCli(opts: Parameters<typeof runChat>[0], messages: OutMessage[]) {
  const { row, history, signal, emit } = opts;
  const text = (m: OutMessage) => typeof m.content === "string" ? m.content : m.content.filter((p): p is Extract<Part, { type: "text" }> => p.type === "text").map((p) => p.text).join("\n");
  const turns = messages.filter((m) => m.role !== "system");
  const transcript = turns.length > 1
    ? `Conversation so far:\n${turns.slice(0, -1).map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${text(m)}`).join("\n\n")}\n\nReply to the latest message:\n${text(turns.at(-1)!)}`
    : text(turns[0]);
  const images: Buffer[] = [];
  if (opts.vision) for (const image of history.at(-1)?.images ?? []) images.push(await readChatImage(image.id));
  const started = Date.now();
  const out = await advisoryWithCli(row.cliAdapter!, {
    system: (opts.system.trim() || "You are a helpful assistant. Answer directly in Markdown. Do not use tools.") + "\nReturn JSON with a single reply string.",
    prompt: transcript, images, abort: signal, model: row.slug,
    schema: { type: "object", additionalProperties: false, required: ["reply"], properties: { reply: { type: "string" } } },
  }) as { reply?: unknown } | string;
  const content = typeof out === "string" ? out : String(out?.reply ?? "");
  const stats = `${((Date.now() - started) / 1000).toFixed(1)}s`;
  emit({ type: "delta", text: content });
  emit({ type: "stats", text: stats });
  return { content, reasoning: "", stats };
}
