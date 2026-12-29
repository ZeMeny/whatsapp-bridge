import type { IncomingMessage, ServerResponse } from "node:http";
import type { Bridge } from "../bridge.js";
import {
  DEFAULT_MAX_OUTBOUND_BYTES,
  StagingError,
  detectOutboundMedia,
  isOutboundKind,
  isValidMime,
  releaseUpload,
  removeStagedFile,
  reserveUpload,
  stageUpload,
} from "../media/outbound.js";

const SINGULAR = new Set([
  "chat",
  "caption",
  "filename",
  "as",
  "mime",
  "reply_to",
  "no_hold",
  "media_path",
]);

export async function handleSendFile(
  bridge: Bridge,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const parsed = parseSendFileQuery(req.url ?? "", url);
  if (!parsed.ok) {
    rejectEarly(req, res, 400, { error: parsed.error });
    return;
  }
  if (parsed.mediaPathPresent) {
    rejectEarly(req, res, 400, { error: "media_path not supported; use /v1/send-file" });
    return;
  }
  if (!parsed.chat) {
    rejectEarly(req, res, 400, { error: "missing chat" });
    return;
  }
  const resolved = bridge.resolve(parsed.chat);
  if (!resolved.ok) {
    rejectEarly(req, res, 400, resolved);
    return;
  }
  if (parsed.as !== undefined && !isOutboundKind(parsed.as)) {
    rejectEarly(req, res, 400, { error: "invalid as" });
    return;
  }
  if (parsed.mime !== undefined && !isValidMime(parsed.mime)) {
    rejectEarly(req, res, 400, { error: "invalid mime" });
    return;
  }
  if (!isOctetStream(req.headers["content-type"])) {
    rejectEarly(req, res, 400, { error: "content-type must be application/octet-stream" });
    return;
  }
  const maxBytes = bridge.maxOutboundBytes();
  const declared = contentLength(req);
  if (declared !== undefined && declared > maxBytes) {
    rejectEarly(req, res, 413, { error: "file too large", max_bytes: maxBytes });
    return;
  }

  const id = bridge.reserveOutboxId();
  reserveUpload(id);
  const abort = new AbortController();
  const onAbort = (): void => abort.abort();
  req.on("aborted", onAbort);
  req.on("close", () => {
    if (!req.complete) abort.abort();
  });
  try {
    const staged = await stageUpload({
      dataDir: bridge.dataDirectory(),
      id,
      maxBytes,
      contentLength: declared,
      source: req,
      signal: abort.signal,
    });
    const detected = await detectOutboundMedia({
      path: staged.path,
      filename: parsed.filename,
      as: parsed.as,
      mime: parsed.mime,
    });
    const media = {
      kind: detected.kind,
      mimetype: detected.mimetype,
      size: staged.size,
      ...(detected.filename !== undefined ? { filename: detected.filename } : {}),
    };
    try {
      const result = bridge.enqueue({
        id,
        chatId: resolved.chatId,
        text: parsed.caption,
        replyTo: parsed.replyTo,
        mentions: parsed.mentions,
        mediaPath: staged.path,
        mediaJson: media,
        noHold: parsed.noHold,
      });
      if ("rejected" in result) {
        await removeStagedFile(bridge.dataDirectory(), id);
        sendJson(res, 409, { error: "shabbat" });
        return;
      }
      sendJson(res, 202, { id: result.id, status: result.status, media });
    } catch {
      await removeStagedFile(bridge.dataDirectory(), id);
      sendJson(res, 500, { error: "request failed" });
    } finally {
      releaseUpload(id);
    }
  } catch (error) {
    bridge.releaseOutboxId(id);
    releaseUpload(id);
    await removeStagedFile(bridge.dataDirectory(), id);
    if (error instanceof StagingError) {
      if (error.status === 413) {
        rejectEarly(req, res, 413, {
          error: "file too large",
          max_bytes: error.maxBytes ?? maxBytes,
        });
        return;
      }
      if (error.status === 400) {
        rejectEarly(req, res, 400, {
          error: error.message === "empty file" ? "empty file" : "upload aborted",
        });
        return;
      }
      sendJson(res, 507, { error: "staging unavailable" });
      return;
    }
    sendJson(res, 500, { error: "request failed" });
  } finally {
    req.off("aborted", onAbort);
  }
}

interface ParsedQuery {
  ok: true;
  chat?: string;
  caption?: string;
  filename?: string;
  as?: string;
  mime?: string;
  replyTo?: string;
  mentions?: string[];
  noHold?: boolean;
  mediaPathPresent: boolean;
}

function parseSendFileQuery(rawUrl: string, url: URL): ParsedQuery | { ok: false; error: string } {
  const query = rawUrl.includes("?") ? rawUrl.slice(rawUrl.indexOf("?") + 1) : "";
  if (!strictQuery(query)) return { ok: false, error: "malformed query" };
  const counts = new Map<string, number>();
  for (const part of query.split("&")) {
    if (part === "") continue;
    const key = decodeComponent(part.split("=")[0] ?? "");
    if (key === undefined) return { ok: false, error: "malformed query" };
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const key of SINGULAR) {
    if ((counts.get(key) ?? 0) > 1) return { ok: false, error: "duplicate parameter" };
  }
  const mentions = url.searchParams.getAll("mention");
  if (mentions.some((item) => item.trim() === "")) return { ok: false, error: "invalid mention" };
  const noHoldRaw = url.searchParams.get("no_hold");
  if (noHoldRaw !== null && noHoldRaw !== "true" && noHoldRaw !== "false") {
    return { ok: false, error: "invalid no_hold" };
  }
  return {
    ok: true,
    chat: url.searchParams.get("chat") ?? undefined,
    caption: url.searchParams.get("caption") ?? undefined,
    filename: url.searchParams.has("filename")
      ? (url.searchParams.get("filename") ?? "")
      : undefined,
    as: url.searchParams.get("as") ?? undefined,
    mime: url.searchParams.get("mime") ?? undefined,
    replyTo: url.searchParams.get("reply_to") ?? undefined,
    mentions: mentions.length > 0 ? mentions : undefined,
    noHold: noHoldRaw === "true",
    mediaPathPresent: url.searchParams.has("media_path"),
  };
}

function strictQuery(query: string): boolean {
  for (let i = 0; i < query.length; i += 1) {
    if (query[i] !== "%") continue;
    const hex = query.slice(i + 1, i + 3);
    if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return false;
    i += 2;
  }
  try {
    decodeURIComponent(query.replace(/\+/g, "%20"));
  } catch {
    return false;
  }
  return true;
}

function decodeComponent(value: string): string | undefined {
  try {
    return decodeURIComponent(value.replace(/\+/g, "%20"));
  } catch {
    return undefined;
  }
}

function isOctetStream(value: string | undefined): boolean {
  if (!value) return false;
  const bare = value.split(";")[0]?.trim().toLowerCase();
  return bare === "application/octet-stream";
}

function contentLength(req: IncomingMessage): number | undefined {
  const raw = req.headers["content-length"];
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) return undefined;
  return parsed;
}

function rejectEarly(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  req.resume();
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    connection: "close",
  });
  res.end(payload);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}

export { DEFAULT_MAX_OUTBOUND_BYTES };
