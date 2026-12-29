import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManualClock } from "../src/clock.js";
import type { InboundMessage } from "../src/sessions/client.js";

const dirs: string[] = [];

export async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "wab-"));
  dirs.push(dir);
  return dir;
}

export async function cleanupDirs(): Promise<void> {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

export async function writeBridgeFiles(
  dir: string,
  options?: {
    port?: number;
    ignore?: string[];
    autoDownload?: string[];
    shabbat?: boolean;
    directory?: boolean;
    replyHint?: string;
    sendTimeoutMs?: number;
    maxOutboundBytes?: number;
    mediaSendTimeoutMs?: number;
  },
): Promise<void> {
  const yaml = `
api: { host: 127.0.0.1, port: ${options?.port ?? 0} }
timezone: Asia/Jerusalem # window tests pass this zone in on purpose
account:
  name: main
  phone: "+972500000000"
  session_dir: accounts/main/auth
shabbat:
  enabled: ${options?.shabbat === false ? "false" : "true"}
  source:
    provider: hebcal
    calendar_url: "https://www.hebcal.com/hebcal"
    geonameid: 900000001
    israel: true
    havdalah: tzeit
  start_time: "12:00"
  fallback_end: { weekday: sat, time: "21:00" }
  cache_path: shabbat-cache.json
  refresh: weekly
  inbound_wake: hold
routing:
  default: assistant
  chats:
    - name: "Example Group"
      bot: notes
      mode: all
  ignore_chats: [${(options?.ignore ?? []).map((chat) => JSON.stringify(chat)).join(", ")}]
media:
  default: metadata_only
  auto_download: [${(options?.autoDownload ?? []).map((chat) => JSON.stringify(chat)).join(", ")}]
  retention_days: 30${options?.maxOutboundBytes !== undefined ? `\n  max_outbound_bytes: ${options.maxOutboundBytes}` : ""}
retention:
  text: forever
debounce: { quiet_sec: 20, max_wait_sec: 90 }
rate_limit: { per_minute: 6, min_gap_sec: 4, typing: true }
${
  options?.sendTimeoutMs !== undefined || options?.mediaSendTimeoutMs !== undefined
    ? `outbox: {${options?.sendTimeoutMs !== undefined ? ` send_timeout_ms: ${options.sendTimeoutMs}` : ""}${
        options?.sendTimeoutMs !== undefined && options?.mediaSendTimeoutMs !== undefined ? "," : ""
      }${options?.mediaSendTimeoutMs !== undefined ? ` media_send_timeout_ms: ${options.mediaSendTimeoutMs}` : ""} }\n`
    : ""
}chat_aliases: { group: "Example Group" }
${options?.replyHint ? `webhook:\n  reply_hint: ${JSON.stringify(options.replyHint)}\n` : ""}`;
  await writeFile(join(dir, "config.yaml"), yaml);
  await writeFile(
    join(dir, "secrets.json"),
    JSON.stringify({
      webhooks: {
        assistant: {
          url: "https://example.invalid/webhook/assistant",
          headers: { Authorization: "secret-assistant" },
        },
        notes: {
          url: "https://example.invalid/webhook/notes",
          headers: { Authorization: "secret-notes" },
        },
      },
      api_tokens: { assistant: "test-token" },
    }),
  );
  await chmod(join(dir, "secrets.json"), 0o600);
  if (options?.directory === false) return;
  await writeFile(
    join(dir, "chat-directory.json"),
    JSON.stringify(
      {
        "120363012345678901@g.us": "Example Group",
        "972501234567@s.whatsapp.net": "Ada",
        "111@s.whatsapp.net": "Twins",
        "222@s.whatsapp.net": "Twins",
      },
      null,
      2,
    ),
  );
}

export function mondayClock(): ManualClock {
  return new ManualClock(Date.parse("2026-11-23T09:00:00+02:00"));
}

export function fridayClock(): ManualClock {
  return new ManualClock(Date.parse("2026-11-20T12:01:00+02:00"));
}

export async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function inbound(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: "3EB0A1B2C3D4",
    chatId: "972501234567@s.whatsapp.net",
    timestamp: "2026-11-23T07:00:00.000Z",
    fromMe: false,
    kind: "message",
    sender: { id: "972501234567@s.whatsapp.net", phone: "+972501234567", name: "Ada" },
    text: "Can I swap with Sam this week?",
    ...overrides,
  };
}

export function novemberFeed(): {
  items: { date: string; category: string; yomtov?: boolean; title?: string }[];
} {
  return {
    items: [
      { title: "candles", date: "2026-11-20T16:18:00+02:00", category: "candles" },
      { title: "havdalah", date: "2026-11-21T17:17:00+02:00", category: "havdalah" },
    ],
  };
}

export function fetchFeed(feed: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(feed), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
}
