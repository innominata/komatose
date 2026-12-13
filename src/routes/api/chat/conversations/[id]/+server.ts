import { json } from "@sveltejs/kit";
import { deleteConversation, lockConversation, conversationSnapshot, updateConversation } from "$lib/server/chatService";
import { requireChatUser } from "$lib/server/chatHttp";
import { fail, messageOf, statusOf } from "$lib/server/http";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ locals, params }) => {
  try {
    const user = requireChatUser(locals.user);
    const snapshot = conversationSnapshot(user.id, params.id);
    return snapshot ? json(snapshot) : fail(404, "Conversation not found");
  } catch (e) {
    return fail(statusOf(e), messageOf(e));
  }
};

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
  try {
    const user = requireChatUser(locals.user);
    const body = await request.json().catch(() => ({}));
    const release = lockConversation(params.id);
    try {
      const conversation = updateConversation(user.id, params.id, {
        title: typeof body.title === "string" ? body.title : undefined,
        modelId: typeof body.modelId === "string" ? body.modelId : undefined,
        system: typeof body.system === "string" ? body.system : undefined,
      });
      return conversation ? json({ conversation }) : fail(404, "Conversation not found");
    } finally { release(); }
  } catch (e) {
    return fail(statusOf(e), messageOf(e));
  }
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
  try {
    const user = requireChatUser(locals.user);
    const release = lockConversation(params.id);
    try { return deleteConversation(user.id, params.id) ? json({ ok: true }) : fail(404, "Conversation not found"); }
    finally { release(); }
  } catch (e) {
    return fail(statusOf(e), messageOf(e));
  }
};
