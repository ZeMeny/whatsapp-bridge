import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import type { Bridge } from "../bridge.js";
import { isValidMime } from "../media/outbound.js";
import { InboundMediaError } from "../media/inbound.js";
import { contentDisposition, responseFilenameAsync } from "../media/inbound-names.js";

const ALLOWED = new Set(["chat", "id", "allow_view_once"]);
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export async function handleMediaContent(
  bridge: Bridge,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const parsed = parseMediaQuery(req.url ?? "");
  if (!parsed.ok) {
    sendJson(res, 400, { error: parsed.error });
    return;
  }
  const resolved = bridge.resolve(parsed.chat);
  if (!resolved.ok) {
    sendJson(res, 400, resolved);
    return;
  }
  try {
    const abort = new AbortController();
    const onReqClose = (): void => abort.abort();
    req.on("close", onReqClose);
    res.on("close", onReqClose);
    if (req.aborted || req.destroyed) abort.abort();
    const retrieved = await bridge.retrieveMedia({
      chatId: resolved.chatId,
      id: parsed.id,
      allowViewOnce: parsed.allowViewOnce,
      signal: abort.signal,
    });
    req.off("close", onReqClose);
    res.off("close", onReqClose);
    const prefix = Buffer.alloc(16);
    await retrieved.handle.read(prefix, 0, 16, 0);
    const filename = await responseFilenameAsync({
      filename: retrieved.filename,
      kind: retrieved.kind,
      messageId: parsed.id,
      mimetype: retrieved.mimetype,
      prefix,
    });
    const mime =
      retrieved.mimetype && isValidMime(retrieved.mimetype)
        ? retrieved.mimetype
        : "application/octet-stream";
    res.writeHead(200, {
      "content-type": mime,
      "content-length": String(retrieved.size),
      "content-disposition": contentDisposition(filename),
      "x-media-kind": retrieved.kind,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    const stream = retrieved.handle.createReadStream({ autoClose: false, start: 0 });
    const onClose = (): void => {
      if (!res.writableFinished) stream.destroy();
    };
    res.on("close", onClose);
    const cap = retrieved.restricted
      ? setTimeout(() => {
          stream.destroy();
          res.destroy();
        }, 300_000)
      : undefined;
    try {
      await pipeline(stream, res);
    } catch {
      if (!res.headersSent) sendJson(res, 500, { error: "request failed" });
      else res.destroy();
    } finally {
      if (cap) clearTimeout(cap);
      res.off("close", onClose);
      stream.destroy();
      await retrieved.handle.close();
      retrieved.releaseHold();
    }
  } catch (error) {
    sendMediaError(res, error);
  }
}

export async function handleLegacyDownload(
  bridge: Bridge,
  req: IncomingMessage,
  res: ServerResponse,
  body: Record<string, unknown>,
): Promise<void> {
  if (hasPathField(body) || hasPathQuery(req.url ?? "")) {
    sendJson(res, 400, { error: "invalid request" });
    return;
  }
  const chat = typeof body.chat === "string" ? body.chat : undefined;
  const id = typeof body.id === "string" ? body.id : undefined;
  if (!chat || !id) {
    sendJson(res, 400, { error: "missing chat or message" });
    return;
  }
  if (forbiddenChars(chat) || forbiddenChars(id) || !ID_PATTERN.test(id)) {
    sendJson(res, 400, { error: "invalid request" });
    return;
  }
  if (Buffer.byteLength(chat, "utf8") > 256) {
    sendJson(res, 400, { error: "invalid request" });
    return;
  }
  const resolved = bridge.resolve(chat);
  if (!resolved.ok) {
    sendJson(res, 400, resolved);
    return;
  }
  try {
    const retrieved = await bridge.retrieveMedia({
      chatId: resolved.chatId,
      id,
      allowViewOnce: false,
    });
    await retrieved.handle.close();
    retrieved.releaseHold();
    sendJson(res, 200, { path: retrieved.path });
  } catch (error) {
    sendMediaError(res, error);
  }
}

export function parseMediaQuery(
  url: string,
): { ok: true; chat: string; id: string; allowViewOnce: boolean } | { ok: false; error: string } {
  const qIndex = url.indexOf("?");
  const raw = qIndex >= 0 ? url.slice(qIndex + 1) : "";
  if (raw === "") return { ok: false, error: "missing chat or id" };
  const seen = new Map<string, string>();
  for (const part of raw.split("&")) {
    if (part === "") return { ok: false, error: "invalid query" };
    const eq = part.indexOf("=");
    const rawKey = eq >= 0 ? part.slice(0, eq) : part;
    const rawValue = eq >= 0 ? part.slice(eq + 1) : "";
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, " "));
      value = decodeURIComponent(rawValue.replace(/\+/g, " "));
    } catch {
      return { ok: false, error: "invalid query" };
    }
    if (!ALLOWED.has(key)) return { ok: false, error: "invalid query" };
    if (seen.has(key)) return { ok: false, error: "invalid query" };
    if (value === "") return { ok: false, error: "invalid query" };
    if (forbiddenChars(key) || forbiddenChars(value)) return { ok: false, error: "invalid query" };
    seen.set(key, value);
  }
  const chat = seen.get("chat");
  const id = seen.get("id");
  if (!chat || !id) return { ok: false, error: "missing chat or id" };
  if (Buffer.byteLength(chat, "utf8") > 256 || !ID_PATTERN.test(id)) {
    return { ok: false, error: "invalid query" };
  }
  const flag = seen.get("allow_view_once");
  if (flag !== undefined && flag !== "0" && flag !== "1") {
    return { ok: false, error: "invalid query" };
  }
  return { ok: true, chat, id, allowViewOnce: flag === "1" };
}

function forbiddenChars(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || code === 127 || (code >= 0x80 && code <= 0x9f)) return true;
    if (
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}

function hasPathField(body: Record<string, unknown>): boolean {
  return ["path", "media_path", "mediaPath"].some((key) =>
    Object.prototype.hasOwnProperty.call(body, key),
  );
}

function hasPathQuery(url: string): boolean {
  return /(?:\?|&)(?:path|media_path|mediaPath)=/.test(url);
}

function sendMediaError(res: ServerResponse, error: unknown): void {
  if (error instanceof InboundMediaError) {
    const body: Record<string, unknown> = { error: error.message };
    if (error.code) body.code = error.code;
    if (error.maxBytes !== undefined) {
      body.error = "file too large";
      body.max_bytes = error.maxBytes;
    }
    sendJson(res, error.status, body);
    return;
  }
  sendJson(res, 500, { error: "request failed" });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}
