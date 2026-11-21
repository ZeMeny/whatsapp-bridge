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
export interface WebhookHealth {
  bot: string;
  failureStartedAt?: number;
  lastFailureAt?: number;
  lastSuccessAt?: number;
  failures: number[];
}

export class WebhookDispatcher {
  private readonly bots = new Map<string, WebhookHealth>();
  private inflight = 0;
  private readonly idleWaiters: (() => void)[] = [];

  constructor(
    private readonly secrets: Secrets,
    private readonly clock: Clock,
    private readonly post: WebhookPost,
    private readonly retryDelayMs: (attempt: number) => number = defaultRetryDelay,
    health?: { rows: readonly WebhookHealth[]; save: (row: WebhookHealth) => void },
  ) {
    this.saveHealth = health?.save ?? (() => undefined);
    for (const row of health?.rows ?? [])
      this.bots.set(row.bot, { ...row, failures: [...row.failures] });
  }

  private readonly saveHealth: (row: WebhookHealth) => void;

  deliver(bot: string, body: unknown): Promise<void> {
    const raw = JSON.stringify(body);
    const work = this.attempt(bot, raw);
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
    let longest = 0;
    for (const row of this.bots.values()) {
      if (row.failureStartedAt === undefined) continue;
      if (row.lastSuccessAt !== undefined && row.lastSuccessAt >= (row.lastFailureAt ?? 0))
        continue;
      longest = Math.max(longest, now - row.failureStartedAt);
    }
    return longest;
  }

  snapshot(now: number): { failures24h: number; lastSuccessAt: string | null } {
    let failures = 0;
    let lastSuccess: number | undefined;
    for (const row of this.bots.values()) {
      row.failures = row.failures.filter((at) => now - at <= 24 * HOUR_MS);
      failures += row.failures.length;
      if (
        row.lastSuccessAt !== undefined &&
        (lastSuccess === undefined || row.lastSuccessAt > lastSuccess)
      ) {
        lastSuccess = row.lastSuccessAt;
      }
    }
    return {
      failures24h: failures,
      lastSuccessAt: lastSuccess === undefined ? null : new Date(lastSuccess).toISOString(),
    };
  }

  private async attempt(bot: string, raw: string): Promise<void> {
    const hook = this.secrets.webhooks[bot];
    if (!hook) throw new Error(`No webhook is configured for ${bot}`);
    for (let tries = 0; ; tries += 1) {
      let status: number;
      try {
        status = (await this.post(hook.url, hook.headers, raw)).status;
      } catch {
        status = 0;
      }
      if (status >= 200 && status < 300) {
        this.noteSuccess(bot);
        return;
      }
      this.noteFailure(bot);
      const delay = this.retryDelayMs(tries);
      await new Promise<void>((resolve) => {
        this.clock.setTimer(() => resolve(), delay);
      });
    }
  }

  private row(bot: string): WebhookHealth {
    const existing = this.bots.get(bot);
    if (existing) return existing;
    const created: WebhookHealth = { bot, failures: [] };
    this.bots.set(bot, created);
    return created;
  }

  private noteSuccess(bot: string): void {
    const row = this.row(bot);
    row.lastSuccessAt = this.clock.now();
    row.failureStartedAt = undefined;
    this.saveHealth(row);
  }

  private noteFailure(bot: string): void {
    const now = this.clock.now();
    const row = this.row(bot);
    row.lastFailureAt = now;
    if (row.failureStartedAt === undefined) row.failureStartedAt = now;
    row.failures.push(now);
    this.saveHealth(row);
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
