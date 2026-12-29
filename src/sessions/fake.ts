/**
 * In-memory {@link WhatsAppClient} for tests.
 *
 * `connect` emits `connecting` and then `connected`. It does not open a socket,
 * and it does not emit a QR on its own. Tests push inbound messages, QR payloads,
 * and connection states through the methods below. Outbound calls are stored on
 * {@link FakeWhatsAppClient.sent}, {@link FakeWhatsAppClient.presence},
 * {@link FakeWhatsAppClient.reads}, and {@link FakeWhatsAppClient.downloads}.
 * Stored values are copies, so a test can mutate the object it passed in.
 * {@link failPresence} and {@link failSend} throw instead of recording a call.
 * {@link holdSends} records the message and leaves {@link send} pending until
 * {@link releaseSend} or {@link rejectSend}. That records a sendNode: the
 * message is already on {@link FakeWhatsAppClient.sent}.
 * {@link holdGroupMetadata} is the earlier hang. A group send waits in
 * groupMetadata and never reaches sendNode, so it is not added to `sent`.
 * {@link holdPaused} leaves a `paused` presence pending until {@link releasePaused}.
 * {@link probe} is the cheap liveness IQ. {@link holdProbes} leaves it pending.
 * {@link receiveFrame} and {@link receiveUpsert} are inbound socket traffic.
 * {@link setLidMapping} is the stored PN-to-LID mapping returned by {@link lidForPn}.
 */

import { statSync } from "node:fs";
import { Readable } from "node:stream";
import {
  TransportError,
  assertDownloadMedia,
  assertDownloadedMedia,
  assertInboundMessage,
  assertMarkRead,
  assertOutboundMessage,
  isPathMedia,
  assertPresenceUpdate,
  type ConnectionState,
  type ConnectionUpdate,
  type ContactUpsert,
  type DownloadMediaInput,
  type DownloadedMedia,
  type InboundMessage,
  type LidMappingRead,
  type MarkReadInput,
  type OutboundMessage,
  type PresenceUpdate,
  type SavedContactSnapshot,
  type SendResult,
  type Unsubscribe,
  type ReceiptKind,
  type WhatsAppClient,
  type WhatsAppClientEvents,
} from "./client.js";
import type { InboundMediaMetadata, InboundMediaTransport } from "./inbound-media-transport.js";

interface StagedMedia {
  chatId: string;
  messageId: string;
  media: DownloadedMedia;
}

type ListenerMap = {
  [K in keyof WhatsAppClientEvents]: Set<(payload: WhatsAppClientEvents[K]) => void>;
};

function copy<T>(value: T): T {
  return structuredClone(value);
}

export class FakeWhatsAppClient implements WhatsAppClient {
  /**
   * Messages that reached sendNode, in call order.
   * A group send held in groupMetadata is not listed here.
   */
  readonly sent: OutboundMessage[] = [];
  /** Every `send` call, including one held before the stanza. */
  readonly calls: OutboundMessage[] = [];
  /** Group ids whose send stopped in groupMetadata, before sendNode. */
  readonly groupMetadataQueries: string[] = [];
  /** How many times {@link probe} was called. */
  probeCalls = 0;
  /** Presence updates accepted by {@link setPresence}, in call order. */
  readonly presence: PresenceUpdate[] = [];
  /** Read receipts accepted by {@link markRead}, in call order. */
  readonly reads: MarkReadInput[] = [];
  /** Downloads that returned bytes, in call order. Failed downloads are not listed. */
  readonly downloads: DownloadMediaInput[] = [];

  private state: ConnectionState = "disconnected";
  private chats: { id: string; name: string }[] = [];
  private jids: string[] = [];
  private nextId = 0;
  private heldSends:
    | {
        resolve: (result: SendResult) => void;
        reject: (error: Error) => void;
        id: string;
      }[]
    | undefined;
  private beforeStanza:
    | {
        resolve: (result: SendResult) => void;
        reject: (error: Error) => void;
        id: string;
        message: OutboundMessage;
      }[]
    | undefined;
  private hookEnabled = true;
  /** An installed hook that never emits a trace is not proof of a miss. */
  private traces = true;
  private heldGroupMetadata:
    | {
        finish: (id?: string) => void;
        reject: (error: Error) => void;
      }[]
    | undefined;
  private heldPaused: (() => void)[] | undefined;
  private holdProbe = false;
  private probeFault: Error | undefined;
  private readonly heldProbes: {
    resolve: () => void;
    reject: (error: Error) => void;
  }[] = [];
  private readonly lidByPn = new Map<string, string>();
  private readonly lidReverse = new Map<string, string>();
  private contactSnapshot: SavedContactSnapshot[] | undefined;
  private contactSnapshotHold: Promise<SavedContactSnapshot[]> | undefined;
  private contactSnapshotError: Error | undefined;
  private readonly contactListeners = new Set<(contacts: readonly ContactUpsert[]) => void>();
  private lidMappingError = false;
  private releaseHeldSnapshot: ((contacts: SavedContactSnapshot[]) => void) | undefined;
  private presenceFault: ((update: PresenceUpdate) => unknown) | undefined;
  private sendFault: ((message: OutboundMessage) => unknown) | undefined;
  private readonly media = new Map<string, DownloadedMedia>();
  private readonly mediaMeta = new Map<string, InboundMediaMetadata>();
  private readonly locations = new Map<string, { url?: string; directPath?: string }>();
  readonly inboundMedia: InboundMediaTransport = {
    readMetadata: async (input) => this.readInboundMetadata(input),
    downloadStream: async (input) => this.streamInboundMedia(input),
    reupload: async (input) => this.reuploadInbound(input),
    persistLocation: async (input) => this.persistInboundLocation(input),
    flush: async () => undefined,
    clearMemory: () => {
      this.media.clear();
      this.mediaMeta.clear();
    },
    blockWrites: () => undefined,
    allowWrites: () => undefined,
    listProtos: async () => [],
    deleteProto: async () => undefined,
  };
  reuploadCalls = 0;
  private downloadFault: { status: number; remaining: number } | undefined;
  private refuseReupload = false;
  inboundStreamCalls = 0;
  activeInboundStreams = 0;
  private holdStreams = false;
  private readonly heldStreams: (() => void)[] = [];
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

  getState(): ConnectionState {
    return this.state;
  }

  async connect(): Promise<void> {
    if (this.state === "connected") {
      return;
    }
    this.emitConnection({ state: "connecting" });
    // A listener may have moved the session (for example to needs_relink) during connecting.
    if (this.state !== "connecting") {
      return;
    }
    this.emitConnection({ state: "connected" });
  }

  async disconnect(): Promise<void> {
    if (this.state === "disconnected") {
      return;
    }
    this.emitConnection({ state: "disconnected" });
  }

  async send(message: OutboundMessage): Promise<SendResult> {
    assertOutboundMessage(message);
    this.requireConnected();
    if (message.media && isPathMedia(message.media)) {
      try {
        const info = statSync(message.media.path);
        if (!info.isFile() || info.size <= 0) {
          throw new TransportError("media_unavailable", "Outbound media file is missing");
        }
      } catch (error) {
        if (error instanceof TransportError) throw error;
        throw new TransportError("media_unavailable", "Outbound media file is missing");
      }
    }
    const fault = this.sendFault?.(message);
    if (fault !== undefined) throw thrown(fault);
    this.calls.push(copy(message));
    if (this.beforeStanza) {
      this.noteTrace();
      const held = this.beforeStanza;
      const id = this.resultId(message);
      return new Promise((resolve, reject) => {
        held.push({ resolve, reject, id, message: copy(message) });
      });
    }
    if (this.heldGroupMetadata && message.chatId.endsWith("@g.us")) {
      this.noteTrace();
      this.groupMetadataQueries.push(message.chatId);
      const held = this.heldGroupMetadata;
      return new Promise((resolve, reject) => {
        held.push({
          finish: (explicitId?: string) => {
            const id = this.resultId(message, explicitId);
            this.noteStanza(id);
            this.sent.push(copy(message));
            resolve({ id });
          },
          reject,
        });
      });
    }
    const id = this.resultId(message);
    this.noteStanza(id);
    this.sent.push(copy(message));
    if (this.heldSends) {
      const held = this.heldSends;
      return new Promise((resolve, reject) => {
        held.push({ resolve, reject, id });
      });
    }
    return { id };
  }

  /** The stanza hook is installed unless a test turns it off. */
  stanzaHookActive(): boolean {
    return this.hookEnabled;
  }

  /** Silence from the hook is class (b): the stanza may have been written. */
  disableStanzaHook(): void {
    this.hookEnabled = false;
  }

  /**
   * The hook stays installed but emits no `xml send` trace.
   * That is not class (a): a missing trace is not proof the stanza was skipped.
   */
  silenceHookTrace(): void {
    this.traces = false;
  }

  async setPresence(update: PresenceUpdate): Promise<void> {
    assertPresenceUpdate(update);
    this.requireConnected();
    const fault = this.presenceFault?.(update);
    if (fault !== undefined) throw thrown(fault);
    this.presence.push(copy(update));
    if (this.heldPaused && update.scope === "chat" && update.presence === "paused") {
      const held = this.heldPaused;
      return new Promise((resolve) => {
        held.push(resolve);
      });
    }
  }

  /**
   * The next {@link setPresence} calls throw when `decide` returns a value.
   * `undefined` accepts the update. A thrown update is not recorded.
   * Pass an `Error` to keep its status fields.
   */
  failPresence(decide: (update: PresenceUpdate) => unknown): void {
    this.presenceFault = decide;
  }

  /**
   * The next {@link send} calls throw when `decide` returns a value.
   * `undefined` accepts the message. A thrown message is not recorded.
   */
  failSend(decide: (message: OutboundMessage) => unknown): void {
    this.sendFault = decide;
  }

  /**
   * Later {@link send} calls stay pending after the message is recorded.
   * {@link releaseSend} finishes one of them, in call order.
   */
  holdSends(): void {
    this.heldSends = [];
  }

  /**
   * Later sends hang before a message stanza.
   * The call is on {@link calls} and not on {@link sent} until it is finished.
   */
  holdBeforeStanza(): void {
    this.beforeStanza = [];
  }

  /** The next send is not held before the stanza. A send already waiting stays held. */
  releaseBeforeStanzaHold(): void {
    if (this.beforeStanza && this.beforeStanza.length > 0) {
      throw new Error("pre-stanza sends are still held");
    }
    this.beforeStanza = undefined;
  }

  /** Reject the oldest pre-stanza send. No message stanza was handed over. */
  rejectBeforeStanza(error: Error): void {
    const held = this.beforeStanza?.shift();
    if (!held) throw new Error("no held pre-stanza send");
    held.reject(error);
  }

  /** The oldest pre-stanza send writes the stanza and resolves. */
  finishBeforeStanza(): void {
    const held = this.beforeStanza?.shift();
    if (!held) throw new Error("no held pre-stanza send");
    this.noteStanza(held.id);
    this.sent.push(copy(held.message));
    held.resolve({ id: held.id });
  }

  /** Record a handed message stanza. Used when the test says the hook saw one. */
  markStanza(id: string): void {
    this.noteStanza(id);
  }

  /**
   * Group sends stop in groupMetadata and never reach sendNode.
   * The chat id is recorded on {@link groupMetadataQueries} and omitted from {@link sent}.
   * {@link rejectGroupMetadata} fails the oldest one. A 1:1 send is unchanged.
   */
  holdGroupMetadata(): void {
    this.heldGroupMetadata = [];
  }

  /** Reject the oldest {@link holdGroupMetadata} call. sendNode was not called. */
  rejectGroupMetadata(error: Error): void {
    const held = this.heldGroupMetadata?.shift();
    if (!held) throw new Error("no held group metadata");
    held.reject(error);
  }

  /**
   * The oldest held groupMetadata call may write the stanza.
   * A superseded attempt rejects and is not added to {@link sent}.
   */
  releaseGroupMetadata(id?: string): void {
    const held = this.heldGroupMetadata?.shift();
    if (!held) throw new Error("no held group metadata");
    held.finish(id);
  }

  /** Leave `paused` presence pending after it is recorded. */
  holdPaused(): void {
    this.heldPaused = [];
  }

  /**
   * Cheap liveness IQ. A free probe resolves before the caller continues, so a
   * test clock can jump past it without counting a miss. {@link holdProbes}
   * leaves the call pending, which is an unanswered IQ.
   */
  probe(): Promise<void> {
    this.requireConnected();
    this.probeCalls += 1;
    if (this.probeFault) return rejectedNow(this.probeFault);
    if (!this.holdProbe) return resolvedNow();
    const held = this.heldProbes;
    return new Promise((resolve, reject) => {
      held.push({ resolve, reject });
    });
  }

  /** Later {@link probe} calls reject immediately. That is not a timeout. */
  failProbes(error: Error): void {
    this.holdProbe = false;
    this.probeFault = error;
    const held = this.heldProbes.splice(0);
    for (const waiter of held) waiter.reject(error);
  }

  /** Later {@link probe} calls stay pending. */
  holdProbes(): void {
    this.holdProbe = true;
  }

  /** Answer every held probe and let the next one resolve immediately. */
  releaseProbes(): void {
    this.holdProbe = false;
    const held = this.heldProbes.splice(0);
    for (const waiter of held) waiter.resolve();
  }

  /** Complete the oldest {@link holdSends} call. `id` overrides the generated id. */
  releaseSend(id?: string): void {
    const held = this.heldSends?.shift();
    if (!held) throw new Error("no held send");
    held.resolve({ id: id ?? held.id });
  }

  /** Stop holding later sends. A send already waiting stays held. */
  stopHoldingSends(): void {
    if (this.heldSends && this.heldSends.length > 0) throw new Error("sends are still held");
    this.heldSends = undefined;
  }

  /** Reject the oldest {@link holdSends} call. */
  rejectSend(error: Error): void {
    const held = this.heldSends?.shift();
    if (!held) throw new Error("no held send");
    held.reject(error);
  }

  /** Complete the oldest {@link holdPaused} call. */
  releasePaused(): void {
    const resolve = this.heldPaused?.shift();
    if (!resolve) throw new Error("no held presence");
    resolve();
  }

  /** Remember a PN JID → LID JID mapping. Does not query WhatsApp. */
  setLidMapping(pnJid: string, lidJid: string): void {
    this.lidByPn.set(pnJid, lidJid);
    const pnUser = pnJid.split("@")[0]?.split(":")[0];
    const lidUser = lidJid.split("@")[0]?.split(":")[0];
    if (pnUser && lidUser) this.lidReverse.set(lidUser, pnUser);
  }

  lidForPn(pnJid: string): string | undefined {
    return this.lidByPn.get(pnJid);
  }

  /** Contacts returned by the next {@link readContactSnapshot}. */
  setContactSnapshot(contacts: readonly SavedContactSnapshot[]): void {
    this.contactSnapshot = contacts.map((contact) => ({
      ...contact,
      identifiers: [...contact.identifiers],
    }));
    this.contactSnapshotError = undefined;
  }

  /** Leave {@link readContactSnapshot} pending until {@link releaseContactSnapshot}. */
  holdContactSnapshot(): void {
    this.contactSnapshotHold = new Promise((resolve) => {
      this.releaseHeldSnapshot = resolve;
    });
  }

  releaseContactSnapshot(): void {
    this.releaseHeldSnapshot?.(this.contactSnapshot ?? []);
    this.contactSnapshotHold = undefined;
    this.releaseHeldSnapshot = undefined;
  }

  failContactSnapshot(error = new Error("contact sync failed")): void {
    this.contactSnapshotError = error;
  }

  async readContactSnapshot(): Promise<readonly SavedContactSnapshot[]> {
    if (this.contactSnapshotError) throw this.contactSnapshotError;
    if (this.contactSnapshotHold) return this.contactSnapshotHold;
    return (this.contactSnapshot ?? []).map((contact) => ({
      ...contact,
      identifiers: [...contact.identifiers],
    }));
  }

  readLidMapping(id: string): LidMappingRead {
    if (this.lidMappingError) return { status: "error" };
    if (id.endsWith("_reverse")) {
      const lidUser = id.slice(0, -"_reverse".length);
      const pnUser = this.lidReverse.get(lidUser);
      return pnUser ? { status: "ok", value: pnUser } : { status: "missing" };
    }
    for (const [pnJid, lidJid] of this.lidByPn) {
      const pnUser = pnJid.split("@")[0]?.split(":")[0];
      const lidUser = lidJid.split("@")[0]?.split(":")[0];
      if (pnUser === id && lidUser) return { status: "ok", value: lidUser };
    }
    return { status: "missing" };
  }

  failLidMapping(): void {
    this.lidMappingError = true;
  }

  onContactsUpsert(listener: (contacts: readonly ContactUpsert[]) => void): Unsubscribe {
    this.contactListeners.add(listener);
    return () => {
      this.contactListeners.delete(listener);
    };
  }

  emitContactsUpsert(contacts: readonly ContactUpsert[]): void {
    for (const listener of [...this.contactListeners]) listener(contacts);
  }

  async markRead(input: MarkReadInput): Promise<void> {
    assertMarkRead(input);
    this.requireConnected();
    this.reads.push(copy(input));
  }

  async downloadMedia(input: DownloadMediaInput): Promise<DownloadedMedia> {
    assertDownloadMedia(input);
    this.requireConnected();
    const media = this.media.get(mediaKey(input.chatId, input.messageId));
    if (media === undefined) {
      throw new TransportError("media_unavailable", "Media is not available for that message");
    }
    this.downloads.push(copy(input));
    return copy(media);
  }

  async listChats(): Promise<readonly { id: string; name: string }[]> {
    if (this.state !== "connected") return [];
    return this.chats.map((chat) => ({ ...chat }));
  }

  /** Names the bridge can resolve without a hand-written directory file. */
  setChats(chats: readonly { id: string; name: string }[]): void {
    this.chats = chats.map((chat) => ({ ...chat }));
  }

  accountJids(): readonly string[] {
    return [...this.jids];
  }

  /** JIDs and LIDs that count as this account for mentions and quotes. */
  setAccountJids(jids: readonly string[]): void {
    this.jids = [...jids];
  }

  async requestPairingCode(phone: string): Promise<string> {
    const digits = phone.replace(/\D/g, "");
    if (digits.length < 8) {
      throw new TransportError("invalid_message", "Pairing phone number is invalid");
    }
    if (this.state !== "needs_relink") {
      throw new TransportError("not_connected", `WhatsApp client is ${this.state}`);
    }
    return "ABCD2345";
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

  /** Deliver one inbound item to `message` listeners. */
  injectInbound(message: InboundMessage): void {
    assertInboundMessage(message);
    if (message.media) {
      const key = mediaKey(message.chatId, message.id);
      const current = this.mediaMeta.get(key);
      this.mediaMeta.set(key, {
        kind: message.media.kind,
        mimetype: message.media.mimetype,
        sizeBytes: message.media.sizeBytes,
        filename: message.media.filename,
        voice: message.media.voice === true,
        withheld: message.media.withheld === true,
        uninspectable: message.media.uninspectable === true,
        mediaKeyPresent: current?.mediaKeyPresent ?? this.media.has(key),
        viewOnce: message.media.viewOnce,
      });
    }
    this.emit("message", copy(message));
  }

  /** One inbound frame. Nothing about the body is kept. */
  receiveFrame(): void {
    this.emit("frame", {});
  }

  /** Same as {@link receiveFrame}. */
  emitFrame(): void {
    this.receiveFrame();
  }

  /** Clean server ack. The row is delivered. */
  ack(id: string): void {
    this.emit("ack", { id });
  }

  /** `CB:ack` whose `error` attribute is the server code. */
  ackError(id: string, code: number): void {
    this.emit("ack", { id, error: String(code) });
  }

  /**
   * Baileys `messages.update` status ERROR.
   * The literal string is the status name, not the server code.
   */
  emitStatusError(id: string): void {
    this.emit("ack", { id, error: "ERROR" });
  }

  /** Receipt at SERVER_ACK or above. `kind` defaults to a delivery receipt. */
  emitReceipt(id: string, kind: ReceiptKind = "delivery"): void {
    this.emit("receipt", { id, kind });
  }

  /** fromMe upsert the test marks as the server's, not the local append. */
  emitServerEcho(id: string): void {
    this.emit("serverEcho", { id });
  }

  /**
   * One `messages.upsert`.
   * `notify` and `append` are counted on /health. Other types are not.
   */
  receiveUpsert(type: string): void {
    this.emit("upsert", { type });
  }

  /** Emit one QR payload. The value is the QR string, not a file path. */
  emitQr(qr: string): void {
    if (qr.trim() === "") {
      throw new TransportError("invalid_message", "QR payload is empty");
    }
    this.emit("qr", { qr });
  }

  /** Move to `update.state` and emit `connection`. */
  emitConnection(update: ConnectionUpdate): void {
    this.state = update.state;
    this.emit("connection", copy(update));
  }

  /**
   * Bytes a later {@link downloadMedia} call returns for this chat and message.
   * Staging the same id again replaces the previous bytes.
   */
  stageMedia(input: StagedMedia): void {
    assertDownloadMedia(input);
    assertDownloadedMedia(input.media);
    this.media.set(mediaKey(input.chatId, input.messageId), copy(input.media));
    const previous = this.mediaMeta.get(mediaKey(input.chatId, input.messageId));
    this.mediaMeta.set(mediaKey(input.chatId, input.messageId), {
      kind: input.media.kind,
      mimetype: input.media.mimetype,
      sizeBytes: input.media.data.byteLength,
      filename: input.media.filename,
      voice: previous?.voice ?? false,
      withheld: previous?.withheld ?? false,
      uninspectable: previous?.uninspectable ?? false,
      mediaKeyPresent: true,
      viewOnce: previous?.viewOnce ?? false,
    });
  }

  /** Restrictive flags for a staged inbound file. */
  setInboundMetadata(
    chatId: string,
    messageId: string,
    patch: Partial<InboundMediaMetadata>,
  ): void {
    const key = mediaKey(chatId, messageId);
    const current = this.mediaMeta.get(key) ?? {
      voice: false,
      withheld: false,
      uninspectable: false,
      mediaKeyPresent: this.media.has(key),
    };
    this.mediaMeta.set(key, { ...current, ...patch });
  }

  private async readInboundMetadata(input: {
    chatId: string;
    messageId: string;
  }): Promise<InboundMediaMetadata | undefined> {
    return this.mediaMeta.get(mediaKey(input.chatId, input.messageId));
  }

  private async streamInboundMedia(input: {
    chatId: string;
    messageId: string;
    signal?: AbortSignal;
  }): Promise<Readable> {
    assertDownloadMedia(input);
    this.requireConnected();
    if (this.downloadFault && this.downloadFault.remaining > 0) {
      this.downloadFault.remaining -= 1;
      throw Object.assign(new Error("expired"), {
        output: { statusCode: this.downloadFault.status },
      });
    }
    const media = this.media.get(mediaKey(input.chatId, input.messageId));
    if (media === undefined) {
      throw new TransportError("media_unavailable", "Media is not available for that message");
    }
    this.inboundStreamCalls += 1;
    this.activeInboundStreams += 1;
    if (this.holdStreams) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          const index = this.heldStreams.indexOf(release);
          if (index >= 0) this.heldStreams.splice(index, 1);
          this.activeInboundStreams -= 1;
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        };
        const release = (): void => {
          input.signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        if (input.signal?.aborted) {
          onAbort();
          return;
        }
        input.signal?.addEventListener("abort", onAbort, { once: true });
        this.heldStreams.push(release);
      });
    }
    this.activeInboundStreams -= 1;
    if (input.signal?.aborted) {
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    }
    return Readable.from([Buffer.from(media.data)]);
  }

  failInboundDownload(status: number, times = 1): void {
    this.downloadFault = { status, remaining: times };
  }

  refuseInboundReupload(): void {
    this.refuseReupload = true;
  }

  private async reuploadInbound(input: {
    chatId: string;
    messageId: string;
  }): Promise<InboundMediaMetadata> {
    this.requireConnected();
    this.reuploadCalls += 1;
    if (this.refuseReupload) {
      throw Object.assign(new Error("refused"), { output: { statusCode: 404 } });
    }
    const meta = this.mediaMeta.get(mediaKey(input.chatId, input.messageId));
    if (!meta)
      throw new TransportError("media_unavailable", "Media is not available for that message");
    return meta;
  }

  private async persistInboundLocation(input: {
    chatId: string;
    messageId: string;
    url?: string;
    directPath?: string;
  }): Promise<void> {
    const key = mediaKey(input.chatId, input.messageId);
    const current = this.mediaMeta.get(key);
    if (!current) return;
    this.mediaMeta.set(key, {
      ...current,
      ...(input.url ? { filename: current.filename } : {}),
    });
    this.locations.set(key, { url: input.url, directPath: input.directPath });
  }

  locationOf(chatId: string, messageId: string): { url?: string; directPath?: string } | undefined {
    return this.locations.get(mediaKey(chatId, messageId));
  }

  holdInboundStreams(): void {
    this.holdStreams = true;
  }

  releaseInboundStreams(count?: number): void {
    const limit = count ?? this.heldStreams.length;
    for (let index = 0; index < limit; index += 1) {
      const release = this.heldStreams.shift();
      release?.();
    }
    if (this.heldStreams.length === 0)
      this.holdStreams = count === undefined ? false : this.holdStreams;
    if (count === undefined) this.holdStreams = false;
  }

  private resultId(message: OutboundMessage, explicit?: string): string {
    if (explicit !== undefined && explicit.trim() !== "") return explicit;
    const minted = message.messageId?.trim() ?? "";
    if (minted !== "") return minted;
    this.nextId += 1;
    return `fake-${this.nextId}`;
  }

  private noteTrace(): void {
    if (!this.hookEnabled || !this.traces) return;
    this.emit("hookTrace", {});
  }

  private noteStanza(id: string): void {
    this.noteTrace();
    if (!this.hookEnabled || id.trim() === "") return;
    this.emit("stanza", { id });
  }

  private requireConnected(): void {
    if (this.state !== "connected") {
      throw new TransportError("not_connected", `WhatsApp client is ${this.state}`);
    }
  }

  private emit<K extends keyof WhatsAppClientEvents>(
    event: K,
    payload: WhatsAppClientEvents[K],
  ): void {
    const listeners = this.listeners[event] as Set<(payload: WhatsAppClientEvents[K]) => void>;
    for (const listener of [...listeners]) {
      listener(payload);
    }
  }
}

function mediaKey(chatId: string, messageId: string): string {
  return `${chatId}\0${messageId}`;
}

function thrown(fault: unknown): Error {
  return fault instanceof Error ? fault : new Error("WhatsApp client request failed");
}

/** Runs `then` before returning, unlike a native Promise. */
function resolvedNow(): Promise<void> {
  return {
    then(onFulfilled?: ((value: void) => unknown) | null) {
      onFulfilled?.();
      return resolvedNow();
    },
  } as Promise<void>;
}

function rejectedNow(error: Error): Promise<void> {
  return {
    then(
      _onFulfilled?: ((value: void) => unknown) | null,
      onRejected?: ((reason: unknown) => unknown) | null,
    ) {
      onRejected?.(error);
      return resolvedNow();
    },
  } as Promise<void>;
}
