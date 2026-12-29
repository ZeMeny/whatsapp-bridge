import { fileTypeFromBuffer } from "file-type";
import type { MediaKind } from "../sessions/client.js";

const KIND_EXTENSION: Record<MediaKind, string> = {
  image: ".jpg",
  audio: ".ogg",
  video: ".mp4",
  sticker: ".webp",
  document: ".bin",
};

const MIME_EXTENSION: Record<string, string> = {
  "text/plain": ".txt",
  "text/csv": ".csv",
  "application/json": ".json",
  "application/xml": ".xml",
  "application/yaml": ".yaml",
  "text/markdown": ".md",
  "image/svg+xml": ".svg",
  "text/html": ".html",
  "application/pdf": ".pdf",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/zip": ".zip",
  "application/gzip": ".gz",
  "application/x-tar": ".tar",
  "application/x-7z-compressed": ".7z",
  "application/vnd.rar": ".rar",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "video/mp4": ".mp4",
  "video/3gpp": ".3gp",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/ogg": ".ogg",
  "audio/wav": ".wav",
  "audio/mp4": ".m4a",
  "audio/aac": ".aac",
  "audio/flac": ".flac",
};

const BIDI = new Set([
  0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
]);

/** Last path segment with control, bidi, and separator characters removed. */
export function sanitizeInboundFilename(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const base = lastSegment(value);
  let cleaned = "";
  for (const char of base) {
    const code = char.codePointAt(0) ?? 0;
    if (isUnsafeNameChar(code)) continue;
    cleaned += char;
  }
  cleaned = cleaned.trim();
  cleaned = truncateUtf8(cleaned, 255);
  if (cleaned === "" || cleaned === "." || cleaned === "..") return undefined;
  return cleaned;
}

export function responseFilename(input: {
  filename?: string;
  kind: MediaKind;
  messageId: string;
  mimetype?: string;
  prefix?: Uint8Array;
}): string {
  const sanitized = sanitizeInboundFilename(input.filename);
  if (sanitized) return sanitized;
  const safeId = input.messageId.replace(/[^A-Za-z0-9_-]/g, "_") || "file";
  return `${input.kind}-${safeId}${extensionFor(input)}`;
}

export function contentDisposition(filename: string): string {
  const ascii = asciiFallback(filename);
  const encoded = rfc5987(filename);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export async function detectPrefixExtension(prefix: Uint8Array): Promise<string | undefined> {
  try {
    const detected = await fileTypeFromBuffer(prefix);
    if (!detected?.mime) return undefined;
    return MIME_EXTENSION[detected.mime];
  } catch {
    return undefined;
  }
}

function extensionFor(input: { kind: MediaKind; mimetype?: string; prefix?: Uint8Array }): string {
  const mime = input.mimetype?.split(";")[0]?.trim().toLowerCase();
  if (mime && MIME_EXTENSION[mime]) return MIME_EXTENSION[mime];
  return KIND_EXTENSION[input.kind];
}

export async function responseFilenameAsync(input: {
  filename?: string;
  kind: MediaKind;
  messageId: string;
  mimetype?: string;
  prefix?: Uint8Array;
}): Promise<string> {
  const sanitized = sanitizeInboundFilename(input.filename);
  if (sanitized) return sanitized;
  const safeId = input.messageId.replace(/[^A-Za-z0-9_-]/g, "_") || "file";
  const mime = input.mimetype?.split(";")[0]?.trim().toLowerCase();
  if (mime && MIME_EXTENSION[mime]) return `${input.kind}-${safeId}${MIME_EXTENSION[mime]}`;
  if (input.prefix) {
    const detected = await detectPrefixExtension(input.prefix);
    if (detected) return `${input.kind}-${safeId}${detected}`;
  }
  return `${input.kind}-${safeId}${KIND_EXTENSION[input.kind]}`;
}

function asciiFallback(filename: string): string {
  const sanitized = sanitizeInboundFilename(filename) ?? "file";
  let out = "";
  for (const char of sanitized) {
    const code = char.codePointAt(0) ?? 0;
    if (code > 127 || char === '"' || char === "\\" || isUnsafeNameChar(code) || code < 32) {
      out += "_";
    } else {
      out += char;
    }
  }
  return out === "" ? "file" : out;
}

function rfc5987(value: string): string {
  let out = "";
  for (const char of value) {
    if (/^[A-Za-z0-9!#$&+\-.^_`|~]$/.test(char)) out += char;
    else {
      for (const byte of Buffer.from(char, "utf8")) {
        out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      }
    }
  }
  return out;
}

function lastSegment(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  return normalized.split("/").at(-1) ?? "";
}

function isUnsafeNameChar(code: number): boolean {
  return (
    code < 32 ||
    code === 127 ||
    (code >= 0x80 && code <= 0x9f) ||
    BIDI.has(code) ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const ext = extensionOf(value);
  const budget = ext ? maxBytes - Buffer.byteLength(ext, "utf8") : maxBytes;
  const stem = ext ? value.slice(0, value.length - ext.length) : value;
  let out = "";
  for (const char of stem) {
    const next = out + char;
    if (Buffer.byteLength(next, "utf8") > Math.max(budget, 0)) break;
    out = next;
  }
  return `${out}${ext ?? ""}`;
}

function extensionOf(filename: string): string | undefined {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return undefined;
  const ext = filename.slice(dot);
  if (Buffer.byteLength(ext, "utf8") > 16) return undefined;
  return ext;
}
