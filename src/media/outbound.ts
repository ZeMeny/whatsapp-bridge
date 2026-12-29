import { fileTypeFromFile } from "file-type";
import type { MediaKind } from "../sessions/client.js";

export const OUTBOUND_KINDS = ["document", "image", "video", "audio"] as const;
export type OutboundKind = (typeof OUTBOUND_KINDS)[number];

export interface DetectedMedia {
  kind: OutboundKind;
  mimetype: string;
  filename?: string;
}

const EXTENSION_MIME: Record<string, string> = {
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".svg": "image/svg+xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".mp4": "video/mp4",
  ".3gp": "video/3gpp",
  ".3gpp": "video/3gpp",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
};

const MIME_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*(?:\s*;\s*[A-Za-z0-9!#$&^_.+-]+=(?:[A-Za-z0-9!#$&^_.+-]+|"[^"]*"))*$/;

export function isOutboundKind(value: string): value is OutboundKind {
  return (OUTBOUND_KINDS as readonly string[]).includes(value);
}

export function isValidMime(value: string): boolean {
  if (value.trim() === "" || hasControl(value)) return false;
  return MIME_PATTERN.test(value.trim());
}

/** Display name only. Disk names come from server-generated ids. */
export function sanitizeFilename(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const base = lastSegment(value);
  let cleaned = "";
  for (const char of base) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0 || code < 32 || code === 127 || (code >= 0x80 && code <= 0x9f)) continue;
    cleaned += char;
  }
  cleaned = cleaned.trim();
  cleaned = truncateUtf8(cleaned, 255);
  if (cleaned === "" || cleaned === "." || cleaned === "..") return "file";
  return cleaned;
}

export async function detectOutboundMedia(input: {
  path: string;
  filename?: string;
  as?: string;
  mime?: string;
}): Promise<DetectedMedia> {
  if (input.as !== undefined && !isOutboundKind(input.as)) {
    throw new Error("invalid as");
  }
  if (input.mime !== undefined && !isValidMime(input.mime)) {
    throw new Error("invalid mime");
  }
  const filename = sanitizeFilename(input.filename);
  const mimetype = await resolveMime(input.path, filename, input.mime);
  const kind = input.as && isOutboundKind(input.as) ? input.as : kindFromMime(mimetype);
  const detected: DetectedMedia = { kind, mimetype };
  if (filename !== undefined) detected.filename = filename;
  return detected;
}

async function resolveMime(
  path: string,
  filename: string | undefined,
  mime: string | undefined,
): Promise<string> {
  if (mime !== undefined) return mime.trim();
  try {
    const detected = await fileTypeFromFile(path);
    if (detected?.mime) return detected.mime;
  } catch {
    // Unreadable magic bytes fall through to the filename extension.
  }
  const ext = extensionOf(filename);
  if (ext && EXTENSION_MIME[ext]) return EXTENSION_MIME[ext];
  return "application/octet-stream";
}

function kindFromMime(mimetype: string): OutboundKind {
  const bare = mimetype.split(";")[0]?.trim().toLowerCase() ?? "";
  if (bare === "image/jpeg" || bare === "image/png") return "image";
  if (bare === "video/mp4" || bare === "video/3gpp") return "video";
  if (bare.startsWith("audio/")) return "audio";
  return "document";
}

function hasControl(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function lastSegment(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  const parts = normalized.split("/");
  return parts.at(-1) ?? "";
}

function extensionOf(filename: string | undefined): string | undefined {
  if (!filename) return undefined;
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return undefined;
  return filename.slice(dot).toLowerCase();
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let out = "";
  for (const char of value) {
    const next = out + char;
    if (Buffer.byteLength(next, "utf8") > maxBytes) break;
    out = next;
  }
  return out;
}

export type { MediaKind };
