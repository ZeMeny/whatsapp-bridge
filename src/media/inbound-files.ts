import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, rename, statfs, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDir } from "../permissions.js";

export class InboundFileError extends Error {
  readonly status: 400 | 403 | 404 | 413 | 502 | 504 | 507;
  readonly code?: string;
  readonly maxBytes?: number;

  constructor(
    status: 400 | 403 | 404 | 413 | 502 | 504 | 507,
    message: string,
    code?: string,
    maxBytes?: number,
  ) {
    super(message);
    this.name = "InboundFileError";
    this.status = status;
    if (code !== undefined) this.code = code;
    if (maxBytes !== undefined) this.maxBytes = maxBytes;
  }
}

export interface StagedDownload {
  mediaDir: string;
  chatId: string;
  chatDir: string;
  partPath: string;
  size: number;
  sha256: Buffer;
}

export interface OpenedCache {
  handle: FileHandle;
  size: number;
  path: string;
}

export function deriveChatDir(chatId: string): string {
  const derived = chatId.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (
    derived === "" ||
    derived === "." ||
    derived === ".." ||
    derived === "outbound" ||
    Buffer.byteLength(derived, "utf8") > 255
  ) {
    throw new InboundFileError(400, "invalid chat");
  }
  return derived;
}

export function deriveV2Name(account: string, chatId: string, messageId: string): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([account, chatId, messageId]))
    .digest("hex");
  return `v2-${hash}.media`;
}

export function deriveLegacyName(messageId: string, filename?: string): string {
  if (!isSafeComponent(messageId)) {
    throw new InboundFileError(400, "invalid message id");
  }
  const safeName = (filename ?? "file").replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${messageId}-${safeName}`;
}

export function isSafeComponent(value: string): boolean {
  return (
    value !== "" &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes("\0")
  );
}

export async function ensureChatDir(mediaDir: string, chatId: string): Promise<string> {
  await refuseUnsafeDir(mediaDir, false);
  await ensurePrivateDir(mediaDir);
  await refuseUnsafeDir(mediaDir, true);
  const chatDirName = deriveChatDir(chatId);
  const chatDir = join(mediaDir, chatDirName);
  try {
    const info = await lstat(chatDir);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new InboundFileError(403, "unsafe path", "unsafe_path");
    }
  } catch (error) {
    if (error instanceof InboundFileError) throw error;
    if (!isMissing(error)) throw mapLocal();
  }
  await ensurePrivateDir(chatDir);
  await refuseUnsafeDir(chatDir, true);
  const mediaReal = await realpath(mediaDir);
  const chatReal = await realpath(chatDir);
  if (chatReal !== join(mediaReal, chatDirName)) {
    throw new InboundFileError(403, "unsafe path", "unsafe_path");
  }
  const outbound = join(mediaReal, "outbound");
  if (chatReal === outbound || chatReal.startsWith(`${outbound}/`)) {
    throw new InboundFileError(400, "invalid chat");
  }
  return chatDir;
}

export async function openCachedFile(
  mediaDir: string,
  chatId: string,
  name: string,
): Promise<OpenedCache> {
  if (!isSafeComponent(name)) throw new InboundFileError(400, "invalid path");
  const chatDirName = deriveChatDir(chatId);
  await refuseUnsafeDir(mediaDir, true);
  const chatDir = join(mediaDir, chatDirName);
  await refuseUnsafeDir(chatDir, true);
  const mediaReal = await realpath(mediaDir);
  const chatReal = await realpath(chatDir);
  if (chatReal !== join(mediaReal, chatDirName)) {
    throw new InboundFileError(403, "unsafe path", "unsafe_path");
  }
  const outbound = join(mediaReal, "outbound");
  if (chatReal === outbound || chatReal.startsWith(`${outbound}/`)) {
    throw new InboundFileError(400, "invalid chat");
  }
  const file = join(chatDir, name);
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if (isMissing(error)) throw new InboundFileError(404, "not found");
    throw mapLocal();
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new InboundFileError(403, "unsafe path", "unsafe_path");
  }
  const fileReal = await realpath(file);
  if (fileReal !== join(chatReal, name)) {
    throw new InboundFileError(403, "unsafe path", "unsafe_path");
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close();
      throw new InboundFileError(403, "unsafe path", "unsafe_path");
    }
    return { handle, size: stat.size, path: file };
  } catch (error) {
    try {
      await handle.close();
    } catch {
      // Already closed.
    }
    throw error;
  }
}

export async function stageDownload(options: {
  mediaDir: string;
  chatId: string;
  maxBytes: number;
  source: AsyncIterable<Uint8Array>;
  declaredSize?: number;
  expectedSha256?: Buffer;
  availableBytes?: () => Promise<number>;
  partName?: string;
  signal?: AbortSignal;
}): Promise<StagedDownload> {
  if (options.declaredSize !== undefined && options.declaredSize > options.maxBytes) {
    throw new InboundFileError(413, "file too large", undefined, options.maxBytes);
  }
  const chatDir = await ensureChatDir(options.mediaDir, options.chatId);
  const needed = options.declaredSize !== undefined ? options.declaredSize : 1;
  const available = options.availableBytes
    ? await options.availableBytes()
    : await freeBytes(chatDir);
  if (needed > available) throw new InboundFileError(507, "insufficient storage");

  const partName = options.partName ?? `.wab-inbound-${randomBytes(16).toString("hex")}.part`;
  const partPath = join(chatDir, partName);
  let handle: FileHandle | undefined;
  const hash = createHash("sha256");
  let size = 0;
  try {
    handle = await open(
      partPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    await handle.chmod(0o600);
    for await (const chunk of options.source) {
      if (options.signal?.aborted) throw new InboundFileError(504, "timeout");
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > options.maxBytes) {
        throw new InboundFileError(413, "file too large", undefined, options.maxBytes);
      }
      hash.update(buffer);
      await writeAll(handle, buffer);
    }
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (size === 0) throw new InboundFileError(502, "integrity failure");
    if (options.declaredSize !== undefined && size !== options.declaredSize) {
      throw new InboundFileError(502, "integrity failure");
    }
    const digest = hash.digest();
    if (options.expectedSha256 && !digest.equals(options.expectedSha256)) {
      throw new InboundFileError(502, "integrity failure");
    }
    return {
      mediaDir: options.mediaDir,
      chatId: options.chatId,
      chatDir,
      partPath,
      size,
      sha256: digest,
    };
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Removed below.
      }
    }
    await removeQuiet(partPath);
    if (error instanceof InboundFileError) throw error;
    throw mapLocal();
  }
}

export async function publishDownload(
  staged: StagedDownload,
  finalName: string,
): Promise<{ path: string; name: string }> {
  if (!isSafeComponent(finalName)) throw new InboundFileError(400, "invalid path");
  const finalPath = join(staged.chatDir, finalName);
  try {
    await rename(staged.partPath, finalPath);
    return { path: finalPath, name: finalName };
  } catch {
    await removeQuiet(staged.partPath);
    throw mapLocal();
  }
}

export async function hashHandle(
  handle: FileHandle,
  maxBytes: number,
): Promise<{
  size: number;
  sha256: Buffer;
}> {
  const hash = createHash("sha256");
  let size = 0;
  const stream = handle.createReadStream({ autoClose: false, start: 0 });
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new InboundFileError(413, "file too large", undefined, maxBytes);
    hash.update(buffer);
  }
  return { size, sha256: hash.digest() };
}

export async function removeQuiet(path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) return;
    await unlink(path);
  } catch {
    // Already gone or unsafe; callers treat leftovers as a later sweep.
  }
}

async function refuseUnsafeDir(directory: string, required: boolean): Promise<void> {
  try {
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new InboundFileError(403, "unsafe path", "unsafe_path");
    }
  } catch (error) {
    if (error instanceof InboundFileError) throw error;
    if (!required && isMissing(error)) return;
    if (isMissing(error) && !required) return;
    if (isMissing(error)) throw new InboundFileError(404, "not found");
    throw mapLocal();
  }
}

async function freeBytes(directory: string): Promise<number> {
  const info = await statfs(directory);
  return Number(info.bavail) * Number(info.bsize);
}

async function writeAll(handle: FileHandle, buffer: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const written = await handle.write(buffer, offset, buffer.length - offset);
    offset += written.bytesWritten;
  }
}

function mapLocal(): InboundFileError {
  return new InboundFileError(507, "storage failure");
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
