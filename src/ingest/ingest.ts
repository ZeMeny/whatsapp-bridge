import type { InboundMessage } from "../sessions/client.js";
import { BridgeDb, type StoredMessage } from "../storage/db.js";

export interface IngestResult {
  stored: boolean;
  /** True only for a newly stored ordinary inbound message. Reactions, edits, and fromMe do not wake. */
  wakes: boolean;
  message?: StoredMessage;
}

/**
 * Store one transport message.
 * Status broadcasts and protocol messages are ignored.
 * fromMe is stored so history and context_before can show it, and it does not wake.
 * Reactions and edits are stored and do not wake.
 * A duplicate primary key does not add a second seen row.
 */
export function ingestMessage(
  db: BridgeDb,
  inbound: InboundMessage,
  seenAt: string,
  account: string,
): IngestResult {
  if (inbound.kind === "status" || inbound.kind === "protocol")
    return { stored: false, wakes: false };
  const wakes = inbound.kind === "message" && !inbound.fromMe;
  const record: StoredMessage = {
    account,
    chatId: inbound.chatId,
    id: inbound.id,
    timestamp: inbound.timestamp,
    fromMe: inbound.fromMe,
    kind: inbound.kind,
    wakes,
    held: false,
    delivered: false,
  };
  if (inbound.sender) {
    record.sender = { ...inbound.sender };
    if (!inbound.media) delete record.sender.alternateId;
  }
  if (inbound.text !== undefined) record.text = inbound.text;
  if (inbound.quoted) record.quoted = inbound.quoted;
  if (inbound.mentions) record.mentions = [...inbound.mentions];
  if (inbound.media) record.media = { ...inbound.media, downloaded: false };
  if (inbound.reaction) record.reaction = inbound.reaction;
  if (inbound.edit) record.edit = inbound.edit;
  const inserted = db.insertMessage(record, seenAt);
  if (!inserted.stored) return { stored: false, wakes: false };
  return { stored: true, wakes, message: record };
}
