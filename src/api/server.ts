import { timingSafeEqual } from "node:crypto";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Bridge } from "../bridge.js";
import { handleSendFile } from "./send-file.js";
import { handleLegacyDownload, handleMediaContent } from "./media-content.js";

export function createApiServer(bridge: Bridge): ReturnType<typeof createHttpServer> {
  return createHttpServer((req, res) => {
    void handle(bridge, req, res);
  });
}

async function handle(bridge: Bridge, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const parts = url.pathname.split("/").filter(Boolean);
    if (req.method === "GET" && url.pathname === "/health") {
      const report = bridge.health();
      send(res, bridge.healthCode(), report);
      return;
    }
    const auth = authorize(req, bridge.token());
    if (auth !== "ok") {
      send(res, auth === "missing" ? 401 : 403, {
        error: auth === "missing" ? "missing token" : "forbidden",
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/accounts") {
      send(res, 200, { account: bridge.accountName(), state: bridge.clientState() });
      return;
    }
    if (parts[0] !== "v1") {
      send(res, 404, { error: "not found" });
      return;
    }
    const rest = accountRest(parts.slice(1), bridge.accountName());
    if (req.method === "GET" && rest[0] === "chats") {
      send(res, 200, { chats: bridge.listChats(url.searchParams.get("q") ?? "") });
      return;
    }
    if (req.method === "GET" && rest[0] === "polls" && rest.length <= 2) {
      const chat = url.searchParams.get("chat") ?? undefined;
      let chatId: string | undefined;
      if (chat) {
        const resolved = bridge.resolve(chat);
        if (!resolved.ok) {
          send(res, 400, resolved);
          return;
        }
        chatId = resolved.chatId;
      }
      if (rest.length === 2) {
        const poll = bridge.getPoll(decodeURIComponent(rest[1] ?? ""), chatId);
        if (!poll) {
          send(res, 404, { error: "poll not found" });
          return;
        }
        send(res, 200, { poll });
        return;
      }
      const since = url.searchParams.get("since") ?? undefined;
      send(res, 200, { polls: bridge.listPolls(chatId, since) });
      return;
    }
    if (req.method === "GET" && rest[0] === "messages") {
      const chat = url.searchParams.get("chat");
      if (!chat) {
        send(res, 400, { error: "missing chat" });
        return;
      }
      const resolved = bridge.resolve(chat);
      if (!resolved.ok) {
        send(res, 400, resolved);
        return;
      }
      send(res, 200, {
        messages: bridge.history({
          chatId: resolved.chatId,
          limit: numberParam(url.searchParams.get("limit"), 50),
          before: url.searchParams.get("before") ?? undefined,
          since: url.searchParams.get("since") ?? undefined,
        }),
      });
      return;
    }
    if (req.method === "POST" && rest[0] === "send-file") {
      await handleSendFile(bridge, req, res, url);
      return;
    }
    if (req.method === "POST" && rest[0] === "send") {
      const body = await readJson(req);
      if (Object.prototype.hasOwnProperty.call(body, "media_path")) {
        send(res, 400, { error: "media_path not supported; use /v1/send-file" });
        return;
      }
      const chat = stringField(body, "chat");
      if (!chat) {
        send(res, 400, { error: "missing chat" });
        return;
      }
      const resolved = bridge.resolve(chat);
      if (!resolved.ok) {
        send(res, 400, resolved);
        return;
      }
      const result = bridge.enqueue({
        chatId: resolved.chatId,
        text: stringField(body, "text"),
        replyTo: stringField(body, "reply_to"),
        mentions: stringList(body, "mentions"),
        noHold: body.no_hold === true,
      });
      if ("rejected" in result) {
        send(res, 409, { error: "shabbat" });
        return;
      }
      send(res, 202, result);
      return;
    }
    if (req.method === "GET" && rest[0] === "outbox" && rest.length === 1) {
      send(res, 200, { outbox: bridge.listOutbox(url.searchParams.get("status") ?? undefined) });
      return;
    }
    if (req.method === "DELETE" && rest[0] === "outbox" && rest[1]) {
      const cancelled = bridge.cancelOutbox(rest[1]);
      send(res, cancelled ? 200 : 404, { cancelled });
      return;
    }
    if (req.method === "POST" && rest[0] === "read") {
      const body = await readJson(req);
      const chat = stringField(body, "chat");
      const upTo = stringField(body, "up_to_id");
      if (!chat || !upTo) {
        send(res, 400, { error: "missing chat or message" });
        return;
      }
      const resolved = bridge.resolve(chat);
      if (!resolved.ok) {
        send(res, 400, resolved);
        return;
      }
      const read = await bridge.markRead(resolved.chatId, upTo);
      if (read === "shabbat") {
        send(res, 409, { error: "shabbat" });
        return;
      }
      send(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET" && rest[0] === "media" && rest[1] === "content" && rest.length === 2) {
      await handleMediaContent(bridge, req, res);
      return;
    }
    if (req.method === "POST" && rest[0] === "media" && rest[1] === "download") {
      const body = await readJson(req);
      await handleLegacyDownload(bridge, req, res, body);
      return;
    }
    if (req.method === "POST" && rest[0] === "pair") {
      try {
        const code = await bridge.pairingCode();
        send(res, 200, { code });
      } catch {
        send(res, 409, { error: "pairing unavailable" });
      }
      return;
    }
    if (req.method === "GET" && rest[0] === "qr") {
      send(res, 200, bridge.qrStatus());
      return;
    }
    if (req.method === "POST" && rest[0] === "relink") {
      const body = await readJson(req);
      if (body.confirm !== true) {
        send(res, 400, { error: "confirm required" });
        return;
      }
      await bridge.relink();
      send(res, 200, { ok: true });
      return;
    }
    send(res, 404, { error: "not found" });
  } catch {
    send(res, 500, { error: "request failed" });
  }
}

const ROUTE_HEADS = new Set([
  "chats",
  "messages",
  "polls",
  "send",
  "send-file",
  "outbox",
  "read",
  "media",
  "pair",
  "qr",
  "relink",
]);

/** `/v1/<account>/...` is the compatibility alias. A route name is never stripped. */
function accountRest(parts: string[], accountName: string): string[] {
  if (parts[0] === accountName && !ROUTE_HEADS.has(accountName)) return parts.slice(1);
  return parts;
}

function authorize(req: IncomingMessage, expected: string): "ok" | "missing" | "forbidden" {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return "missing";
  const presented = header.slice("Bearer ".length);
  if (presented.length === 0) return "missing";
  return tokensMatch(presented, expected) ? "ok" : "forbidden";
}

function tokensMatch(presented: string, expected: string): boolean {
  const left = Buffer.from(presented);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 1_000_000) throw new Error("body too large");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return parsed as Record<string, unknown>;
}

function stringField(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  return typeof value === "string" ? value : undefined;
}

function stringList(body: Record<string, unknown>, key: string): string[] | undefined {
  const value = body[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function numberParam(value: string | null, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, 200);
}
