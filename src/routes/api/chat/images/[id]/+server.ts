import { readChatImage, userOwnsChatImage } from "$lib/server/chatService";
import { requireChatUser } from "$lib/server/chatHttp";
import { fail, messageOf, statusOf } from "$lib/server/http";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ locals, params }) => {
  try {
    const user = requireChatUser(locals.user);
    if (!userOwnsChatImage(user.id, params.id)) return fail(404, "Image not found");
    const bytes = await readChatImage(params.id);
    const mime = bytes[0] === 0x89 ? "image/png" : bytes[0] === 0x47 ? "image/gif" : bytes[0] === 0x52 ? "image/webp" : "image/jpeg";
    return new Response(new Uint8Array(bytes), { headers: { "content-type": mime, "cache-control": "private, max-age=86400" } });
  } catch (e) {
    return fail(statusOf(e), messageOf(e));
  }
};
