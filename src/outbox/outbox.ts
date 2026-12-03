import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { Clock } from "../clock.js";
import type { AppConfig } from "../config/load.js";
import { ingestMessage } from "../ingest/ingest.js";
import type {
  InboundMessage,
  MediaKind,
  OutboundMessage,
  OutboundQuote,
  SendProgress,
  WhatsAppClient,
} from "../sessions/client.js";
import {
  BeforeSendNodeError,
  failedBeforeSend,
  failureReason,
  isTransientConnectionFailure,
} from "../sessions/failure-reason.js";
import type { HebcalCalendar } from "../shabbat/hebcal.js";
import { BridgeDb, type OutboxRow, type OutboxStatus, type StoredMessage } from "../storage/db.js";

export type EnqueueResult = { rejected: "shabbat" } | { id: string; status: OutboxStatus };

const MIME: Record<string, { kind: MediaKind; mimetype: string }> = {
  ".jpg": { kind: "image", mimetype: "image/jpeg" },
  ".jpeg": { kind: "image", mimetype: "image/jpeg" },
  ".png": { kind: "image", mimetype: "image/png" },
  ".webp": { kind: "sticker", mimetype: "image/webp" },
  ".ogg": { kind: "audio", mimetype: "audio/ogg" },
  ".mp4": { kind: "video", mimetype: "video/mp4" },
  ".pdf": { kind: "document", mimetype: "application/pdf" },
};

/** Transient failures before sendMessage. The next try waits for reconnect. */
const MAX_TRANSIENT_ATTEMPTS = 2;
/** Short delay after a connected event, so a flap does not send immediately. */
export const RECONNECT_BACKOFF_MS = 1_000;
/**
 * If no connected event arrives, spend the next attempt.
 * Long enough for the socket's own reconnect, short enough that the queue cannot sit forever.
 */
export const RECONNECT_DEADLINE_MS = 60_000;
/** Used when config omits `outbox.send_timeout_ms`. Shorter than Baileys' 60s query timeout. */
export const DEFAULT_SEND_TIMEOUT_MS = 30_000;

class SendDeferred extends Error {
  constructor(readonly cause: unknown) {
    super("send deferred");
    this.name = "SendDeferred";
  }
}

/** The timeout already failed this row. The in-flight send must stop. */
class SendAbandoned extends Error {
  constructor() {
    super("send abandoned");
    this.name = "SendAbandoned";
  }
}

/**
 * Outbound queue. Shabbat holds sends. `--no-hold` refuses instead of queueing.
 * The rate limit spaces sends and does not drop them. Typing is skipped inside the quiet window.
 * Typing presence is best-effort. A transient disconnect before the send waits for reconnect,
 * at most twice per row. The count is stored on the row. A failure from the send itself stays failed.
 * A send that outlives `outbox.send_timeout_ms` before the message stanza is written stays
 * owned by that call. A later stanza is the only send and the row is `sent`. A later
 * rejection with no stanza is retried once after reconnect. A timeout after the stanza
 * fails and is not retried. A row left `sending`
 * across a restart fails the same way. Within one chat, an older queued row blocks newer ones.
 * Other chats are not blocked.
 */
export class Outbox {
  private cancelTimer: (() => void) | undefined;
  private sentAt: number[] = [];
  /** Rows that must see a connected event, or the fallback deadline, before another attempt. */
  private readonly awaitingReconnect = new Set<string>();
  private readonly deadlines = new Map<string, number>();
  /** Sends whose timeout already won. A later result must not change the row. */
  private readonly sendAbandoned = new Set<string>();
  /** Pre-sendNode timeouts still waiting for the original call to settle. */
  private readonly timedOutBeforeNode = new Set<string>();
  /** In-flight attempts. Exit requeues the ones that have not claimed a stanza. */
  private readonly inflight = new Map<string, SendNodeTracker>();
  /** Server of the JID handed to the socket, keyed by outbox id. */
  private readonly sendServer = new Map<string, string>();

  constructor(
    private readonly options: {
      db: BridgeDb;
      clock: Clock;
      config: AppConfig;
      calendar: HebcalCalendar;
      client: WhatsAppClient;
      jitterMs?: number;
      account?: string;
      onFailed?: (row: { id: string; chatId: string }) => void;
      /** A pre-sendNode timeout. The bridge records it on /health. */
      onIqTimeout?: () => void;
      logger?: {
        info?: (obj: Record<string, unknown>) => void;
        warn?: (obj: Record<string, unknown>) => void;
      };
    },
  ) {
    this.options.client.on("connection", (update) => {
      if (update.state === "connected") this.releaseReconnectWait();
    });
  }

  /**
   * The process is exiting. A call that has not claimed the stanza is barred from
   * writing it and put back to `queued`, so the next process can send it once.
   * A call that already claimed the stanza stays `sending`; resume will not send it again.
   */
  prepareForExit(): void {
    for (const [id, progress] of this.inflight) {
      if (progress.reachedSendNode()) continue;
      progress.supersede();
      this.sendAbandoned.add(id);
      this.timedOutBeforeNode.delete(id);
      const row = this.options.db.getOutbox(id);
      if (!row || row.status !== "sending") continue;
      this.options.db.updateOutbox(id, {
        status: "queued",
        sentAt: undefined,
        error: undefined,
      });
    }
  }

  /**
   * After a restart, fail sends this process did not finish.
   * `sending` means `send` may already have been entered, so the row is not sent again.
   */
  resume(): void {
    for (const row of this.options.db.listOutbox("sending")) {
      this.fail(row, new Error("interrupted by restart"));
    }
    const quiet = this.options.calendar.stateAt(this.options.clock.now());
    if (quiet.active) {
      if (quiet.endsAt) this.arm(Math.max(0, Date.parse(quiet.endsAt) - this.options.clock.now()));
      return;
    }
    this.promoteHeld();
    if (this.options.db.listOutbox("queued").length > 0) this.arm(0);
  }

  enqueue(input: {
    chatId: string;
    text?: string;
    replyTo?: string;
    mentions?: readonly string[];
    mediaPath?: string;
    noHold?: boolean;
  }): EnqueueResult {
    const quiet = this.options.calendar.stateAt(this.options.clock.now());
    if (quiet.active && input.noHold) return { rejected: "shabbat" };
    const account = this.options.account ?? this.options.config.account.name;
    const id = this.nextId();
    const status: OutboxStatus = quiet.active ? "held_shabbat" : "queued";
    const row: OutboxRow = {
      id,
      account,
      chatId: input.chatId,
      status,
      createdAt: new Date(this.options.clock.now()).toISOString(),
    };
    if (input.text !== undefined) row.text = input.text;
    if (input.replyTo !== undefined) row.replyTo = input.replyTo;
    if (input.mentions !== undefined) row.mentions = input.mentions;
    if (input.mediaPath !== undefined) row.mediaPath = input.mediaPath;
    this.options.db.insertOutbox(row);
    this.arm(
      quiet.active && quiet.endsAt
        ? Math.max(0, Date.parse(quiet.endsAt) - this.options.clock.now())
        : 0,
    );
    return { id, status };
  }

  cancel(id: string): boolean {
    const row = this.options.db.getOutbox(id);
    if (!row) return false;
    if (row.status === "sent" || row.status === "sending" || row.status === "cancelled")
      return false;
    this.options.db.updateOutbox(id, { status: "cancelled" });
    return true;
  }

  list(status?: string): OutboxRow[] {
    return this.options.db.listOutbox(status);
  }

  private arm(delayMs: number): void {
    this.cancelTimer?.();
    this.cancelTimer = this.options.clock.setTimer(() => {
      void this.tick();
    }, delayMs);
  }

  private async tick(): Promise<void> {
    const now = this.options.clock.now();
    const quiet = this.options.calendar.stateAt(now);
    if (quiet.active) {
      if (quiet.endsAt) this.arm(Math.max(0, Date.parse(quiet.endsAt) - now));
      return;
    }
    this.promoteHeld();
    this.releaseExpiredWaits(now);
    const queued = this.options.db.listOutbox("queued");
    const next = this.chooseRow(queued, now);
    if (!next) {
      this.armWake(now);
      return;
    }
    const wait = this.delayUntilAllowed();
    if (wait > 0) {
      this.arm(Math.min(wait, this.soonestDeadline(now)));
      return;
    }
    const sentAt = new Date(now).toISOString();
    this.sentAt.push(now);
    this.sentAt = this.sentAt.filter((at) => now - at < 60_000);
    this.options.db.updateOutbox(next.id, { status: "sending", sentAt });
    if (this.options.db.listOutbox("queued").length > 0) {
      this.arm(Math.min(this.delayUntilAllowed(), this.soonestDeadline(now)));
    }
    const progress = trackSendNode();
    this.inflight.set(next.id, progress);
    const cancelTimeout = this.armSendTimeout(next, progress);
    try {
      const destination = await this.destinationFor(next.chatId);
      this.noteServer(next, destination);
      this.logSend("outbox_send_start", next);
      const sent = await this.sendRow(next, destination, progress);
      cancelTimeout();
      if (this.sendAbandoned.has(next.id)) {
        this.forgetSend(next.id);
        return;
      }
      const current = this.options.db.getOutbox(next.id);
      if (!current || current.status !== "sending") {
        this.forgetSend(next.id);
        return;
      }
      this.timedOutBeforeNode.delete(next.id);
      this.storeOutbound(next, sent);
      this.options.db.updateOutbox(next.id, { status: "sent", attempts: 0 });
      this.logSend("outbox_sent", next);
      this.forgetSend(next.id);
      await this.pauseAfter(next, sent.chatId);
    } catch (error) {
      cancelTimeout();
      if (this.sendAbandoned.has(next.id) || error instanceof SendAbandoned) {
        this.forgetSend(next.id);
        return;
      }
      const current = this.options.db.getOutbox(next.id);
      if (!current || current.status !== "sending") {
        this.forgetSend(next.id);
        return;
      }
      if (error instanceof SendDeferred) {
        this.forgetSend(next.id);
        this.deferUntilReconnect(current, error.cause);
        return;
      }
      if (!progress.reachedSendNode() && this.timedOutBeforeNode.has(next.id)) {
        this.timedOutBeforeNode.delete(next.id);
        this.forgetSend(next.id);
        this.deferUntilReconnect(current, new BeforeSendNodeError("send timed out"));
        return;
      }
      this.fail(current, error);
      this.forgetSend(next.id);
    } finally {
      this.inflight.delete(next.id);
      this.poke();
    }
  }

  /**
   * Start the next due row as soon as the one in flight settles.
   * A clock timer alone would miss it when the test clock has already moved on.
   */
  private poke(): void {
    const now = this.options.clock.now();
    const next = this.chooseRow(this.options.db.listOutbox("queued"), now);
    if (!next) {
      this.armWake(now);
      return;
    }
    const wait = Math.min(this.delayUntilAllowed(), this.soonestDeadline(now));
    if (wait > 0) {
      this.arm(wait);
      return;
    }
    queueMicrotask(() => {
      void this.tick();
    });
  }

  /**
   * Oldest queued row in each chat, by creation time.
   * A chat whose oldest row is waiting or not yet due contributes nothing.
   * Among the chats that are ready, the earliest notBefore (or creation time) goes first.
   */
  private chooseRow(queued: OutboxRow[], now: number): OutboxRow | undefined {
    const busy = new Set(this.options.db.listOutbox("sending").map((row) => row.chatId));
    const ready: OutboxRow[] = [];
    for (const head of this.heads(queued)) {
      if (busy.has(head.chatId)) continue;
      if (this.awaitingReconnect.has(head.id)) continue;
      const due = head.notBefore ? Date.parse(head.notBefore) : now;
      if (due > now) continue;
      ready.push(head);
    }
    ready.sort((a, b) => (a.notBefore ?? a.createdAt).localeCompare(b.notBefore ?? b.createdAt));
    return ready[0];
  }

  private heads(queued: OutboxRow[]): OutboxRow[] {
    const byChat = new Map<string, OutboxRow>();
    for (const row of queued) {
      const current = byChat.get(row.chatId);
      // Equal timestamps keep the first row in queue order, which is insertion order.
      if (!current || row.createdAt < current.createdAt) byChat.set(row.chatId, row);
    }
    return [...byChat.values()];
  }

  private releaseExpiredWaits(now: number): void {
    for (const id of [...this.awaitingReconnect]) {
      const deadline = this.deadlines.get(id);
      if (deadline !== undefined && deadline <= now) {
        this.awaitingReconnect.delete(id);
        this.deadlines.delete(id);
      }
    }
  }

  private soonestDeadline(now: number): number {
    let wait = Number.POSITIVE_INFINITY;
    for (const [id, deadline] of this.deadlines) {
      if (!this.awaitingReconnect.has(id)) continue;
      wait = Math.min(wait, Math.max(0, deadline - now));
    }
    return wait;
  }

  /** Arm the soonest future notBefore or reconnect deadline. A due row is left for tick. */
  private armWake(now: number): void {
    const queued = this.options.db.listOutbox("queued");
    let delay: number | undefined;
    const consider = (at: number): void => {
      const wait = Math.max(0, at - now);
      if (delay === undefined || wait < delay) delay = wait;
    };
    for (const head of this.heads(queued)) {
      if (this.awaitingReconnect.has(head.id)) {
        const deadline = this.deadlines.get(head.id);
        if (deadline !== undefined) consider(deadline);
        continue;
      }
      const due = head.notBefore ? Date.parse(head.notBefore) : now;
      if (due > now) consider(due);
    }
    if (delay !== undefined) this.arm(delay);
  }

  private releaseReconnectWait(): void {
    if (this.awaitingReconnect.size === 0) return;
    this.awaitingReconnect.clear();
    this.deadlines.clear();
    const queued = this.options.db.listOutbox("queued");
    if (queued.length === 0) return;
    const now = this.options.clock.now();
    const soonest = Math.min(...queued.map((row) => Date.parse(row.notBefore ?? row.createdAt)));
    this.arm(Math.max(0, soonest - now));
  }

  private deferUntilReconnect(row: OutboxRow, cause: unknown): void {
    const now = this.options.clock.now();
    const attempt = (row.attempts ?? 0) + 1;
    if (attempt >= MAX_TRANSIENT_ATTEMPTS) {
      this.awaitingReconnect.delete(row.id);
      this.deadlines.delete(row.id);
      this.fail(row, cause);
      this.wake(now);
      return;
    }
    this.warn("outbox_requeued", row, cause);
    this.awaitingReconnect.add(row.id);
    this.deadlines.set(row.id, now + RECONNECT_DEADLINE_MS);
    this.options.db.updateOutbox(row.id, {
      status: "queued",
      notBefore: new Date(now + RECONNECT_BACKOFF_MS * attempt).toISOString(),
      sentAt: undefined,
      error: undefined,
      attempts: attempt,
    });
    this.wake(now);
  }

  /** Send again if a chat is ready, otherwise wait for the next notBefore or deadline. */
  private wake(now: number): void {
    const queued = this.options.db.listOutbox("queued");
    if (this.chooseRow(queued, now)) {
      this.arm(Math.min(this.delayUntilAllowed(), this.soonestDeadline(now)));
      return;
    }
    this.armWake(now);
  }

  private fail(row: OutboxRow, error: unknown): void {
    const reason = failureReason(error, "send failed", [row.text]);
    this.options.db.updateOutbox(row.id, {
      status: "failed",
      error: reason,
    });
    this.logSend("outbox_failed", row, reason);
    this.options.onFailed?.({ id: row.id, chatId: row.chatId });
  }

  private sendTimeoutMs(): number {
    return this.options.config.outbox?.send_timeout_ms ?? DEFAULT_SEND_TIMEOUT_MS;
  }

  /**
   * Fail the row if `send` is still in flight when the clock passes the deadline.
   * The timer is armed on a microtask so a clock jump that starts the send does not
   * expire it before the send promise can settle. A later `advance` still fires it.
   */
  private armSendTimeout(row: OutboxRow, progress: SendNodeTracker): () => void {
    let fired = false;
    let finished = false;
    let cancelTimer: (() => void) | undefined;
    queueMicrotask(() => {
      if (finished || fired) return;
      cancelTimer = this.options.clock.setTimer(() => {
        fired = true;
        const current = this.options.db.getOutbox(row.id);
        if (!current || current.status !== "sending") return;
        if (!progress.reachedSendNode()) {
          this.timedOutBeforeNode.add(row.id);
          this.options.onIqTimeout?.();
          return;
        }
        this.sendAbandoned.add(row.id);
        this.fail(current, new Error("send timed out"));
      }, this.sendTimeoutMs());
    });
    return () => {
      finished = true;
      if (fired) return;
      cancelTimer?.();
    };
  }

  /**
   * Phone-number JIDs with a stored LID mapping are sent as that LID.
   * Anything else, including a missing mapping, keeps the requested id.
   */
  private async destinationFor(chatId: string): Promise<string> {
    if (!chatId.endsWith("@s.whatsapp.net")) return chatId;
    const lookup = this.options.client.lidForPn;
    if (!lookup) return chatId;
    const lid = await lookup.call(this.options.client, chatId);
    if (typeof lid !== "string") return chatId;
    const trimmed = lid.trim();
    if (!trimmed.endsWith("@lid")) return chatId;
    return trimmed;
  }

  private noteServer(row: OutboxRow, chatId: string): void {
    this.sendServer.set(row.id, jidServer(chatId));
  }

  /** Drop per-send bookkeeping once the send has settled. */
  private forgetSend(id: string): void {
    this.sendAbandoned.delete(id);
    this.timedOutBeforeNode.delete(id);
    this.sendServer.delete(id);
  }

  private logSend(event: string, row: OutboxRow, reason?: string): void {
    const payload: Record<string, unknown> = {
      event,
      id: row.id,
      server: this.sendServer.get(row.id) ?? jidServer(row.chatId),
    };
    if (reason !== undefined) payload.reason = reason;
    this.options.logger?.info?.(payload);
  }

  /** Store the live echo. `fromMe` does not wake, and a duplicate id is ignored. */
  private storeOutbound(row: OutboxRow, sent: { id: string; chatId: string }): void {
    if (sent.id.trim() === "") return;
    const account = this.options.account ?? this.options.config.account.name;
    const seenAt = new Date(this.options.clock.now()).toISOString();
    const inbound: InboundMessage = {
      id: sent.id,
      chatId: sent.chatId,
      timestamp: seenAt,
      fromMe: true,
      kind: "message",
    };
    if (row.text !== undefined) inbound.text = row.text;
    ingestMessage(this.options.db, inbound, seenAt, account);
  }

  private warn(event: string, row: OutboxRow, error: unknown): void {
    this.options.logger?.warn?.({
      event,
      id: row.id,
      chatId: row.chatId,
      reason: failureReason(error, "WhatsApp did not accept the presence update", [row.text]),
    });
  }

  private nextId(): string {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const id = `ob-${this.options.clock.now().toString(36)}-${randomBytes(3).toString("hex")}`;
      if (!this.options.db.getOutbox(id)) return id;
    }
    return `ob-${randomBytes(8).toString("hex")}`;
  }

  private promoteHeld(): void {
    const jitter = this.options.jitterMs ?? 1_000;
    const now = this.options.clock.now();
    const held = this.options.db.listOutbox("held_shabbat");
    held.forEach((row, index) => {
      this.options.db.updateOutbox(row.id, {
        status: "queued",
        notBefore: new Date(now + index * jitter).toISOString(),
      });
    });
  }

  private delayUntilAllowed(): number {
    const now = this.options.clock.now();
    const minGap = this.options.config.rate_limit.min_gap_sec * 1000;
    const perMinute = this.options.config.rate_limit.per_minute;
    const recent = this.sentAt.filter((at) => now - at < 60_000);
    let wait = 0;
    const last = this.sentAt.at(-1);
    if (last !== undefined) wait = Math.max(wait, last + minGap - now);
    if (recent.length >= perMinute) {
      const oldest = recent[0];
      if (oldest !== undefined) wait = Math.max(wait, oldest + 60_000 - now);
    }
    return Math.max(0, wait);
  }

  private async sendRow(
    row: OutboxRow,
    destination: string,
    progress: SendProgress,
  ): Promise<{ id: string; chatId: string }> {
    this.assertActive(row.id);
    const typing = this.options.config.rate_limit.typing;
    if (typing) {
      try {
        await this.options.client.setPresence({
          scope: "chat",
          chatId: destination,
          presence: "composing",
        });
      } catch (error) {
        if (isTransientConnectionFailure(error)) throw new SendDeferred(error);
        this.warn("presence_failed", row, error);
      }
    }
    this.assertActive(row.id);
    const file = row.mediaPath ? await readOutboundMedia(row.mediaPath) : undefined;
    this.assertActive(row.id);
    const media = file ? { ...file, caption: row.text } : undefined;
    const account = this.options.account ?? this.options.config.account.name;
    const stored = row.replyTo
      ? this.lookupReply(account, destination, row.chatId, row.replyTo)
      : undefined;
    if (row.replyTo && !stored) this.logQuoteMissing(row, destination);
    let id: string;
    try {
      const sent = await this.options.client.send(
        outboundPayload(row, destination, media, stored),
        progress,
      );
      id = sent.id;
    } catch (error) {
      if (failedBeforeSend(error)) throw new SendDeferred(error);
      throw error;
    }
    this.assertActive(row.id);
    return { id, chatId: destination };
  }

  /** `paused` is outside the send deadline. A failure here does not change `sent`. */
  private async pauseAfter(row: OutboxRow, destination: string): Promise<void> {
    if (!this.options.config.rate_limit.typing) return;
    try {
      await this.options.client.setPresence({
        scope: "chat",
        chatId: destination,
        presence: "paused",
      });
    } catch (error) {
      this.warn("presence_failed", row, error);
      if (isTransientConnectionFailure(error)) throw new SendDeferred(error);
    }
  }

  private assertActive(id: string): void {
    if (this.sendAbandoned.has(id)) throw new SendAbandoned();
  }

  /**
   * The quoted row may be stored under the LID we send to, or under the phone
   * JID the outbox kept. A copy in any other chat is a miss: quoting it with
   * this destination would look like a same-chat reply.
   */
  private lookupReply(
    account: string,
    destination: string,
    chatId: string,
    replyTo: string,
  ): StoredMessage | undefined {
    const onDestination = this.options.db.getMessage(account, destination, replyTo);
    if (onDestination) return onDestination;
    if (chatId === destination) return undefined;
    return this.options.db.getMessage(account, chatId, replyTo);
  }

  /** A missing quote is sent without one. The log has no JID and no body. */
  private logQuoteMissing(row: OutboxRow, destination: string): void {
    this.options.logger?.warn?.({
      event: "outbox_quote_missing",
      id: row.id,
      server: jidServer(destination),
    });
  }
}

const QUOTE_PLACEHOLDER: Record<MediaKind, string> = {
  image: "[image]",
  audio: "[audio]",
  video: "[video]",
  document: "[document]",
  sticker: "[sticker]",
};

/**
 * A found row attaches a real quote. A miss leaves `replyToId` unset so the
 * transport does not build an empty stub. A send with no reply keeps
 * `replyFromMe` false, which is what the queue already passed.
 */
function outboundPayload(
  row: OutboxRow,
  destination: string,
  media: OutboundMessage["media"],
  stored: StoredMessage | undefined,
): OutboundMessage {
  const message: OutboundMessage = {
    chatId: destination,
    text: row.text,
    replyToId: stored ? row.replyTo : undefined,
    replyFromMe: stored?.fromMe === true,
    mentions: row.mentions,
    media,
  };
  if (stored) message.quote = outboundQuote(stored);
  return message;
}

function outboundQuote(message: StoredMessage): OutboundQuote {
  const quote: OutboundQuote = { text: quoteBody(message) };
  const participant = message.sender?.id.trim();
  if (participant) quote.participant = participant;
  return quote;
}

/** Stored text, a caption, or a short placeholder. Never an empty string. */
function quoteBody(message: StoredMessage): string {
  if (message.text !== undefined && message.text.trim() !== "") return message.text;
  const caption = message.media?.caption;
  if (caption !== undefined && caption.trim() !== "") return caption;
  if (message.media) return QUOTE_PLACEHOLDER[message.media.kind];
  return "[message]";
}

interface SendNodeTracker extends SendProgress {
  reachedSendNode(): boolean;
  /** The in-flight call must not write a stanza after this. */
  supersede(): void;
}

function trackSendNode(): SendNodeTracker {
  let reached = false;
  let closed = false;
  return {
    claimSendNode() {
      if (closed) return false;
      reached = true;
      return true;
    },
    reachedSendNode() {
      return reached;
    },
    supersede() {
      closed = true;
    },
  };
}

function jidServer(jid: string): string {
  const at = jid.lastIndexOf("@");
  if (at < 0 || at === jid.length - 1) return "unknown";
  return jid.slice(at + 1);
}

async function readOutboundMedia(file: string): Promise<{
  kind: MediaKind;
  mimetype: string;
  data: Uint8Array;
  filename: string;
}> {
  const mapped = MIME[extname(file).toLowerCase()] ?? {
    kind: "document" as const,
    mimetype: "application/octet-stream",
  };
  const data = new Uint8Array(await readFile(file));
  return { ...mapped, data, filename: file.split("/").at(-1) ?? "file" };
}
