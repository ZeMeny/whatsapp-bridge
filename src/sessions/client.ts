/**
 * Transport boundary for one WhatsApp account.
 *
 * Later stages implement this with a real socket. Tests use the in-memory client
 * in `./fake.ts`. This module does not open a network connection.
 */

import type { InboundMediaTransport } from "./inbound-media-transport.js";

/**
 * Session state visible to the rest of the bridge.
 *
 * - `disconnected` means this process is not holding a session.
 * - `connecting` means a socket is opening for a session that already has auth.
 * - `connected` means send, presence, read, and media download are allowed.
 * - `needs_relink` means the account is logged out, or waiting for a QR or pairing code.
 */
export type ConnectionState = "disconnected" | "connecting" | "connected" | "needs_relink";

/** Why a connection update happened, when the transport knows. `logged_out` ends in `needs_relink`. */
export type ConnectionReason = "logged_out";

export interface ConnectionUpdate {
  state: ConnectionState;
  /** Set for the reasons this layer understands. Adapters may omit it. */
  reason?: ConnectionReason;
}

/** QR payload while the account is `needs_relink`. Rendering a PNG is not this layer's job. */
export interface QrEvent {
  qr: string;
}

export type MediaKind = "image" | "audio" | "video" | "document" | "sticker";

/** Media metadata carried on an inbound event. Bytes stay behind {@link WhatsAppClient.downloadMedia}. */
export interface InboundMedia {
  kind: MediaKind;
  mimetype?: string;
  sizeBytes?: number;
  caption?: string;
  filename?: string;
  /** True when this message is view-once. Absent on older stored rows. */
  viewOnce?: boolean;
  /** True only for a voice note (`audioMessage.ptt`). */
  voice?: boolean;
  /** WhatsApp withheld the view-once content from this device. */
  withheld?: boolean;
  /** The wrapper chain could not be inspected safely. */
  uninspectable?: boolean;
}

export interface OutboundMediaBytes {
  kind: MediaKind;
  mimetype: string;
  data: Uint8Array;
  filename?: string;
  caption?: string;
}

export interface OutboundMediaPath {
  kind: MediaKind;
  mimetype: string;
  path: string;
  size: number;
  filename?: string;
  caption?: string;
}

export type OutboundMedia = OutboundMediaBytes | OutboundMediaPath;

export function isPathMedia(media: OutboundMedia): media is OutboundMediaPath {
  return "path" in media && typeof media.path === "string";
}

export interface DownloadedMedia {
  kind: MediaKind;
  mimetype: string;
  data: Uint8Array;
  filename?: string;
}

/** Person attached to a message. `id` may be a phone JID or a LID. */
export interface MessageParticipant {
  id: string;
  /** E.164 phone number when the transport knows it. */
  phone?: string;
  /** Display name when the transport knows it. */
  name?: string;
  /**
   * Sender-specific alternate identifier from the transport key.
   * Internal only: webhooks and history must not expose it.
   */
  alternateId?: string;
}

/** One saved-contact row from a read-only address-book snapshot. Names are omitted. */
export interface SavedContactSnapshot {
  id: string;
  identifiers: string[];
  saved: boolean;
  lidJid?: string;
  pnJid?: string;
}

/** Contact event used only to invalidate a saved name, never as proof of saving. */
export interface ContactUpsert {
  id: string;
  name?: string;
  lid?: string;
  phoneNumber?: string;
}

/** Result of a local lid-mapping file read. */
export type LidMappingRead =
  { status: "missing" } | { status: "ok"; value: string } | { status: "error" };

/**
 * Inbound item as the transport sees it.
 * `message` is ordinary chat content. The other kinds are delivered so a later
 * stage can store them; this layer does not decide whether they wake a bot.
 */
export type InboundKind = "message" | "reaction" | "edit" | "protocol" | "status";

export interface QuotedMessage {
  id: string;
  fromMe: boolean;
  text?: string;
}

export interface InboundReaction {
  /** Emoji that was applied. An empty string means the reaction was removed. */
  emoji: string;
  targetId: string;
}

export interface InboundEdit {
  targetId: string;
}

export interface InboundMessage {
  id: string;
  chatId: string;
  /** ISO-8601 timestamp. */
  timestamp: string;
  fromMe: boolean;
  kind: InboundKind;
  sender?: MessageParticipant;
  text?: string;
  quoted?: QuotedMessage;
  /** Mentioned ids, JIDs or LIDs. */
  mentions?: readonly string[];
  media?: InboundMedia;
  /** Present when `kind` is `reaction`. */
  reaction?: InboundReaction;
  /** Present when `kind` is `edit`. */
  edit?: InboundEdit;
}

/**
 * Stored message to quote.
 * The transport builds the protocol quote from this. An absent quote means
 * the send goes out with no quote attached.
 */
export interface OutboundQuote {
  /** Stored text, or a media placeholder when the row has no text. */
  text: string;
  /** Sender id stored on the quoted message, when the row has one. */
  participant?: string;
}

export interface OutboundMessage {
  chatId: string;
  text?: string;
  replyToId?: string;
  /** True when the quoted message was sent by this account. */
  replyFromMe?: boolean;
  /** Present only when a stored message was found for `replyToId`. */
  quote?: OutboundQuote;
  mentions?: readonly string[];
  media?: OutboundMedia;
  /**
   * WhatsApp message id minted before the send.
   * The transport uses this id, and a retry of the same row passes it again.
   */
  messageId?: string;
}

export interface SendResult {
  /** Id assigned by the transport for the message it handed to the socket. */
  id: string;
}

export type AccountPresence = "available" | "unavailable";
export type ChatPresence = "composing" | "paused" | "recording";

export type PresenceUpdate =
  | { scope: "account"; presence: AccountPresence }
  | { scope: "chat"; chatId: string; presence: ChatPresence };

export interface MarkReadInput {
  chatId: string;
  /** Ids to mark read. The newest id is last. */
  messageIds: readonly string[];
}

export interface DownloadMediaInput {
  chatId: string;
  messageId: string;
}

export interface WhatsAppClientEvents {
  /**
   * One inbound item from `messages.upsert`.
   * `notify` is a live message. `append` is an offline user message in a
   * private chat or a group, within 14 days. `prepend` is not emitted.
   */
  message: InboundMessage;
  /** The session state changed. */
  connection: ConnectionUpdate;
  /** A new QR payload while the account is `needs_relink`. */
  qr: QrEvent;
  /** One inbound frame on the current socket. The body is not included. */
  frame: Record<string, never>;
  /**
   * One `messages.upsert` before filtering.
   * `notify` and `append` are the types /health keeps apart.
   */
  upsert: { type: string };
  /** A message stanza for this id was handed to the socket write. */
  stanza: { id: string };
  /** The stanza hook emitted an `xml send` trace. The body is not included. */
  hookTrace: Record<string, never>;
  /** Server ack of a message id. `error` is set when the server rejected it. */
  ack: { id: string; error?: string };
  /**
   * Receipt at SERVER_ACK or above for a message id.
   * `kind` selects the log line. Absent is treated as `delivery`.
   */
  receipt: { id: string; kind?: ReceiptKind };
  /** fromMe upsert whose status is the server's, not the local PENDING append. */
  serverEcho: { id: string };
}

/**
 * How the bridge heard that a WhatsApp id moved.
 * `server_ack` is a clean server ack. `echo` is a fromMe upsert from the server.
 */
export type ReceiptKind = "server_ack" | "delivery" | "read" | "participant" | "echo";

export type Unsubscribe = () => void;

export type TransportErrorCode = "not_connected" | "invalid_message" | "media_unavailable";

/** Failure from the transport. The message names the problem and never includes chat text. */
export class TransportError extends Error {
  readonly code: TransportErrorCode;

  constructor(code: TransportErrorCode, message: string) {
    super(message);
    this.name = "TransportError";
    this.code = code;
  }
}

const MEDIA_KINDS: readonly MediaKind[] = ["image", "audio", "video", "document", "sticker"];
const INBOUND_KINDS: readonly InboundKind[] = ["message", "reaction", "edit", "protocol", "status"];
const ACCOUNT_PRESENCE: readonly AccountPresence[] = ["available", "unavailable"];
const CHAT_PRESENCE: readonly ChatPresence[] = ["composing", "paused", "recording"];

function blank(value: string): boolean {
  return value.trim() === "";
}

function isOneOf<T extends string>(value: string, allowed: readonly T[]): value is T {
  return (allowed as readonly string[]).includes(value);
}

function assertMediaKind(kind: string): asserts kind is MediaKind {
  if (!isOneOf(kind, MEDIA_KINDS)) {
    throw new TransportError("invalid_message", "Media kind is not supported");
  }
}

/**
 * Reject a send that has no destination, or neither text nor media.
 * A media message may omit text. Mentions and reply ids, when set, must be non-empty.
 */
export function assertOutboundMessage(message: OutboundMessage): void {
  if (blank(message.chatId)) {
    throw new TransportError("invalid_message", "Outbound message is missing a chat id");
  }
  const text = message.text?.trim() ?? "";
  if (text === "" && message.media === undefined) {
    throw new TransportError("invalid_message", "Outbound message needs text or media");
  }
  if (message.replyToId !== undefined && blank(message.replyToId)) {
    throw new TransportError("invalid_message", "Outbound reply id is empty");
  }
  if (message.mentions !== undefined) {
    if (!Array.isArray(message.mentions) || message.mentions.some((id) => blank(id))) {
      throw new TransportError("invalid_message", "Outbound mentions must be non-empty ids");
    }
  }
  if (message.media !== undefined) {
    assertMediaKind(message.media.kind);
    if (blank(message.media.mimetype)) {
      throw new TransportError("invalid_message", "Outbound media is missing a mimetype");
    }
    if (isPathMedia(message.media)) {
      if (blank(message.media.path) || message.media.size <= 0) {
        throw new TransportError("invalid_message", "Outbound media is empty");
      }
    } else if (message.media.data.byteLength === 0) {
      throw new TransportError("invalid_message", "Outbound media is empty");
    }
  }
}

/** Reject a presence update that names an empty chat or an unknown presence value. */
export function assertPresenceUpdate(update: PresenceUpdate): void {
  if (update.scope === "account") {
    if (!isOneOf(update.presence, ACCOUNT_PRESENCE)) {
      throw new TransportError("invalid_message", "Account presence is not supported");
    }
    return;
  }
  if (blank(update.chatId)) {
    throw new TransportError("invalid_message", "Chat presence is missing a chat id");
  }
  if (!isOneOf(update.presence, CHAT_PRESENCE)) {
    throw new TransportError("invalid_message", "Chat presence is not supported");
  }
}

/** Reject a read receipt with no chat or no message ids. */
export function assertMarkRead(input: MarkReadInput): void {
  if (blank(input.chatId)) {
    throw new TransportError("invalid_message", "Read receipt is missing a chat id");
  }
  if (!Array.isArray(input.messageIds) || input.messageIds.length === 0) {
    throw new TransportError("invalid_message", "Read receipt is missing message ids");
  }
  if (input.messageIds.some((id) => blank(id))) {
    throw new TransportError("invalid_message", "Read receipt has an empty message id");
  }
}

/** Reject a download that does not name both the chat and the message. */
export function assertDownloadMedia(input: DownloadMediaInput): void {
  if (blank(input.chatId) || blank(input.messageId)) {
    throw new TransportError(
      "invalid_message",
      "Media download is missing a chat id or message id",
    );
  }
}

/**
 * Reject an inbound item the rest of the bridge cannot store.
 * A reaction needs a target. An empty emoji means the reaction was removed.
 * An edit needs a target. Bytes are not accepted here.
 */
export function assertInboundMessage(message: InboundMessage): void {
  if (blank(message.id) || blank(message.chatId)) {
    throw new TransportError("invalid_message", "Inbound message is missing an id or chat id");
  }
  if (blank(message.timestamp) || Number.isNaN(Date.parse(message.timestamp))) {
    throw new TransportError("invalid_message", "Inbound message timestamp is not a valid date");
  }
  if (typeof message.fromMe !== "boolean" || !isOneOf(message.kind, INBOUND_KINDS)) {
    throw new TransportError("invalid_message", "Inbound message kind is not supported");
  }
  if (message.mentions !== undefined) {
    if (!Array.isArray(message.mentions) || message.mentions.some((id) => blank(id))) {
      throw new TransportError("invalid_message", "Inbound mentions must be non-empty ids");
    }
  }
  if (message.media !== undefined) {
    assertMediaKind(message.media.kind);
  }
  if (message.kind === "reaction") {
    if (message.reaction === undefined || typeof message.reaction.emoji !== "string") {
      throw new TransportError("invalid_message", "Inbound reaction is missing an emoji field");
    }
    if (blank(message.reaction.targetId)) {
      throw new TransportError("invalid_message", "Inbound reaction is missing a target");
    }
  }
  if (message.kind === "edit" && (message.edit === undefined || blank(message.edit.targetId))) {
    throw new TransportError("invalid_message", "Inbound edit is missing a target");
  }
}

/** Validate bytes that a download returns. */
export function assertDownloadedMedia(media: DownloadedMedia): void {
  assertMediaKind(media.kind);
  if (blank(media.mimetype)) {
    throw new TransportError("invalid_message", "Downloaded media is missing a mimetype");
  }
  if (media.data.byteLength === 0) {
    throw new TransportError("invalid_message", "Downloaded media is empty");
  }
}

/**
 * One WhatsApp account, as the rest of the bridge calls it.
 * Implementations must not log message text.
 */
export interface WhatsAppClient {
  /** State after the latest connection event. The initial state is `disconnected`. */
  getState(): ConnectionState;

  /**
   * Open the session.
   * Emits `connection` as the state changes. A session that already has auth
   * moves through `connecting` while the socket opens, then `connected`.
   * A new account, or one that was logged out, is `needs_relink` and receives
   * `qr` until the link succeeds.
   */
  connect(): Promise<void>;

  /**
   * Close the socket without logging the account out.
   * Emits `connection` with `disconnected` when a session was open.
   */
  disconnect(): Promise<void>;

  /**
   * Send one message. Rejects with `not_connected` unless the state is `connected`,
   * and with `invalid_message` when the payload has no chat or neither text nor media.
   */
  send(message: OutboundMessage): Promise<SendResult>;

  /**
   * One cheap IQ. Resolves when a reply is matched.
   * A hang or a rejection means the receive path did not answer.
   */
  probe(): Promise<void>;

  /**
   * LID already stored for a phone-number JID (`@s.whatsapp.net`).
   * Undefined when this account has no mapping. A missing mapping is not a
   * reason to query the network; callers keep the phone-number JID.
   */
  lidForPn?(pnJid: string): string | undefined | Promise<string | undefined>;

  /**
   * Read-only full address-book snapshot. Does not change stored sync versions.
   * Absent when this client cannot read contacts.
   */
  readContactSnapshot?(): Promise<readonly SavedContactSnapshot[]>;

  /**
   * Local `lid-mapping` lookup. Distinguishes a missing entry from a read error.
   * Must not perform a network lookup.
   */
  readLidMapping?(id: string): LidMappingRead;

  /** Contact upsert events. A missing or empty name is not proof of a saved contact. */
  onContactsUpsert?(listener: (contacts: readonly ContactUpsert[]) => void): Unsubscribe;

  /**
   * Account presence, or a typing / recording indicator in one chat.
   * Rejects with `not_connected` unless the state is `connected`.
   */
  setPresence(update: PresenceUpdate): Promise<void>;

  /**
   * Mark the given messages read (blue ticks).
   * Rejects with `not_connected` unless the state is `connected`.
   */
  markRead(input: MarkReadInput): Promise<void>;

  /**
   * Download bytes for one inbound media message.
   * Rejects with `not_connected` unless the state is `connected`,
   * and with `media_unavailable` when the transport no longer has the file.
   */
  downloadMedia(input: DownloadMediaInput): Promise<DownloadedMedia>;

  /**
   * Streaming inbound retrieval. Absent when this client cannot stream media.
   * Metadata reads are allowed while disconnected.
   */
  readonly inboundMedia?: InboundMediaTransport;

  /**
   * True when this socket is watching stanza writes.
   * A missing hook is not proof that nothing was written.
   */
  stanzaHookActive?(): boolean;

  /** Subscribe to one event. The returned function removes that listener. */
  on<K extends keyof WhatsAppClientEvents>(
    event: K,
    listener: (payload: WhatsAppClientEvents[K]) => void,
  ): Unsubscribe;

  /** Chats this account can name. Empty until the socket knows them. */
  listChats(): Promise<readonly { id: string; name: string }[]>;

  /** JIDs and LIDs that mean this account, for mention and quote matching. */
  accountJids(): readonly string[];

  /**
   * Eight-character pairing code. Rejects unless the state is `needs_relink`.
   * The phone is the account number, digits with country code.
   */
  requestPairingCode(phone: string): Promise<string>;
}
