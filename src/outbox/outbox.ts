import { randomBytes } from "node:crypto";
import type { Clock } from "../clock.js";
import type { AppConfig } from "../config/load.js";
import { ingestMessage } from "../ingest/ingest.js";
import { inspectOutboundMedia, removeStagedFileSync } from "../media/outbound.js";
import type {
  InboundMessage,
  MediaKind,
  OutboundMessage,
  OutboundQuote,
  ReceiptKind,
  WhatsAppClient,
} from "../sessions/client.js";
import {
  failedBeforeSend,
  failureReason,
  isTransientConnectionFailure,
} from "../sessions/failure-reason.js";
import { mintWaMessageId } from "../sessions/baileys.js";
import type { HebcalCalendar } from "../shabbat/hebcal.js";
import {
  BridgeDb,
  type OutboxMediaMeta,
  type OutboxRow,
  type OutboxStatus,
  type StoredMessage,
} from "../storage/db.js";

export type EnqueueResult = { rejected: "shabbat" } | { id: string; status: OutboxStatus };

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
/** Used when config omits `outbox.media_send_timeout_ms`. */
export const DEFAULT_MEDIA_SEND_TIMEOUT_MS = 120_000;
/**
 * A `retrying` row has this long, outside the quiet window, to finish one retry.
 * A send that is still in flight this long after the send timer is `retry wait expired`.
 */
export const RETRY_WAIT_MS = 3 * 60 * 1000;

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

/** A staged file failed validation. The row fails immediately and is not retried. */
class TerminalMediaError extends Error {
  constructor(message: "media path not allowed" | "media file missing") {
    super(message);
    this.name = "TerminalMediaError";
  }
}

/**
 * Outbound queue. Shabbat holds sends. `--no-hold` refuses instead of queueing.
 * The rate limit spaces sends and does not drop them. Typing is skipped inside the quiet window.
 * Typing presence is best-effort. A transient disconnect before the send waits for reconnect,
 * at most twice per row. The count is stored on the row.
 * One automatic retry uses the same WhatsApp id when the hook saw a trace but no message
 * stanza, or when delivery is still unproven. A hook that emits no trace is unproven.
 * The 30s timer does not fail the row while the first send is still in flight.
 * A success of that send marks the row `sent` from `sending`, `retrying`, or `failed`,
 * and does not start another send. A 479 ack after that resolve, when the stanza was
 * handed, is `unconfirmed` until a receipt or echo. Any other error ack fails the row,
 * including one that arrives after `sent`. `ERROR` is not a server code. A late
 * rejection leaves a failed row failed.
 * Exit fails `sending` and leaves `retrying`. A restart retries a stored clear row
 * and fails an unclassified `sending` row.
 * Within one chat, only one send is in flight. A `retrying` row stays the head.
 * Other chats are not blocked.
 */
export class Outbox {
  private cancelTimer: (() => void) | undefined;
  private sentAt: number[] = [];
  /** Rows that must see a connected event, or the fallback deadline, before another attempt. */
  private readonly awaitingReconnect = new Set<string>();
  private readonly deadlines = new Map<string, number>();
  /** Exit won. A later result must not change the row. */
  private readonly sendAbandoned = new Set<string>();
  /** Error ack, exit, or restart. A later resolve stays failed. */
  private readonly sealed = new Set<string>();
  /** The 30s timer fired and the first promise is still the in-flight attempt. */
  private readonly timedOut = new Set<string>();
  /** WhatsApp ids whose message stanza the hook has seen. */
  private readonly seenStanza = new Set<string>();
  /** Outbox ids whose in-flight attempt saw an `xml send` trace. */
  private readonly tracedSends = new Set<string>();
  /** WhatsApp ids with a clean ack, a receipt, or a server echo. */
  private readonly delivered = new Set<string>();
  /** WhatsApp ids whose ack carried `error`. */
  private readonly errorAck = new Set<string>();
  /**
   * Server ack code for a WhatsApp id.
   * `ERROR` is Baileys' status name and loses to a numeric code.
   */
  private readonly serverCodes = new Map<string, string>();
  /** Outbox id and receipt kind already written as `outbox_receipt`. */
  private readonly loggedReceipts = new Set<string>();
  /** Rows whose send() already resolved to sent. A later 479 can still be unconfirmed. */
  private readonly sendResolved = new Set<string>();
  /** Frame must be strictly newer than this instant before a retry send. */
  private readonly retryFrameAfter = new Map<string, number>();
  /** When a still-pending `sending` row becomes `retry wait expired`. */
  private readonly capAt = new Map<string, number>();
  private readonly capTimer = new Map<string, () => void>();
  /** Chats with a send call that has not settled, including one already marked failed. */
  private readonly inflightChats = new Set<string>();
  /** Server of the JID handed to the socket, keyed by outbox id. */
  private readonly sendServer = new Map<string, string>();
  /** Clock time of `outbox_send_start`, keyed by outbox id. */
  private readonly sendStartedAt = new Map<string, number>();
  /** Ids minted for in-flight uploads, before the outbox row exists. */
  private readonly reservedIds = new Set<string>();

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
      /** A 479 after a resolved send. The bridge posts `outbox.unconfirmed`. */
      onUnconfirmed?: (row: { id: string; chatId: string }) => void;
      /** A pre-sendNode timeout. The bridge records it on /health. */
      onIqTimeout?: () => void;
      /** Epoch ms of the newest decoded frame, if this socket has one. */
      lastFrameAt?: () => number | undefined;
      /** Ask the bridge to probe when the newest frame is older than the window. */
      ensureFresh?: () => void;
      /** How long a decoded frame keeps the socket fresh. */
      freshMs?: number;
      logger?: {
        info?: (obj: Record<string, unknown>) => void;
        warn?: (obj: Record<string, unknown>) => void;
      };
      dataDir?: string;
    },
  ) {
    this.options.client.on("connection", (update) => {
      if (update.state === "connected") this.releaseReconnectWait();
    });
    this.options.client.on("stanza", (event) => {
      this.observeStanza(event.id);
    });
    this.options.client.on("hookTrace", () => {
      this.observeTrace();
    });
    this.options.client.on("ack", (event) => {
      if (event.error) this.onErrorAck(event.id, event.error);
      else this.onDelivered(event.id, "server_ack");
    });
    this.options.client.on("receipt", (event) => {
      this.onDelivered(event.id, event.kind ?? "delivery");
    });
    this.options.client.on("serverEcho", (event) => {
      this.onDelivered(event.id, "echo");
    });
  }

  /** A decoded frame arrived. A row waiting on a fresh socket may send. */
  noteFrame(): void {
    this.poke();
  }

  /**
   * The process is exiting. A row still in `sending` is marked failed so the
   * next process does not send it. A human decides whether to send again.
   */
  prepareForExit(): void {
    for (const row of this.options.db.listOutbox("sending")) {
      this.sealed.add(row.id);
      this.sendAbandoned.add(row.id);
      this.fail(row, new Error("interrupted by exit"));
    }
  }

  /**
   * After a restart, fail sends this process did not finish.
   * `sending` means `send` may already have been entered, so the row is not sent again.
   */
  resume(): void {
    for (const row of this.options.db.listOutbox("sending")) {
      if (row.stanzaState === "clear" && row.waMessageId && (row.retryCount ?? 0) < 1) {
        this.enterRetrying(row, "pre_stanza");
        continue;
      }
      this.fail(row, new Error("interrupted by restart"));
    }
    const quiet = this.options.calendar.stateAt(this.options.clock.now());
    if (quiet.active) {
      if (quiet.endsAt) this.arm(Math.max(0, Date.parse(quiet.endsAt) - this.options.clock.now()));
      return;
    }
    this.promoteHeld();
    if (
      this.options.db.listOutbox("queued").length > 0 ||
      this.options.db.listOutbox("retrying").length > 0
    ) {
      this.arm(0);
    }
  }

  reserveId(): string {
    const id = this.nextId();
    this.reservedIds.add(id);
    return id;
  }

  releaseId(id: string): void {
    this.reservedIds.delete(id);
  }

  reserved(): ReadonlySet<string> {
    return this.reservedIds;
  }

  enqueue(input: {
    chatId: string;
    text?: string;
    replyTo?: string;
    mentions?: readonly string[];
    mediaPath?: string;
    mediaJson?: OutboxMediaMeta;
    noHold?: boolean;
    id?: string;
  }): EnqueueResult {
    const quiet = this.options.calendar.stateAt(this.options.clock.now());
    if (quiet.active && input.noHold) {
      if (input.id) this.reservedIds.delete(input.id);
      return { rejected: "shabbat" };
    }
    const account = this.options.account ?? this.options.config.account.name;
    const id = input.id ?? this.nextId();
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
    if (input.mediaJson !== undefined) row.mediaJson = input.mediaJson;
    try {
      this.options.db.insertOutbox(row);
    } finally {
      this.reservedIds.delete(id);
    }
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
    this.cleanupStaged(id);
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
    this.expireRetries(now);
    this.expireCaps(now);
    if (this.wantsFresh(now)) this.options.ensureFresh?.();
    const next = this.chooseRow(now);
    if (!next) {
      this.armWake(now);
      return;
    }
    const wait = this.delayUntilAllowed();
    if (wait > 0) {
      this.arm(Math.min(wait, this.soonestDeadline(now), this.soonestRetry(now)));
      return;
    }
    const retrying = next.status === "retrying";
    const sentAt = new Date(now).toISOString();
    this.sentAt.push(now);
    this.sentAt = this.sentAt.filter((at) => now - at < 60_000);
    this.options.db.updateOutbox(next.id, {
      status: "sending",
      sentAt,
      ...(retrying ? { retryCount: (next.retryCount ?? 0) + 1 } : {}),
    });
    const started = this.rememberId({ ...next, status: "sending", sentAt });
    this.inflightChats.add(started.chatId);
    if (this.options.db.listOutbox("queued").length > 0 || this.wantsFresh(now)) {
      this.arm(
        Math.min(this.delayUntilAllowed(), this.soonestDeadline(now), this.soonestRetry(now)),
      );
    }
    const cancelTimeout = this.armSendTimeout(started);
    try {
      const destination = await this.destinationFor(started.chatId);
      this.noteServer(started, destination);
      this.sendStartedAt.set(started.id, now);
      this.logSend("outbox_send_start", started);
      const sent = await this.sendRow(started, destination);
      cancelTimeout();
      this.clearCap(started.id);
      if (this.sendAbandoned.has(started.id) || this.sealed.has(started.id)) {
        this.forgetSend(started.id);
        return;
      }
      const current = this.options.db.getOutbox(started.id);
      if (!current || current.status === "cancelled") {
        this.forgetSend(started.id);
        return;
      }
      if (current.status === "failed" && this.terminalError(current.error)) {
        this.forgetSend(started.id);
        return;
      }
      this.markSent(current, sent);
      this.forgetSend(started.id);
      await this.pauseAfter(started, sent.chatId);
    } catch (error) {
      cancelTimeout();
      this.clearCap(started.id);
      if (
        this.sendAbandoned.has(started.id) ||
        this.sealed.has(started.id) ||
        error instanceof SendAbandoned
      ) {
        this.forgetSend(started.id);
        return;
      }
      const current = this.options.db.getOutbox(started.id);
      if (
        !current ||
        current.status === "cancelled" ||
        current.status === "sent" ||
        current.status === "failed" ||
        current.status === "unconfirmed"
      ) {
        this.forgetSend(started.id);
        return;
      }
      if (error instanceof SendDeferred) {
        this.forgetSend(started.id);
        this.deferUntilReconnect(current, error.cause);
        return;
      }
      if (error instanceof TerminalMediaError) {
        this.fail(current, error);
        this.forgetSend(started.id);
        return;
      }
      this.classifyFailure(current);
      this.forgetSend(started.id);
    } finally {
      this.inflightChats.delete(started.chatId);
      this.poke();
    }
  }

  /**
   * Start the next due row as soon as the one in flight settles.
   * A clock timer alone would miss it when the test clock has already moved on.
   */
  private poke(): void {
    const now = this.options.clock.now();
    this.expireRetries(now);
    this.expireCaps(now);
    if (this.wantsFresh(now)) this.options.ensureFresh?.();
    const next = this.chooseRow(now);
    if (!next) {
      this.armWake(now);
      return;
    }
    const wait = Math.min(
      this.delayUntilAllowed(),
      this.soonestDeadline(now),
      this.soonestRetry(now),
    );
    if (wait > 0) {
      this.arm(wait);
      return;
    }
    queueMicrotask(() => {
      void this.tick();
    });
  }

  /**
   * The head of each chat that is due and on a fresh socket.
   * A `retrying` row is that head, ahead of newer `queued` rows.
   * Among the chats that are ready, the earliest notBefore (or creation time) goes first.
   */
  private chooseRow(now: number): OutboxRow | undefined {
    const ready = this.dueHeads(now).filter((head) => this.freshFor(head, now));
    ready.sort((a, b) => (a.notBefore ?? a.createdAt).localeCompare(b.notBefore ?? b.createdAt));
    return ready[0];
  }

  /** Due heads that are not waiting on a fresh frame. */
  private wantsFresh(now: number): boolean {
    return this.dueHeads(now).some((head) => !this.freshFor(head, now));
  }

  private dueHeads(now: number): OutboxRow[] {
    const busy = new Set(this.options.db.listOutbox("sending").map((row) => row.chatId));
    const ready: OutboxRow[] = [];
    for (const head of this.chatHeads()) {
      if (busy.has(head.chatId) || this.inflightChats.has(head.chatId)) continue;
      if (this.awaitingReconnect.has(head.id)) continue;
      const due = head.notBefore ? Date.parse(head.notBefore) : now;
      if (due > now) continue;
      ready.push(head);
    }
    return ready;
  }

  /** `retrying` wins. Otherwise the oldest row in the chat, insertion order on a tie. */
  private chatHeads(): OutboxRow[] {
    const rows = [
      ...this.options.db.listOutbox("retrying"),
      ...this.options.db.listOutbox("queued"),
    ];
    const byChat = new Map<string, OutboxRow>();
    for (const row of rows) {
      const current = byChat.get(row.chatId);
      if (!current || this.outranks(row, current)) byChat.set(row.chatId, row);
    }
    return [...byChat.values()];
  }

  private outranks(row: OutboxRow, current: OutboxRow): boolean {
    if (row.status === "retrying" && current.status !== "retrying") return true;
    if (row.status !== "retrying" && current.status === "retrying") return false;
    return row.createdAt < current.createdAt;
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

  /** Arm the soonest future notBefore, reconnect, retry expiry, or freshness wait. */
  private armWake(now: number): void {
    let delay: number | undefined;
    const consider = (at: number): void => {
      const wait = Math.max(0, at - now);
      if (delay === undefined || wait < delay) delay = wait;
    };
    for (const head of this.chatHeads()) {
      if (this.inflightChats.has(head.chatId)) continue;
      if (this.awaitingReconnect.has(head.id)) {
        const deadline = this.deadlines.get(head.id);
        if (deadline !== undefined) consider(deadline);
        continue;
      }
      const due = head.notBefore ? Date.parse(head.notBefore) : now;
      if (due > now) consider(due);
      if (head.status === "retrying") consider(this.retryWakeAt(head, now));
      if (!this.freshFor(head, now)) consider(now + this.freshWindow() + 1);
    }
    for (const at of this.capAt.values()) consider(at);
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
    if (this.chooseRow(now)) {
      this.arm(
        Math.min(this.delayUntilAllowed(), this.soonestDeadline(now), this.soonestRetry(now)),
      );
      return;
    }
    this.armWake(now);
  }

  private fail(row: OutboxRow, error: unknown): void {
    const current = this.options.db.getOutbox(row.id);
    if (!current) return;
    if (
      current.status === "failed" ||
      current.status === "sent" ||
      current.status === "cancelled" ||
      current.status === "unconfirmed"
    ) {
      return;
    }
    const reason = failureReason(error, "send failed", [row.text]);
    this.options.db.updateOutbox(row.id, {
      status: "failed",
      error: reason,
    });
    this.logSend("outbox_failed", current, reason);
    this.cleanupStaged(row.id);
    this.options.onFailed?.({ id: row.id, chatId: row.chatId });
  }

  private sendTimeoutMs(row: OutboxRow): number {
    if (row.mediaPath !== undefined) {
      return this.options.config.outbox?.media_send_timeout_ms ?? DEFAULT_MEDIA_SEND_TIMEOUT_MS;
    }
    return this.options.config.outbox?.send_timeout_ms ?? DEFAULT_SEND_TIMEOUT_MS;
  }

  /**
   * The timer is armed on a microtask so a clock jump that starts the send does not
   * expire it before the send promise can settle. A later `advance` still fires it.
   * The first attempt stays `sending`. A second attempt is `retry exhausted`.
   */
  private armSendTimeout(row: OutboxRow): () => void {
    let fired = false;
    let finished = false;
    let cancelTimer: (() => void) | undefined;
    queueMicrotask(() => {
      if (finished || fired) return;
      cancelTimer = this.options.clock.setTimer(() => {
        fired = true;
        this.onSendTimeout(row.id);
      }, this.sendTimeoutMs(row));
    });
    return () => {
      finished = true;
      if (fired) return;
      cancelTimer?.();
    };
  }

  private onSendTimeout(id: string): void {
    const current = this.options.db.getOutbox(id);
    if (!current || current.status !== "sending") return;
    this.options.onIqTimeout?.();
    if ((current.retryCount ?? 0) >= 1) {
      this.fail(current, new Error("retry exhausted"));
      return;
    }
    this.timedOut.add(id);
    if (this.stanzaClass(current) === "clear" && current.waMessageId) {
      this.options.db.updateOutbox(id, { stanzaState: "clear" });
    }
    const at = this.options.clock.now() + RETRY_WAIT_MS;
    this.capAt.set(id, at);
    this.capTimer.get(id)?.();
    this.capTimer.set(
      id,
      this.options.clock.setTimer(() => {
        this.expireCaps(this.options.clock.now());
      }, RETRY_WAIT_MS),
    );
  }

  private clearCap(id: string): void {
    this.capAt.delete(id);
    this.capTimer.get(id)?.();
    this.capTimer.delete(id);
    this.timedOut.delete(id);
  }

  private expireCaps(now: number): void {
    for (const [id, at] of [...this.capAt]) {
      if (at > now) continue;
      this.capAt.delete(id);
      this.capTimer.get(id)?.();
      this.capTimer.delete(id);
      const row = this.options.db.getOutbox(id);
      if (!row || row.status !== "sending" || !this.timedOut.has(id)) continue;
      this.fail(row, new Error("retry wait expired"));
    }
  }

  private expireRetries(now: number): void {
    for (const row of this.options.db.listOutbox("retrying")) {
      if (this.retryExpired(row, now)) this.fail(row, new Error("retry wait expired"));
    }
  }

  private soonestRetry(now: number): number {
    let wait = Number.POSITIVE_INFINITY;
    for (const row of this.options.db.listOutbox("retrying")) {
      wait = Math.min(wait, Math.max(0, this.retryWakeAt(row, now) - now));
    }
    for (const at of this.capAt.values()) wait = Math.min(wait, Math.max(0, at - now));
    return wait;
  }

  /** Outside-time expiry. Quiet stretches between the start and `now` do not count. */
  private retryExpired(row: OutboxRow, now: number): boolean {
    return this.retryWakeAt(row, now) <= now;
  }

  private retryWakeAt(row: OutboxRow, now: number): number {
    const deadline = row.retryDeadline ? Date.parse(row.retryDeadline) : now + RETRY_WAIT_MS;
    const entered = deadline - RETRY_WAIT_MS;
    const used = now - entered - this.quietMillis(entered, now);
    const left = RETRY_WAIT_MS - used;
    if (left <= 0) return now;
    const quiet = this.options.calendar.stateAt(now);
    if (quiet.active && quiet.endsAt) return Date.parse(quiet.endsAt) + left;
    const start = this.nextQuietStart(now, now + left);
    if (start !== undefined) {
      const window = this.options.calendar.stateAt(start);
      if (window.endsAt) return Date.parse(window.endsAt) + (left - (start - now));
    }
    return now + left;
  }

  /** Milliseconds inside a quiet window on `[from, to)`. */
  private quietMillis(from: number, to: number): number {
    if (to <= from) return 0;
    let total = 0;
    let cursor = from;
    for (let guard = 0; guard < 8 && cursor < to; guard += 1) {
      const state = this.options.calendar.stateAt(cursor);
      if (state.active) {
        if (!state.endsAt) break;
        const end = Math.min(Date.parse(state.endsAt), to);
        if (end > cursor) total += end - cursor;
        cursor = Math.max(end, cursor + 1);
        continue;
      }
      const start = this.nextQuietStart(cursor, to);
      if (start === undefined || start >= to) break;
      cursor = start;
    }
    return total;
  }

  /** First quiet instant in `[from, to)`, or undefined when the stretch stays open. */
  private nextQuietStart(from: number, to: number): number | undefined {
    if (from >= to) return undefined;
    if (this.options.calendar.stateAt(from).active) return from;
    const hour = 60 * 60 * 1000;
    let cursor = from;
    while (cursor < to) {
      const next = Math.min(to, cursor + hour);
      const probeAt = Math.min(to - 1, next - 1);
      if (probeAt > cursor && this.options.calendar.stateAt(probeAt).active) {
        let lo = cursor;
        let hi = probeAt;
        while (hi - lo > 1000) {
          const mid = lo + Math.floor((hi - lo) / 2);
          if (this.options.calendar.stateAt(mid).active) hi = mid;
          else lo = mid;
        }
        return hi;
      }
      cursor = next;
    }
    return undefined;
  }

  private freshWindow(): number {
    return this.options.freshMs ?? 15_000;
  }

  private freshFor(row: OutboxRow, now: number): boolean {
    const at = this.options.lastFrameAt?.();
    if (at === undefined) return false;
    if (now - at > this.freshWindow()) return false;
    if (row.status === "retrying") {
      const after = this.retryFrameAfter.get(row.id);
      if (after !== undefined && !(at > after)) return false;
    }
    return true;
  }

  private rememberId(row: OutboxRow): OutboxRow {
    if (row.waMessageId) return row;
    const waMessageId = mintWaMessageId();
    this.options.db.updateOutbox(row.id, { waMessageId });
    return { ...row, waMessageId };
  }

  private stanzaClass(row: OutboxRow): "clear" | "handed" {
    const active = this.options.client.stanzaHookActive?.() ?? false;
    const seen = row.waMessageId ? this.seenStanza.has(row.waMessageId) : false;
    if (!active || !this.tracedSends.has(row.id) || seen || row.stanzaState === "handed") {
      return "handed";
    }
    return "clear";
  }

  private classifyFailure(row: OutboxRow): void {
    if (this.sealed.has(row.id)) return;
    const current = this.options.db.getOutbox(row.id) ?? row;
    if (
      current.status === "sent" ||
      current.status === "cancelled" ||
      current.status === "failed" ||
      current.status === "unconfirmed"
    ) {
      return;
    }
    const waId = current.waMessageId ?? "";
    if (waId !== "" && (this.delivered.has(waId) || this.errorAck.has(waId))) {
      if (this.delivered.has(waId)) this.markSent(current, { id: waId, chatId: current.chatId });
      return;
    }
    if ((current.retryCount ?? 0) >= 1) {
      this.fail(current, new Error("retry exhausted"));
      return;
    }
    const reason = this.stanzaClass(current) === "clear" ? "pre_stanza" : "unproven_delivery";
    this.enterRetrying(current, reason);
  }

  private enterRetrying(row: OutboxRow, reason: "pre_stanza" | "unproven_delivery"): void {
    const now = this.options.clock.now();
    this.retryFrameAfter.set(row.id, now);
    this.options.db.updateOutbox(row.id, {
      status: "retrying",
      retryDeadline: new Date(now + RETRY_WAIT_MS).toISOString(),
      stanzaState: reason === "pre_stanza" ? "clear" : "handed",
      error: undefined,
    });
    const server = this.sendServer.get(row.id) ?? jidServer(row.chatId);
    this.options.logger?.info?.({
      event: "outbox_retry",
      id: row.id,
      server,
      wa_id: row.waMessageId,
      reason,
    });
  }

  private markSent(row: OutboxRow, sent: { id: string; chatId: string }): void {
    if (this.sealed.has(row.id)) return;
    const current = this.options.db.getOutbox(row.id);
    if (!current || current.status === "cancelled" || current.status === "sent") return;
    if (current.status === "unconfirmed") return;
    if (current.status === "failed" && this.terminalError(current.error)) return;
    this.clearCap(row.id);
    this.storeOutbound(row, sent);
    this.options.db.updateOutbox(row.id, { status: "sent", attempts: 0, error: undefined });
    this.sendResolved.add(row.id);
    this.logSend("outbox_sent", current);
    this.cleanupStaged(row.id);
    this.retryFrameAfter.delete(row.id);
  }

  private terminalError(error: string | undefined): boolean {
    return error === "interrupted by exit" || error === "interrupted by restart";
  }

  private observeTrace(): void {
    for (const row of this.options.db.listOutbox("sending")) this.tracedSends.add(row.id);
  }

  private observeStanza(id: string): void {
    if (id.trim() === "") return;
    this.seenStanza.add(id);
    const row = this.rowByWaId(id);
    if (!row) return;
    this.logStanza(row, id);
    if (row.stanzaState === "handed") return;
    if (row.status === "sending" || row.status === "retrying") {
      this.options.db.updateOutbox(row.id, { stanzaState: "handed" });
    }
  }

  /** Milliseconds from send start to the message stanza. No body and no full JID. */
  private logStanza(row: OutboxRow, waId: string): void {
    const started = this.sendStartedAt.get(row.id);
    if (started === undefined) return;
    this.sendStartedAt.delete(row.id);
    const payload: Record<string, unknown> = {
      event: "outbox_stanza",
      id: row.id,
      server: this.sendServer.get(row.id) ?? jidServer(row.chatId),
      wa_id: waId,
      ms: Math.max(0, this.options.clock.now() - started),
    };
    const queued = Date.parse(row.createdAt);
    if (!Number.isNaN(queued)) payload.queued_ms = Math.max(0, started - queued);
    this.options.logger?.info?.(payload);
  }

  /**
   * Baileys emits status ERROR before the CB:ack listener sees the server code.
   * Hold ERROR until this turn ends so a numeric code in the same turn wins.
   */
  private onErrorAck(waId: string, code: string): void {
    if (waId.trim() === "") return;
    if (code === "ERROR") {
      const known = this.serverCodes.get(waId);
      if (known !== undefined && known !== "ERROR") return;
      if (known === "ERROR") return;
      this.serverCodes.set(waId, "ERROR");
      queueMicrotask(() => {
        if (this.serverCodes.get(waId) !== "ERROR") return;
        this.applyErrorAck(waId, "ERROR");
      });
      return;
    }
    const previous = this.serverCodes.get(waId);
    this.serverCodes.set(waId, code);
    if (previous !== undefined && previous !== "ERROR") return;
    this.applyErrorAck(waId, code);
  }

  private applyErrorAck(waId: string, code: string): void {
    const row = this.rowByWaId(waId);
    if (!row || row.status === "cancelled" || row.status === "unconfirmed") return;
    const placeholder = row.status === "failed" && row.error === "ack error ERROR";
    if (row.status === "failed" && !placeholder) return;
    if (
      row.status !== "sending" &&
      row.status !== "retrying" &&
      row.status !== "sent" &&
      !placeholder
    ) {
      return;
    }
    const resolved = row.status === "sent" || (placeholder && this.sendResolved.has(row.id));
    if (code === "479" && resolved && row.stanzaState === "handed") {
      this.errorAck.add(waId);
      this.sealed.delete(row.id);
      this.markUnconfirmed(row, code);
      return;
    }
    this.errorAck.add(waId);
    this.sealed.add(row.id);
    this.failAck(row, code);
  }

  /**
   * A 479 after the write resolved.
   * A delivery, read, participant receipt, or echo already seen while the row
   * was `sent` confirms it in this turn, and the unconfirmed webhook is skipped.
   * A server ack alone does not.
   */
  private markUnconfirmed(row: OutboxRow, code: string): void {
    const current = this.options.db.getOutbox(row.id);
    if (!current || current.status === "cancelled") return;
    const reason = `ack error ${code} after send`;
    if (current.status === "unconfirmed" && current.error === reason) return;
    this.options.db.updateOutbox(row.id, { status: "unconfirmed", error: reason });
    if (this.hasConfirmingReceipt(row.id)) {
      this.confirm(row);
      return;
    }
    this.options.logger?.info?.({
      event: "outbox_unconfirmed",
      id: row.id,
      server: this.sendServer.get(row.id) ?? jidServer(row.chatId),
      code,
    });
    this.options.onUnconfirmed?.({ id: row.id, chatId: row.chatId });
  }

  /** A device receipt or echo recorded for this row, including one from before the 479. */
  private hasConfirmingReceipt(outboxId: string): boolean {
    return (["delivery", "read", "participant", "echo"] as const).some((kind) =>
      this.loggedReceipts.has(`${outboxId}\0${kind}`),
    );
  }

  /**
   * An error ack is final, including one that arrives after the write resolved.
   * A placeholder `ERROR` is replaced by the server code without a second webhook.
   */
  private failAck(row: OutboxRow, code: string): void {
    const current = this.options.db.getOutbox(row.id);
    if (!current || current.status === "cancelled" || current.status === "unconfirmed") return;
    const reason = `ack error ${code}`;
    if (current.status === "failed") {
      if (current.error === "ack error ERROR") {
        this.options.db.updateOutbox(row.id, { error: reason });
      }
      return;
    }
    this.options.db.updateOutbox(row.id, { status: "failed", error: reason });
    this.logSend("outbox_failed", current, reason);
    this.cleanupStaged(row.id);
    this.options.onFailed?.({ id: row.id, chatId: row.chatId });
  }

  private onDelivered(waId: string, kind: ReceiptKind): void {
    if (waId.trim() === "") return;
    const row = this.rowByWaId(waId);
    if (row) this.noteReceipt(row, kind);
    if (row?.status === "unconfirmed") {
      if (!confirmsUnconfirmed(kind)) return;
      this.delivered.add(waId);
      this.confirm(row);
      return;
    }
    if (this.errorAck.has(waId)) return;
    this.delivered.add(waId);
    if (!row || this.sealed.has(row.id)) return;
    if (row.status !== "sending" && row.status !== "retrying" && row.status !== "failed") return;
    if (row.status === "failed" && this.terminalError(row.error)) return;
    this.markSent(row, { id: waId, chatId: row.chatId });
  }

  /** The first receipt of each kind. The line has no message body. */
  private noteReceipt(row: OutboxRow, kind: ReceiptKind): void {
    const key = `${row.id}\0${kind}`;
    if (this.loggedReceipts.has(key)) return;
    this.loggedReceipts.add(key);
    this.options.logger?.info?.({
      event: "outbox_receipt",
      id: row.id,
      kind,
    });
  }

  /** A device receipt or a server echo. A clean server ack does not confirm. */
  private confirm(row: OutboxRow): void {
    const current = this.options.db.getOutbox(row.id);
    if (!current || current.status !== "unconfirmed") return;
    this.clearCap(row.id);
    this.options.db.updateOutbox(row.id, { status: "sent", attempts: 0, error: undefined });
    this.sendResolved.add(row.id);
    this.logSend("outbox_confirmed", current);
    this.cleanupStaged(row.id);
    this.retryFrameAfter.delete(row.id);
  }

  /** Delete the server-derived staged file after a terminal status is stored. */
  private cleanupStaged(id: string): void {
    const dataDir = this.options.dataDir;
    if (!dataDir) return;
    try {
      removeStagedFileSync(dataDir, id);
    } catch {
      this.options.logger?.warn?.({
        event: "outbox_media_cleanup_failed",
        id,
        reason: "cleanup failed",
      });
    }
  }

  private rowByWaId(waId: string): OutboxRow | undefined {
    return this.options.db.listOutbox().find((row) => row.waMessageId === waId);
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

  /**
   * Drop the in-flight flag once the send has settled.
   * The destination server stays, so a later ack logs the JID handed to the socket.
   */
  private forgetSend(id: string): void {
    this.sendAbandoned.delete(id);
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
  private async outboundMedia(row: OutboxRow): Promise<OutboundMessage["media"]> {
    if (row.mediaPath === undefined) return undefined;
    const inspected = await inspectOutboundMedia(this.options.dataDir, row);
    if (!inspected.ok) throw new TerminalMediaError(inspected.reason);
    const kind = inspected.meta.kind;
    if (kind !== "image" && kind !== "video" && kind !== "audio" && kind !== "document") {
      throw new TerminalMediaError("media file missing");
    }
    const media: NonNullable<OutboundMessage["media"]> = {
      kind,
      mimetype: inspected.meta.mimetype,
      path: inspected.path,
      size: inspected.size,
    };
    if (inspected.meta.filename !== undefined) media.filename = inspected.meta.filename;
    if (kind !== "audio" && row.text !== undefined) media.caption = row.text;
    return media;
  }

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
    const media = historyMedia(row);
    if (media) inbound.media = media;
    const stored = ingestMessage(this.options.db, inbound, seenAt, account);
    if (!stored.stored && media) {
      const existing = this.options.db.getMessage(account, sent.chatId, sent.id);
      if (existing && !existing.media) {
        this.options.db.setMessageMedia(account, sent.chatId, sent.id, {
          ...media,
          downloaded: false,
        });
      }
    }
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
      if (!this.options.db.getOutbox(id) && !this.reservedIds.has(id)) return id;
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
    const media = await this.outboundMedia(row);
    this.assertActive(row.id);
    const account = this.options.account ?? this.options.config.account.name;
    const stored = row.replyTo
      ? this.lookupReply(account, destination, row.chatId, row.replyTo)
      : undefined;
    if (row.replyTo && !stored) this.logQuoteMissing(row, destination);
    let id: string;
    try {
      const sent = await this.options.client.send(outboundPayload(row, destination, media, stored));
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
  if (row.waMessageId) message.messageId = row.waMessageId;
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

/** Delivery, read, a participant receipt, or an echo. A server ack is not enough. */
function confirmsUnconfirmed(kind: ReceiptKind): boolean {
  return kind === "delivery" || kind === "read" || kind === "participant" || kind === "echo";
}

function jidServer(jid: string): string {
  const at = jid.lastIndexOf("@");
  if (at < 0 || at === jid.length - 1) return "unknown";
  return jid.slice(at + 1);
}

function historyMedia(row: OutboxRow): InboundMessage["media"] | undefined {
  if (!row.mediaJson) return undefined;
  const kind = row.mediaJson.kind;
  if (kind !== "image" && kind !== "video" && kind !== "audio" && kind !== "document") {
    return undefined;
  }
  const media: NonNullable<InboundMessage["media"]> = {
    kind,
    mimetype: row.mediaJson.mimetype,
    sizeBytes: row.mediaJson.size,
  };
  if (row.mediaJson.filename !== undefined) media.filename = row.mediaJson.filename;
  if (row.text !== undefined) media.caption = row.text;
  return media;
}
