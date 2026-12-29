import type { LidMappingRead, WhatsAppClient } from "../sessions/client.js";
import type { StoredMessage } from "../storage/db.js";
import type { ContactSync } from "./sync.js";
import { normalizeUserId } from "./store.js";

export interface SenderKnownInput {
  message: StoredMessage;
  account: string;
  contacts: ContactSync;
  client: WhatsAppClient;
}

/** Compute `media.sender_known` from the stored sender and current contacts. */
export function mediaSenderKnown(input: SenderKnownInput): boolean {
  try {
    if (!input.message.media) return false;
    if (input.message.fromMe) return false;
    if (!input.contacts.isAvailable()) return false;
    const resolved = resolveSenderIdentity(input);
    if (!resolved) return false;
    return input.contacts.senderKnown(resolved);
  } catch {
    return false;
  }
}

function resolveSenderIdentity(input: SenderKnownInput): string[] | undefined {
  const message = input.message;
  const senderId = message.sender?.id;
  if (!senderId) return undefined;
  const group = message.chatId.endsWith("@g.us");
  if (group && senderId === message.chatId) return undefined;
  const start = [senderId];
  if (message.sender?.alternateId) start.push(message.sender.alternateId);
  if (!group) start.push(message.chatId);

  const phones = new Set<string>();
  const lids = new Set<string>();
  const queue = [...start];
  const seen = new Set<string>();

  const rows = input.contacts.listRows(input.account);
  while (queue.length > 0) {
    const raw = queue.pop();
    if (!raw) continue;
    const id = normalizeUserId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (id.endsWith("@lid")) lids.add(id);
    else phones.add(id);

    for (const row of rows) {
      if (!row.identifiers.includes(id) && row.recordKey !== id) continue;
      for (const other of row.identifiers) {
        if (!seen.has(other)) queue.push(other);
      }
    }

    const mapped = lookupMapping(input.client, id);
    if (mapped.status === "error") return undefined;
    if (mapped.status === "ok") {
      const other = id.endsWith("@lid") ? `${mapped.value}@s.whatsapp.net` : `${mapped.value}@lid`;
      if (!seen.has(other)) queue.push(other);
    }
  }

  if (phones.size > 1 || lids.size > 1) return undefined;
  if (!group) {
    const chat = normalizeUserId(message.chatId);
    const sender = normalizeUserId(senderId);
    if (chat && sender && chat !== sender) {
      const chatPhone = chat.endsWith("@s.whatsapp.net") ? chat : undefined;
      const chatLid = chat.endsWith("@lid") ? chat : undefined;
      if (chatPhone && phones.size > 0 && !phones.has(chatPhone)) return undefined;
      if (chatLid && lids.size > 0 && !lids.has(chatLid)) return undefined;
    }
  }
  return [...phones, ...lids];
}

function lookupMapping(client: WhatsAppClient, id: string): LidMappingRead {
  const read = client.readLidMapping;
  if (!read) return { status: "missing" };
  const user = id.split("@")[0] ?? "";
  if (!/^\d+$/.test(user)) return { status: "error" };
  if (id.endsWith("@lid")) return read.call(client, `${user}_reverse`);
  return read.call(client, user);
}
