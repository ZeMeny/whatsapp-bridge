import type { AppConfig } from "../config/load.js";
import type { ChatDirectory } from "../chats/directory.js";
import type { StoredMessage } from "../storage/db.js";

export interface RouteDecision {
  wake: boolean;
  bot: string | null;
  addressedToBot: boolean;
  chatName: string;
  chatType: "group" | "private";
  wakeReason: "default" | "routed_all" | "routed_mentions" | "ignored";
}

/** Decide which bot, if any, a stored message wakes. A routed chat does not also wake the default bot. */
export function routeMessage(
  message: StoredMessage,
  config: AppConfig,
  directory: ChatDirectory,
): RouteDecision {
  const chatName = directory.nameOf(message.chatId) ?? message.chatId;
  const chatType = message.chatId.endsWith("@g.us") ? "group" : "private";
  const addressedToBot = isAddressed(message, config.account.phone);
  const ignored = config.routing.ignore_chats.some(
    (entry) => entry === message.chatId || entry === chatName,
  );
  if (ignored) {
    return { wake: false, bot: null, addressedToBot, chatName, chatType, wakeReason: "ignored" };
  }
  const rule = config.routing.chats.find((candidate) => {
    if (candidate.name === message.chatId || candidate.name === chatName) return true;
    return directory.idsNamed(candidate.name).includes(message.chatId);
  });
  if (!rule) {
    return {
      wake: true,
      bot: config.routing.default,
      addressedToBot,
      chatName,
      chatType,
      wakeReason: "default",
    };
  }
  if (rule.mode === "mentions_only" && !addressedToBot) {
    return {
      wake: false,
      bot: rule.bot,
      addressedToBot,
      chatName,
      chatType,
      wakeReason: "routed_mentions",
    };
  }
  return {
    wake: true,
    bot: rule.bot,
    addressedToBot,
    chatName,
    chatType,
    wakeReason: rule.mode === "all" ? "routed_all" : "routed_mentions",
  };
}

function isAddressed(message: StoredMessage, phone: string): boolean {
  if (message.quoted?.fromMe) return true;
  const digits = phone.replace(/\D/g, "");
  return (message.mentions ?? []).some((mention) => {
    const user = mention.split("@")[0]?.split(":")[0] ?? "";
    return user === digits || mention.replace(/\D/g, "") === digits;
  });
}
