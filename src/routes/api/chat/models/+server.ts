import { json } from "@sveltejs/kit";
import { chatModelsFor } from "$lib/server/chatModels";
import { requireChatUser } from "$lib/server/chatHttp";
import { fail, messageOf, statusOf } from "$lib/server/http";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ locals }) => {
  try {
    return json({ models: chatModelsFor(requireChatUser(locals.user)) });
  } catch (e) {
    return fail(statusOf(e), messageOf(e));
  }
};
