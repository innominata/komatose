import type { SessionUser } from "./auth";
import { requireUser } from "./http";
import { canUseChat } from "./chatModels";

/** The signed-in user, who must be a scanlator or admin. */
export function requireChatUser(user: SessionUser | null): SessionUser {
  const u = requireUser(user);
  if (!canUseChat(u)) throw Object.assign(new Error("Chat is for scanlators and admins"), { status: 403 });
  return u;
}
