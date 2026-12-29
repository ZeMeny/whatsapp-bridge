import type { FileHandle } from "node:fs/promises";
import type { Readable } from "node:stream";
import { join } from "node:path";
import type { Clock } from "../clock.js";
import type { InboundMedia, MediaKind, WhatsAppClient } from "../sessions/client.js";
import { UnsafeMediaPathError } from "../sessions/inbound-media-store.js";
import { upstreamStatus, type InboundMediaMetadata } from "../sessions/inbound-media-transport.js";
import type { BridgeDb, StoredMessage } from "../storage/db.js";
import {
  InboundFileError,
  deriveChatDir,
  deriveLegacyName,
  deriveV2Name,
  hashHandle,
  openCachedFile,
  publishDownload,
  removeQuiet,
  stageDownload,
} from "./inbound-files.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DOWNLOAD_SLOTS = 2;
const REUPLOAD_MS = 30_000;

export class InboundMediaError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly maxBytes?: number;

  constructor(status: number, message: string, code?: string, maxBytes?: number) {
    super(message);
    this.name = "InboundMediaError";
    this.status = status;
    if (code !== undefined) this.code = code;
    if (maxBytes !== undefined) this.maxBytes = maxBytes;
  }
}

export interface RetrievedMedia {
  handle: FileHandle;
  size: number;
  kind: MediaKind;
  mimetype?: string;
  filename?: string;
  path?: string;
  restricted: boolean;
  releaseHold: () => void;
}

interface InFlight {
  promise: Promise<Omit<RetrievedMedia, "releaseHold">>;
  waiters: number;
}

interface Operation {
  aborted: boolean;
  generation: number;
  stream?: Readable;
  partPath?: string;
  slotHeld: boolean;
  cancelTimer?: () => void;
}

export class InboundRetrieval {
  private readonly inflight = new Map<string, InFlight>();
  private readonly reservations = new Map<string, number>();
  private readonly operations = new Set<Operation>();
  private active = 0;
  private readonly queue: (() => void)[] = [];
  private availableBytes: (() => Promise<number>) | undefined;
  private closed = false;
  private generation = 0;

  constructor(
    private readonly options: {
      account: string;
      dataDir: string;
      db: BridgeDb;
      client: WhatsAppClient;
      clock: Clock;
      retentionDays: number;
      maxBytes: number;
      timeoutMs: number;
    },
  ) {}

  setAvailableBytes(fn: () => Promise<number>): void {
    this.availableBytes = fn;
  }

  reserved(chatId: string, id: string): boolean {
    return (this.reservations.get(keyOf(this.options.account, chatId, id)) ?? 0) > 0;
  }

  activeSlots(): number {
    return this.active;
  }

  releaseHold(chatId: string, id: string): void {
    this.release(keyOf(this.options.account, chatId, id));
  }

  async retrieve(input: {
    chatId: string;
    id: string;
    allowViewOnce: boolean;
    inbound?: StoredMessage;
    signal?: AbortSignal;
  }): Promise<RetrievedMedia> {
    if (this.closed) throw new InboundMediaError(503, "unavailable");
    const op: Operation = { aborted: false, generation: this.generation, slotHeld: false };
    this.operations.add(op);
    const flightKey = keyOf(this.options.account, input.chatId, input.id);
    this.reserve(flightKey);
    try {
      const result = await this.withTimeout(op, this.retrieveInner(input, op));
      if (op.aborted || op.generation !== this.generation) {
        await result.handle.close();
        throw new InboundMediaError(504, "timeout");
      }
      return {
        ...result,
        releaseHold: () => this.release(flightKey),
      };
    } catch (error) {
      this.release(flightKey);
      throw error;
    } finally {
      this.operations.delete(op);
      op.cancelTimer?.();
    }
  }

  private async retrieveInner(
    input: {
      chatId: string;
      id: string;
      allowViewOnce: boolean;
      inbound?: StoredMessage;
      signal?: AbortSignal;
    },
    op: Operation,
  ): Promise<Omit<RetrievedMedia, "releaseHold">> {
    const stored = this.options.db.getMessage(this.options.account, input.chatId, input.id);
    const row = stored ?? input.inbound;
    if (!row || !row.media) throw new InboundMediaError(404, "not found");
    if (row.fromMe) throw new InboundMediaError(404, "own media", "own_media");
    const media = row.media;
    const restriction = await this.restriction(row, media);
    if (restriction === "uninspectable") {
      throw new InboundMediaError(403, "view once unknown", "view_once_unknown");
    }
    if (restriction !== "open" && !input.allowViewOnce) {
      throw new InboundMediaError(
        403,
        restriction === "unknown" ? "view once unknown" : "view once",
        restriction === "unknown" ? "view_once_unknown" : "view_once",
      );
    }
    if (restriction !== "open") {
      return this.retrieveRestricted(row, media, op, input.signal);
    }

    try {
      deriveChatDir(row.chatId);
    } catch (error) {
      throw fromFile(error);
    }

    if (this.expired(row.timestamp)) throw new InboundMediaError(410, "expired");
    if (media.sizeBytes !== undefined && media.sizeBytes > this.options.maxBytes) {
      throw new InboundMediaError(413, "file too large", undefined, this.options.maxBytes);
    }

    const flightKey = keyOf(this.options.account, row.chatId, row.id);
    const existing = this.inflight.get(flightKey);
    if (existing) {
      existing.waiters += 1;
      try {
        return await this.openOrdinaryCopy(row, await existing.promise);
      } finally {
        existing.waiters -= 1;
      }
    }

    const promise = this.retrieveOrdinary(row, media, op, input.allowViewOnce).finally(() => {
      this.inflight.delete(flightKey);
    });
    this.inflight.set(flightKey, { promise, waiters: 1 });
    return this.openOrdinaryCopy(row, await promise);
  }

  private async openOrdinaryCopy(
    row: StoredMessage,
    shared: Omit<RetrievedMedia, "releaseHold">,
  ): Promise<Omit<RetrievedMedia, "releaseHold">> {
    if (!shared.path) return shared;
    const name = shared.path.split(/[/\\]/).pop();
    if (!name) return shared;
    const opened = await openCachedFile(join(this.options.dataDir, "media"), row.chatId, name);
    try {
      await shared.handle.close();
    } catch {
      // Another waiter may already have closed the shared download handle.
    }
    return { ...shared, handle: opened.handle, size: opened.size, path: opened.path };
  }

  close(): void {
    this.abortAll();
    this.closed = true;
  }

  abortAll(): void {
    this.generation += 1;
    for (const op of this.operations) this.abortOperation(op);
    this.closed = true;
  }

  resume(): void {
    this.closed = false;
  }

  abortDownloads(): void {
    for (const op of this.operations) this.abortOperation(op);
  }

  private abortOperation(op: Operation): void {
    op.aborted = true;
    op.stream?.destroy();
    if (op.partPath) void removeQuiet(op.partPath);
    if (op.slotHeld) {
      this.releaseSlot();
      op.slotHeld = false;
    }
  }

  private withTimeout<T>(op: Operation, work: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      op.cancelTimer = this.options.clock.setTimer(() => {
        this.abortOperation(op);
        reject(new InboundMediaError(504, "timeout"));
      }, this.options.timeoutMs);
      work.then(
        (value) => {
          op.cancelTimer?.();
          if (op.aborted) {
            reject(new InboundMediaError(op.generation !== this.generation ? 503 : 504, "timeout"));
            return;
          }
          resolve(value);
        },
        (error: unknown) => {
          op.cancelTimer?.();
          reject(error);
        },
      );
    });
  }

  private guard(op: Operation): void {
    if (this.closed || op.aborted || op.generation !== this.generation) {
      throw new InboundMediaError(
        op.generation !== this.generation || this.closed ? 503 : 504,
        "timeout",
      );
    }
  }

  private async retrieveRestricted(
    row: StoredMessage,
    media: NonNullable<StoredMessage["media"]>,
    op: Operation,
    signal?: AbortSignal,
  ): Promise<Omit<RetrievedMedia, "releaseHold">> {
    if (media.withheld) throw new InboundMediaError(404, "media unavailable", "media_unavailable");
    const metadata = await this.readMeta(row);
    if (metadata?.withheld) {
      throw new InboundMediaError(404, "media unavailable", "media_unavailable");
    }
    if (metadata?.sha256 && metadata.sha256.byteLength === 0) {
      throw new InboundMediaError(502, "integrity failure");
    }
    if (this.expired(row.timestamp)) throw new InboundMediaError(410, "expired");
    if (media.sizeBytes !== undefined && media.sizeBytes > this.options.maxBytes) {
      throw new InboundMediaError(413, "file too large", undefined, this.options.maxBytes);
    }

    const mediaDir = join(this.options.dataDir, "media");
    const cached = await this.openRestrictedCache(row, media, mediaDir, metadata);
    if (cached) return cached;

    if (this.options.client.getState() !== "connected") {
      throw new InboundMediaError(503, "disconnected");
    }
    const transport = this.options.client.inboundMedia;
    if (!transport) throw new InboundMediaError(404, "media unavailable", "media_unavailable");
    await this.acquire(op);
    try {
      this.guard(op);
      if (signal?.aborted) throw new InboundMediaError(503, "disconnected");
      const onAbort = (): void => this.abortOperation(op);
      signal?.addEventListener("abort", onAbort, { once: true });
      let stream: Readable;
      try {
        try {
          stream = await transport.downloadStream({
            chatId: row.chatId,
            messageId: row.id,
            signal,
          });
        } catch (error) {
          if (signal?.aborted || op.aborted) {
            throw new InboundMediaError(503, "disconnected");
          }
          stream = await this.reuploadAndRetry(row, op, true, error);
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
      op.stream = stream;
      this.guard(op);
      if (signal?.aborted) {
        stream.destroy();
        throw new InboundMediaError(503, "disconnected");
      }
      const partName = `.wab-inbound-${Date.now().toString(16)}${Math.random().toString(16).slice(2)}.part`;
      const staged = await stageDownload({
        mediaDir,
        chatId: row.chatId,
        maxBytes: this.options.maxBytes,
        source: abortable(stream, op, signal),
        declaredSize: media.sizeBytes ?? metadata?.sizeBytes,
        expectedSha256:
          metadata?.sha256 && metadata.sha256.byteLength === 32 ? metadata.sha256 : undefined,
        availableBytes: this.availableBytes,
        partName,
      });
      op.partPath = staged.partPath;
      this.guard(op);
      const opened = await openCachedFile(mediaDir, row.chatId, partName);
      await removeQuiet(staged.partPath);
      try {
        const { lstat } = await import("node:fs/promises");
        await lstat(staged.partPath);
        await opened.handle.close();
        throw new InboundMediaError(507, "storage failure");
      } catch (error) {
        if (error instanceof InboundMediaError) throw error;
      }
      return {
        handle: opened.handle,
        size: opened.size,
        kind: media.kind,
        mimetype: media.mimetype,
        filename: media.filename,
        restricted: true,
      };
    } catch (error) {
      if (op.partPath) await removeQuiet(op.partPath);
      if (error instanceof InboundMediaError) throw error;
      if (error instanceof InboundFileError) throw fromFile(error);
      if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
        throw new InboundMediaError(503, "disconnected");
      }
      throw mapTransport(error, this.options.client.getState() !== "connected");
    } finally {
      if (op.slotHeld) {
        this.releaseSlot();
        op.slotHeld = false;
      }
    }
  }

  private async openRestrictedCache(
    row: StoredMessage,
    media: NonNullable<StoredMessage["media"]>,
    mediaDir: string,
    metadata: InboundMediaMetadata | undefined,
  ): Promise<Omit<RetrievedMedia, "releaseHold"> | undefined> {
    const names = [deriveV2Name(this.options.account, row.chatId, row.id)];
    try {
      names.push(deriveLegacyName(row.id, media.filename));
    } catch {
      // Ignore unsafe legacy names.
    }
    for (const name of names) {
      try {
        const opened = await openCachedFile(mediaDir, row.chatId, name);
        if (opened.size <= 0) {
          await opened.handle.close();
          await removeQuiet(opened.path);
          continue;
        }
        if (media.sizeBytes !== undefined && opened.size !== media.sizeBytes) {
          await opened.handle.close();
          await removeQuiet(opened.path);
          continue;
        }
        if (metadata?.sha256 && metadata.sha256.byteLength === 32) {
          const hashed = await hashHandle(opened.handle, this.options.maxBytes);
          await opened.handle.close();
          if (!hashed.sha256.equals(metadata.sha256)) {
            await removeQuiet(opened.path);
            continue;
          }
        } else {
          await opened.handle.close();
        }
        const again = await openCachedFile(mediaDir, row.chatId, name);
        await removeQuiet(again.path);
        this.options.db.clearMediaDownload(this.options.account, row.chatId, row.id);
        return {
          handle: again.handle,
          size: again.size,
          kind: media.kind,
          mimetype: media.mimetype,
          filename: media.filename,
          restricted: true,
        };
      } catch (error) {
        if (error instanceof InboundFileError && error.status === 404) continue;
        throw fromFile(error);
      }
    }
    return undefined;
  }

  private async retrieveOrdinary(
    row: StoredMessage,
    media: NonNullable<StoredMessage["media"]>,
    op: Operation,
    allowViewOnce: boolean,
  ): Promise<Omit<RetrievedMedia, "releaseHold">> {
    const cached = await this.tryCache(row, media);
    if (cached) return cached;
    if (this.options.client.getState() !== "connected") {
      throw new InboundMediaError(503, "disconnected");
    }
    const transport = this.options.client.inboundMedia;
    if (!transport) throw new InboundMediaError(404, "media unavailable", "media_unavailable");

    await this.acquire(op);
    try {
      this.guard(op);
      const metadata = await this.readMeta(row);
      if (!metadata || metadata.withheld || metadata.uninspectable || !metadata.mediaKeyPresent) {
        throw new InboundMediaError(404, "media unavailable", "media_unavailable");
      }
      if (metadata.sha256 && metadata.sha256.byteLength === 0) {
        throw new InboundMediaError(502, "integrity failure");
      }
      if (metadata.sizeBytes !== undefined && metadata.sizeBytes > this.options.maxBytes) {
        throw new InboundMediaError(413, "file too large", undefined, this.options.maxBytes);
      }
      let stream: Readable;
      try {
        stream = await transport.downloadStream({ chatId: row.chatId, messageId: row.id });
      } catch (error) {
        stream = await this.reuploadAndRetry(row, op, allowViewOnce, error);
      }
      op.stream = stream;
      this.guard(op);
      const mediaDir = join(this.options.dataDir, "media");
      let staged;
      try {
        staged = await stageDownload({
          mediaDir,
          chatId: row.chatId,
          maxBytes: this.options.maxBytes,
          source: abortable(stream, op),
          declaredSize: media.sizeBytes ?? metadata.sizeBytes,
          expectedSha256:
            metadata.sha256 && metadata.sha256.byteLength === 32 ? metadata.sha256 : undefined,
          availableBytes: this.availableBytes,
        });
      } catch (error) {
        stream.destroy();
        throw fromFile(error);
      }
      op.partPath = staged.partPath;
      this.guard(op);
      const current = await this.restriction(row, media);
      if (current !== "open") {
        await removeQuiet(staged.partPath);
        throw new InboundMediaError(403, "view once", "view_once");
      }
      const name = deriveV2Name(this.options.account, row.chatId, row.id);
      let published;
      try {
        published = await publishDownload(staged, name);
      } catch (error) {
        throw fromFile(error);
      }
      this.guard(op);
      try {
        if (this.options.db.getMessage(this.options.account, row.chatId, row.id)) {
          this.options.db.mergeMedia(this.options.account, row.chatId, row.id, {
            path: published.path,
            downloaded: true,
          });
        }
      } catch {
        await removeQuiet(published.path);
        throw new InboundMediaError(507, "storage failure");
      }
      const opened = await openCachedFile(mediaDir, row.chatId, name);
      return {
        handle: opened.handle,
        size: opened.size,
        kind: media.kind,
        mimetype: media.mimetype,
        filename: media.filename,
        path: published.path,
        restricted: false,
      };
    } finally {
      if (op.slotHeld) {
        this.releaseSlot();
        op.slotHeld = false;
      }
    }
  }

  private async reuploadAndRetry(
    row: StoredMessage,
    op: Operation,
    allowViewOnce: boolean,
    error: unknown,
  ): Promise<Readable> {
    const transport = this.options.client.inboundMedia;
    const status = upstreamStatus(error);
    if (
      !(status === 403 || status === 404 || status === 410) ||
      typeof transport?.reupload !== "function"
    ) {
      throw mapTransport(error, this.options.client.getState() !== "connected");
    }
    const remaining = Math.min(REUPLOAD_MS, this.options.timeoutMs);
    let cancelReupload: (() => void) | undefined;
    try {
      const refreshed = await Promise.race([
        transport.reupload({ chatId: row.chatId, messageId: row.id }),
        new Promise<never>((_, reject) => {
          cancelReupload = this.options.clock.setTimer(
            () => reject(new InboundMediaError(504, "timeout")),
            remaining,
          );
        }),
      ]);
      cancelReupload?.();
      this.guard(op);
      if (refreshed.viewOnce === true) {
        this.options.db.mergeMedia(this.options.account, row.chatId, row.id, { viewOnce: true });
        if (!allowViewOnce) throw new InboundMediaError(403, "view once", "view_once");
      }
    } catch (reuploadError) {
      cancelReupload?.();
      if (reuploadError instanceof InboundMediaError) throw reuploadError;
      const reuploadStatus = upstreamStatus(reuploadError);
      if (reuploadStatus === 403 || reuploadStatus === 404 || reuploadStatus === 410) {
        throw new InboundMediaError(410, "expired");
      }
      throw mapTransport(reuploadError, this.options.client.getState() !== "connected");
    }
    try {
      return await transport.downloadStream({ chatId: row.chatId, messageId: row.id });
    } catch (retryError) {
      const retryStatus = upstreamStatus(retryError);
      if (retryStatus === 403 || retryStatus === 404 || retryStatus === 410) {
        throw new InboundMediaError(410, "expired");
      }
      throw mapTransport(retryError, this.options.client.getState() !== "connected");
    }
  }

  private async tryCache(
    row: StoredMessage,
    media: NonNullable<StoredMessage["media"]>,
  ): Promise<Omit<RetrievedMedia, "releaseHold"> | undefined> {
    const mediaDir = join(this.options.dataDir, "media");
    const names = [deriveV2Name(this.options.account, row.chatId, row.id)];
    try {
      names.push(deriveLegacyName(row.id, media.filename));
    } catch {
      // Unsafe legacy ids are ignored; a new download uses the v2 name.
    }
    for (const name of names) {
      let opened;
      try {
        opened = await openCachedFile(mediaDir, row.chatId, name);
      } catch (error) {
        if (error instanceof InboundFileError && error.status === 404) continue;
        throw fromFile(error);
      }
      try {
        if (opened.size <= 0) {
          await opened.handle.close();
          await removeQuiet(opened.path);
          continue;
        }
        if (opened.size > this.options.maxBytes) {
          await opened.handle.close();
          throw new InboundMediaError(413, "file too large", undefined, this.options.maxBytes);
        }
        if (media.sizeBytes !== undefined && opened.size !== media.sizeBytes) {
          await opened.handle.close();
          await removeQuiet(opened.path);
          continue;
        }
        const metadata = await this.readMeta(row);
        if (metadata?.sha256 && metadata.sha256.byteLength === 0) {
          await opened.handle.close();
          throw new InboundMediaError(502, "integrity failure");
        }
        if (metadata?.sha256 && metadata.sha256.byteLength === 32) {
          const hashed = await hashHandle(opened.handle, this.options.maxBytes);
          await opened.handle.close();
          if (!hashed.sha256.equals(metadata.sha256)) {
            await removeQuiet(opened.path);
            continue;
          }
          opened = await openCachedFile(mediaDir, row.chatId, name);
        }
        return {
          handle: opened.handle,
          size: opened.size,
          kind: media.kind,
          mimetype: media.mimetype,
          filename: media.filename,
          path: opened.path,
          restricted: false,
        };
      } catch (error) {
        try {
          await opened.handle.close();
        } catch {
          // Already closed.
        }
        throw error;
      }
    }
    return undefined;
  }

  private async readMeta(row: StoredMessage): Promise<InboundMediaMetadata | undefined> {
    try {
      return await this.options.client.inboundMedia?.readMetadata({
        chatId: row.chatId,
        messageId: row.id,
      });
    } catch (error) {
      if (
        error instanceof UnsafeMediaPathError ||
        (error instanceof Error && "code" in error && error.code === "unsafe_path")
      ) {
        throw new InboundMediaError(403, "unsafe path", "unsafe_path");
      }
      if (error instanceof InboundFileError) throw fromFile(error);
      throw error;
    }
  }

  private async restriction(
    row: StoredMessage,
    media: InboundMedia,
  ): Promise<"open" | "view_once" | "unknown" | "uninspectable"> {
    if (media.uninspectable) return "uninspectable";
    const protoMeta = await this.readMeta(row);
    if (protoMeta?.uninspectable) return "uninspectable";
    if (media.viewOnce === true || protoMeta?.viewOnce === true) return "view_once";
    if (media.viewOnce === false || protoMeta?.viewOnce === false) return "open";
    return "unknown";
  }

  private expired(timestamp: string): boolean {
    const ms = Date.parse(timestamp);
    if (Number.isNaN(ms)) return true;
    return this.options.clock.now() - ms > this.options.retentionDays * DAY_MS;
  }

  private reserve(key: string): void {
    this.reservations.set(key, (this.reservations.get(key) ?? 0) + 1);
  }

  private release(key: string): void {
    const next = (this.reservations.get(key) ?? 1) - 1;
    if (next <= 0) this.reservations.delete(key);
    else this.reservations.set(key, next);
  }

  private acquire(op: Operation): Promise<void> {
    if (this.active < DOWNLOAD_SLOTS) {
      this.active += 1;
      op.slotHeld = true;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.queue.push(() => {
        this.active += 1;
        op.slotHeld = true;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    next?.();
  }
}

function keyOf(account: string, chatId: string, id: string): string {
  return `${account}\0${chatId}\0${id}`;
}

function fromFile(error: unknown): InboundMediaError {
  if (error instanceof InboundMediaError) return error;
  if (error instanceof InboundFileError) {
    return new InboundMediaError(error.status, error.message, error.code, error.maxBytes);
  }
  return new InboundMediaError(507, "storage failure");
}

function mapTransport(error: unknown, disconnected: boolean): InboundMediaError {
  if (disconnected) return new InboundMediaError(503, "disconnected");
  if (error && typeof error === "object" && "code" in error && error.code === "not_connected") {
    return new InboundMediaError(503, "disconnected");
  }
  return new InboundMediaError(502, "download failed");
}

async function* abortable(
  source: Readable,
  op: Operation,
  extra?: AbortSignal,
): AsyncGenerator<Buffer> {
  for await (const chunk of source) {
    if (op.aborted || extra?.aborted) {
      source.destroy();
      throw new InboundMediaError(op.aborted ? 504 : 503, op.aborted ? "timeout" : "disconnected");
    }
    yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  }
}
