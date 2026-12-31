import { createDecipheriv, createHash, createHmac } from "node:crypto";

/**
 * Polls and poll votes, read from raw Baileys messages.
 *
 * A poll creation carries the question, the options, and (in
 * `messageContextInfo.messageSecret`) the key that encrypts its votes.
 * A vote arrives as `pollUpdateMessage` with an encrypted payload. Baileys
 * 7.0.0-rc14 does not decrypt it, so the bridge does.
 */

export interface PollCreation {
  chatId: string;
  pollId: string;
  /** ISO-8601 timestamp of the poll message. */
  createdAt: string;
  fromMe: boolean;
  creatorJid?: string;
  creatorAlt?: string;
  name?: string;
  options: string[];
  selectableCount?: number;
  /** Base64 of the 32-byte message secret. Never returned by the API. */
  secret?: string;
}

export interface PollVoteUpdate {
  chatId: string;
  pollId: string;
  voteMsgId: string;
  /** ISO-8601 timestamp of the vote. */
  votedAt: string;
  fromMe: boolean;
  voterJid?: string;
  voterAlt?: string;
  voterName?: string;
  encPayload: Uint8Array;
  encIv: Uint8Array;
  /** JIDs named on the poll creation key, used as creator candidates. */
  keyParticipants: string[];
}

const CREATION_KEYS = [
  "pollCreationMessage",
  "pollCreationMessageV2",
  "pollCreationMessageV3",
  "pollCreationMessageV5",
] as const;

const WRAPPER_KEYS = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
  "deviceSentMessage",
  "editedMessage",
  "associatedChildMessage",
  "pollCreationMessageV4",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Unwrap container messages, including the `pollCreationMessageV4` future-proof wrapper. */
export function unwrapPollContent(
  message: Record<string, unknown> | null | undefined,
): Record<string, unknown> | undefined {
  if (!isRecord(message)) return undefined;
  let current: Record<string, unknown> = message;
  for (let depth = 0; depth < 6; depth += 1) {
    const wrapper = WRAPPER_KEYS.find((key) => isRecord(current[key]));
    if (!wrapper) break;
    const inner = current[wrapper];
    if (!isRecord(inner) || !isRecord(inner.message)) break;
    current = inner.message;
  }
  return current;
}

export function bytesOf(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "number"))
    return Uint8Array.from(value as number[]);
  if (typeof value === "string") return Uint8Array.from(Buffer.from(value, "base64"));
  if (isRecord(value) && value.type === "Buffer" && Array.isArray(value.data))
    return Uint8Array.from(value.data as number[]);
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length > 0 && keys.every((key) => /^\d+$/.test(key))) {
      const out = new Uint8Array(keys.length);
      for (const key of keys) out[Number(key)] = Number(value[key]);
      return out;
    }
  }
  return undefined;
}

function timestampIso(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  let seconds: number | undefined;
  if (typeof value === "number") seconds = value;
  else if (typeof value === "string" && value.trim() !== "") seconds = Number(value);
  else if (typeof value === "object" && "toNumber" in value) {
    const toNumber = (value as { toNumber?: unknown }).toNumber;
    if (typeof toNumber === "function") seconds = (toNumber as () => number).call(value);
  } else if (isRecord(value) && typeof value.low === "number") seconds = value.low;
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  return new Date(seconds * 1000).toISOString();
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** The part of a raw Baileys message that poll parsing reads. */
export interface PollRawMessage {
  key?: {
    remoteJid?: string | null;
    remoteJidAlt?: string | null;
    fromMe?: boolean | null;
    id?: string | null;
    participant?: string | null;
    participantAlt?: string | null;
  } | null;
  messageTimestamp?: unknown;
  pushName?: string | null;
  message?: Record<string, unknown> | null;
}

/** True when the raw message is a poll creation or a poll vote (after unwrapping). */
export function isPollTraffic(raw: PollRawMessage): boolean {
  const content = unwrapPollContent(raw.message ?? undefined);
  if (!content) return false;
  if (isRecord(content.pollUpdateMessage)) return true;
  return CREATION_KEYS.some((key) => isRecord(content[key]));
}

export function readPollCreation(raw: PollRawMessage): PollCreation | undefined {
  const content = unwrapPollContent(raw.message ?? undefined);
  if (!content) return undefined;
  const key = CREATION_KEYS.find((item) => isRecord(content[item]));
  if (!key) return undefined;
  const poll = content[key] as Record<string, unknown>;
  const chatId = str(raw.key?.remoteJid);
  const pollId = str(raw.key?.id);
  const createdAt = timestampIso(raw.messageTimestamp);
  if (!chatId || !pollId || !createdAt) return undefined;
  const options = Array.isArray(poll.options)
    ? poll.options
        .map((option) =>
          isRecord(option) && typeof option.optionName === "string" ? option.optionName : "",
        )
        .filter((name) => name !== "")
    : [];
  const info = isRecord(content.messageContextInfo) ? content.messageContextInfo : undefined;
  const secretBytes = info ? bytesOf(info.messageSecret) : undefined;
  const fromMe = raw.key?.fromMe === true;
  const creation: PollCreation = {
    chatId,
    pollId,
    createdAt,
    fromMe,
    options,
  };
  const creator = str(raw.key?.participant) ?? (chatId.endsWith("@g.us") ? undefined : chatId);
  if (!fromMe && creator) creation.creatorJid = creator;
  const alt = str(raw.key?.participantAlt) ?? str(raw.key?.remoteJidAlt);
  if (!fromMe && alt) creation.creatorAlt = alt;
  if (typeof poll.name === "string") creation.name = poll.name;
  if (typeof poll.selectableOptionsCount === "number")
    creation.selectableCount = poll.selectableOptionsCount;
  if (secretBytes && secretBytes.length > 0)
    creation.secret = Buffer.from(secretBytes).toString("base64");
  return creation;
}

export function readPollVote(raw: PollRawMessage): PollVoteUpdate | undefined {
  const content = unwrapPollContent(raw.message ?? undefined);
  if (!content || !isRecord(content.pollUpdateMessage)) return undefined;
  const update = content.pollUpdateMessage;
  const target = isRecord(update.pollCreationMessageKey)
    ? update.pollCreationMessageKey
    : undefined;
  const chatId = str(raw.key?.remoteJid);
  const pollId = str(target?.id);
  const voteMsgId = str(raw.key?.id);
  if (!chatId || !pollId || !voteMsgId) return undefined;
  const vote = isRecord(update.vote) ? update.vote : undefined;
  const encPayload = vote ? bytesOf(vote.encPayload) : undefined;
  const encIv = vote ? bytesOf(vote.encIv) : undefined;
  if (!encPayload || !encIv) return undefined;
  let votedAt = timestampIso(raw.messageTimestamp);
  const senderMs = update.senderTimestampMs;
  if (!votedAt && senderMs !== undefined) {
    const ms = typeof senderMs === "number" ? senderMs : Number(String(senderMs));
    if (Number.isFinite(ms) && ms > 0) votedAt = new Date(ms).toISOString();
  }
  if (!votedAt) return undefined;
  const fromMe = raw.key?.fromMe === true;
  const result: PollVoteUpdate = {
    chatId,
    pollId,
    voteMsgId,
    votedAt,
    fromMe,
    encPayload,
    encIv,
    keyParticipants: [],
  };
  const voter = str(raw.key?.participant) ?? (chatId.endsWith("@g.us") ? undefined : chatId);
  if (!fromMe && voter) result.voterJid = voter;
  const alt = str(raw.key?.participantAlt) ?? str(raw.key?.remoteJidAlt);
  if (!fromMe && alt) result.voterAlt = alt;
  if (!fromMe && typeof raw.pushName === "string" && raw.pushName.trim() !== "")
    result.voterName = raw.pushName.trim();
  for (const candidate of [target?.participant, target?.remoteJid]) {
    const value = str(candidate);
    if (value && value !== chatId) result.keyParticipants.push(value);
  }
  return result;
}

export function optionHash(name: string): string {
  return createHash("sha256").update(Buffer.from(name, "utf8")).digest("hex");
}

export function mapOptionHashes(
  selected: readonly Uint8Array[],
  options: readonly string[],
): string[] {
  const byHash = new Map(options.map((name) => [optionHash(name), name]));
  return selected.map((hash) => byHash.get(Buffer.from(hash).toString("hex")) ?? "unknown");
}

function normalized(jid: string | undefined): string | undefined {
  if (!jid) return undefined;
  const [user, server] = jid.split("@");
  if (!user || !server) return jid;
  const bare = user.split(":")[0] ?? "";
  if (bare === "") return undefined;
  return bare + "@" + (server === "c.us" ? "s.whatsapp.net" : server);
}

export function uniqueJids(values: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const norm = normalized(value);
    if (norm && !out.includes(norm)) out.push(norm);
  }
  return out;
}

/**
 * Decrypt one vote. The key derivation binds the poll creator and the voter,
 * and either side may be addressed by phone JID or by LID, so every candidate
 * pair is tried until one authenticates.
 */
/**
 * Decrypt one vote. Mirrors Baileys `decryptPollVote`: the key is derived from
 * the poll secret, the poll id, the poll creator, and the voter. Either side may
 * be addressed by phone JID or by LID, so every candidate pair is tried until
 * one authenticates.
 */
export function decryptVote(
  vote: { encPayload: Uint8Array; encIv: Uint8Array },
  pollId: string,
  secretBase64: string,
  creators: readonly string[],
  voters: readonly string[],
): Uint8Array[] | undefined {
  const pollEncKey = Buffer.from(secretBase64, "base64");
  const key0 = createHmac("sha256", new Uint8Array(32)).update(pollEncKey).digest();
  for (const pollCreatorJid of creators) {
    for (const voterJid of voters) {
      try {
        const sign = Buffer.concat([
          Buffer.from(pollId),
          Buffer.from(pollCreatorJid),
          Buffer.from(voterJid),
          Buffer.from("Poll Vote"),
          new Uint8Array([1]),
        ]);
        const decKey = createHmac("sha256", key0).update(sign).digest();
        const payload = Buffer.from(vote.encPayload);
        if (payload.length < 16) continue;
        const decipher = createDecipheriv("aes-256-gcm", decKey, Buffer.from(vote.encIv));
        decipher.setAAD(Buffer.from(pollId + "\u0000" + voterJid));
        decipher.setAuthTag(payload.subarray(payload.length - 16));
        const plain = Buffer.concat([
          decipher.update(payload.subarray(0, payload.length - 16)),
          decipher.final(),
        ]);
        return decodeSelectedOptions(plain);
      } catch {
        // Wrong candidate pair: try the next one.
      }
    }
  }
  return undefined;
}

/** Read `repeated bytes selectedOptions = 1` from a PollVoteMessage. */
export function decodeSelectedOptions(plain: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let offset = 0;
  const varint = (): number => {
    let value = 0;
    let shift = 0;
    while (offset < plain.length) {
      const byte = plain[offset++] ?? 0;
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
      shift += 7;
      if (shift > 63) throw new Error("varint too long");
    }
    throw new Error("truncated varint");
  };
  while (offset < plain.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 2) {
      const length = varint();
      if (offset + length > plain.length) throw new Error("truncated field");
      if (field === 1) out.push(Uint8Array.from(plain.subarray(offset, offset + length)));
      offset += length;
    } else if (wire === 0) {
      varint();
    } else if (wire === 5) {
      offset += 4;
    } else if (wire === 1) {
      offset += 8;
    } else {
      throw new Error("unsupported wire type");
    }
  }
  return out;
}
