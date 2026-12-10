import type { ConnectionState } from "../sessions/client.js";
import type { UpsertCounts } from "../sessions/socket-traffic.js";

/** `deaf` is two missed probes. `degraded` is one. `ok` is a probe that was answered, or none yet. */
export type Liveness = "ok" | "degraded" | "deaf";

export interface HealthReport {
  state: ConnectionState;
  liveness: Liveness;
  last_iq_failure_at: string | null;
  last_inbound_at: string | null;
  last_outbound_at: string | null;
  outbox_pending: number;
  held_shabbat: number;
  webhook_failures_24h: number;
  last_webhook_ok_at: string | null;
  hebcal_cache_age: number | null;
  uptime: number;
  version: string;
  /** When the current socket opened. Null when none is open. */
  socket_connected_at: string | null;
  /** Last inbound frame on the current socket. Null until one arrives. */
  last_frame_at: string | null;
  /** True when `last_frame_at` is within the freshness window. */
  socket_fresh: boolean;
  frames_since_connect: number;
  /** `messages.upsert` events on the current socket. `notify` and `append` only. */
  upserts_since_connect: UpsertCounts;
  /** Last answered liveness probe. Stays set when the socket is replaced. */
  last_probe_ok_at: string | null;
}

/**
 * 503 when the account needs a new link, the socket is deaf, or a webhook has
 * been failing for more than an hour. One missed probe (`degraded`) stays 200.
 */
export function healthStatus(report: HealthReport, webhookFailingMs: number): 200 | 503 {
  if (report.state === "needs_relink") return 503;
  if (report.liveness === "deaf") return 503;
  if (webhookFailingMs > 60 * 60 * 1000) return 503;
  return 200;
}
