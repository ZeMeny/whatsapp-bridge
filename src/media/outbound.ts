import { constants } from "node:fs";
import { rmSync } from "node:fs";
import {
  lstat,
  open,
  readdir,
  realpath,
  rename,
  rm,
  statfs,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { OutboxMediaMeta } from "../storage/db.js";
import { fileTypeFromFile } from "file-type";
import { ensurePrivateDir } from "../permissions.js";
import type { MediaKind } from "../sessions/client.js";

export const OUTBOUND_KINDS = ["document", "image", "video", "audio"] as const;
export type OutboundKind = (typeof OUTBOUND_KINDS)[number];
export const DEFAULT_MAX_OUTBOUND_BYTES = 50 * 1024 * 1024;

const reservations = new Set<string>();

export class StagingError extends Error {
  readonly status: 400 | 413 | 507;
  readonly maxBytes?: number;

  constructor(status: 400 | 413 | 507, message: string, maxBytes?: number) {
    super(message);
    this.name = "StagingError";
    this.status = status;
    if (maxBytes !== undefined) this.maxBytes = maxBytes;
  }
}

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

export function outboundDir(dataDir: string): string {
  return resolve(dataDir, "media", "outbound");
}

export function outboundFilePath(dataDir: string, id: string): string {
  return join(outboundDir(dataDir), id);
}

export function reserveUpload(id: string): void {
  reservations.add(id);
}

export function releaseUpload(id: string): void {
  reservations.delete(id);
}

export function reservedUploads(): ReadonlySet<string> {
  return reservations;
}

export async function ensureOutboundDir(dataDir: string): Promise<string> {
  const mediaDir = resolve(dataDir, "media");
  await refuseSymlinkDir(mediaDir);
  await ensurePrivateDir(mediaDir);
  await refuseSymlinkDir(mediaDir);
  const directory = outboundDir(dataDir);
  try {
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new StagingError(507, "staging unavailable");
    }
  } catch (error) {
    if (error instanceof StagingError) throw error;
    if (!isMissing(error)) throw mapStagingError(error);
  }
  await ensurePrivateDir(directory);
  const again = await lstat(directory);
  if (again.isSymbolicLink() || !again.isDirectory()) {
    throw new StagingError(507, "staging unavailable");
  }
  return directory;
}

export async function stageUpload(options: {
  dataDir: string;
  id: string;
  maxBytes: number;
  source: AsyncIterable<Uint8Array>;
  contentLength?: number;
  signal?: AbortSignal;
  availableBytes?: () => Promise<number>;
  writeChunk?: (handle: FileHandle, chunk: Uint8Array) => Promise<void>;
}): Promise<{ path: string; size: number }> {
  if (options.contentLength !== undefined && options.contentLength > options.maxBytes) {
    throw new StagingError(413, "file too large", options.maxBytes);
  }
  const directory = await ensureOutboundDir(options.dataDir);
  const needed = options.contentLength !== undefined ? options.contentLength : 1;
  const available = options.availableBytes
    ? await options.availableBytes()
    : await freeBytes(directory);
  if (needed > available) throw new StagingError(507, "staging unavailable");

  const partPath = join(directory, `${options.id}.part`);
  const finalPath = outboundFilePath(options.dataDir, options.id);
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      partPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    await handle.chmod(0o600);
    let size = 0;
    for await (const chunk of options.source) {
      if (options.signal?.aborted) throw new StagingError(400, "upload aborted");
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > options.maxBytes) throw new StagingError(413, "file too large", options.maxBytes);
      if (options.writeChunk) await options.writeChunk(handle, buffer);
      else await writeAll(handle, buffer);
    }
    if (options.signal?.aborted) throw new StagingError(400, "upload aborted");
    if (size === 0) throw new StagingError(400, "empty file");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(partPath, finalPath);
    return { path: finalPath, size };
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // The partial file is removed below.
      }
    }
    await rm(partPath, { force: true });
    await rm(finalPath, { force: true });
    if (error instanceof StagingError) throw error;
    throw mapStagingError(error);
  }
}

export async function inspectOutboundMedia(
  dataDir: string | undefined,
  row: { id: string; mediaPath?: string; mediaJson?: OutboxMediaMeta },
): Promise<
  | { ok: true; path: string; size: number; meta: OutboxMediaMeta }
  | { ok: false; reason: "media path not allowed" | "media file missing" }
> {
  if (!dataDir || row.mediaPath === undefined) {
    return { ok: false, reason: "media file missing" };
  }
  const staging = outboundDir(dataDir);
  const expected = outboundFilePath(dataDir, row.id);
  const lexical = resolve(row.mediaPath);
  if (lexical !== expected || basename(lexical) !== row.id || lexical.endsWith(".part")) {
    return { ok: false, reason: "media path not allowed" };
  }
  let stagingReal: string;
  try {
    const stagingInfo = await lstat(staging);
    if (stagingInfo.isSymbolicLink() || !stagingInfo.isDirectory()) {
      return { ok: false, reason: "media path not allowed" };
    }
    stagingReal = await realpath(staging);
  } catch {
    return { ok: false, reason: "media file missing" };
  }
  let info;
  try {
    info = await lstat(lexical);
  } catch {
    return { ok: false, reason: "media file missing" };
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return { ok: false, reason: "media path not allowed" };
  }
  let fileReal: string;
  try {
    fileReal = await realpath(lexical);
  } catch {
    return { ok: false, reason: "media file missing" };
  }
  if (fileReal !== join(stagingReal, row.id)) {
    return { ok: false, reason: "media path not allowed" };
  }
  if (info.size <= 0 || !row.mediaJson) {
    return { ok: false, reason: "media file missing" };
  }
  try {
    const handle = await open(fileReal, "r");
    await handle.close();
  } catch {
    return { ok: false, reason: "media file missing" };
  }
  return { ok: true, path: fileReal, size: info.size, meta: row.mediaJson };
}

let sweepChain: Promise<void> = Promise.resolve();

export type OutboundKeepCheck = (id: string) => boolean;

export async function sweepOutboundMedia(
  dataDir: string,
  keepId: OutboundKeepCheck,
): Promise<void> {
  const run = sweepChain.then(() => sweepOutboundOnce(dataDir, keepId));
  sweepChain = run.catch(() => undefined);
  await run;
}

async function sweepOutboundOnce(dataDir: string, keepId: OutboundKeepCheck): Promise<void> {
  const directory = outboundDir(dataDir);
  let entries;
  try {
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) return;
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      await unlink(path);
      continue;
    }
    const id = entry.name.endsWith(".part") ? entry.name.slice(0, -".part".length) : entry.name;
    if (shouldKeep(id, keepId)) continue;
    // Recheck reservation and row state immediately before delete.
    if (shouldKeep(id, keepId)) continue;
    await rm(path, { force: true });
  }
}

function shouldKeep(id: string, keepId: OutboundKeepCheck): boolean {
  return reservations.has(id) || keepId(id);
}

export async function removeStagedFile(dataDir: string, id: string): Promise<void> {
  await rm(outboundFilePath(dataDir, id), { force: true });
  await rm(join(outboundDir(dataDir), `${id}.part`), { force: true });
}

/** Delete only the server-derived staged path. Never follow a stored legacy media_path. */
export function removeStagedFileSync(dataDir: string, id: string): void {
  rmSync(outboundFilePath(dataDir, id), { force: true });
  rmSync(join(outboundDir(dataDir), `${id}.part`), { force: true });
}

async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.length) {
    const written = await handle.write(chunk, offset, chunk.length - offset);
    offset += written.bytesWritten;
  }
}

async function freeBytes(directory: string): Promise<number> {
  const info = await statfs(directory);
  return Number(info.bavail) * Number(info.bsize);
}

function mapStagingError(error: unknown): StagingError {
  const code = errorCode(error);
  if (code === "ENOSPC" || code === "EDQUOT" || code === "EACCES" || code === "EPERM") {
    return new StagingError(507, "staging unavailable");
  }
  return new StagingError(507, "staging unavailable");
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isMissing(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

async function refuseSymlinkDir(directory: string): Promise<void> {
  try {
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new StagingError(507, "staging unavailable");
    }
  } catch (error) {
    if (error instanceof StagingError) throw error;
    if (!isMissing(error)) throw mapStagingError(error);
  }
}

export type { MediaKind };
