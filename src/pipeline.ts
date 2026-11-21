import type { Clock } from "./clock.js";
import type { AppConfig } from "./config/load.js";
import type { ChatDirectory } from "./chats/directory.js";
import { Debouncer, type DebounceItem } from "./debounce/debouncer.js";
import { ingestMessage } from "./ingest/ingest.js";
import { routeMessage } from "./router/router.js";
import type { WhatsAppClient, InboundMessage } from "./sessions/client.js";
import type { HebcalCalendar } from "./shabbat/hebcal.js";
import { BridgeDb } from "./storage/db.js";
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
    },
  ) {
    const account = options.account ?? options.config.account.name;
    this.debouncer = new Debouncer(
      options.clock,
      options.config.debounce.quiet_sec * 1000,
      options.config.debounce.max_wait_sec * 1000,
      (bot, items) => {
        this.deliver("messages", bot, items);
      },
    );
    const pending = options.db.pendingWakes(account).map((message) => ({
      message,
      route: routeMessage(message, options.config, options.directory),
    }));
    this.debouncer.pushPending(pending.filter((item) => item.route.wake && item.route.bot));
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
    const route = routeMessage(result.message, this.options.config, this.options.directory);
    if (!route.wake || !route.bot) return;
    this.debouncer.push({ message: result.message, route });
  }

  /** After havdalah, one digest per bot that accumulated messages. */
  releaseHeld(): void {
    const account = this.options.account ?? this.options.config.account.name;
    const held = this.options.db.heldWakes(account);
    const byBot = new Map<string, DebounceItem[]>();
    for (const message of held) {
      const route = routeMessage(message, this.options.config, this.options.directory);
      if (!route.wake || !route.bot) continue;
      const list = byBot.get(route.bot) ?? [];
      list.push({ message, route });
      byBot.set(route.bot, list);
    }
    for (const [bot, items] of byBot) this.deliver("shabbat.digest", bot, items);
  }

  idle(): Promise<void> {
    return this.options.dispatcher.idle();
  }

  private deliver(kind: "messages" | "shabbat.digest", bot: string, items: DebounceItem[]): void {
    const account = this.options.account ?? this.options.config.account.name;
    const now = this.options.clock.now();
    this.batchSequence += 1;
    const batchId = makeBatchId(
      account,
      bot,
      now,
      this.batchSequence.toString(16).padStart(4, "0"),
    );
    const sentAt = new Date(now).toISOString();
    const quiet = this.quiet();
    const input = {
      account,
      bot,
      phone: this.options.config.account.phone,
      items,
      db: this.options.db,
      sentAt,
      batchId,
      quiet,
    };
    const payload = kind === "messages" ? buildMessagesPayload(input) : buildDigestPayload(input);
    this.options.db.setBatch(
      account,
      items.map((item) => ({ chatId: item.message.chatId, id: item.message.id })),
      batchId,
    );
    void this.options.dispatcher.deliver(bot, payload).then(() => {
      if (!this.quiet().active) void this.markRead(items);
    });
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
