/**
 * Baileys adapter behind {@link WhatsAppClient}.
 *
 * Baileys types stay in this file. Callers see the transport interface, account
 * notices, and the small socket seam tests use. The real socket is opt-in via
 * `allowRealSocket` so unit tests and CI never dial WhatsApp.
 *
 * Pinned to baileys 7.0.0-rc14, which is past the GHSA-qvv5-jq5g-4cgg fix in
 * 7.0.0-rc12. The socket uses the version shipped with that package and does
 * not ask GitHub for a newer protocol version.
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  useMultiFileAuthState,
  type AnyMessageContent,
  type AuthenticationState,
  type WAMessage,
} from "baileys";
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
  type MarkReadInput,
  type MediaKind,
  type MessageParticipant,
  type OutboundMessage,
  type PresenceUpdate,
  type QuotedMessage,
  type SendResult,
  type Unsubscribe,
  type WhatsAppClient,
  type WhatsAppClientEvents,
} from "./client.js";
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

const MEDIA_CACHE_LIMIT = 500;
/** Phone/host clock skew allowed when an append is judged as offline delivery. */
const OFFLINE_SKEW_MS = 2 * 60 * 1000;
/**
 * Appends older than this are history. The first socket of a process has no
 * earlier live timestamp, so this bound is the whole window until a reconnect.
 */
const OFFLINE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const WRAPPERS = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
  "editedMessage",
  "associatedChildMessage",
  "groupStatusMessage",
  "groupStatusMessageV2",
] as const;

const MEDIA_KEYS = {
  imageMessage: "image",
  audioMessage: "audio",
  videoMessage: "video",
  documentMessage: "document",
  stickerMessage: "sticker",
} as const satisfies Record<string, MediaKind>;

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

export interface AdapterSendInput {
  chatId: string;
  text?: string;
  mentions?: readonly string[];
  replyToId?: string;
  replyFromMe?: boolean;
  media?: {
    kind: MediaKind;
    mimetype: string;
    data: Uint8Array;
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
  listGroups?(): Promise<readonly { id: string; name: string }[]>;
  end(): void;
  onConnection(listener: (update: AdapterConnectionUpdate) => void): void;
  onUpsert(listener: (upsert: AdapterUpsert) => void): void;
  onCreds(listener: () => void): void;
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
 * History-sync notification (protocol type 5). Baileys upserts that stanza
 * itself; the old chats inside it are `messaging-history.set`, not this event.
 */
function isHistorySync(raw: AdapterMessage): boolean {
  const content = isRecord(raw.message) ? unwrap(raw.message) : undefined;
  if (!content || !isRecord(content.protocolMessage)) return false;
  const protocol = content.protocolMessage;
  if (protocol.type === 5 || protocol.type === "HISTORY_SYNC_NOTIFICATION") return true;
  return isRecord(protocol.historySyncNotification);
}

function unwrap(message: Record<string, unknown>): Record<string, unknown> {
  let current = message;
  for (let depth = 0; depth < 5; depth += 1) {
    const wrapper = WRAPPERS.find((key) => isRecord(current[key]));
    if (!wrapper) break;
    const inner = current[wrapper];
    if (!isRecord(inner) || !isRecord(inner.message)) break;
    current = inner.message;
  }
  return current;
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

function mediaOf(content: Record<string, unknown>): InboundMedia | undefined {
  for (const [key, kind] of Object.entries(MEDIA_KEYS) as [keyof typeof MEDIA_KEYS, MediaKind][]) {
    const raw = content[key];
    if (!isRecord(raw)) continue;
    const media: InboundMedia = { kind };
    if (typeof raw.mimetype === "string" && raw.mimetype.trim() !== "")
      media.mimetype = raw.mimetype;
    if (typeof raw.caption === "string" && raw.caption !== "") media.caption = raw.caption;
    if (typeof raw.fileName === "string" && raw.fileName.trim() !== "")
      media.filename = raw.fileName;
    const size = asNumber(raw.fileLength);
    if (size !== undefined && size >= 0) media.sizeBytes = size;
    return media;
  }
  return undefined;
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

function disconnectCode(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  if (isRecord(error.output) && typeof error.output.statusCode === "number") {
    return error.output.statusCode;
  }
  if (typeof error.statusCode === "number") return error.statusCode;
  return undefined;
}

function mediaCacheKey(chatId: string, messageId: string): string {
  return `${chatId}\0${messageId}`;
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
    media = content ? mediaOf(content) : undefined;
  } else if (!content && raw.messageStubType !== undefined && raw.messageStubType !== null) {
    kind = "protocol";
  } else if (content) {
    text = textOf(content);
    media = mediaOf(content);
    const info = contextInfo(content);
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
]);

const JID_IN_TEXT = /[0-9A-Za-z._:-]+@(?:s\.whatsapp\.net|c\.us|g\.us|lid|newsletter|broadcast)/g;
const LONG_DIGITS = /\d{7,}/g;
const LONG_TOKEN = /\b[A-Za-z0-9+/]{40,}={0,2}\b/g;

/** Drop phone numbers, JIDs, and long tokens from a log string. */
function redactLogText(value: string): string {
  return value
    .replace(JID_IN_TEXT, "[jid]")
    .replace(LONG_DIGITS, "[redacted]")
    .replace(LONG_TOKEN, "[redacted]");
}

/**
 * Outbox failure text. Keeps the Baileys status and message, and strips
 * phone numbers, JIDs, and the outbound body.
 */
function failureReason(
  error: unknown,
  fallback: string,
  secrets: readonly (string | undefined)[],
): string {
  const code = disconnectCode(error);
  let text = error instanceof Error && error.message.trim() !== "" ? error.message : fallback;
  for (const secret of secrets) {
    const trimmed = secret?.trim() ?? "";
    if (trimmed === "") continue;
    text = text.split(trimmed).join("[redacted]");
  }
  text = redactLogText(text)
    .replace(/[ \t]+/g, " ")
    .trim();
  if (text === "") text = fallback;
  const reason = code === undefined ? text : `${text} (${code})`;
  return reason.slice(0, 200);
}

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

function toBaileysContent(input: AdapterSendInput): AnyMessageContent {
  const mentions = input.mentions ? [...input.mentions] : undefined;
  if (input.media) {
    const data = Buffer.from(input.media.data);
    const caption = input.media.caption ?? input.text;
    switch (input.media.kind) {
      case "image":
        return { image: data, mimetype: input.media.mimetype, caption, mentions };
      case "video":
        return { video: data, mimetype: input.media.mimetype, caption, mentions };
      case "audio":
        return { audio: data, mimetype: input.media.mimetype };
      case "document":
        return {
          document: data,
          mimetype: input.media.mimetype,
          fileName: input.media.filename,
          caption,
        };
      case "sticker":
        return { sticker: data, mimetype: input.media.mimetype };
    }
  }
  return { text: input.text ?? "", mentions };
}

/**
 * Build the real socket. Not called unless `allowRealSocket` is set.
 * History sync is off. The library default would pull full history and mark us online.
 */
function openBaileysSocket(
  auth: AuthenticationState,
  purpose: LinkPurpose,
  log?: {
    info: (obj: Record<string, unknown>) => void;
    warn?: (obj: Record<string, unknown>) => void;
  },
): AdapterSocket {
  const logger = createBaileysLogger({
    warn(obj) {
      if (!log) return;
      if (log.warn) log.warn(obj);
      else log.info(obj);
    },
  });
  const link = linkSocketConfig(purpose);
  const sock = makeWASocket({
    auth,
    logger,
    browser: link.browser,
    printQRInTerminal: false,
    ...(link.qrTimeout !== undefined ? { qrTimeout: link.qrTimeout } : {}),
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
  });
  return {
    async sendMessage(input) {
      const quoted = input.replyToId
        ? ({
            key: {
              remoteJid: input.chatId,
              id: input.replyToId,
              fromMe: input.replyFromMe === true,
            },
            message: { conversation: "" },
          } as WAMessage)
        : undefined;
      const sent = await sock.sendMessage(
        input.chatId,
        toBaileysContent(input),
        quoted ? { quoted } : undefined,
      );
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
    end() {
      void sock.end(undefined);
    },
    onConnection(listener) {
      sock.ev.on("connection.update", (update) => {
        listener({
          connection: update.connection,
          qr: update.qr,
          lastDisconnect: update.lastDisconnect,
        });
      });
    },
    onUpsert(listener) {
      sock.ev.on("messages.upsert", (upsert) => {
        listener({
          type: upsert.type,
          requestId: upsert.requestId,
          messages: upsert.messages as AdapterMessage[],
        });
      });
    },
    onCreds(listener) {
      sock.ev.on("creds.update", () => {
        listener();
      });
    },
    async listGroups() {
      const groups = await sock.groupFetchAllParticipating();
      return Object.values(groups).map((group) => ({ id: group.id, name: group.subject }));
    },
  };
}

/**
 * One WhatsApp account over Baileys.
 * `fromMe`, status, and protocol items are still delivered; ingest decides what wakes a bot.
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
  /** Last moment this process had a live socket. Copied onto the next socket. */
  private liveAt: number | undefined;
  /** True after the first open or live notify, so a later socket can tell a gap. */
  private sawLive = false;
  /**
   * Start of the gap for appends on this socket.
   * Undefined on the process's first socket, which uses {@link OFFLINE_MAX_AGE_MS}.
   */
  private offlineFloor: number | undefined;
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
  private readonly mediaCache = new Map<string, AdapterMessage>();
  private readonly qr: QrWindow;
  private readonly listeners: ListenerMap = {
    message: new Set(),
    connection: new Set(),
    qr: new Set(),
  };
  private readonly accountListeners = new Set<(notice: AccountNotice) => void>();

  constructor(private readonly options: BaileysClientOptions) {
    this.qr = new QrWindow(options.qrPngPath, options.qrWindowMs ?? QR_WINDOW_MS, (notice) => {
      this.emitAccount(notice);
    });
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

  async send(message: OutboundMessage): Promise<SendResult> {
    assertOutboundMessage(message);
    this.requireConnected();
    const input: AdapterSendInput = { chatId: message.chatId };
    if (message.text !== undefined) input.text = message.text;
    if (message.replyToId !== undefined) input.replyToId = message.replyToId;
    if (message.replyFromMe) input.replyFromMe = true;
    if (message.mentions !== undefined) input.mentions = [...message.mentions];
    if (message.media) {
      input.media = {
        kind: message.media.kind,
        mimetype: message.media.mimetype,
        data: new Uint8Array(message.media.data),
        filename: message.media.filename,
        caption: message.media.caption,
      };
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
      throw new TransportError("invalid_message", "WhatsApp did not accept the presence update");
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

  async downloadMedia(input: DownloadMediaInput): Promise<DownloadedMedia> {
    assertDownloadMedia(input);
    this.requireConnected();
    const raw =
      this.mediaCache.get(mediaCacheKey(input.chatId, input.messageId)) ??
      (await this.readStoredMedia(input.chatId, input.messageId));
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
    return openBaileysSocket(this.baileysAuth, this.linkPurpose, this.options.logger);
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
    this.offlineFloor = this.sawLive ? this.liveAt : undefined;
    this.socket = socket;
    socket.onConnection((update) => {
      if (update.connection === "close") this.logClose(update);
      if (this.socket !== socket) return;
      this.onConnection(update);
    });
    socket.onUpsert((upsert) => {
      if (this.socket !== socket) return;
      this.onUpsert(upsert);
    });
    socket.onCreds(() => {
      if (this.socket !== socket) return;
      // Relink removes the auth directory. A save already in flight must not
      // surface as an unhandled rejection when the files are gone.
      this.noteCredsSave(auth.saveCreds());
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
    this.logReconnect();
    this.noteLive();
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
    this.closedAt = Date.now();
    this.lastCloseCode = statusCode;
    this.options.logger?.info({ event: "connection_close", statusCode });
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

  private noteLive(): void {
    this.liveAt = Date.now();
    this.sawLive = true;
  }

  /**
   * `notify` is a message that arrived on the open socket.
   * Baileys 7.0.0-rc14 maps `node.attrs.offline` to upsert type `append` and
   * does not put that attribute on the event (`messages-recv.js`, and
   * `chats.js` `upsertMessage`). The same type is used for our own echo, for
   * notification stubs, and for the history-sync notification stanza. Old
   * chats from history sync are `messaging-history.set`, which this adapter
   * does not listen to.
   * An append is kept when it is not `fromMe`, not a history-sync notification,
   * and not older than the previous live socket. That floor is at most seven
   * days, so a fresh process still accepts a recent offline queue and still
   * drops a backlog.
   */
  private onUpsert(upsert: AdapterUpsert): void {
    if (upsert.type === "notify") {
      this.noteLive();
      this.emitMessages(upsert.messages);
      return;
    }
    if (upsert.type !== "append") return;
    const now = Date.now();
    const offline = (upsert.messages ?? []).filter(
      (raw) => raw.key?.fromMe !== true && !isHistorySync(raw) && this.inOfflineWindow(raw, now),
    );
    this.emitMessages(offline);
  }

  private inOfflineWindow(raw: AdapterMessage, now: number): boolean {
    const ms = messageMillis(raw.messageTimestamp);
    if (ms === undefined) return false;
    const recent = now - OFFLINE_MAX_AGE_MS;
    const anchor = this.offlineFloor === undefined ? recent : Math.max(this.offlineFloor, recent);
    return ms >= anchor - OFFLINE_SKEW_MS && ms <= now + OFFLINE_SKEW_MS;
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
    const key = mediaCacheKey(chatId, messageId);
    if (!this.mediaCache.has(key) && this.mediaCache.size >= MEDIA_CACHE_LIMIT) {
      const oldest = this.mediaCache.keys().next().value;
      if (oldest !== undefined) this.mediaCache.delete(oldest);
    }
    this.mediaCache.set(key, raw);
    void this.writeStoredMedia(chatId, messageId, raw);
  }

  private mediaFile(chatId: string, messageId: string): string {
    const name = `${Buffer.from(chatId).toString("base64url")}--${Buffer.from(messageId).toString("base64url")}.json`;
    return join(this.options.authDir, "inbound-media", name);
  }

  private async writeStoredMedia(
    chatId: string,
    messageId: string,
    raw: AdapterMessage,
  ): Promise<void> {
    const file = this.mediaFile(chatId, messageId);
    await mkdir(join(this.options.authDir, "inbound-media"), { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify(raw), { mode: 0o600 });
  }

  private async readStoredMedia(
    chatId: string,
    messageId: string,
  ): Promise<AdapterMessage | undefined> {
    try {
      return JSON.parse(
        await readFile(this.mediaFile(chatId, messageId), "utf8"),
      ) as AdapterMessage;
    } catch {
      return undefined;
    }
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
