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

interface ResolvedIdentity {
  identifiers: string[];
  phones: Set<string>;
  lids: Set<string>;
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

  const senderStart = [senderId];
  if (message.sender?.alternateId) senderStart.push(message.sender.alternateId);
  const sender = closeIdentity(input, senderStart);
  if (!sender) return undefined;

  if (!group) {
    const senderIdNormalized = normalizeUserId(senderId);
    const chatIdNormalized = normalizeUserId(message.chatId);
    if (!senderIdNormalized || !chatIdNormalized) return undefined;
    if (senderIdNormalized !== chatIdNormalized) {
      const counterpart = closeIdentity(input, [message.chatId]);
      if (!counterpart) return undefined;
      if (!compatibleIdentity(sender, counterpart)) return undefined;
    }
  }
  return sender.identifiers;
}

function closeIdentity(
  input: SenderKnownInput,
  start: readonly string[],
): ResolvedIdentity | undefined {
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
  if (phones.size === 0 && lids.size === 0) return undefined;
  return { identifiers: [...phones, ...lids], phones, lids };
}

function compatibleIdentity(left: ResolvedIdentity, right: ResolvedIdentity): boolean {
  for (const phone of left.phones) {
    if (right.phones.size > 0 && !right.phones.has(phone)) return false;
  }
  for (const phone of right.phones) {
    if (left.phones.size > 0 && !left.phones.has(phone)) return false;
  }
  for (const lid of left.lids) {
    if (right.lids.size > 0 && !right.lids.has(lid)) return false;
  }
  for (const lid of right.lids) {
    if (left.lids.size > 0 && !left.lids.has(lid)) return false;
  }
  const sharedPhone = [...left.phones].some((phone) => right.phones.has(phone));
  const sharedLid = [...left.lids].some((lid) => right.lids.has(lid));
  return sharedPhone || sharedLid;
}

function lookupMapping(client: WhatsAppClient, id: string): LidMappingRead {
  const read = client.readLidMapping;
  if (!read) return { status: "missing" };
  const user = id.split("@")[0] ?? "";
  if (!/^\d+$/.test(user)) return { status: "error" };
  if (id.endsWith("@lid")) return read.call(client, `${user}_reverse`);
  return read.call(client, user);
}
