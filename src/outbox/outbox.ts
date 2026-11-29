import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { Clock } from "../clock.js";
import type { AppConfig } from "../config/load.js";
import type { WhatsAppClient, MediaKind } from "../sessions/client.js";
import {
  failedBeforeSend,
  failureReason,
  isTransientConnectionFailure,
} from "../sessions/failure-reason.js";
import type { HebcalCalendar } from "../shabbat/hebcal.js";
import { BridgeDb, type OutboxRow, type OutboxStatus } from "../storage/db.js";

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
const RECONNECT_BACKOFF_MS = 1_000;

class SendDeferred extends Error {
  constructor(readonly cause: unknown) {
    super("send deferred");
    this.name = "SendDeferred";
  }
}

/**
 * Outbound queue. Shabbat holds sends. `--no-hold` refuses instead of queueing.
 * The rate limit spaces sends and does not drop them. Typing is skipped inside the quiet window.
 * Typing presence is best-effort. A transient disconnect before the send waits for reconnect,
 * at most twice. A failure from the send itself stays failed.
 */
export class Outbox {
  private cancelTimer: (() => void) | undefined;
  private sentAt: number[] = [];
  /** Rows that must see a connected event before another attempt. Counts reset on process restart. */
  private readonly awaitingReconnect = new Set<string>();
  private readonly transientAttempts = new Map<string, number>();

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
      logger?: { warn?: (obj: Record<string, unknown>) => void };
    },
  ) {
    this.options.client.on("connection", (update) => {
      if (update.state === "connected") this.releaseReconnectWait();
    });
  }

  /** After a restart, finish sends this process did not arm. */
  resume(): void {
    for (const row of this.options.db.listOutbox("sending")) {
      this.options.db.updateOutbox(row.id, { status: "queued" });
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
    const queued = this.options.db.listOutbox("queued");
    const next = this.nextQueued(queued);
    if (!next) return;
    const wait = this.delayUntilAllowed();
    if (wait > 0) {
      this.arm(wait);
      return;
    }
    const sentAt = new Date(now).toISOString();
    this.sentAt.push(now);
    this.sentAt = this.sentAt.filter((at) => now - at < 60_000);
    this.options.db.updateOutbox(next.id, { status: "sending", sentAt });
    if (this.options.db.listOutbox("queued").length > 0) this.arm(this.delayUntilAllowed());
    try {
      await this.sendRow(next);
      this.transientAttempts.delete(next.id);
      this.options.db.updateOutbox(next.id, { status: "sent" });
    } catch (error) {
      if (error instanceof SendDeferred) {
        this.deferUntilReconnect(next, error.cause);
        return;
      }
      this.transientAttempts.delete(next.id);
      this.fail(next, error);
    }
  }

  /**
   * The earliest queued row, when it is due and not waiting for reconnect.
   * A row waiting for reconnect blocks later rows so a dead socket cannot reorder them.
   */
  private nextQueued(queued: OutboxRow[]): OutboxRow | undefined {
    const ordered = [...queued].sort((a, b) =>
      (a.notBefore ?? a.createdAt).localeCompare(b.notBefore ?? b.createdAt),
    );
    const head = ordered[0];
    if (!head || this.awaitingReconnect.has(head.id)) return undefined;
    const now = this.options.clock.now();
    const due = head.notBefore ? Date.parse(head.notBefore) : now;
    if (due > now) {
      this.arm(due - now);
      return undefined;
    }
    return head;
  }

  private releaseReconnectWait(): void {
    if (this.awaitingReconnect.size === 0) return;
    this.awaitingReconnect.clear();
    const queued = this.options.db.listOutbox("queued");
    if (queued.length === 0) return;
    const now = this.options.clock.now();
    const soonest = Math.min(...queued.map((row) => Date.parse(row.notBefore ?? row.createdAt)));
    this.arm(Math.max(0, soonest - now));
  }

  private deferUntilReconnect(row: OutboxRow, cause: unknown): void {
    const attempt = (this.transientAttempts.get(row.id) ?? 0) + 1;
    this.transientAttempts.set(row.id, attempt);
    if (attempt >= MAX_TRANSIENT_ATTEMPTS) {
      this.transientAttempts.delete(row.id);
      this.awaitingReconnect.delete(row.id);
      this.fail(row, cause);
      return;
    }
    this.warn("outbox_requeued", row, cause);
    this.awaitingReconnect.add(row.id);
    this.options.db.updateOutbox(row.id, {
      status: "queued",
      notBefore: new Date(this.options.clock.now() + RECONNECT_BACKOFF_MS * attempt).toISOString(),
      sentAt: undefined,
      error: undefined,
    });
  }

  private fail(row: OutboxRow, error: unknown): void {
    this.options.db.updateOutbox(row.id, {
      status: "failed",
      error: failureReason(error, "send failed", [row.text]),
    });
    this.options.onFailed?.({ id: row.id, chatId: row.chatId });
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

  private async sendRow(row: OutboxRow): Promise<void> {
    const typing = this.options.config.rate_limit.typing;
    if (typing) {
      try {
        await this.options.client.setPresence({
          scope: "chat",
          chatId: row.chatId,
          presence: "composing",
        });
      } catch (error) {
        if (isTransientConnectionFailure(error)) throw new SendDeferred(error);
        this.warn("presence_failed", row, error);
      }
    }
    const file = row.mediaPath ? await readOutboundMedia(row.mediaPath) : undefined;
    const media = file ? { ...file, caption: row.text } : undefined;
    const quoted = row.replyTo
      ? this.options.db.getMessage(
          this.options.account ?? this.options.config.account.name,
          row.chatId,
          row.replyTo,
        )
      : undefined;
    const replyFromMe = quoted?.fromMe === true;
    try {
      await this.options.client.send({
        chatId: row.chatId,
        text: row.text,
        replyToId: row.replyTo,
        replyFromMe,
        mentions: row.mentions,
        media,
      });
    } catch (error) {
      if (failedBeforeSend(error)) throw new SendDeferred(error);
      throw error;
    }
    if (typing) {
      try {
        await this.options.client.setPresence({
          scope: "chat",
          chatId: row.chatId,
          presence: "paused",
        });
      } catch (error) {
        this.warn("presence_failed", row, error);
      }
    }
  }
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
