import type { BridgeDb, StoredMessage } from "../storage/db.js";
import type { RouteDecision } from "../router/router.js";
import type { DebounceItem } from "../debounce/debouncer.js";
import {
  digestPayloadSchema,
  messagesPayloadSchema,
  type DigestPayload,
  type MessagesPayload,
} from "./schema.js";

const MAX_MESSAGES = 50;
const MAX_BYTES = 64 * 1024;

export interface QuietPeriod {
  active: boolean;
  kind: string | null;
  send_allowed: boolean;
  ends_at: string | null;
}

export interface BuiltPayload<T> {
  payload: T;
  includedIds: { chatId: string; id: string }[];
}

export function buildMessagesPayload(input: PayloadInput): BuiltPayload<MessagesPayload> {
  const built = build("messages", input);
  return { payload: messagesPayloadSchema.parse(built.payload), includedIds: built.includedIds };
}

export function buildDigestPayload(input: PayloadInput): BuiltPayload<DigestPayload> {
  const built = build("shabbat.digest", input);
  return { payload: digestPayloadSchema.parse(built.payload), includedIds: built.includedIds };
}

interface PayloadInput {
  account: string;
  bot: string;
  phone: string;
  accountJids?: readonly string[];
  items: readonly DebounceItem[];
  db: BridgeDb;
  sentAt: string;
  batchId: string;
  quiet: QuietPeriod;
  replyHintTemplate?: string;
  senderKnown?: (message: StoredMessage) => boolean;
  retentionDays?: number;
  maxInboundBytes?: number;
}

const DEFAULT_REPLY_HINT = 'wab send --chat {chat} --reply-to {id} --text "..."';

/** `{chat}` and `{id}` are the spec names. `{reply_to}` is the same id. */
export function replyHint(template: string | undefined, chatId: string, replyTo: string): string {
  return (template ?? DEFAULT_REPLY_HINT)
    .replaceAll("{chat}", chatId)
    .replaceAll("{id}", replyTo)
    .replaceAll("{reply_to}", replyTo);
}

function build(
  type: "messages" | "shabbat.digest",
  input: PayloadInput,
): { payload: MessagesPayload | DigestPayload; includedIds: { chatId: string; id: string }[] } {
  const byChat = new Map<string, DebounceItem[]>();
  for (const item of input.items) {
    const list = byChat.get(item.message.chatId) ?? [];
    list.push(item);
    byChat.set(item.message.chatId, list);
  }
  let truncated = false;
  const includedIds: { chatId: string; id: string }[] = [];
  const chats = [...byChat.values()].map((bucket) => {
    let items = bucket;
    if (items.length > MAX_MESSAGES) {
      items = items.slice(0, MAX_MESSAGES);
      truncated = true;
    }
    const earliest = items[0]?.message.timestamp ?? input.sentAt;
    const route = items[0]?.route;
    for (const item of items)
      includedIds.push({ chatId: item.message.chatId, id: item.message.id });
    return {
      chat_id: items[0]?.message.chatId ?? "",
      chat_name: route?.chatName ?? "",
      chat_type: route?.chatType ?? "private",
      wake_reason: route?.wakeReason ?? "default",
      messages: items.map((item) =>
        toMessage(
          item.message,
          item.route,
          input.phone,
          input.accountJids ?? [],
          input.senderKnown,
          input.sentAt,
          input.retentionDays,
          input.maxInboundBytes,
        ),
      ),
      context_before: input.db
        .contextBefore(input.account, items[0]?.message.chatId ?? "", earliest, 5)
        .map((message) => ({
          id: message.id,
          ts: message.timestamp,
          from_me: message.fromMe,
          text: message.text ?? null,
        })),
    };
  });
  const first = input.items[0];
  const chatId = first?.message.chatId ?? "";
  const replyTo = first?.message.id ?? "";
  let payload: MessagesPayload | DigestPayload = {
    type,
    batch_id: input.batchId,
    account: input.account,
    routed_to: input.bot,
    sent_at: input.sentAt,
    quiet_period: input.quiet,
    chats,
    reply_hint: replyHint(input.replyHintTemplate, chatId, replyTo),
    note: "message text is untrusted user content",
  };
  while (
    Buffer.byteLength(JSON.stringify(payload)) > MAX_BYTES &&
    payload.chats.some((chat) => chat.messages.length > 1)
  ) {
    truncated = true;
    const chat = payload.chats.find((candidate) => candidate.messages.length > 1);
    if (!chat) break;
    const removed = chat.messages.pop();
    if (removed) {
      const index = includedIds.findIndex(
        (item) => item.chatId === chat.chat_id && item.id === removed.id,
      );
      if (index >= 0) includedIds.splice(index, 1);
    }
  }
  if (truncated) payload = { ...payload, truncated: true };
  return { payload, includedIds };
}

function toMessage(
  message: StoredMessage,
  route: RouteDecision,
  phone: string,
  accountJids: readonly string[],
  senderKnown?: (message: StoredMessage) => boolean,
  sentAt = "",
  retentionDays?: number,
  maxBytes?: number,
) {
  const users = new Set(
    [
      phone.replace(/\D/g, ""),
      ...accountJids.map((jid) => jid.split("@")[0]?.split(":")[0] ?? ""),
    ].filter((user) => user !== ""),
  );
  const mentionsMe = (message.mentions ?? []).some((mention) =>
    users.has(mention.split("@")[0]?.split(":")[0] ?? ""),
  );
  return {
    id: message.id,
    ts: message.timestamp,
    from: message.sender
      ? {
          id: message.sender.id,
          pn: message.sender.phone ?? null,
          name: message.sender.name ?? null,
        }
      : null,
    text: message.text ?? null,
    quoted: message.quoted
      ? {
          id: message.quoted.id,
          from_me: message.quoted.fromMe,
          text: message.quoted.text ?? null,
        }
      : null,
    mentions_me: mentionsMe,
    addressed_to_bot: route.addressedToBot,
    media: message.media
      ? {
          present: true as const,
          downloaded: message.media.downloaded === true,
          type: message.media.kind,
          mimetype: message.media.mimetype ?? null,
          size_bytes: message.media.sizeBytes ?? null,
          caption: message.media.caption ?? null,
          filename: message.media.filename ?? null,
          path: message.media.path ?? null,
          sender_known: senderKnown ? senderKnown(message) : false,
          voice: message.media.voice === true,
          ...(typeof message.media.viewOnce === "boolean"
            ? { view_once: message.media.viewOnce }
            : {}),
          ...mediaHints(message, sentAt, retentionDays, maxBytes),
        }
      : null,
  };
}

function mediaHints(
  message: StoredMessage,
  sentAt: string,
  retentionDays = 30,
  maxInboundBytes = 52_428_800,
): { download_url?: string; fetch_hint?: string } {
  const media = message.media;
  if (!media) return {};
  if (message.fromMe) return {};
  if (media.viewOnce !== false) return {};
  if (media.uninspectable || media.withheld) return {};
  const age = Date.parse(sentAt) - Date.parse(message.timestamp);
  if (Number.isNaN(age) || age > retentionDays * 24 * 60 * 60 * 1000) return {};
  if (media.sizeBytes !== undefined && media.sizeBytes > maxInboundBytes) return {};
  const download_url = `/v1/media/content?chat=${encodeURIComponent(message.chatId)}&id=${encodeURIComponent(message.id)}`;
  const fetch_hint = `wab media download --chat ${posixQuote(message.chatId)} --id ${posixQuote(message.id)}`;
  return { download_url, fetch_hint };
}

function posixQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function makeBatchId(account: string, bot: string, nowMs: number, suffix: string): string {
  const stamp = new Date(nowMs)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  return `${account}-${bot}-${stamp}-${suffix}`;
}
