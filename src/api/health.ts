import type { ConnectionState } from "../sessions/client.js";

export interface HealthReport {
  state: ConnectionState;
  last_inbound_at: string | null;
  last_outbound_at: string | null;
  outbox_pending: number;
  held_shabbat: number;
  webhook_failures_24h: number;
  last_webhook_ok_at: string | null;
  hebcal_cache_age: number | null;
  uptime: number;
  version: string;
}

/** 503 when the account needs a new link, or a webhook has been failing for more than an hour. */
export function healthStatus(report: HealthReport, webhookFailingMs: number): 200 | 503 {
  if (report.state === "needs_relink") return 503;
  if (webhookFailingMs > 60 * 60 * 1000) return 503;
  return 200;
}
