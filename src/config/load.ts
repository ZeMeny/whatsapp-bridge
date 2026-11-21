import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const configSchema = z.object({
  api: z.object({
    host: z.string(),
    port: z.number().int().nonnegative(),
  }),
  timezone: z.string(),
  account: z.object({
    name: z.string(),
    phone: z.string(),
    session_dir: z.string(),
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
  chat_aliases: z.record(z.string(), z.string()),
});

const secretsSchema = z.object({
  webhooks: z.record(
    z.string(),
    z.object({
      url: z.string(),
      headers: z.record(z.string(), z.string()),
    }),
  ),
  api_tokens: z.object({
    eliezer: z.string().min(1),
  }),
});

export type AppConfig = z.infer<typeof configSchema>;
export type Secrets = z.infer<typeof secretsSchema>;

export function loadConfig(dataDir: string): AppConfig {
  return parseConfig(readFileSync(join(dataDir, "config.yaml"), "utf8"));
}

export function parseConfig(source: string): AppConfig {
  return configSchema.parse(parse(source));
}

export function loadSecrets(dataDir: string): Secrets {
  return secretsSchema.parse(JSON.parse(readFileSync(join(dataDir, "secrets.json"), "utf8")));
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
