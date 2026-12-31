/**
 * Baileys adapter behind {@link WhatsAppClient}.
 *
 * Baileys types stay in this file. Callers see the transport interface, account
 * notices, and the small socket seam tests use. The real socket is opt-in via
 * `allowRealSocket` so unit tests and CI never dial WhatsApp.
 *
 * Pinned to baileys 7.0.0-rc14, which is past the GHSA-qvv5-jq5g-4cgg fix in
 * 7.0.0-rc12. The socket does not use the WA Web revision shipped with that
 * package: WhatsApp rejects 2.3000.1043857760 with status 405. Each open
 * resolves a revision from web.whatsapp.com and falls back to
 * {@link LAST_KNOWN_GOOD_WA_VERSION} when that lookup is not current.
 * `fetchLatestBaileysVersion` is not used. It reports the rejected revision
 * as latest.
 */

import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  S_WHATSAPP_NET,
  generateMessageIDV2,
  jidNormalizedUser,
  proto,
  type BinaryNode,
  useMultiFileAuthState,
  type AnyMessageContent,
  type AuthenticationState,
  type GroupMetadata,
  type WAMessage,
} from "baileys";
import { readContactSnapshot } from "./baileys-contacts.js";
import { inspectInboundMedia, unwrapText } from "./inbound-media-inspect.js";
import { isPollTraffic } from "../polls/polls.js";
import { InboundMediaStore } from "./inbound-media-store.js";
import {
  cloneMappedMediaMessage,
  downloadMappedMediaStream,
  metadataFromInspection,
  type InboundMediaMetadata,
  type InboundMediaTransport,
} from "./inbound-media-transport.js";
import type { Readable } from "node:stream";
import {
  TransportError,
  assertDownloadMedia,
  assertDownloadedMedia,
  assertInboundMessage,
  assertMarkRead,
  assertOutboundMessage,
  assertPresenceUpdate,
  type ConnectionReason,
  type ConnectionState,
  type ConnectionUpdate,
  type DownloadMediaInput,
  type DownloadedMedia,
  type InboundEdit,
  type InboundKind,
  type InboundMedia,
  type InboundMessage,
  type InboundReaction,
  type ContactUpsert,
  type LidMappingRead,
  type MarkReadInput,
  type MediaKind,
  type MessageParticipant,
  type OutboundMessage,
  type SavedContactSnapshot,
  isPathMedia,
  type PresenceUpdate,
  type QuotedMessage,
  type ReceiptKind,
  type SendResult,
  type Unsubscribe,
  type WhatsAppClient,
  type WhatsAppClientEvents,
} from "./client.js";
import { disconnectCode, failureReason, redactLogText } from "./failure-reason.js";
import { SocketTraffic } from "./socket-traffic.js";
import { applyGroupUpdate, bindGroupCache, GroupMetadataCache } from "./group-metadata.js";
import { ensurePrivateDir, restrictTree } from "../permissions.js";
import { QR_WINDOW_MS, QrWindow, deleteQrPng, type AccountNotice } from "./qr.js";

export type { AccountNotice } from "./qr.js";
export { QR_WINDOW_MS } from "./qr.js";

/**
 * Browser tuple sent on every socket.
 *
 * Pairing registration maps the second element through `getCompanionWebClientType`
 * (`lib/Utils/companion-reg-client-utils.js`). Chrome, Edge, Firefox, IE, Opera,
 * Safari, and Desktop become a real companion. Any other name, including
 * "WhatsApp Bridge", becomes OTHER_WEB_CLIENT (9). The phone then rejects the
 * code. QR linking uses `getPlatformType`, which falls back to CHROME, so the
 * same custom name does not break a QR scan.
 */
export const BAILEYS_BROWSER = Browsers.ubuntu("Chrome");

/**
 * WA Web revision known to be accepted after WhatsApp started rejecting
 * 2.3000.1043857760 with status 405 on 2026-11-30.
 * Observed live from web.whatsapp.com on 2026-12-01.
 */
export const LAST_KNOWN_GOOD_WA_VERSION: [number, number, number] = [2, 3000, 1056658690];

/** Bound for the live revision lookup so a socket open, including a reconnect, cannot hang. */
export const WA_VERSION_FETCH_TIMEOUT_MS = 5_000;

type WaVersionSource = "live" | "pinned" | "config";
type WaVersionFallbackReason = "timeout" | "not_latest" | "error" | "invalid";

/**
 * How long each QR ref lives after `wab pair`.
 * Baileys defaults are 60s for the first ref and 20s after that
 * (`lib/Socket/socket.js`). When the refs run out the socket closes. A later
 * socket sees `creds.me`, which `requestPairingCode` set, and logs in instead
 * of registering, so WhatsApp answers `logged_out`. Normal QR linking leaves
 * the timeout unset and keeps the ~20s refresh.
 */
export const PAIRING_QR_TIMEOUT_MS = QR_WINDOW_MS;

export type LinkPurpose = "qr" | "pairing";

/** Socket identity for a QR link or for a phone-number pairing code. */
export function linkSocketConfig(purpose: LinkPurpose): {
  browser: [string, string, string];
  qrTimeout?: number;
} {
  if (purpose === "pairing") {
    return { browser: BAILEYS_BROWSER, qrTimeout: PAIRING_QR_TIMEOUT_MS };
  }
  return { browser: BAILEYS_BROWSER };
}

/** Offline appends older than this are left out. History sync is already disabled. */
const OFFLINE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** How far ahead of this host an offline timestamp may be. */
const OFFLINE_FUTURE_MS = 10 * 60 * 1000;
/** Subset of a Baileys connection update. This is our shape, not a Baileys type. */
export interface AdapterConnectionUpdate {
  connection?: "open" | "connecting" | "close";
  qr?: string;
  lastDisconnect?: { error?: unknown };
}

export interface AdapterMessageKey {
  remoteJid?: string | null;
  remoteJidAlt?: string | null;
  fromMe?: boolean | null;
  id?: string | null;
  participant?: string | null;
  participantAlt?: string | null;
  isViewOnce?: boolean | null;
}

/** Subset of a Baileys message the mapper reads. */
export interface AdapterMessage {
  key?: AdapterMessageKey | null;
  messageTimestamp?: unknown;
  pushName?: string | null;
  message?: Record<string, unknown> | null;
  messageStubType?: number | null;
}

export interface AdapterUpsert {
  type?: string;
  messages?: readonly AdapterMessage[];
  requestId?: string;
}

/** Quote the real socket turns into a Baileys quoted message. */
export interface AdapterQuote {
  /** Non-empty stored text or a media placeholder. */
  text: string;
  /** True when the quoted row was sent by this account. */
  fromMe: boolean;
  /**
   * Author to put on the quote, already in the destination's addressing space
   * when the caller resolved a phone JID. Omitted for a fromMe quote; that
   * author comes from {@link AdapterSendInput.self}.
   */
  participant?: string;
}

/** `creds.me` for this account. Device suffixes are stripped when quoting. */
export interface AdapterSelf {
  id?: string;
  lid?: string;
}

export interface AdapterSendInput {
  chatId: string;
  /** WhatsApp id minted by the outbox. Passed through as Baileys `messageId`. */
  messageId?: string;
  text?: string;
  mentions?: readonly string[];
  replyToId?: string;
  replyFromMe?: boolean;
  quote?: AdapterQuote;
  self?: AdapterSelf;
  media?:
    | {
        kind: MediaKind;
        mimetype: string;
        data: Uint8Array;
        filename?: string;
        caption?: string;
      }
    | {
        kind: MediaKind;
        mimetype: string;
        path: string;
        size: number;
        filename?: string;
        caption?: string;
      };
}

/**
 * Socket the adapter drives. Production wraps Baileys. Tests pass a fake that
 * never opens a network connection.
 */
export interface AdapterSocket {
  sendMessage(input: AdapterSendInput): Promise<{ id: string }>;
  sendPresence(update: PresenceUpdate): Promise<void>;
  readMessages(input: MarkReadInput): Promise<void>;
  requestPairingCode(phoneDigits: string): Promise<string>;
  downloadMedia(message: AdapterMessage): Promise<Uint8Array>;
  /** Stream decrypted media. Production omits Baileys reuploadRequest. */
  downloadMediaStream?(message: AdapterMessage): Promise<import("node:stream").Readable>;
  updateMediaMessage?(message: AdapterMessage): Promise<AdapterMessage>;
  listGroups?(): Promise<readonly { id: string; name: string }[]>;
  /** Cheap IQ. Rejects when no reply is matched. Test sockets may omit it. */
  probe?(): Promise<void>;
  end(): void;
  /** Message stanza the trace hook saw. Absent when this socket has no hook. */
  onStanza?(listener: (id: string) => void): void;
  /** Any `xml send` trace. The xml is not included. */
  onHookTrace?(listener: () => void): void;
  /** Read-only IQ. Used for the separate contact snapshot. Test sockets may omit it. */
  query?(node: BinaryNode): Promise<BinaryNode>;
  /** Read-only app-state sync key lookup. Must not write the key store. */
  getAppStateSyncKey?(keyId: string): Promise<{ keyData?: Uint8Array | null } | null | undefined>;
  /** Read-only stored app-state version. Used only to judge an empty collection. */
  getAppStateSyncVersion?(name: string): Promise<number | undefined>;
  /** Address-book upserts. Test sockets may omit this. */
  onContactsUpsert?(listener: (contacts: readonly ContactUpsert[]) => void): void;
  /** Server ack, including one with `error`. */
  onAck?(listener: (ack: { id: string; error?: string }) => void): void;
  /** Receipt at SERVER_ACK or above. `kind` is delivery, read, server_ack, or participant. */
  onReceipt?(listener: (receipt: { id: string; kind: ReceiptKind }) => void): void;
  /** fromMe upsert whose status is the server's. */
  onServerEcho?(listener: (echo: { id: string }) => void): void;
  onConnection(listener: (update: AdapterConnectionUpdate) => void): void;
  onUpsert(listener: (upsert: AdapterUpsert) => void): void;
  onCreds(listener: () => void): void;
  /**
   * One decoded inbound frame (`ws` event `frame` in `lib/Socket/socket.js`).
   * The listener must not read the body. A test socket may omit this.
   */
  onFrame?(listener: () => void): void;
  /** Media location updates from `messages.update`, independent of delivery status. */
  onMediaUpdate?(
    listener: (update: {
      key: AdapterMessageKey;
      update: { message?: Record<string, unknown> };
    }) => void,
  ): void;
}

/**
 * Creds fields a pairing attempt writes before it finishes.
 * `requestPairingCode` sets `me` and `pairingCode` while `registered` is still false.
 */
export interface AuthCredsSnapshot {
  me?: { id?: string; lid?: string; name?: string };
  pairingCode?: string;
}

export interface AuthLoaderResult {
  registered: boolean;
  /** Our own JID, when auth knows it, so a quote can set `fromMe`. */
  meId?: string;
  /** Account LID, when auth knows it. Mentions often use this instead of the phone. */
  meLid?: string;
  saveCreds: () => Promise<void>;
  /**
   * Mutable creds this loader owns. Production passes the multi-file object.
   * Tests pass the object their `creds.update` handler persists.
   */
  creds?: AuthCredsSnapshot;
}

export interface BaileysClientOptions {
  authDir: string;
  qrPngPath: string;
  qrWindowMs?: number;
  /** Delay before reconnect attempt `attempt` (0-based). Default: 1s, 2s, 4s, … capped at 30s. */
  reconnectDelayMs?: (attempt: number) => number;
  /**
   * Test seam. When set, the real Baileys socket is not created.
   * `purpose` is `pairing` for the socket that will serve a phone-number code.
   */
  socketFactory?: (purpose: LinkPurpose) => AdapterSocket | Promise<AdapterSocket>;
  /** How long to wait for the first QR before giving up on a pairing code. */
  pairingReadyTimeoutMs?: number;
  /** Test seam for auth. Production uses Baileys multi-file auth in `authDir`. */
  authState?: () => Promise<AuthLoaderResult>;
  /**
   * Open a real WhatsApp socket. Leave this unset in tests and CI.
   * Ignored when `socketFactory` is set.
   */
  allowRealSocket?: boolean;
  /**
   * WA Web version passed to the socket instead of the live lookup.
   * Set from `account.wa_version`. Three non-negative integers.
   */
  waVersion?: readonly [number, number, number];
  /** Structured logs. Connection events use `info`. Baileys warnings use `warn` when set. */
  logger?: {
    info: (obj: Record<string, unknown>) => void;
    warn?: (obj: Record<string, unknown>) => void;
  };
}

type ListenerMap = {
  [K in keyof WhatsAppClientEvents]: Set<(payload: WhatsAppClientEvents[K]) => void>;
};

function defaultReconnectDelay(attempt: number): number {
  const exponent = Math.min(Math.max(attempt, 0), 5);
  return Math.min(30_000, 1_000 * 2 ** exponent);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") {
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
  }
  if (!isRecord(value)) return undefined;
  if (typeof value.toNumber === "function") {
    const number = (value.toNumber as () => unknown)();
    if (typeof number === "number" && Number.isFinite(number)) return number;
  }
  if (typeof value.low === "number" && Number.isFinite(value.low)) {
    const high = typeof value.high === "number" && Number.isFinite(value.high) ? value.high : 0;
    return high * 2 ** 32 + (value.low >>> 0);
  }
  return undefined;
}

function timestampIso(value: unknown): string | undefined {
  const number = asNumber(value);
  if (number === undefined) return undefined;
  const millis = number > 1e12 ? number : number * 1000;
  const date = new Date(millis);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

function messageMillis(value: unknown): number | undefined {
  const iso = timestampIso(value);
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms;
}

/**
 * User part of a `@s.whatsapp.net` JID, without a device suffix.
 * Other servers are not phone-number mappings.
 */
function pnUserOf(jid: string): string | undefined {
  const suffix = "@s.whatsapp.net";
  if (!jid.endsWith(suffix)) return undefined;
  const user = jid.slice(0, jid.length - suffix.length).split(":")[0] ?? "";
  if (!/^\d+$/.test(user)) return undefined;
  return user;
}

/** Private chats and groups. Newsletters, status, and other servers are not. */
function isOfflineChat(jid: string): boolean {
  if (jid === "" || jid === "status@broadcast") return false;
  return jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid") || jid.endsWith("@g.us");
}

const USER_CONTENT_KEYS = [
  "extendedTextMessage",
  "imageMessage",
  "videoMessage",
  "audioMessage",
  "documentMessage",
  "stickerMessage",
  "reactionMessage",
  "contactMessage",
  "contactsArrayMessage",
  "locationMessage",
  "liveLocationMessage",
  "pollCreationMessage",
] as const;

/** Text, media, or a reaction. Stubs, protocol messages, and call offers are not. */
function hasUserMessageContent(raw: AdapterMessage): boolean {
  if (raw.messageStubType !== undefined && raw.messageStubType !== null) return false;
  const content = isRecord(raw.message) ? unwrap(raw.message) : undefined;
  if (!content) return false;
  if (isRecord(content.protocolMessage) || isRecord(content.call)) return false;
  if (typeof content.conversation === "string" && content.conversation.trim() !== "") return true;
  return USER_CONTENT_KEYS.some((key) => isRecord(content[key]));
}

function unwrap(message: Record<string, unknown>): Record<string, unknown> {
  return unwrapText(message) ?? message;
}

function textOf(content: Record<string, unknown> | undefined): string | undefined {
  if (!content) return undefined;
  if (typeof content.conversation === "string" && content.conversation !== "") {
    return content.conversation;
  }
  const extended = content.extendedTextMessage;
  if (isRecord(extended) && typeof extended.text === "string" && extended.text !== "") {
    return extended.text;
  }
  for (const key of ["imageMessage", "videoMessage", "documentMessage"] as const) {
    const media = content[key];
    if (isRecord(media) && typeof media.caption === "string" && media.caption !== "") {
      return media.caption;
    }
  }
  return undefined;
}

function contextInfo(content: Record<string, unknown>): Record<string, unknown> | undefined {
  for (const value of Object.values(content)) {
    if (isRecord(value) && isRecord(value.contextInfo)) return value.contextInfo;
  }
  return undefined;
}

function mediaOf(raw: AdapterMessage): InboundMedia | undefined {
  const inspection = inspectInboundMedia(raw);
  if (inspection.overflow) {
    return { kind: "document", uninspectable: true, viewOnce: inspection.viewOnce };
  }
  if (inspection.withheld) {
    return { kind: "document", viewOnce: true, withheld: true, voice: false };
  }
  if (!inspection.kind) return undefined;
  const media: InboundMedia = {
    kind: inspection.kind,
    viewOnce: inspection.viewOnce,
    voice: inspection.voice,
  };
  if (inspection.mimetype) media.mimetype = inspection.mimetype;
  if (inspection.caption) media.caption = inspection.caption;
  if (inspection.filename) media.filename = inspection.filename;
  if (inspection.sizeBytes !== undefined) media.sizeBytes = inspection.sizeBytes;
  return media;
}

function phoneFromJid(jid: string | null | undefined): string | undefined {
  if (!jid) return undefined;
  const [user, server] = jid.split("@");
  if (!user || (server !== "s.whatsapp.net" && server !== "c.us")) return undefined;
  const digits = user.split(":")[0];
  if (!digits || !/^\d+$/.test(digits)) return undefined;
  return `+${digits}`;
}

function userPart(jid: string | null | undefined): string {
  if (!jid) return "";
  return jid.split("@")[0]?.split(":")[0] ?? "";
}

/**
 * Map one Baileys message into the transport shape.
 * Returns undefined when the payload cannot satisfy the transport contract.
 * Callers pass live `notify` messages and offline `append` deliveries.
 */
export function mapBaileysMessage(
  raw: AdapterMessage,
  meIds: readonly string[] | undefined,
): InboundMessage | undefined {
  const id = raw.key?.id?.trim() ?? "";
  const chatId = raw.key?.remoteJid?.trim() ?? "";
  if (id === "" || chatId === "") return undefined;
  const timestamp = timestampIso(raw.messageTimestamp);
  if (!timestamp) return undefined;
  const fromMe = raw.key?.fromMe === true;
  const content = isRecord(raw.message) ? unwrap(raw.message) : undefined;

  let kind: InboundKind = "message";
  let text: string | undefined;
  let media: InboundMedia | undefined;
  let reaction: InboundReaction | undefined;
  let edit: InboundEdit | undefined;
  let quoted: QuotedMessage | undefined;
  let mentions: string[] | undefined;

  if (content && isRecord(content.reactionMessage)) {
    const target = content.reactionMessage.key;
    const targetId = isRecord(target) && typeof target.id === "string" ? target.id.trim() : "";
    if (targetId === "") return undefined;
    kind = "reaction";
    reaction = {
      emoji: typeof content.reactionMessage.text === "string" ? content.reactionMessage.text : "",
      targetId,
    };
  } else if (content && isRecord(content.protocolMessage)) {
    const protocol = content.protocolMessage;
    const editType = protocol.type === 14 || protocol.type === "MESSAGE_EDIT";
    if (editType) {
      const target = protocol.key;
      const targetId = isRecord(target) && typeof target.id === "string" ? target.id.trim() : "";
      if (targetId === "") return undefined;
      kind = "edit";
      edit = { targetId };
      text = textOf(isRecord(protocol.editedMessage) ? unwrap(protocol.editedMessage) : undefined);
    } else {
      kind = "protocol";
    }
  } else if (chatId === "status@broadcast") {
    kind = "status";
    text = textOf(content);
    media = mediaOf(raw);
  } else if (!content && raw.messageStubType !== undefined && raw.messageStubType !== null) {
    kind = "protocol";
  } else if (content || mediaOf(raw)) {
    text = textOf(content);
    media = mediaOf(raw);
    const info = content ? contextInfo(content) : undefined;
    if (info) {
      if (Array.isArray(info.mentionedJid)) {
        const ids = info.mentionedJid.filter(
          (item): item is string => typeof item === "string" && item.trim() !== "",
        );
        if (ids.length > 0) mentions = ids;
      }
      if (typeof info.stanzaId === "string" && info.stanzaId.trim() !== "") {
        const participant = typeof info.participant === "string" ? info.participant : undefined;
        quoted = {
          id: info.stanzaId,
          fromMe: (meIds ?? []).some(
            (id) => userPart(participant) !== "" && userPart(participant) === userPart(id),
          ),
        };
        const quotedText = textOf(
          isRecord(info.quotedMessage) ? unwrap(info.quotedMessage) : undefined,
        );
        if (quotedText !== undefined) quoted.text = quotedText;
      }
    }
  } else {
    return undefined;
  }

  let sender: MessageParticipant | undefined;
  if (!fromMe) {
    const participant = raw.key?.participant?.trim();
    const senderId = participant || (chatId.endsWith("@g.us") ? undefined : chatId);
    if (senderId) {
      sender = { id: senderId };
      const phone =
        phoneFromJid(raw.key?.participantAlt) ??
        phoneFromJid(raw.key?.remoteJidAlt) ??
        phoneFromJid(senderId);
      if (phone) sender.phone = phone;
      if (typeof raw.pushName === "string" && raw.pushName.trim() !== "")
        sender.name = raw.pushName.trim();
      if (media) {
        const alternate = chatId.endsWith("@g.us")
          ? raw.key?.participantAlt?.trim()
          : raw.key?.remoteJidAlt?.trim();
        if (alternate) sender.alternateId = alternate;
      }
    }
  }

  const message: InboundMessage = { id, chatId, timestamp, fromMe, kind };
  if (sender) message.sender = sender;
  if (text !== undefined) message.text = text;
  if (quoted) message.quoted = quoted;
  if (mentions) message.mentions = mentions;
  if (media) message.media = media;
  if (reaction) message.reaction = reaction;
  if (edit) message.edit = edit;
  try {
    assertInboundMessage(message);
  } catch {
    return undefined;
  }
  return message;
}

interface BaileysLogger {
  level: string;
  child(obj: Record<string, unknown>): BaileysLogger;
  trace(obj: unknown, msg?: string): void;
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

const SECRET_LOG_KEYS = new Set([
  "message",
  "messages",
  "conversation",
  "text",
  "caption",
  "content",
  "body",
  "mediaKey",
  "fileSha256",
  "fileEncSha256",
  "jpegThumbnail",
  "directPath",
  "url",
  "qr",
  "pairingCode",
  "private",
  "privateKey",
  "secret",
  "identityKey",
  "senderKey",
  "enc",
  "scanLengths",
  "scansSidecar",
  "firstFrameSidecar",
  "streamingSidecar",
  "mediaKeyTimestamp",
  "pushName",
  "notify",
  "verifiedBizName",
  "verifiedName",
  "node",
  "xml",
  "stanza",
  "payload",
  "fullNode",
]);

function redactLogValue(value: unknown, depth: number): unknown {
  if (depth > 6) return "[redacted]";
  if (typeof value === "string") return redactLogText(value).slice(0, 300);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (value === undefined) return undefined;
  if (typeof value === "bigint") return redactLogText(value.toString());
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) return "[binary]";
  if (value instanceof Error) {
    const statusCode = disconnectCode(value);
    const error: Record<string, unknown> = {
      name: value.name,
      message: redactLogText(value.message).slice(0, 300),
    };
    if (statusCode !== undefined) error.statusCode = statusCode;
    return error;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redactLogValue(item, depth + 1));
  }
  if (!isRecord(value)) return "[redacted]";
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).slice(0, 40)) {
    if (SECRET_LOG_KEYS.has(key)) {
      out[key] = "[redacted]";
      continue;
    }
    out[key] = redactLogValue(value[key], depth + 1);
  }
  return out;
}

/**
 * Baileys logger at warn. trace, debug, and info are dropped.
 * Warn and error records are redacted before they reach the bridge log.
 */
export function createBaileysLogger(
  sink: { warn(obj: Record<string, unknown>): void },
  bindings: Record<string, unknown> = {},
): BaileysLogger {
  const write = (level: "warn" | "error", obj: unknown, msg?: string): void => {
    const record: Record<string, unknown> = { ...bindings };
    if (isRecord(obj)) {
      const fields = redactLogValue(obj, 0);
      if (isRecord(fields)) Object.assign(record, fields);
    } else if (typeof obj === "string" && msg === undefined) {
      record.msg = redactLogText(obj).slice(0, 300);
    }
    if (typeof msg === "string") record.msg = redactLogText(msg).slice(0, 300);
    record.event = "baileys";
    record.level = level;
    sink.warn(record);
  };
  return {
    level: "warn",
    child(extra) {
      const redacted = redactLogValue(extra, 0);
      const merged = isRecord(redacted) ? { ...bindings, ...redacted } : { ...bindings };
      delete merged.event;
      delete merged.level;
      return createBaileysLogger(sink, merged);
    },
    trace() {
      return undefined;
    },
    debug() {
      return undefined;
    },
    info() {
      return undefined;
    },
    warn(obj, msg) {
      write("warn", obj, msg);
    },
    error(obj, msg) {
      write("error", obj, msg);
    },
  };
}

/** WhatsApp message id in the `3EB0` form Baileys uses for `messageId`. */
export function mintWaMessageId(): string {
  return generateMessageIDV2();
}

/**
 * Class (a) needs a live hook that emitted a trace and never saw this message.
 * No hook, no trace, or a seen stanza is class (b).
 */
export function classifyStanzaAttempt(input: {
  hookActive: boolean;
  traceSeen: boolean;
  stanzaSeen: boolean;
}): "clear" | "handed" {
  if (!input.hookActive || !input.traceSeen || input.stanzaSeen) return "handed";
  return "clear";
}

/** Id of a `<message>` in a Baileys `xml send` trace. Other tags, including `iq`, are ignored. */
export function messageIdFromXmlSend(xml: string): string | undefined {
  const open = /^<([A-Za-z0-9:-]+)\b([^>]*?)\/?>/.exec(xml.trim());
  if (!open || open[1] !== "message") return undefined;
  const attrs = open[2] ?? "";
  const quoted = /\bid='([^']*)'/.exec(attrs)?.[1] ?? /\bid="([^"]*)"/.exec(attrs)?.[1];
  if (!quoted || quoted.trim() === "") return undefined;
  return quoted;
}

/**
 * Logger passed to `makeWASocket`. Level is `trace` so Baileys emits `xml send`.
 * The xml is read for a message id and then dropped. warn and error still go
 * through {@link createBaileysLogger}, which stays at warn.
 */
export function createStanzaHookLogger(
  onMessage: (id: string) => void,
  sink: { warn(obj: Record<string, unknown>): void },
  onTrace?: () => void,
): BaileysLogger {
  const inner = createBaileysLogger(sink);
  const trace = (obj: unknown, msg?: string): void => {
    const record = isRecord(obj) ? obj : undefined;
    const label =
      typeof msg === "string" ? msg : record && typeof record.msg === "string" ? record.msg : "";
    if (label !== "xml send") return;
    onTrace?.();
    const xml =
      record && typeof record.xml === "string" ? record.xml : typeof obj === "string" ? obj : "";
    const id = messageIdFromXmlSend(xml);
    if (id) onMessage(id);
  };
  return {
    level: "trace",
    child(extra) {
      const next = inner.child(extra);
      return {
        level: "trace",
        child: (nested) => next.child(nested),
        trace,
        debug() {
          return undefined;
        },
        info() {
          return undefined;
        },
        warn(obj, message) {
          next.warn(obj, message);
        },
        error(obj, message) {
          next.error(obj, message);
        },
      };
    },
    trace,
    debug() {
      return undefined;
    },
    info() {
      return undefined;
    },
    warn(obj, msg) {
      inner.warn(obj, msg);
    },
    error(obj, msg) {
      inner.error(obj, msg);
    },
  };
}

export function toBaileysContent(input: AdapterSendInput): AnyMessageContent {
  const mentions = input.mentions ? [...input.mentions] : undefined;
  if (input.media) {
    const payload = mediaPayload(input.media);
    const caption = input.media.caption ?? input.text;
    switch (input.media.kind) {
      case "image":
        return { image: payload, mimetype: input.media.mimetype, caption, mentions };
      case "video":
        return { video: payload, mimetype: input.media.mimetype, caption, mentions };
      case "audio":
        return { audio: payload, mimetype: input.media.mimetype };
      case "document":
        return {
          document: payload,
          mimetype: input.media.mimetype,
          fileName: input.media.filename,
          caption,
          mentions,
        } as AnyMessageContent;
      case "sticker":
        return { sticker: payload, mimetype: input.media.mimetype };
    }
  }
  return { text: input.text ?? "", mentions };
}

function mediaPayload(media: NonNullable<AdapterSendInput["media"]>): Buffer | { url: string } {
  if (isAdapterPathMedia(media)) return { url: media.path };
  return Buffer.from(media.data);
}

function isAdapterPathMedia(
  media: NonNullable<AdapterSendInput["media"]>,
): media is Extract<NonNullable<AdapterSendInput["media"]>, { path: string }> {
  return "path" in media;
}

/**
 * Quote handed to Baileys.
 * `key.remoteJid` is the send destination, so the library does not set
 * `contextInfo.remoteJid` and does not treat the quote as cross-chat.
 * A reply id with no stored body is omitted. An empty `{ conversation: "" }`
 * stub is never built.
 *
 * `key.fromMe` stays false. Baileys 7.0.0-rc14 uses `creds.me.id` as the
 * author whenever `quoted.key.fromMe` is true (`lib/Utils/messages.js`) and
 * drops `quoted.participant`. The author is carried as `participant` instead:
 * our LID in a `@lid` chat, otherwise our phone JID, both normalized.
 */
export function baileysQuotedMessage(input: AdapterSendInput): WAMessage | undefined {
  const quote = input.quote;
  const id = input.replyToId?.trim() ?? "";
  const text = quote?.text ?? "";
  if (!quote || id === "" || text.trim() === "") return undefined;
  const fromMe = quote.fromMe === true;
  const participant = fromMe
    ? selfParticipant(input.chatId, input.self)
    : normalizedUser(quote.participant);
  if (fromMe && !participant) return undefined;
  const quoted: WAMessage = {
    key: {
      remoteJid: input.chatId,
      id,
      fromMe: false,
    },
    message: { conversation: text },
  };
  if (participant) {
    quoted.key.participant = participant;
    quoted.participant = participant;
  }
  return quoted;
}

/** Phone JID or LID with the device suffix removed. Empty when the JID is unusable. */
function normalizedUser(jid: string | undefined): string | undefined {
  const trimmed = jid?.trim();
  if (!trimmed) return undefined;
  const normalized = jidNormalizedUser(trimmed);
  if (!normalized || !normalized.includes("@")) return undefined;
  return normalized;
}

/**
 * Our identity in the chat's addressing space.
 * A `@lid` chat uses `creds.me.lid`. Any other chat uses `creds.me.id`.
 */
function selfParticipant(chatId: string, self: AdapterSelf | undefined): string | undefined {
  if (chatId.endsWith("@lid")) return normalizedUser(self?.lid);
  return normalizedUser(self?.id);
}

function waVersionTuple(version: readonly [number, number, number]): [number, number, number] {
  return [version[0], version[1], version[2]];
}

function isWaVersion(value: unknown): value is [number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((part) => typeof part === "number" && Number.isInteger(part) && part >= 0)
  );
}

/** Resolves when `signal` aborts. A lookup that never settles cannot outlive this. */
function whenAborted(signal: AbortSignal): Promise<undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(undefined), { once: true });
  });
}

/**
 * Revision for one socket open.
 * A configured tuple wins. Otherwise the live web revision is used when the
 * lookup reports it as current. A failure, a timeout, or a stale result uses
 * the pin, never the revision bundled with Baileys.
 * `reason` is a short label for a pinned fallback. It is never an error message.
 */
async function resolveWaWebVersion(
  override: readonly [number, number, number] | undefined,
): Promise<{
  version: [number, number, number];
  source: WaVersionSource;
  reason?: WaVersionFallbackReason;
}> {
  if (override) return { version: waVersionTuple(override), source: "config" };
  const signal = AbortSignal.timeout(WA_VERSION_FETCH_TIMEOUT_MS);
  let failed: "timeout" | "error" | undefined;
  const result = await Promise.race([
    fetchLatestWaWebVersion({ signal }).then(
      (value) => value,
      () => {
        failed = signal.aborted ? "timeout" : "error";
        return undefined;
      },
    ),
    whenAborted(signal).then(() => {
      failed = "timeout";
      return undefined;
    }),
  ]);
  const pinned = (reason: WaVersionFallbackReason) => ({
    version: waVersionTuple(LAST_KNOWN_GOOD_WA_VERSION),
    source: "pinned" as const,
    reason,
  });
  if (signal.aborted || failed === "timeout") return pinned("timeout");
  if (failed === "error" || result === undefined) return pinned("error");
  if (!result.isLatest) return pinned("not_latest");
  if (!isWaVersion(result.version)) return pinned("invalid");
  return { version: waVersionTuple(result.version), source: "live" };
}

/**
 * Maps Baileys ack and receipt events onto the transport.
 * `messages.update` status ERROR is not a server code. A numeric CB:ack
 * in the same turn replaces it, whichever event arrives first.
 */
export class BaileysDeliverySignals {
  private readonly codes = new Map<string, string>();
  private readonly errorStatus = proto.WebMessageInfo.Status.ERROR ?? 0;
  private readonly serverAckStatus = proto.WebMessageInfo.Status.SERVER_ACK ?? 2;
  private readonly deliveryAck = proto.WebMessageInfo.Status.DELIVERY_ACK ?? 3;
  private readonly readStatus = proto.WebMessageInfo.Status.READ ?? 4;
  private readonly playedStatus = proto.WebMessageInfo.Status.PLAYED ?? 5;

  constructor(
    private readonly emit: {
      ack: (ack: { id: string; error?: string }) => void;
      receipt: (receipt: { id: string; kind: ReceiptKind }) => void;
    },
  ) {}

  /** `CB:ack,class:message`. No error means the server accepted the stanza. */
  serverAck(id: string, error: string | undefined): void {
    if (id === "") return;
    if (error === undefined || error === "") {
      this.emit.ack({ id });
      return;
    }
    this.codes.set(id, error);
    this.emit.ack({ id, error });
  }

  /** One `messages.update` status. ERROR waits so a server code in this turn wins. */
  statusUpdate(id: string, status: number): void {
    if (id === "") return;
    if (status === this.errorStatus) {
      const known = this.codes.get(id);
      if (known !== undefined && known !== "ERROR") return;
      if (known === "ERROR") return;
      this.codes.set(id, "ERROR");
      queueMicrotask(() => {
        if (this.codes.get(id) !== "ERROR") return;
        this.emit.ack({ id, error: "ERROR" });
      });
      return;
    }
    const kind = this.kindForStatus(status);
    if (!kind) return;
    this.emit.receipt({ id, kind });
  }

  /** One `message-receipt.update` participant. */
  participantReceipt(id: string): void {
    if (id === "") return;
    this.emit.receipt({ id, kind: "participant" });
  }

  private kindForStatus(status: number): ReceiptKind | undefined {
    if (status === this.serverAckStatus) return "server_ack";
    if (status === this.deliveryAck) return "delivery";
    if (status === this.readStatus || status === this.playedStatus) return "read";
    return undefined;
  }
}

/**
 * Cheap liveness IQ. Same ping the socket keepalive sends (`xmlns: w:p`).
 * A usync `onWhatsApp` query did not answer reliably on an idle socket.
 */
export function livenessProbeNode(): BinaryNode {
  return {
    tag: "iq",
    attrs: { to: S_WHATSAPP_NET, type: "get", xmlns: "w:p" },
    content: [{ tag: "ping", attrs: {} }],
  };
}

/**
 * Build the real socket. Not called unless `allowRealSocket` is set.
 * History sync is off. The library default would pull full history and mark us online.
 * The WA Web revision is resolved on every call, so a reconnect does not keep a rejected one.
 */
async function openBaileysSocket(
  auth: AuthenticationState,
  purpose: LinkPurpose,
  log?: {
    info: (obj: Record<string, unknown>) => void;
    warn?: (obj: Record<string, unknown>) => void;
  },
  waVersion?: readonly [number, number, number],
  cache: GroupMetadataCache<GroupMetadata> = new GroupMetadataCache<GroupMetadata>(),
  stillCurrent: () => boolean = () => true,
): Promise<AdapterSocket> {
  const stanzaListeners = new Set<(id: string) => void>();
  const traceListeners = new Set<() => void>();
  const ackListeners = new Set<(ack: { id: string; error?: string }) => void>();
  const receiptListeners = new Set<(receipt: { id: string; kind: ReceiptKind }) => void>();
  const echoListeners = new Set<(echo: { id: string }) => void>();
  const logger = createStanzaHookLogger(
    (id) => {
      for (const listener of stanzaListeners) listener(id);
    },
    {
      warn(obj) {
        if (!log) return;
        if (log.warn) log.warn(obj);
        else log.info(obj);
      },
    },
    () => {
      for (const listener of traceListeners) listener();
    },
  );
  let bound: ReturnType<typeof bindGroupCache<GroupMetadata>> = {
    cachedGroupMetadata: () => Promise.reject(new Error("group metadata is not ready")),
    listGroups: () => Promise.resolve([]),
    warm: () => Promise.resolve(),
    fetchBaseline: () => undefined,
  };
  const link = linkSocketConfig(purpose);
  const resolved = await resolveWaWebVersion(waVersion);
  log?.info({
    event: "wa_version",
    version: resolved.version,
    source: resolved.source,
    ...(resolved.reason ? { reason: resolved.reason } : {}),
  });
  const sock = makeWASocket({
    auth,
    logger,
    version: resolved.version,
    browser: link.browser,
    printQRInTerminal: false,
    ...(link.qrTimeout !== undefined ? { qrTimeout: link.qrTimeout } : {}),
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
    cachedGroupMetadata: (jid) => bound.cachedGroupMetadata(jid),
  });
  bound = bindGroupCache(sock, cache, { log, stillCurrent });
  sock.ev.on("groups.upsert", (groups) => {
    if (!stillCurrent()) return;
    for (const group of groups) cache.remember(group);
  });
  sock.ev.on("groups.update", (updates) => {
    if (!stillCurrent()) return;
    const baseline = bound.fetchBaseline();
    for (const update of updates) applyGroupUpdate(cache, update, baseline);
  });
  sock.ev.on("group-participants.update", (update) => {
    if (!stillCurrent()) return;
    cache.applyParticipants(update.id, update.action, update.participants);
  });
  const serverAck = proto.WebMessageInfo.Status.SERVER_ACK ?? 2;
  const pendingStatus = proto.WebMessageInfo.Status.PENDING ?? 1;
  const signals = new BaileysDeliverySignals({
    ack: (ack) => {
      for (const listener of ackListeners) listener(ack);
    },
    receipt: (receipt) => {
      for (const listener of receiptListeners) listener(receipt);
    },
  });
  sock.ws?.on("CB:ack,class:message", (node) => {
    const attrs = node.attrs;
    const id = typeof attrs.id === "string" ? attrs.id : "";
    if (id === "") return;
    const error = attrs.error;
    signals.serverAck(id, error === undefined || error === "" ? undefined : String(error));
  });
  const mediaUpdateListeners = new Set<
    (update: { key: AdapterMessageKey; update: { message?: Record<string, unknown> } }) => void
  >();
  sock.ev.on("messages.update", (updates) => {
    for (const update of updates) {
      const id = update.key.id ?? "";
      if (id !== "" && update.update.message) {
        for (const listener of mediaUpdateListeners) {
          listener({
            key: update.key,
            update: { message: update.update.message as Record<string, unknown> },
          });
        }
      }
      const status = update.update.status;
      if (id === "" || typeof status !== "number") continue;
      signals.statusUpdate(id, status);
    }
  });
  sock.ev.on("message-receipt.update", (updates) => {
    for (const update of updates) {
      const id = update.key.id ?? "";
      if (id === "") continue;
      signals.participantReceipt(id);
    }
  });
  return {
    async sendMessage(input) {
      const quoted = baileysQuotedMessage(input);
      const sent = await sock.sendMessage(input.chatId, toBaileysContent(input), {
        ...(quoted ? { quoted } : {}),
        ...(input.messageId ? { messageId: input.messageId } : {}),
      });
      const id = sent?.key?.id;
      if (!id) throw new TransportError("invalid_message", "WhatsApp did not return a message id");
      return { id };
    },
    async sendPresence(update) {
      if (update.scope === "account") {
        await sock.sendPresenceUpdate(update.presence);
        return;
      }
      await sock.sendPresenceUpdate(update.presence, update.chatId);
    },
    async readMessages(input) {
      await sock.readMessages(
        input.messageIds.map((id) => ({ remoteJid: input.chatId, id, fromMe: false })),
      );
    },
    requestPairingCode(phoneDigits) {
      return sock.requestPairingCode(phoneDigits);
    },
    async downloadMedia(message) {
      const buffer = await downloadMediaMessage(
        message as WAMessage,
        "buffer",
        {},
        {
          logger,
          reuploadRequest: async (current) => sock.updateMediaMessage(current),
        },
      );
      return new Uint8Array(buffer);
    },
    async downloadMediaStream(message) {
      return downloadMediaMessage(message as WAMessage, "stream", {});
    },
    async updateMediaMessage(message) {
      return (await sock.updateMediaMessage(message as WAMessage)) as AdapterMessage;
    },
    end() {
      void sock.end(undefined);
    },
    onConnection(listener) {
      sock.ev.on("connection.update", (update) => {
        // Start the shared participating-groups fetch before the session
        // reports connected, so the chat directory joins the same IQ.
        if (update.connection === "open") void bound.warm();
        listener({
          connection: update.connection,
          qr: update.qr,
          lastDisconnect: update.lastDisconnect,
        });
      });
    },
    onUpsert(listener) {
      sock.ev.on("messages.upsert", (upsert) => {
        for (const message of upsert.messages) {
          const id = message.key.id ?? "";
          const status = message.status;
          if (
            message.key.fromMe === true &&
            id !== "" &&
            typeof status === "number" &&
            status !== pendingStatus &&
            status >= serverAck
          ) {
            for (const echo of echoListeners) echo({ id });
          }
        }
        listener({
          type: upsert.type,
          requestId: upsert.requestId,
          messages: upsert.messages as AdapterMessage[],
        });
      });
    },
    onStanza(listener) {
      stanzaListeners.add(listener);
    },
    onHookTrace(listener) {
      traceListeners.add(listener);
    },
    onAck(listener) {
      ackListeners.add(listener);
    },
    onReceipt(listener) {
      receiptListeners.add(listener);
    },
    onServerEcho(listener) {
      echoListeners.add(listener);
    },
    onMediaUpdate(listener) {
      mediaUpdateListeners.add(listener);
    },
    onFrame(listener) {
      // `onMessageReceived` emits `frame` once per decoded inbound frame.
      // The body can carry message text, so the listener ignores it.
      sock.ws?.on("frame", () => {
        listener();
      });
    },
    onCreds(listener) {
      sock.ev.on("creds.update", () => {
        listener();
      });
    },
    listGroups() {
      return bound.listGroups();
    },
    async probe() {
      // A ping, the same IQ as the keepalive. onWhatsApp is a usync query and
      // was not a reliable answer on an idle socket, so the send waited for
      // the next frame. `query` resolves only when the reply is matched.
      const result: unknown = await sock.query(livenessProbeNode());
      if (!result) throw new Error("probe was not answered");
    },
    async query(node) {
      const result: unknown = await sock.query(node);
      if (!result || typeof result !== "object") {
        throw new Error("contact query was not answered");
      }
      return result as BinaryNode;
    },
    async getAppStateSyncKey(keyId) {
      const stored = await auth.keys.get("app-state-sync-key", [keyId]);
      return stored[keyId];
    },
    async getAppStateSyncVersion(name) {
      const stored = await auth.keys.get("app-state-sync-version", [name]);
      const state = stored[name] as { version?: number } | undefined;
      return typeof state?.version === "number" ? state.version : undefined;
    },
    onContactsUpsert(listener) {
      sock.ev.on("contacts.upsert", (contacts) => {
        listener(
          contacts.map((contact) => {
            const item: ContactUpsert = { id: contact.id };
            if (typeof contact.name === "string") item.name = contact.name;
            if (typeof contact.lid === "string") item.lid = contact.lid;
            if (typeof contact.phoneNumber === "string") item.phoneNumber = contact.phoneNumber;
            return item;
          }),
        );
      });
    },
  };
}

/**
 * One WhatsApp account over Baileys.
 * A live `notify` still delivers `fromMe`, status, and protocol items; ingest decides what wakes.
 * An `append` is delivered only for an offline user message in a private chat or a group.
 */
export class BaileysWhatsAppClient implements WhatsAppClient {
  private state: ConnectionState = "disconnected";
  private reason: ConnectionReason | undefined;
  private socket: AdapterSocket | undefined;
  private auth: AuthLoaderResult | undefined;
  private baileysAuth: AuthenticationState | undefined;
  private registered = false;
  private meId: string | undefined;
  private meLid: string | undefined;
  private opening = false;
  private session = 0;
  private attempt = 0;
  /** When the current gap started, and the close code that opened it. */
  private closedAt: number | undefined;
  private lastCloseCode: number | null = null;
  /** Latest socket this client attached. A close from an older socket is ignored. */
  private lastSocket: AdapterSocket | undefined;
  /** Frames and upserts on the socket that is open now. Reset on each open. */
  private readonly traffic = new SocketTraffic();
  /** The current socket already wrote its close summary. A second close does not. */
  private socketSummarized = false;
  private intentionalDisconnect = false;
  private pairingStopped = false;
  private requirePairing = false;
  private loggedOutRestartUsed = false;
  private linkPurpose: LinkPurpose = "qr";
  /**
   * A pairing code has been handed out.
   * Keep this socket on 408 and 401. Pair-success then closes it with 515.
   */
  private holdPairingSocket = false;
  /**
   * The 515 login socket is still opening. It reports `connecting` because the
   * saved creds are registered. The open still finishes this link.
   */
  private pairRestartPending = false;
  /** Socket that has already received a QR, so the link handshake is open. */
  private qrReady: AdapterSocket | undefined;
  private readonly qrWaiters = new Set<(socket: AdapterSocket | undefined) => void>();
  /** In-flight `creds.update` saves. The next auth load waits so it sees `me`. */
  private credsSaved: Promise<void> = Promise.resolve();
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private qrTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly mediaStore: InboundMediaStore;
  readonly inboundMedia: InboundMediaTransport;
  private readonly groupCache = new GroupMetadataCache<GroupMetadata>();
  /** Bumped each time a socket is opened. An older warm must not write this cache. */
  private groupEpoch = 0;
  private readonly qr: QrWindow;
  private readonly listeners: ListenerMap = {
    message: new Set(),
    connection: new Set(),
    qr: new Set(),
    frame: new Set(),
    upsert: new Set(),
    stanza: new Set(),
    hookTrace: new Set(),
    ack: new Set(),
    receipt: new Set(),
    serverEcho: new Set(),
  };
  /** The attached socket installed a stanza hook. */
  private hookActive = false;
  private readonly accountListeners = new Set<(notice: AccountNotice) => void>();
  private readonly contactUpsertListeners = new Set<(contacts: readonly ContactUpsert[]) => void>();
  private readonly pollListeners = new Set<(raw: AdapterMessage) => void>();
  private mediaUpdateTail: Promise<void> = Promise.resolve();

  constructor(private readonly options: BaileysClientOptions) {
    this.qr = new QrWindow(options.qrPngPath, options.qrWindowMs ?? QR_WINDOW_MS, (notice) => {
      this.emitAccount(notice);
    });
    this.mediaStore = new InboundMediaStore(options.authDir, {
      warn: (obj) => {
        if (options.logger?.warn) options.logger.warn(obj);
        else options.logger?.info(obj);
      },
    });
    this.inboundMedia = {
      readMetadata: (input) => this.readInboundMetadata(input),
      downloadStream: (input) => this.streamInboundMedia(input),
      reupload: (input) => this.reuploadInboundMedia(input),
      persistLocation: (input) => this.persistInboundLocation(input),
      flush: async () => {
        await this.mediaUpdateTail;
        await this.mediaStore.flush();
      },
      clearMemory: () => this.mediaStore.clearMemory(),
      blockWrites: () => this.mediaStore.blockWrites(),
      allowWrites: () => this.mediaStore.allowWrites(),
      listProtos: async () => this.mediaStore.list(),
      deleteProto: (chatId, messageId) => this.mediaStore.delete(chatId, messageId),
    };
  }

  getState(): ConnectionState {
    return this.state;
  }

  accountJids(): readonly string[] {
    return [this.meId, this.meLid].filter((id): id is string => id !== undefined && id !== "");
  }

  async listChats(): Promise<readonly { id: string; name: string }[]> {
    const socket = this.socket;
    const list = socket?.listGroups;
    if (!socket || !list || this.state !== "connected") return [];
    try {
      return await list.call(socket);
    } catch {
      return [];
    }
  }

  async connect(): Promise<void> {
    if (this.socket || this.opening || this.reconnectTimer || this.pairingStopped) return;
    this.intentionalDisconnect = false;
    await this.openSocket();
  }

  async disconnect(): Promise<void> {
    this.intentionalDisconnect = true;
    this.pairRestartPending = false;
    this.session += 1;
    this.opening = false;
    this.releasePairingHold();
    this.clearTimers();
    const socket = this.socket;
    this.socket = undefined;
    socket?.end();
    if (this.state !== "disconnected") this.setState({ state: "disconnected" });
    await this.mediaStore.flush();
  }

  /**
   * Delete local auth and start a new pairing window.
   * This is the local half of `wab relink`. It does not tell WhatsApp to drop other devices.
   */
  async relink(): Promise<void> {
    this.intentionalDisconnect = false;
    this.pairingStopped = false;
    this.requirePairing = true;
    this.pairRestartPending = false;
    this.loggedOutRestartUsed = false;
    this.releasePairingHold();
    this.attempt = 0;
    this.session += 1;
    this.opening = false;
    this.clearTimers();
    const socket = this.socket;
    this.socket = undefined;
    socket?.end();
    this.qr.reset();
    await deleteQrPng(this.options.qrPngPath);
    await rm(this.options.authDir, { recursive: true, force: true });
    await this.openSocket();
  }

  /**
   * Eight-character pairing code for the account phone.
   * Baileys sends the code only on an open registration socket (`sendRawMessage`
   * throws while the socket is closed) and the README gates the call on
   * `registered === false`. The first QR is the signal that pair-device has
   * started. A registered session has to `relink` before a code will work.
   */
  async requestPairingCode(phone: string): Promise<string> {
    const digits = phone.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) {
      throw new TransportError("invalid_message", "Pairing phone number is invalid");
    }
    if (this.state === "disconnected") await this.connect();
    if (this.registered || this.state === "connected" || this.state === "disconnected") {
      throw new TransportError("not_connected", `WhatsApp client is ${this.state}`);
    }
    if (!this.socket || this.linkPurpose !== "pairing" || this.qrReady !== this.socket) {
      await this.reopenForPairing();
    }
    const socket = this.socket;
    if (!socket || this.registered || this.getState() === "connected") {
      throw new TransportError("not_connected", `WhatsApp client is ${this.getState()}`);
    }
    await this.waitForQr(socket);
    if (this.socket !== socket || this.registered || this.getState() === "connected") {
      throw new TransportError("not_connected", `WhatsApp client is ${this.getState()}`);
    }
    this.holdPairingSocket = true;
    let raw: string;
    try {
      raw = await socket.requestPairingCode(digits);
    } catch (error) {
      this.holdPairingSocket = false;
      if (error instanceof TransportError) throw error;
      throw new TransportError("invalid_message", "WhatsApp did not return a pairing code");
    }
    const code = raw.replace(/[^0-9a-z]/gi, "").toUpperCase();
    if (!/^[0-9A-Z]{8}$/.test(code)) {
      this.holdPairingSocket = false;
      throw new TransportError("invalid_message", "Pairing code was not 8 characters");
    }
    return code;
  }

  /**
   * Author of a quote in the destination's addressing space.
   * A fromMe author is filled later from `creds.me`. A phone-number sender in
   * a `@lid` chat uses the stored `lid-mapping` only. There is no network
   * lookup. A 1:1 chat with no mapping uses the destination LID.
   */
  private async quotedParticipant(message: OutboundMessage): Promise<string | undefined> {
    if (message.replyFromMe) return undefined;
    const sender = message.quote?.participant?.trim();
    if (!message.chatId.endsWith("@lid") || !sender?.endsWith("@s.whatsapp.net")) return sender;
    const mapped = await this.lidForPn(sender);
    if (mapped) return mapped;
    return message.chatId;
  }

  /** `creds.me.id` and `creds.me.lid`, when auth has them. */
  private selfForQuote(): AdapterSelf | undefined {
    const self: AdapterSelf = {};
    if (this.meId) self.id = this.meId;
    if (this.meLid) self.lid = this.meLid;
    if (!self.id && !self.lid) return undefined;
    return self;
  }

  /**
   * LID already stored for this phone-number JID.
   * Reads `lid-mapping` from the auth keys only. A missing entry stays undefined.
   * A cache miss stays undefined so the caller does not start a network lookup.
   */
  async lidForPn(pnJid: string): Promise<string | undefined> {
    const user = pnUserOf(pnJid);
    if (!user) return undefined;
    const keys = this.baileysAuth?.keys;
    if (!keys) return undefined;
    try {
      const stored = await keys.get("lid-mapping", [user]);
      const lidUser = stored[user];
      if (typeof lidUser !== "string" || !/^\d+$/.test(lidUser)) return undefined;
      return `${lidUser}@lid`;
    } catch {
      return undefined;
    }
  }

  /**
   * Read-only full contact snapshot through the current socket.
   * Does not write app-state versions, enable history sync, or relink.
   */
  async readContactSnapshot(): Promise<readonly SavedContactSnapshot[]> {
    const socket = this.socket;
    if (!socket?.query || !socket.getAppStateSyncKey) {
      throw new TransportError("not_connected", "WhatsApp client cannot read contacts");
    }
    const snapshot = await readContactSnapshot({
      query: (node) => socket.query!(node),
      getAppStateSyncKey: (keyId) => socket.getAppStateSyncKey!(keyId),
      ...(socket.getAppStateSyncVersion
        ? { getStoredVersion: (name) => socket.getAppStateSyncVersion!(name) }
        : {}),
    });
    return snapshot.contacts;
  }

  /**
   * Read one local lid-mapping file. Missing is distinct from a read or parse error.
   * Only numeric identifiers and `<lid>_reverse` keys are accepted.
   */
  readLidMapping(id: string): LidMappingRead {
    if (!/^\d+(_reverse)?$/.test(id)) return { status: "error" };
    try {
      const raw = readFileSync(join(this.options.authDir, `lid-mapping-${id}.json`), "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "string" || !/^\d+$/.test(parsed)) return { status: "error" };
      return { status: "ok", value: parsed };
    } catch (error) {
      if (isMissingFile(error)) return { status: "missing" };
      return { status: "error" };
    }
  }

  onContactsUpsert(listener: (contacts: readonly ContactUpsert[]) => void): Unsubscribe {
    this.contactUpsertListeners.add(listener);
    return () => {
      this.contactUpsertListeners.delete(listener);
    };
  }

  async probe(): Promise<void> {
    this.requireConnected();
    const socket = this.requireSocket();
    if (!socket.probe) {
      throw new TransportError("not_connected", "WhatsApp client cannot probe");
    }
    await socket.probe();
  }

  async send(message: OutboundMessage): Promise<SendResult> {
    assertOutboundMessage(message);
    this.requireConnected();
    const input: AdapterSendInput = { chatId: message.chatId };
    if (message.messageId !== undefined) input.messageId = message.messageId;
    if (message.text !== undefined) input.text = message.text;
    if (message.replyToId !== undefined) input.replyToId = message.replyToId;
    if (message.replyFromMe) input.replyFromMe = true;
    const quoteText = message.quote?.text ?? "";
    if (message.quote && message.replyToId !== undefined && quoteText.trim() !== "") {
      const quote: AdapterQuote = {
        text: quoteText,
        fromMe: message.replyFromMe === true,
      };
      const participant = await this.quotedParticipant(message);
      if (participant) quote.participant = participant;
      input.quote = quote;
      const self = this.selfForQuote();
      if (self) input.self = self;
    }
    if (message.mentions !== undefined) input.mentions = [...message.mentions];
    if (message.media) {
      if (isPathMedia(message.media)) {
        input.media = {
          kind: message.media.kind,
          mimetype: message.media.mimetype,
          path: message.media.path,
          size: message.media.size,
          filename: message.media.filename,
          caption: message.media.caption,
        };
      } else {
        input.media = {
          kind: message.media.kind,
          mimetype: message.media.mimetype,
          data: new Uint8Array(message.media.data),
          filename: message.media.filename,
          caption: message.media.caption,
        };
      }
    }
    try {
      const result = await this.requireSocket().sendMessage(input);
      if (result.id.trim() === "") {
        throw new TransportError("invalid_message", "WhatsApp did not return a message id");
      }
      return { id: result.id };
    } catch (error) {
      if (error instanceof TransportError) throw error;
      throw new TransportError(
        "invalid_message",
        failureReason(error, "WhatsApp did not accept the message", [
          message.text,
          message.media?.caption,
        ]),
      );
    }
  }

  async setPresence(update: PresenceUpdate): Promise<void> {
    assertPresenceUpdate(update);
    this.requireConnected();
    try {
      await this.requireSocket().sendPresence(update);
    } catch (error) {
      if (error instanceof TransportError) throw error;
      throw new TransportError(
        "invalid_message",
        failureReason(error, "WhatsApp did not accept the presence update", []),
      );
    }
  }

  async markRead(input: MarkReadInput): Promise<void> {
    assertMarkRead(input);
    this.requireConnected();
    try {
      await this.requireSocket().readMessages({
        chatId: input.chatId,
        messageIds: [...input.messageIds],
      });
    } catch (error) {
      if (error instanceof TransportError) throw error;
      throw new TransportError("invalid_message", "WhatsApp did not accept the read receipt");
    }
  }

  private async readInboundMetadata(
    input: DownloadMediaInput,
  ): Promise<InboundMediaMetadata | undefined> {
    const stored = await this.mediaStore.read(input.chatId, input.messageId);
    if (!stored) return undefined;
    return metadataFromInspection(stored.proto as AdapterMessage);
  }

  private async applyMediaLocationUpdate(update: {
    key: AdapterMessageKey;
    update: { message?: Record<string, unknown> };
  }): Promise<void> {
    const chatId = update.key.remoteJid?.trim() ?? "";
    const messageId = update.key.id?.trim() ?? "";
    if (chatId === "" || messageId === "") return;
    const stored = await this.mediaStore.read(chatId, messageId);
    if (!stored) return;
    const inspection = inspectInboundMedia({
      key: update.key,
      message: update.update.message ?? null,
    });
    const content = inspection.content;
    const kind = inspection.kind;
    if (!kind || !content) return;
    const keyName =
      kind === "image"
        ? "imageMessage"
        : kind === "audio"
          ? "audioMessage"
          : kind === "video"
            ? "videoMessage"
            : kind === "sticker"
              ? "stickerMessage"
              : "documentMessage";
    const media =
      typeof content[keyName] === "object"
        ? (content[keyName] as Record<string, unknown>)
        : undefined;
    this.mediaStore.mergeLocation(chatId, messageId, {
      url: typeof media?.url === "string" ? media.url : undefined,
      directPath: typeof media?.directPath === "string" ? media.directPath : undefined,
      viewOnce: inspection.viewOnce,
    });
  }

  private async persistInboundLocation(input: {
    chatId: string;
    messageId: string;
    url?: string;
    directPath?: string;
  }): Promise<void> {
    const stored = await this.mediaStore.read(input.chatId, input.messageId);
    if (!stored) return;
    this.mediaStore.mergeLocation(input.chatId, input.messageId, {
      url: input.url,
      directPath: input.directPath,
    });
    await this.mediaStore.flush();
  }

  private async reuploadInboundMedia(input: DownloadMediaInput): Promise<InboundMediaMetadata> {
    this.requireConnected();
    const stored = await this.mediaStore.read(input.chatId, input.messageId);
    const raw = stored?.proto as AdapterMessage | undefined;
    if (!raw) {
      throw new TransportError("media_unavailable", "Media is not available for that message");
    }
    const mapped = mapBaileysMessage(raw, this.accountJids());
    const kind = mapped?.media?.kind;
    if (!kind) {
      throw new TransportError("media_unavailable", "Media is not available for that message");
    }
    const socket = this.requireSocket();
    if (typeof socket.updateMediaMessage !== "function") {
      throw new TransportError("media_unavailable", "Media is not available for that message");
    }
    const cloned = cloneMappedMediaMessage(raw, kind);
    const updated = await Promise.race([
      socket.updateMediaMessage(cloned as AdapterMessage),
      new Promise<never>((_, reject) => {
        setTimeout(
          () => reject(Object.assign(new Error("reupload timeout"), { statusCode: 504 })),
          30_000,
        );
      }),
    ]);
    const inspection = inspectInboundMedia(updated);
    const content = inspection.content;
    const keyName =
      kind === "image"
        ? "imageMessage"
        : kind === "audio"
          ? "audioMessage"
          : kind === "video"
            ? "videoMessage"
            : kind === "sticker"
              ? "stickerMessage"
              : "documentMessage";
    const media =
      content && typeof content[keyName] === "object"
        ? (content[keyName] as Record<string, unknown>)
        : undefined;
    const storedAfter = await this.mediaStore.read(input.chatId, input.messageId);
    if (storedAfter) {
      this.mediaStore.mergeLocation(input.chatId, input.messageId, {
        url: typeof media?.url === "string" ? media.url : undefined,
        directPath: typeof media?.directPath === "string" ? media.directPath : undefined,
        viewOnce: inspection.viewOnce,
      });
      await this.mediaStore.flush();
    }
    const metadata = await this.readInboundMetadata(input);
    if (!metadata) {
      throw new TransportError("media_unavailable", "Media is not available for that message");
    }
    return metadata;
  }

  private async streamInboundMedia(
    input: DownloadMediaInput & { signal?: AbortSignal },
  ): Promise<Readable> {
    assertDownloadMedia(input);
    this.requireConnected();
    if (input.signal?.aborted) {
      throw new TransportError("not_connected", "Media download was aborted");
    }
    const stored = await this.mediaStore.read(input.chatId, input.messageId);
    const raw = stored?.proto as AdapterMessage | undefined;
    if (!raw) {
      throw new TransportError("media_unavailable", "Media is not available for that message");
    }
    const mapped = mapBaileysMessage(raw, this.accountJids());
    const kind = mapped?.media?.kind;
    if (!kind || mapped?.media?.withheld || mapped?.media?.uninspectable) {
      throw new TransportError("media_unavailable", "Media is not available for that message");
    }
    const socket = this.requireSocket();
    if (typeof socket.downloadMediaStream !== "function") {
      throw new TransportError("media_unavailable", "Media is not available for that message");
    }
    const stream = await downloadMappedMediaStream({
      raw,
      kind,
      download: (message) => socket.downloadMediaStream!(message as AdapterMessage),
    });
    const onAbort = (): void => {
      stream.destroy();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    stream.once("close", () => input.signal?.removeEventListener("abort", onAbort));
    return stream;
  }

  async downloadMedia(input: DownloadMediaInput): Promise<DownloadedMedia> {
    assertDownloadMedia(input);
    this.requireConnected();
    const stored = await this.mediaStore.read(input.chatId, input.messageId);
    const raw = stored?.proto as AdapterMessage | undefined;
    if (!raw) {
      throw new TransportError("media_unavailable", "Media is not available for that message");
    }
    let bytes: Uint8Array;
    try {
      bytes = await this.requireSocket().downloadMedia(raw);
    } catch (error) {
      if (error instanceof TransportError && error.code === "media_unavailable") throw error;
      throw new TransportError("media_unavailable", "Media is not available for that message");
    }
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
      throw new TransportError("media_unavailable", "Media is not available for that message");
    }
    const mapped = mapBaileysMessage(raw, this.accountJids());
    const downloaded: DownloadedMedia = {
      kind: mapped?.media?.kind ?? "document",
      mimetype: mapped?.media?.mimetype ?? "application/octet-stream",
      data: new Uint8Array(bytes),
    };
    if (mapped?.media?.filename) downloaded.filename = mapped.media.filename;
    assertDownloadedMedia(downloaded);
    return downloaded;
  }

  stanzaHookActive(): boolean {
    return this.hookActive;
  }

  on<K extends keyof WhatsAppClientEvents>(
    event: K,
    listener: (payload: WhatsAppClientEvents[K]) => void,
  ): Unsubscribe {
    const listeners = this.listeners[event] as Set<(payload: WhatsAppClientEvents[K]) => void>;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  onAccount(listener: (notice: AccountNotice) => void): Unsubscribe {
    this.accountListeners.add(listener);
    return () => {
      this.accountListeners.delete(listener);
    };
  }

  private async openSocket(): Promise<void> {
    if (this.pairingStopped || this.socket || this.opening) return;
    const session = this.session;
    this.opening = true;
    try {
      const auth = await this.prepareAuth();
      if (session !== this.session || this.intentionalDisconnect || this.pairingStopped) return;
      this.auth = auth;
      this.registered = auth.registered;
      this.meId = auth.meId;
      this.meLid = auth.meLid;
      const pairing = this.requirePairing || !auth.registered;
      this.setState(
        pairing
          ? {
              state: "needs_relink",
              reason: this.loggedOutRestartUsed ? "logged_out" : undefined,
            }
          : { state: "connecting" },
      );
      const socket = await this.createSocket();
      if (session !== this.session || this.intentionalDisconnect || this.pairingStopped) {
        socket.end();
        return;
      }
      this.attach(socket, auth);
    } finally {
      if (session === this.session) this.opening = false;
    }
  }

  private async prepareAuth(): Promise<AuthLoaderResult> {
    await this.credsSaved;
    const auth = this.options.authState
      ? await this.options.authState()
      : await this.loadFileAuth();
    return this.dropUnfinishedPairing(auth);
  }

  private async loadFileAuth(): Promise<AuthLoaderResult> {
    await ensurePrivateDir(this.options.authDir);
    const { state, saveCreds } = await useMultiFileAuthState(this.options.authDir);
    this.baileysAuth = state;
    const persist = async (): Promise<void> => {
      await saveCreds();
      await restrictTree(this.options.authDir);
    };
    await persist();
    return {
      registered: state.creds.registered === true,
      meId: state.creds.me?.id,
      meLid: state.creds.me?.lid,
      saveCreds: persist,
      creds: state.creds,
    };
  }

  /**
   * `requestPairingCode` sets `creds.me` before the account is registered
   * (`lib/Socket/socket.js`). The next socket would then send a login node
   * (`validateConnection`) and never get `pair-device`. Drop that identity
   * before `makeWASocket` when `registered` is still false. A registered
   * account keeps `me`.
   */
  private async dropUnfinishedPairing(auth: AuthLoaderResult): Promise<AuthLoaderResult> {
    if (auth.registered || !auth.creds) return auth;
    if (auth.creds.me === undefined && auth.creds.pairingCode === undefined) return auth;
    auth.creds.me = undefined;
    auth.creds.pairingCode = undefined;
    await auth.saveCreds();
    return { ...auth, registered: false, meId: undefined, meLid: undefined };
  }

  private noteCredsSave(save: Promise<void>): void {
    const tracked = save.catch(() => undefined);
    this.credsSaved = this.credsSaved.then(() => tracked);
  }

  private async createSocket(): Promise<AdapterSocket> {
    if (this.options.socketFactory) return this.options.socketFactory(this.linkPurpose);
    if (!this.options.allowRealSocket || !this.baileysAuth) {
      throw new TransportError("not_connected", "Refusing to open a WhatsApp socket");
    }
    this.groupEpoch += 1;
    const epoch = this.groupEpoch;
    return openBaileysSocket(
      this.baileysAuth,
      this.linkPurpose,
      this.options.logger,
      this.options.waVersion,
      this.groupCache,
      () => this.groupEpoch === epoch,
    );
  }

  /**
   * The socket opened for QR refresh uses Baileys' short ref timeout. A pairing
   * code has to be requested on a new socket created with the long timeout,
   * before any code has been handed out.
   */
  private async reopenForPairing(): Promise<void> {
    this.linkPurpose = "pairing";
    this.holdPairingSocket = false;
    this.qrReady = undefined;
    this.failQrWaiters();
    this.pairingStopped = false;
    this.session += 1;
    this.opening = false;
    this.clearTimers();
    const previous = this.socket;
    this.socket = undefined;
    previous?.end();
    this.qr.reset();
    await this.openSocket();
  }

  private waitForQr(socket: AdapterSocket): Promise<void> {
    if (this.qrReady === socket) return Promise.resolve();
    const timeoutMs = this.options.pairingReadyTimeoutMs ?? 20_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.qrWaiters.delete(onReady);
        reject(new TransportError("not_connected", "WhatsApp has not started pairing"));
      }, timeoutMs);
      const onReady = (ready: AdapterSocket | undefined): void => {
        clearTimeout(timer);
        if (ready === socket) resolve();
        else reject(new TransportError("not_connected", "WhatsApp has not started pairing"));
      };
      this.qrWaiters.add(onReady);
    });
  }

  private markQrReady(socket: AdapterSocket): void {
    if (this.socket !== socket) return;
    this.qrReady = socket;
    const waiters = [...this.qrWaiters];
    this.qrWaiters.clear();
    for (const waiter of waiters) waiter(socket);
  }

  private failQrWaiters(): void {
    const waiters = [...this.qrWaiters];
    this.qrWaiters.clear();
    for (const waiter of waiters) waiter(undefined);
  }

  private releasePairingHold(): void {
    this.holdPairingSocket = false;
    this.linkPurpose = "qr";
    this.qrReady = undefined;
    this.failQrWaiters();
  }

  private attach(socket: AdapterSocket, auth: AuthLoaderResult): void {
    this.lastSocket = socket;
    this.socket = socket;
    this.socketSummarized = false;
    this.traffic.clear();
    socket.onConnection((update) => {
      const current =
        this.socket === socket || (this.socket === undefined && this.lastSocket === socket);
      if (update.connection === "close" && current) this.logClose(update);
      if (this.socket !== socket) return;
      this.onConnection(update);
    });
    socket.onUpsert((upsert) => {
      if (this.socket !== socket) return;
      this.onUpsert(upsert);
    });
    socket.onFrame?.(() => {
      if (this.socket !== socket) return;
      this.noteFrame();
    });
    this.hookActive = typeof socket.onStanza === "function";
    socket.onStanza?.((id) => {
      if (this.socket !== socket) return;
      this.emit("stanza", { id });
    });
    socket.onHookTrace?.(() => {
      if (this.socket !== socket) return;
      this.emit("hookTrace", {});
    });
    socket.onAck?.((ack) => {
      if (this.socket !== socket) return;
      this.emit("ack", ack);
    });
    socket.onReceipt?.((receipt) => {
      if (this.socket !== socket) return;
      this.emit("receipt", receipt);
    });
    socket.onServerEcho?.((echo) => {
      if (this.socket !== socket) return;
      this.emit("serverEcho", echo);
    });
    socket.onCreds(() => {
      if (this.socket !== socket) return;
      // Relink removes the auth directory. A save already in flight must not
      // surface as an unhandled rejection when the files are gone.
      this.noteCredsSave(auth.saveCreds());
    });
    socket.onContactsUpsert?.((contacts) => {
      if (this.socket !== socket) return;
      for (const listener of [...this.contactUpsertListeners]) listener(contacts);
    });
    socket.onMediaUpdate?.((update) => {
      if (this.socket !== socket) return;
      this.mediaUpdateTail = this.mediaUpdateTail
        .then(() => this.applyMediaLocationUpdate(update))
        .catch(() => undefined);
    });
  }

  private onConnection(update: AdapterConnectionUpdate): void {
    if (update.connection === "close") {
      this.handleClose(update);
      return;
    }
    if (update.connection === "open") {
      void this.handleOpen();
      return;
    }
    if (update.qr && update.qr.trim() !== "") {
      void this.handleQr(update.qr);
      return;
    }
    if (update.connection === "connecting" && this.state !== "needs_relink") {
      this.setState({ state: "connecting" });
    }
  }

  private async handleQr(qr: string): Promise<void> {
    if (this.pairingStopped) return;
    const socket = this.socket;
    if (!socket) return;
    const decision = this.qr.begin(Date.now());
    if (!decision) {
      this.stopPairing();
      return;
    }
    // The QR event is the first point at which Baileys has an open socket and
    // has received pair-device. requestPairingCode before that throws
    // "Connection Closed" or sends the code before the server is pairing.
    this.markQrReady(socket);
    if (decision.arm) this.armQrTimer(decision.delayMs);
    this.requirePairing = true;
    this.setState({ state: "needs_relink" });
    try {
      await this.qr.publish(qr, decision.expiresAt);
    } catch {
      return;
    }
    if (this.pairingStopped) {
      await deleteQrPng(this.options.qrPngPath);
      return;
    }
    this.emit("qr", { qr });
  }

  private async handleOpen(): Promise<void> {
    this.traffic.open(Date.now());
    this.logReconnect();
    const paired = this.state === "needs_relink" || this.pairRestartPending;
    this.pairRestartPending = false;
    this.attempt = 0;
    this.loggedOutRestartUsed = false;
    this.requirePairing = false;
    this.pairingStopped = false;
    this.releasePairingHold();
    this.clearTimers();
    this.qr.stop();
    this.setState({ state: "connected" });
    if (paired) {
      await this.qr.connected();
      return;
    }
    await deleteQrPng(this.options.qrPngPath);
  }

  private logClose(update: AdapterConnectionUpdate): void {
    const statusCode = disconnectCode(update.lastDisconnect?.error) ?? null;
    const now = Date.now();
    this.closedAt = now;
    this.lastCloseCode = statusCode;
    this.options.logger?.info({ event: "connection_close", statusCode });
    if (this.socketSummarized) return;
    this.socketSummarized = true;
    const snap = this.traffic.snapshot(now);
    this.options.logger?.info({
      event: "socket_summary",
      lifetimeMs: snap.lifetimeMs,
      frames: snap.framesSinceConnect,
      upserts: snap.upsertsSinceConnect,
      statusCode,
    });
    this.traffic.clear();
  }

  /** One inbound frame. The body is dropped before this runs. */
  private noteFrame(): void {
    this.traffic.frame(Date.now());
    this.emit("frame", {});
  }

  /** Close code plus how long the socket stayed down, written when it opens again. */
  private logReconnect(): void {
    if (this.closedAt === undefined) return;
    const downtimeMs = Math.max(0, Date.now() - this.closedAt);
    const statusCode = this.lastCloseCode;
    this.closedAt = undefined;
    this.options.logger?.info({ event: "reconnect", statusCode, downtimeMs });
  }

  private handleClose(update: AdapterConnectionUpdate): void {
    const statusCode = disconnectCode(update.lastDisconnect?.error);
    this.socket = undefined;
    if (this.intentionalDisconnect) return;
    // socket.js: after pair-success, the server asks to restart the connection.
    // The handler emits creds.update from configureSuccessfulPairing. The
    // pairing-code path has already set registered (messages-recv.js). The
    // server then closes with DisconnectReason.restartRequired (515). The
    // Baileys README opens a new socket with the saved creds on that close.
    // 408 and 401 still belong to the code that was handed out.
    if (this.holdPairingSocket && statusCode === DisconnectReason.restartRequired) {
      this.restartAfterPairing();
      return;
    }
    if (this.holdPairingSocket) {
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      this.holdPairingSocket = false;
      this.linkPurpose = "qr";
      this.qrReady = undefined;
      this.clearTimers();
      this.qr.stop();
      if (loggedOut) this.qr.loggedOut();
      this.setState(
        loggedOut ? { state: "needs_relink", reason: "logged_out" } : { state: "needs_relink" },
      );
      return;
    }
    if (statusCode === DisconnectReason.loggedOut) {
      this.clearTimers();
      this.pairRestartPending = false;
      this.requirePairing = true;
      this.qr.loggedOut();
      this.pairingStopped = false;
      this.setState({ state: "needs_relink", reason: "logged_out" });
      if (this.loggedOutRestartUsed) return;
      this.loggedOutRestartUsed = true;
      void this.openSocket();
      return;
    }
    if (this.pairingStopped) {
      this.setState({ state: "needs_relink" });
      return;
    }
    this.scheduleReconnect();
  }

  /**
   * Finish pair-success. One new socket loads the creds just saved.
   * prepareAuth keeps `me` when `registered` is true and drops it otherwise.
   */
  private restartAfterPairing(): void {
    this.holdPairingSocket = false;
    this.pairRestartPending = true;
    this.requirePairing = false;
    this.pairingStopped = false;
    this.linkPurpose = "qr";
    this.qrReady = undefined;
    this.failQrWaiters();
    this.clearTimers();
    this.qr.stop();
    void deleteQrPng(this.options.qrPngPath);
    void this.openSocket();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.intentionalDisconnect || this.pairingStopped) return;
    const delay = (this.options.reconnectDelayMs ?? defaultReconnectDelay)(this.attempt);
    this.attempt += 1;
    if (this.requirePairing || !this.registered) this.setState({ state: "needs_relink" });
    else this.setState({ state: "connecting" });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.openSocket();
    }, delay);
  }

  private armQrTimer(delayMs: number): void {
    if (this.qrTimer) return;
    this.qrTimer = setTimeout(() => {
      this.qrTimer = undefined;
      this.stopPairing();
    }, delayMs);
  }

  private stopPairing(): void {
    // The five-minute QR window must not end a socket that still owns a code.
    // Stop publishing QR codes, and leave that socket up so the code stays valid.
    if (this.holdPairingSocket) {
      this.qr.stop();
      if (this.qrTimer) {
        clearTimeout(this.qrTimer);
        this.qrTimer = undefined;
      }
      void deleteQrPng(this.options.qrPngPath);
      return;
    }
    if (this.pairingStopped) return;
    this.pairingStopped = true;
    this.qr.stop();
    this.clearTimers();
    const socket = this.socket;
    this.socket = undefined;
    socket?.end();
    void deleteQrPng(this.options.qrPngPath);
    this.setState({ state: "needs_relink" });
  }

  /**
   * `notify` is a message that arrived on the open socket.
   * Baileys 7.0.0-rc14 maps `node.attrs.offline` to upsert type `append` and
   * does not put that attribute on the event. History sync of old chats is
   * `messaging-history.set`, and this socket leaves that sync off.
   * An append is kept for a private chat or a group when it carries user
   * content and its timestamp is within 14 days, or at most 10 minutes ahead.
   */
  private onUpsert(upsert: AdapterUpsert): void {
    this.traffic.upsert(upsert.type);
    this.emit("upsert", { type: upsert.type ?? "" });
    if (upsert.type === "notify") {
      this.emitPolls(upsert.messages);
      this.emitMessages(upsert.messages);
      return;
    }
    if (upsert.type !== "append") return;
    const now = Date.now();
    // Poll creations and votes sent by this account from the phone are kept when
    // they arrive offline. Other own offline messages stay dropped.
    this.emitPolls(
      (upsert.messages ?? []).filter((raw) => {
        if (!this.inOfflineWindow(raw, now)) return false;
        return raw.key?.fromMe !== true || isPollTraffic(raw);
      }),
    );
    const offline = (upsert.messages ?? []).filter(
      (raw) => raw.key?.fromMe !== true && this.isOfflineUserMessage(raw, now),
    );
    this.emitMessages(offline);
  }

  private isOfflineUserMessage(raw: AdapterMessage, now: number): boolean {
    const chatId = raw.key?.remoteJid?.trim() ?? "";
    if (!isOfflineChat(chatId) || !hasUserMessageContent(raw)) return false;
    return this.inOfflineWindow(raw, now);
  }

  private inOfflineWindow(raw: AdapterMessage, now: number): boolean {
    const ms = messageMillis(raw.messageTimestamp);
    if (ms === undefined) return false;
    return ms >= now - OFFLINE_MAX_AGE_MS && ms <= now + OFFLINE_FUTURE_MS;
  }

  /** Hand poll creations and poll votes to poll listeners. Other messages are ignored here. */
  private emitPolls(messages: readonly AdapterMessage[] | undefined): void {
    if (this.pollListeners.size === 0) return;
    for (const raw of messages ?? []) {
      if (!isPollTraffic(raw)) continue;
      for (const listener of [...this.pollListeners]) listener(raw);
    }
  }

  /** Raw poll creations and votes, live or delivered offline. */
  onPollMessage(listener: (raw: AdapterMessage) => void): () => void {
    this.pollListeners.add(listener);
    return () => {
      this.pollListeners.delete(listener);
    };
  }

  private emitMessages(messages: readonly AdapterMessage[] | undefined): void {
    for (const raw of messages ?? []) {
      const message = mapBaileysMessage(raw, this.accountJids());
      if (!message) continue;
      if (message.media) this.rememberMedia(message.chatId, message.id, raw);
      this.emit("message", message);
    }
  }

  private rememberMedia(chatId: string, messageId: string, raw: AdapterMessage): void {
    const inspection = inspectInboundMedia(raw);
    this.mediaStore.remember(chatId, messageId, raw, { viewOnce: inspection.viewOnce });
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.qrTimer) clearTimeout(this.qrTimer);
    this.reconnectTimer = undefined;
    this.qrTimer = undefined;
  }

  private requireConnected(): void {
    if (this.state !== "connected") {
      throw new TransportError("not_connected", `WhatsApp client is ${this.state}`);
    }
  }

  private requireSocket(): AdapterSocket {
    if (!this.socket) {
      throw new TransportError("not_connected", `WhatsApp client is ${this.state}`);
    }
    return this.socket;
  }

  private setState(update: ConnectionUpdate): void {
    const reason = update.reason;
    if (this.state === update.state && this.reason === reason) return;
    this.state = update.state;
    this.reason = reason;
    const payload: ConnectionUpdate = { state: update.state };
    if (reason) payload.reason = reason;
    this.emit("connection", payload);
  }

  private emit<K extends keyof WhatsAppClientEvents>(
    event: K,
    payload: WhatsAppClientEvents[K],
  ): void {
    const listeners = this.listeners[event] as Set<(payload: WhatsAppClientEvents[K]) => void>;
    for (const listener of [...listeners]) listener(payload);
  }

  private emitAccount(notice: AccountNotice): void {
    for (const listener of [...this.accountListeners]) listener(notice);
  }
}

const guardedConsoles = new WeakSet<object>();

/** True when a console argument carries a libsignal session key. */
function hasSessionKeyMaterial(value: unknown, depth = 0, seen?: WeakSet<object>): boolean {
  if (depth > 5 || value === null || typeof value !== "object") return false;
  const obj = value;
  const visited = seen ?? new WeakSet<object>();
  if (visited.has(obj)) return false;
  visited.add(obj);
  if (Array.isArray(obj))
    return obj.some((item) => hasSessionKeyMaterial(item, depth + 1, visited));
  const record = obj as Record<string, unknown>;
  if ("baseKey" in record || "remoteIdentityKey" in record) return true;
  return Object.values(record).some((item) => hasSessionKeyMaterial(item, depth + 1, visited));
}

/**
 * libsignal prints session objects, including baseKey and remoteIdentityKey,
 * with console.info and console.warn. Drop those calls. Other console output stays.
 */
function guardSessionConsole(method: "info" | "warn" | "error"): void {
  const current = console[method];
  if (guardedConsoles.has(current)) return;
  const wrapped = (...args: unknown[]): void => {
    if (args.some((arg) => hasSessionKeyMaterial(arg))) return;
    current.apply(console, args);
  };
  guardedConsoles.add(wrapped);
  console[method] = wrapped as typeof console.info;
}

/** Drop libsignal session dumps on the current console methods. Other output stays. */
export function installLibsignalConsoleGuards(): void {
  guardSessionConsole("info");
  guardSessionConsole("warn");
  guardSessionConsole("error");
}

installLibsignalConsoleGuards();
