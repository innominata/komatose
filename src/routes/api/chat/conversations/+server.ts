import { json } from "@sveltejs/kit";
import { createConversation, listConversations } from "$lib/server/chatService";
import { requireChatUser } from "$lib/server/chatHttp";
import { fail, messageOf, statusOf } from "$lib/server/http";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ locals }) => {
  try {
    return json({ conversations: listConversations(requireChatUser(locals.user).id) });
  } catch (e) {
    return fail(statusOf(e), messageOf(e));
  }
};

export const POST: RequestHandler = async ({ locals, request }) => {
  try {
    const user = requireChatUser(locals.user);
    const body = await request.json().catch(() => ({}));
    return json({ conversation: createConversation(user.id, String(body?.modelId || "")) });
  } catch (e) {
    return fail(statusOf(e), messageOf(e));
  }
};
