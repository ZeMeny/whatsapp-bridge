import type { Clock } from "../clock.js";
import type { Secrets } from "../config/load.js";

export interface WebhookResponse {
  status: number;
}

export type WebhookPost = (
  url: string,
  headers: Record<string, string>,
  body: string,
) => Promise<WebhookResponse>;

const HOUR_MS = 60 * 60 * 1000;

/**
 * POST a payload and retry the same body (same batch_id) until it succeeds.
 * Delays double from one second and never wait longer than an hour.
 */
export class WebhookDispatcher {
  private failureStreakStartedAt: number | undefined;
  private lastFailureAt: number | undefined;
  private lastSuccessAt: number | undefined;
  private failures24h: { at: number }[] = [];
  private inflight = 0;
  private readonly idleWaiters: (() => void)[] = [];

  constructor(
    private readonly secrets: Secrets,
    private readonly clock: Clock,
    private readonly post: WebhookPost,
    private readonly retryDelayMs: (attempt: number) => number = defaultRetryDelay,
  ) {}

  deliver(bot: string, body: unknown): Promise<void> {
    const raw = JSON.stringify(body);
    const work = this.attempt(bot, raw, 0);
    this.track(work);
    return work;
  }

  idle(): Promise<void> {
    if (this.inflight === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  webhookFailingFor(now: number): number {
    if (this.failureStreakStartedAt === undefined) return 0;
    if (this.lastSuccessAt !== undefined && this.lastSuccessAt >= (this.lastFailureAt ?? 0))
      return 0;
    return now - this.failureStreakStartedAt;
  }

  snapshot(now: number): { failures24h: number; lastSuccessAt: string | null } {
    this.failures24h = this.failures24h.filter((item) => now - item.at <= 24 * HOUR_MS);
    return {
      failures24h: this.failures24h.length,
      lastSuccessAt:
        this.lastSuccessAt === undefined ? null : new Date(this.lastSuccessAt).toISOString(),
    };
  }

  private async attempt(bot: string, raw: string, attempt: number): Promise<void> {
    const hook = this.secrets.webhooks[bot];
    if (!hook) throw new Error(`No webhook is configured for ${bot}`);
    let status: number;
    try {
      const response = await this.post(hook.url, hook.headers, raw);
      status = response.status;
    } catch {
      status = 0;
    }
    if (status >= 200 && status < 300) {
      this.lastSuccessAt = this.clock.now();
      this.failureStreakStartedAt = undefined;
      return;
    }
    const now = this.clock.now();
    this.lastFailureAt = now;
    if (this.failureStreakStartedAt === undefined) this.failureStreakStartedAt = now;
    this.failures24h.push({ at: now });
    const delay = this.retryDelayMs(attempt);
    await new Promise<void>((resolve) => {
      this.clock.setTimer(() => resolve(), delay);
    });
    await this.attempt(bot, raw, attempt + 1);
  }

  private track(work: Promise<void>): void {
    this.inflight += 1;
    void work.finally(() => {
      this.inflight -= 1;
      if (this.inflight === 0) {
        for (const resolve of this.idleWaiters.splice(0)) resolve();
      }
    });
  }
}

function defaultRetryDelay(attempt: number): number {
  const exponent = Math.min(Math.max(attempt, 0), 20);
  return Math.min(HOUR_MS, 1_000 * 2 ** exponent);
}
