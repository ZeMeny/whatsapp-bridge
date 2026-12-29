import type { Clock } from "./clock.js";
import { maxInboundBytes, type AppConfig } from "./config/load.js";
import type { ChatDirectory } from "./chats/directory.js";
import { Debouncer, type DebounceItem } from "./debounce/debouncer.js";
import { ingestMessage } from "./ingest/ingest.js";
import { routeMessage } from "./router/router.js";
import type { WhatsAppClient, InboundMessage } from "./sessions/client.js";
import type { HebcalCalendar } from "./shabbat/hebcal.js";
import { BridgeDb, type StoredMessage } from "./storage/db.js";
import { WebhookDispatcher } from "./webhook/dispatcher.js";
import {
  buildDigestPayload,
  buildMessagesPayload,
  makeBatchId,
  type QuietPeriod,
} from "./webhook/payload.js";

/**
 * Ingest, route, debounce, and deliver. Shabbat holds wakes for a later digest.
 * Mark-as-read runs only after a successful delivery outside the quiet window.
 */
export class InboundPipeline {
  private readonly debouncer: Debouncer;
  private batchSequence = 0;
  /** True until the first group-name lookup after connect settles or gives up. */
  private namesPending = true;
  /** Messages already handed to a bot, so a later catch-up does not send them again. */
  private readonly routed = new Set<string>();

  constructor(
    private readonly options: {
      db: BridgeDb;
      directory: ChatDirectory;
      config: AppConfig;
      clock: Clock;
      dispatcher: WebhookDispatcher;
      calendar: HebcalCalendar;
      client: WhatsAppClient;
      account?: string;
      senderKnown?: (message: StoredMessage) => boolean;
    },
  ) {
    this.debouncer = new Debouncer(
      options.clock,
      options.config.debounce.quiet_sec * 1000,
      options.config.debounce.max_wait_sec * 1000,
      (bot, items) => {
        this.deliver("messages", bot, items);
      },
    );
  }

  /** The first name lookup finished or gave up. Group wakes can use the directory now. */
  noteNamesReady(): void {
    this.namesPending = false;
  }

  /** Replay wakes that did not finish. Unknown groups wait while names are still pending. */
  catchUp(): void {
    const account = this.account();
    if (this.shouldHold()) {
      for (const message of [
        ...this.options.db.pendingWakes(account),
        ...this.options.db.undelivered(account),
      ]) {
        this.options.db.holdForDigest(account, message.chatId, message.id);
      }
      return;
    }
    const batched = new Map<string, DebounceItem[]>();
    for (const message of this.options.db.undelivered(account)) {
      if (message.held || this.wasRouted(message)) continue;
      const batchId = message.batchId;
      if (!batchId) continue;
      const route = routeMessage(message, this.options.config, this.options.directory, this.jids());
      if (!route.bot) continue;
      const list =
        batched.get(`${route.bot}\0${batchId}\0${message.held ? "digest" : "messages"}`) ?? [];
      list.push({ message, route });
      batched.set(`${route.bot}\0${batchId}\0${message.held ? "digest" : "messages"}`, list);
    }
    for (const [key, items] of batched) {
      const [bot, batchId, kind] = key.split("\0");
      if (!bot || !batchId) continue;
      for (const item of items) this.rememberRouted(item.message);
      this.deliver(kind === "digest" ? "shabbat.digest" : "messages", bot, items, batchId);
    }
    const pending = this.options.db
      .pendingWakes(account)
      .filter((message) => !this.wasRouted(message) && !this.shouldDefer(message))
      .map((message) => ({
        message,
        route: routeMessage(message, this.options.config, this.options.directory, this.jids()),
      }))
      .filter((item) => item.route.wake && item.route.bot);
    for (const item of pending) this.rememberRouted(item.message);
    this.debouncer.pushPending(pending);
    this.releaseHeld();
  }

  handle(inbound: InboundMessage, mediaPath?: string): void {
    const account = this.options.account ?? this.options.config.account.name;
    const seenAt = new Date(this.options.clock.now()).toISOString();
    const result = ingestMessage(this.options.db, inbound, seenAt, account);
    if (!result.stored || !result.message) return;
    if (mediaPath && result.message.media) {
      result.message.media = { ...result.message.media, path: mediaPath, downloaded: true };
      this.options.db.setMediaPath(account, inbound.chatId, inbound.id, mediaPath);
    }
    const name = this.options.directory.nameOf(inbound.chatId);
    this.options.db.upsertChat(account, inbound.chatId, name);
    if (!result.wakes || !result.message) return;
    const quiet = this.quiet();
    if (quiet.active && this.options.config.shabbat.inbound_wake === "hold") {
      this.options.db.holdForDigest(account, inbound.chatId, inbound.id);
      return;
    }
    if (this.shouldDefer(result.message)) return;
    const route = routeMessage(
      result.message,
      this.options.config,
      this.options.directory,
      this.jids(),
    );
    if (!route.wake || !route.bot) return;
    this.rememberRouted(result.message);
    this.debouncer.push({ message: result.message, route });
  }

  /** After havdalah, one digest per bot that accumulated messages. */
  releaseHeld(): void {
    const account = this.options.account ?? this.options.config.account.name;
    const held = this.options.db.heldWakes(account);
    const byBot = new Map<string, { batchId?: string; items: DebounceItem[] }>();
    for (const message of held) {
      if (this.wasRouted(message) || this.shouldDefer(message)) continue;
      const route = routeMessage(message, this.options.config, this.options.directory, this.jids());
      if (!route.wake || !route.bot) continue;
      this.rememberRouted(message);
      const key = `${route.bot}\0${message.batchId ?? ""}`;
      const bucket = byBot.get(key) ?? { batchId: message.batchId, items: [] };
      bucket.items.push({ message, route });
      byBot.set(key, bucket);
    }
    for (const [key, bucket] of byBot) {
      const bot = key.split("\0")[0];
      if (!bot) continue;
      this.deliver("shabbat.digest", bot, bucket.items, bucket.batchId);
    }
  }

  idle(): Promise<void> {
    return this.options.dispatcher.idle();
  }

  private deliver(
    kind: "messages" | "shabbat.digest",
    bot: string,
    items: DebounceItem[],
    existingBatchId?: string,
  ): void {
    const account = this.account();
    if (kind === "messages" && this.shouldHold()) {
      for (const item of items)
        this.options.db.holdForDigest(account, item.message.chatId, item.message.id);
      return;
    }
    const now = this.options.clock.now();
    this.batchSequence += 1;
    const batchId =
      existingBatchId ??
      makeBatchId(account, bot, now, this.batchSequence.toString(16).padStart(4, "0"));
    const sentAt = new Date(now).toISOString();
    const quiet = this.quiet();
    const input = {
      account,
      bot,
      phone: this.options.config.account.phone,
      accountJids: this.jids(),
      items,
      db: this.options.db,
      sentAt,
      batchId,
      quiet,
      replyHintTemplate: this.options.config.webhook?.reply_hint,
      senderKnown: this.options.senderKnown,
      retentionDays: this.options.config.media.retention_days,
      maxInboundBytes: maxInboundBytes(this.options.config),
    };
    const built = kind === "messages" ? buildMessagesPayload(input) : buildDigestPayload(input);
    this.options.db.setBatch(account, built.includedIds, batchId);
    const included = new Set(built.includedIds.map((item) => `${item.chatId}\0${item.id}`));
    const leftover = items.filter(
      (item) => !included.has(`${item.message.chatId}\0${item.message.id}`),
    );
    if (leftover.length > 0) this.debouncer.pushPending(leftover);
    void this.options.dispatcher.deliver(bot, built.payload).then(() => {
      this.options.db.markDelivered(batchId);
      if (!this.quiet().active) {
        void this.markRead(
          items.filter((item) => included.has(`${item.message.chatId}\0${item.message.id}`)),
        );
      }
    });
  }

  /**
   * A group with no saved name stays unrouted until the first lookup settles.
   * Private chats and groups already in the directory are routed immediately.
   */
  private shouldDefer(message: { chatId: string }): boolean {
    if (!this.namesPending) return false;
    if (!message.chatId.endsWith("@g.us")) return false;
    return this.options.directory.nameOf(message.chatId) === undefined;
  }

  private rememberRouted(message: { chatId: string; id: string }): void {
    this.routed.add(`${message.chatId}\0${message.id}`);
  }

  private wasRouted(message: { chatId: string; id: string }): boolean {
    return this.routed.has(`${message.chatId}\0${message.id}`);
  }

  private account(): string {
    return this.options.account ?? this.options.config.account.name;
  }

  private jids(): readonly string[] {
    return this.options.client.accountJids();
  }

  private shouldHold(): boolean {
    return this.quiet().active && this.options.config.shabbat.inbound_wake === "hold";
  }

  private async markRead(items: readonly DebounceItem[]): Promise<void> {
    const byChat = new Map<string, string[]>();
    for (const item of items) {
      const ids = byChat.get(item.message.chatId) ?? [];
      ids.push(item.message.id);
      byChat.set(item.message.chatId, ids);
    }
    for (const [chatId, messageIds] of byChat) {
      try {
        await this.options.client.markRead({ chatId, messageIds });
      } catch {
        // A failed blue tick is not a failed wake. The next delivery can mark them.
      }
    }
  }

  private quiet(): QuietPeriod {
    const state = this.options.calendar.stateAt(this.options.clock.now());
    return {
      active: state.active,
      kind: state.kind,
      send_allowed: state.sendAllowed,
      ends_at: state.endsAt,
    };
  }
}
