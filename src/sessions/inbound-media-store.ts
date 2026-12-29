import { constants } from "node:fs";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { inspectInboundMedia, type InspectableMessage } from "./inbound-media-inspect.js";

const MEMORY_LIMIT = 500;

export class UnsafeMediaPathError extends Error {
  readonly code = "unsafe_path";

  constructor(message = "unsafe path") {
    super(message);
    this.name = "UnsafeMediaPathError";
  }
}

export interface StoredProto {
  chatId: string;
  messageId: string;
  proto: unknown;
  viewOnce: boolean;
}

export interface ProtoStoreLog {
  warn?: (obj: Record<string, unknown>) => void;
}

export interface ProtoStoreHooks {
  warn?: (obj: Record<string, unknown>) => void;
  writeFile?: (path: string, data: string) => Promise<void>;
}

export function protoFileName(chatId: string, messageId: string): string {
  return `${Buffer.from(chatId).toString("base64url")}--${Buffer.from(messageId).toString("base64url")}.json`;
}

/**
 * Saved inbound protos. Writes are serialized per message, atomic, and mode 0600.
 * Reads never follow symlinks.
 */
export class InboundMediaStore {
  private readonly memory = new Map<string, StoredProto>();
  private readonly writes = new Map<string, Promise<void>>();
  private blocked = false;

  constructor(
    private readonly authDir: string,
    private readonly hooks: ProtoStoreHooks = {},
  ) {}

  directory(): string {
    return join(this.authDir, "inbound-media");
  }

  blockWrites(): void {
    this.blocked = true;
  }

  allowWrites(): void {
    this.blocked = false;
  }

  peek(chatId: string, messageId: string): StoredProto | undefined {
    return this.memory.get(cacheKey(chatId, messageId));
  }

  mergeLocation(
    chatId: string,
    messageId: string,
    location: { url?: string; directPath?: string; viewOnce?: boolean },
  ): void {
    const current = this.peek(chatId, messageId);
    if (!current || !isRecord(current.proto)) return;
    const proto = structuredClone(current.proto) as {
      message?: Record<string, unknown>;
      key?: unknown;
    };
    const inspection = inspectInboundMedia(proto as InspectableMessage);
    if (!inspection.kind || !inspection.content) return;
    const keyName =
      inspection.kind === "image"
        ? "imageMessage"
        : inspection.kind === "audio"
          ? "audioMessage"
          : inspection.kind === "video"
            ? "videoMessage"
            : inspection.kind === "sticker"
              ? "stickerMessage"
              : "documentMessage";
    const media = inspection.content[keyName];
    if (!isRecord(media)) return;
    if (location.url) media.url = location.url;
    if (location.directPath) media.directPath = location.directPath;
    if (location.viewOnce === true) media.viewOnce = true;
    inspection.content[keyName] = media;
    this.remember(chatId, messageId, proto, {
      viewOnce: current.viewOnce || inspection.viewOnce || location.viewOnce === true,
    });
  }

  remember(chatId: string, messageId: string, proto: unknown, flags: { viewOnce: boolean }): void {
    const key = cacheKey(chatId, messageId);
    const previous = this.memory.get(key);
    const viewOnce = previous?.viewOnce === true || flags.viewOnce;
    if (!this.memory.has(key) && this.memory.size >= MEMORY_LIMIT) {
      const oldest = this.memory.keys().next().value;
      if (oldest !== undefined) this.memory.delete(oldest);
    }
    this.memory.set(key, { chatId, messageId, proto, viewOnce });
    const pending = (this.writes.get(key) ?? Promise.resolve()).then(() =>
      this.write(chatId, messageId, proto, viewOnce),
    );
    this.writes.set(
      key,
      pending.catch(() => undefined),
    );
  }

  async flush(): Promise<void> {
    await Promise.all([...this.writes.values()]);
  }

  async read(chatId: string, messageId: string): Promise<StoredProto | undefined> {
    const pending = this.writes.get(cacheKey(chatId, messageId));
    if (pending) await pending;
    const cached = this.peek(chatId, messageId);
    if (cached) return cached;
    const file = join(this.directory(), protoFileName(chatId, messageId));
    const proto = await readNoFollow(this.directory(), file);
    if (proto === undefined) return undefined;
    const stored: StoredProto = {
      chatId,
      messageId,
      proto,
      viewOnce: inspectStoredViewOnce(proto),
    };
    this.memory.set(cacheKey(chatId, messageId), stored);
    return stored;
  }

  async list(): Promise<{ chatId: string; messageId: string; file: string }[]> {
    const directory = this.directory();
    await assertRealDir(directory, false);
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    const listed: { chatId: string; messageId: string; file: string }[] = [];
    for (const name of names) {
      if (!name.endsWith(".json") || name.includes("/") || name.includes("\\")) continue;
      const decoded = decodeProtoName(name);
      if (!decoded) continue;
      listed.push({ ...decoded, file: join(directory, name) });
    }
    return listed;
  }

  async delete(chatId: string, messageId: string): Promise<void> {
    this.memory.delete(cacheKey(chatId, messageId));
    const file = join(this.directory(), protoFileName(chatId, messageId));
    try {
      const info = await lstat(file);
      if (info.isSymbolicLink() || !info.isFile()) throw new UnsafeMediaPathError();
      await unlink(file);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
  }

  clearMemory(): void {
    this.memory.clear();
  }

  forgetExpired(keep: (entry: StoredProto) => boolean): void {
    for (const [key, entry] of this.memory) {
      if (!keep(entry)) this.memory.delete(key);
    }
  }

  private async write(
    chatId: string,
    messageId: string,
    proto: unknown,
    viewOnce: boolean,
  ): Promise<void> {
    if (this.blocked) return;
    const directory = this.directory();
    try {
      await ensureProtoDir(directory);
      const current = this.memory.get(cacheKey(chatId, messageId));
      const payload = JSON.stringify(current?.proto ?? proto);
      const finalPath = join(directory, protoFileName(chatId, messageId));
      if (this.hooks.writeFile) {
        await this.hooks.writeFile(finalPath, payload);
      } else {
        await atomicWrite(directory, finalPath, payload);
      }
      if (viewOnce && current && !current.viewOnce) current.viewOnce = true;
    } catch {
      this.hooks.warn?.({ event: "inbound_proto_write_failed", reason: "write failed" });
    }
  }
}

async function ensureProtoDir(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await assertRealDir(directory, true);
}

async function assertRealDir(directory: string, required: boolean): Promise<void> {
  try {
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new UnsafeMediaPathError();
  } catch (error) {
    if (error instanceof UnsafeMediaPathError) throw error;
    if (!required && isMissing(error)) return;
    throw error;
  }
}

async function atomicWrite(directory: string, finalPath: string, payload: string): Promise<void> {
  const temp = join(directory, `.wab-proto-${randomBytes(16).toString("hex")}.tmp`);
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    await handle.chmod(0o600);
    await handle.writeFile(payload, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temp, finalPath);
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // The temporary file is removed below.
      }
    }
    try {
      await unlink(temp);
    } catch {
      // Already gone.
    }
    throw error;
  }
}

async function readNoFollow(directory: string, file: string): Promise<unknown | undefined> {
  await assertRealDir(directory, false);
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) throw new UnsafeMediaPathError();
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new UnsafeMediaPathError();
    const text = await handle.readFile("utf8");
    return JSON.parse(text) as unknown;
  } finally {
    await handle.close();
  }
}

function decodeProtoName(name: string): { chatId: string; messageId: string } | undefined {
  const trimmed = name.slice(0, -".json".length);
  const split = trimmed.indexOf("--");
  if (split <= 0) return undefined;
  try {
    const chatId = Buffer.from(trimmed.slice(0, split), "base64url").toString("utf8");
    const messageId = Buffer.from(trimmed.slice(split + 2), "base64url").toString("utf8");
    if (chatId === "" || messageId === "") return undefined;
    return { chatId, messageId };
  } catch {
    return undefined;
  }
}

function inspectStoredViewOnce(proto: unknown): boolean {
  if (!isRecord(proto)) return false;
  return inspectInboundMedia(proto as InspectableMessage).viewOnce;
}

function cacheKey(chatId: string, messageId: string): string {
  return `${chatId}\0${messageId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
