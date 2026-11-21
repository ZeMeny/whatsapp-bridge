import type { Clock } from "../clock.js";
import type { RouteDecision } from "../router/router.js";
import type { StoredMessage } from "../storage/db.js";

export interface DebounceItem {
  message: StoredMessage;
  route: RouteDecision;
}

/**
 * One open window per destination bot.
 * Each new message resets the quiet timer, and the window cannot grow past maxWait from the first message.
 */
export class Debouncer {
  private readonly buckets = new Map<string, { firstAt: number; items: DebounceItem[] }>();
  private readonly timers = new Map<string, () => void>();

  constructor(
    private readonly clock: Clock,
    private readonly quietMs: number,
    private readonly maxWaitMs: number,
    private readonly onFlush: (bot: string, items: DebounceItem[]) => void,
  ) {}

  push(item: DebounceItem): void {
    const bot = item.route.bot;
    if (!bot) return;
    const now = this.clock.now();
    const existing = this.buckets.get(bot);
    if (!existing) {
      this.buckets.set(bot, { firstAt: now, items: [item] });
    } else {
      existing.items.push(item);
    }
    const bucket = this.buckets.get(bot);
    if (!bucket) return;
    const quietAt = now + this.quietMs;
    const capAt = bucket.firstAt + this.maxWaitMs;
    this.arm(bot, Math.max(0, Math.min(quietAt, capAt) - now));
  }

  /** Queue messages that were stored while the process was down, as one window per bot. */
  pushPending(items: readonly DebounceItem[]): void {
    for (const item of items) this.push(item);
  }

  private arm(bot: string, delayMs: number): void {
    this.timers.get(bot)?.();
    const cancel = this.clock.setTimer(() => {
      this.timers.delete(bot);
      const bucket = this.buckets.get(bot);
      this.buckets.delete(bot);
      if (bucket && bucket.items.length > 0) this.onFlush(bot, bucket.items);
    }, delayMs);
    this.timers.set(bot, cancel);
  }
}
