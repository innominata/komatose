import { chatRowFor, toChatModel } from "$lib/server/chatModels";
import { requireChatUser } from "$lib/server/chatHttp";
import {
  beginConversationReply, addMessage, getConversation, listMessages, runChat, setTitleIfEmpty, storeChatImages, truncateFrom, updateConversation,
  lockConversation, type ChatEvent,
} from "$lib/server/chatService";
import { fail, messageOf, statusOf } from "$lib/server/http";
import type { RequestHandler } from "./$types";

/**
 * Send a message and stream the reply as newline-delimited JSON events. Body:
 * `content`, `images` (data URLs), `modelId`, and optionally `fromMessageId` to
 * drop that message and everything after it first (edit or regenerate; with no
 * `content` the last user message is answered again).
 */
export const POST: RequestHandler = async ({ locals, params, request }) => {
  let release: (() => void) | undefined;
  try {
    const user = requireChatUser(locals.user);
    const conversation = getConversation(user.id, params.id);
    if (!conversation) return fail(404, "Conversation not found");
    const body = await request.json().catch(() => ({}));
    const modelId = String(body.modelId || conversation.modelId);
    const row = chatRowFor(user, modelId);
    const vision = toChatModel(row).vision;
    const content = typeof body.content === "string" ? body.content.trim() : "";
    const images = await storeChatImages(body.images);
    if (images.length && !vision) return fail(400, `${row.name} cannot see images`);
    release = lockConversation(conversation.id);
    if (Number.isInteger(body.fromMessageId)) truncateFrom(conversation.id, body.fromMessageId);
    if (content || images.length) {
      addMessage(conversation.id, { role: "user", content, images });
      setTitleIfEmpty(conversation.id, content || "Image");
    } else if (listMessages(conversation.id).at(-1)?.role !== "user") { release(); return fail(400, "Nothing to send"); }
    if (modelId !== conversation.modelId) updateConversation(user.id, conversation.id, { modelId });

    const history = listMessages(conversation.id);
    const abort = new AbortController();
    request.signal.addEventListener("abort", () => abort.abort(), { once: true });
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        const send = (event: unknown) => { try { controller.enqueue(encoder.encode(JSON.stringify(event) + "\n")); } catch { /* the page closed */ } };
        send({ type: "start", conversationId: conversation.id, userMessageId: history.at(-1)!.id, title: getConversation(user.id, conversation.id)?.title });
        const live = beginConversationReply(conversation.id, modelId);
        try {
          const result = await runChat({ row, vision, system: conversation.system, history, signal: abort.signal, emit: (event: ChatEvent) => { live.emit(event); send(event); } });
          const id = addMessage(conversation.id, { role: "assistant", content: result.content, reasoning: result.reasoning, modelId, stats: result.stats });
          send({ type: "done", messageId: id, stats: result.stats });
        } catch (error) {
          const partial = (error as { partial?: { content: string; reasoning: string } }).partial;
          const id = addMessage(conversation.id, { role: "assistant", content: partial?.content ?? "", reasoning: partial?.reasoning ?? "", modelId, error: messageOf(error) });
          send({ type: "error", messageId: id, error: messageOf(error) });
        } finally {
          live.close();
          release?.();
          try { controller.close(); } catch { /* already closed */ }
        }
      },
      cancel() { abort.abort(); },
    });
    return new Response(stream, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" } });
  } catch (e) {
    release?.();
    return fail(statusOf(e), messageOf(e));
  }
};
