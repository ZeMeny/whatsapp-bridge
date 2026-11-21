import type { AppConfig } from "../config/load.js";
import type { ChatDirectory } from "./directory.js";

export interface ChatHit {
  chatId: string;
  name: string;
}

export type ChatResolution =
  | { ok: true; chatId: string; name: string }
  | { ok: false; error: "unknown chat" | "ambiguous chat"; matches: ChatHit[] };

/** A JID is exact. An alias or exact name must match one saved chat. */
export function resolveChat(
  input: string,
  config: AppConfig,
  directory: ChatDirectory,
): ChatResolution {
  const trimmed = input.trim();
  if (trimmed.includes("@")) {
    return { ok: true, chatId: trimmed, name: directory.nameOf(trimmed) ?? trimmed };
  }
  const name = config.chat_aliases[trimmed] ?? trimmed;
  const ids = directory.idsNamed(name);
  if (ids.length === 1) {
    const chatId = ids[0];
    if (!chatId) return { ok: false, error: "unknown chat", matches: [] };
    return { ok: true, chatId, name };
  }
  if (ids.length === 0) return { ok: false, error: "unknown chat", matches: [] };
  return {
    ok: false,
    error: "ambiguous chat",
    matches: ids.map((chatId) => ({ chatId, name })),
  };
}
