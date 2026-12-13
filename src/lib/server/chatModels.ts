import { conversationAvailable } from "../modelCapabilities";
import type { ModelRow } from "../modelRegistry";
import type { SessionUser } from "./auth";
import { listRegistryRows } from "./modelRegistryStore";
import { modelHttpConfig } from "./modelConnection";

export type ChatModel = {
  id: string;
  name: string;
  /** Local, Remote or CLI: where the model runs. */
  group: "Local" | "Remote" | "CLI agents";
  /** Costs money to use: only an admin may chat with it. */
  paid: boolean;
  /** Accepts pictures: its image understanding check passed. */
  vision: boolean;
  streams: boolean;
};

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$|.*\.local$)/i;

/** A remote endpoint on this machine or network is the user's own hardware, not a paid service. */
function ownHardware(row: ModelRow): boolean {
  const config = modelHttpConfig(row);
  if (!config?.baseUrl) return false;
  try {
    return PRIVATE_HOST.test(new URL(config.baseUrl).hostname);
  } catch {
    return false;
  }
}

export function isPaidRow(row: ModelRow): boolean {
  if (row.access === "cli") return true;
  if (row.access === "remote_http") return !ownHardware(row);
  return false;
}

/** Chat can talk to a model that has a passing conversation check and an HTTP or CLI route. */
function chattable(row: ModelRow): boolean {
  if (row.disabled) return false;
  if (row.access === "proofreader") return false;
  if (row.access === "cli" ? !row.cliAdapter : !modelHttpConfig(row)) return false;
  return conversationAvailable(row);
}

export function canUseChat(user: Pick<SessionUser, "role"> | null | undefined): boolean {
  return user?.role === "admin" || user?.role === "scanlator";
}

export function toChatModel(row: ModelRow): ChatModel {
  return {
    id: row.id,
    name: row.name,
    group: row.access === "cli" ? "CLI agents" : isPaidRow(row) || row.access === "remote_http" ? "Remote" : "Local",
    paid: isPaidRow(row),
    vision: row.capabilities?.imageUnderstanding?.ok === true && !!row.capabilities.imageUnderstanding.fingerprint,
    streams: row.access !== "cli",
  };
}

/** The models this user may chat with: a scanlator gets the free ones, an admin all of them. */
export function chatModelsFor(user: Pick<SessionUser, "role">): ChatModel[] {
  if (!canUseChat(user)) return [];
  return listRegistryRows()
    .filter(chattable)
    .map((row) => ({ row, model: toChatModel(row) }))
    .filter(({ model }) => user.role === "admin" || !model.paid)
    .map(({ model }) => model)
    .sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
}

/** The registry row for a model the user may use, or why not. */
export function chatRowFor(user: Pick<SessionUser, "role">, id: string): ModelRow {
  if (!canUseChat(user)) throw Object.assign(new Error("Forbidden"), { status: 403 });
  const row = listRegistryRows().find((item) => item.id === id);
  if (!row || !chattable(row)) throw Object.assign(new Error("That model is not available for chat"), { status: 400 });
  if (isPaidRow(row) && user.role !== "admin")
    throw Object.assign(new Error("Only an admin can use paid models"), { status: 403 });
  return row;
}
