import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const configSchema = z.object({
  api: z.object({
    host: z.string(),
    port: z.number().int().nonnegative(),
    token_key: z.string().min(1).optional(),
  }),
  timezone: z.string(),
  account: z.object({
    name: z.string(),
    phone: z.string(),
    session_dir: z.string(),
    /**
     * Optional WA Web version `[major, minor, revision]`.
     * When set, the socket uses this tuple and does not look up web.whatsapp.com.
     */
    wa_version: z
      .tuple([
        z.number().int().nonnegative(),
        z.number().int().nonnegative(),
        z.number().int().nonnegative(),
      ])
      .optional(),
  }),
  shabbat: z.object({
    enabled: z.boolean(),
    source: z.object({
      provider: z.literal("hebcal"),
      calendar_url: z.string(),
      geonameid: z.number().int(),
      israel: z.boolean(),
      havdalah: z.string(),
    }),
    start_time: z.string(),
    fallback_end: z.object({
      weekday: z.string(),
      time: z.string(),
    }),
    cache_path: z.string(),
    refresh: z.string(),
    inbound_wake: z.enum(["hold"]),
  }),
  routing: z.object({
    default: z.string(),
    chats: z.array(
      z.object({
        name: z.string(),
        bot: z.string(),
        mode: z.enum(["all", "mentions_only"]),
      }),
    ),
    ignore_chats: z.array(z.string()),
  }),
  media: z.object({
    default: z.literal("metadata_only"),
    auto_download: z.array(z.string()),
    retention_days: z.number().int().positive(),
    /** Optional. The upload handler uses 50 MiB when this key is omitted. */
    max_outbound_bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    /** Optional. Retrieval uses 50 MiB when this key is omitted. */
    max_inbound_bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    /**
     * Optional. Retrieval uses 120000 when this key is omitted.
     * Values above Node's maximum timer delay are rejected.
     */
    inbound_download_timeout_ms: z.number().int().positive().max(2_147_483_647).optional(),
  }),
  retention: z.object({
    text: z.literal("forever"),
  }),
  debounce: z.object({
    quiet_sec: z.number().positive(),
    max_wait_sec: z.number().positive(),
  }),
  rate_limit: z.object({
    per_minute: z.number().int().positive(),
    min_gap_sec: z.number().positive(),
    typing: z.boolean(),
  }),
  /**
   * Deadline for one outbox send. The outbox uses 30000 when this block or
   * `send_timeout_ms` is omitted. Media rows use `media_send_timeout_ms`, or 120000.
   */
  outbox: z
    .object({
      send_timeout_ms: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
      media_send_timeout_ms: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .optional(),
  chat_aliases: z.record(z.string(), z.string()),
  webhook: z
    .object({
      reply_hint: z.string().min(1).optional(),
    })
    .optional(),
});

const secretsSchema = z.object({
  webhooks: z.record(
    z.string(),
    z.object({
      url: z.string(),
      headers: z.record(z.string(), z.string()),
    }),
  ),
  api_tokens: z.record(z.string(), z.string().min(1)),
});

export type AppConfig = z.infer<typeof configSchema>;
export type Secrets = z.infer<typeof secretsSchema>;

export const DEFAULT_MAX_INBOUND_BYTES = 52_428_800;
export const DEFAULT_INBOUND_DOWNLOAD_TIMEOUT_MS = 120_000;

export function maxInboundBytes(config: AppConfig): number {
  return config.media.max_inbound_bytes ?? DEFAULT_MAX_INBOUND_BYTES;
}

export function inboundDownloadTimeoutMs(config: AppConfig): number {
  return config.media.inbound_download_timeout_ms ?? DEFAULT_INBOUND_DOWNLOAD_TIMEOUT_MS;
}

export function loadConfig(dataDir: string): AppConfig {
  return parseConfig(readFileSync(join(dataDir, "config.yaml"), "utf8"));
}

export function parseConfig(source: string): AppConfig {
  return configSchema.parse(parse(source));
}

/** Auth directory from config, and the QR file beside it. Does not create either path. */
export function runtimePaths(
  dataDir: string,
  sessionDir: string,
): { authDir: string; qrPngPath: string } {
  const authDir = resolve(dataDir, sessionDir);
  return { authDir, qrPngPath: join(dirname(authDir), "qr.png") };
}

export function loadSecrets(dataDir: string): Secrets {
  return parseSecrets(readFileSync(join(dataDir, "secrets.json"), "utf8"));
}

export function parseSecrets(source: string): Secrets {
  return secretsSchema.parse(JSON.parse(source) as unknown);
}

/**
 * The named key when `api.token_key` is set, otherwise the only entry.
 * Startup calls this so a missing or ambiguous token never opens a socket.
 */
export function resolveApiToken(config: { api: { token_key?: string } }, secrets: Secrets): string {
  const tokens = secrets.api_tokens;
  const selected = config.api.token_key;
  if (selected) {
    const token = tokens[selected];
    if (!token) throw new Error(`api_tokens is missing key ${selected}`);
    return token;
  }
  const names = Object.keys(tokens);
  if (names.length === 0) throw new Error("api_tokens is empty");
  if (names.length !== 1) {
    throw new Error("api.token_key is required when api_tokens has more than one key");
  }
  const only = names[0];
  if (!only) throw new Error("api_tokens is empty");
  const token = tokens[only];
  if (!token) throw new Error("api_tokens is empty");
  return token;
}

/** Refuse to start when the secrets file is readable by anyone but the owner. */
export function assertSecretsMode(file: string): void {
  const mode = statSync(file).mode & 0o777;
  if (mode !== 0o600) {
    throw new Error("secrets.json must be mode 600");
  }
}

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}
