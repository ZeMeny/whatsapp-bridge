import type { FileHandle } from "node:fs/promises";
import type { Clock } from "../clock.js";
import type { InboundMedia, MediaKind, WhatsAppClient } from "../sessions/client.js";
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
import { join } from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;
const DOWNLOAD_SLOTS = 2;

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
}

interface InFlight {
  promise: Promise<RetrievedMedia>;
  waiters: number;
}

export class InboundRetrieval {
  private readonly inflight = new Map<string, InFlight>();
  private readonly reservations = new Map<string, number>();
  private active = 0;
  private readonly queue: (() => void)[] = [];
  private availableBytes: (() => Promise<number>) | undefined;
  private closed = false;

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

  async retrieve(input: {
    chatId: string;
    id: string;
    allowViewOnce: boolean;
    inbound?: StoredMessage;
  }): Promise<RetrievedMedia> {
    if (this.closed) throw new InboundMediaError(503, "unavailable");
    return this.withTimeout(this.retrieveInner(input));
  }

  private async retrieveInner(input: {
    chatId: string;
    id: string;
    allowViewOnce: boolean;
    inbound?: StoredMessage;
  }): Promise<RetrievedMedia> {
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
      return this.retrieveRestricted(row, media);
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
      this.reserve(flightKey);
      try {
        return await existing.promise;
      } finally {
        existing.waiters -= 1;
        this.release(flightKey);
      }
    }

    this.reserve(flightKey);
    const promise = this.retrieveOrdinary(row, media).finally(() => {
      this.inflight.delete(flightKey);
    });
    this.inflight.set(flightKey, { promise, waiters: 1 });
    try {
      return await promise;
    } finally {
      this.release(flightKey);
    }
  }

  close(): void {
    this.closed = true;
  }

  abortAll(): void {
    this.closed = true;
  }

  private withTimeout<T>(work: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new InboundMediaError(504, "timeout"));
      }, this.options.timeoutMs);
      work.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  private async retrieveRestricted(
    row: StoredMessage,
    media: NonNullable<StoredMessage["media"]>,
  ): Promise<RetrievedMedia> {
    if (media.withheld) throw new InboundMediaError(404, "media unavailable", "media_unavailable");
    const metadata = await this.options.client.inboundMedia?.readMetadata({
      chatId: row.chatId,
      messageId: row.id,
    });
    if (metadata?.withheld) {
      throw new InboundMediaError(404, "media unavailable", "media_unavailable");
    }
    if (this.expired(row.timestamp)) throw new InboundMediaError(410, "expired");
    if (media.sizeBytes !== undefined && media.sizeBytes > this.options.maxBytes) {
      throw new InboundMediaError(413, "file too large", undefined, this.options.maxBytes);
    }

    const mediaDir = join(this.options.dataDir, "media");
    const cached = await this.openRestrictedCache(row, media, mediaDir);
    if (cached) return cached;

    if (this.options.client.getState() !== "connected") {
      throw new InboundMediaError(503, "disconnected");
    }
    const transport = this.options.client.inboundMedia;
    if (!transport) throw new InboundMediaError(404, "media unavailable", "media_unavailable");
    await this.acquire();
    try {
      const stream = await transport.downloadStream({ chatId: row.chatId, messageId: row.id });
      const partName = `.wab-inbound-${Date.now().toString(16)}${Math.random().toString(16).slice(2)}.part`;
      const staged = await stageDownload({
        mediaDir,
        chatId: row.chatId,
        maxBytes: this.options.maxBytes,
        source: stream,
        declaredSize: media.sizeBytes ?? metadata?.sizeBytes,
        expectedSha256: metadata?.sha256,
        availableBytes: this.availableBytes,
        partName,
      });
      const opened = await openCachedFile(mediaDir, row.chatId, partName);
      try {
        await removeQuiet(staged.partPath);
      } catch {
        await opened.handle.close();
        await removeQuiet(staged.partPath);
        throw new InboundMediaError(507, "storage failure");
      }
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
      throw error instanceof InboundMediaError ? error : fromFile(error);
    } finally {
      this.releaseSlot();
    }
  }

  private async openRestrictedCache(
    row: StoredMessage,
    media: NonNullable<StoredMessage["media"]>,
    mediaDir: string,
  ): Promise<RetrievedMedia | undefined> {
    const names = [deriveV2Name(this.options.account, row.chatId, row.id)];
    try {
      names.push(deriveLegacyName(row.id, media.filename));
    } catch {
      // Ignore unsafe legacy names.
    }
    for (const name of names) {
      try {
        const opened = await openCachedFile(mediaDir, row.chatId, name);
        await removeQuiet(opened.path);
        this.options.db.clearMediaDownload(this.options.account, row.chatId, row.id);
        return {
          handle: opened.handle,
          size: opened.size,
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
  ): Promise<RetrievedMedia> {
    const cached = await this.tryCache(row, media);
    if (cached) return cached;
    if (this.options.client.getState() !== "connected") {
      throw new InboundMediaError(503, "disconnected");
    }
    const transport = this.options.client.inboundMedia;
    if (!transport) throw new InboundMediaError(404, "media unavailable", "media_unavailable");

    await this.acquire();
    try {
      const metadata = await transport.readMetadata({ chatId: row.chatId, messageId: row.id });
      if (!metadata || metadata.withheld || metadata.uninspectable || !metadata.mediaKeyPresent) {
        throw new InboundMediaError(404, "media unavailable", "media_unavailable");
      }
      if (metadata.sizeBytes !== undefined && metadata.sizeBytes > this.options.maxBytes) {
        throw new InboundMediaError(413, "file too large", undefined, this.options.maxBytes);
      }
      let stream;
      try {
        stream = await transport.downloadStream({ chatId: row.chatId, messageId: row.id });
      } catch (error) {
        const status = upstreamStatus(error);
        if (
          (status === 403 || status === 404 || status === 410) &&
          typeof transport.reupload === "function"
        ) {
          try {
            await transport.reupload({ chatId: row.chatId, messageId: row.id });
          } catch (reuploadError) {
            const reuploadStatus = upstreamStatus(reuploadError);
            if (reuploadStatus === 403 || reuploadStatus === 404 || reuploadStatus === 410) {
              throw new InboundMediaError(410, "expired");
            }
            throw mapTransport(reuploadError, this.options.client.getState() !== "connected");
          }
          try {
            stream = await transport.downloadStream({ chatId: row.chatId, messageId: row.id });
          } catch (retryError) {
            const retryStatus = upstreamStatus(retryError);
            if (retryStatus === 403 || retryStatus === 404 || retryStatus === 410) {
              throw new InboundMediaError(410, "expired");
            }
            throw mapTransport(retryError, this.options.client.getState() !== "connected");
          }
        } else {
          throw mapTransport(error, this.options.client.getState() !== "connected");
        }
      }
      const mediaDir = join(this.options.dataDir, "media");
      let staged;
      try {
        staged = await stageDownload({
          mediaDir,
          chatId: row.chatId,
          maxBytes: this.options.maxBytes,
          source: stream,
          declaredSize: media.sizeBytes ?? metadata.sizeBytes,
          expectedSha256: metadata.sha256,
          availableBytes: this.availableBytes,
        });
      } catch (error) {
        stream.destroy();
        throw fromFile(error);
      }
      const name = deriveV2Name(this.options.account, row.chatId, row.id);
      let published;
      try {
        published = await publishDownload(staged, name);
      } catch (error) {
        throw fromFile(error);
      }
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
      this.releaseSlot();
    }
  }

  private async tryCache(
    row: StoredMessage,
    media: NonNullable<StoredMessage["media"]>,
  ): Promise<RetrievedMedia | undefined> {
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
        const metadata = await this.options.client.inboundMedia?.readMetadata({
          chatId: row.chatId,
          messageId: row.id,
        });
        if (metadata?.sha256) {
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

  private async restriction(
    row: StoredMessage,
    media: InboundMedia,
  ): Promise<"open" | "view_once" | "unknown" | "uninspectable"> {
    if (media.uninspectable) return "uninspectable";
    let protoMeta: InboundMediaMetadata | undefined;
    try {
      protoMeta = await this.options.client.inboundMedia?.readMetadata({
        chatId: row.chatId,
        messageId: row.id,
      });
    } catch (error) {
      if (error instanceof InboundMediaError) throw error;
      return "unknown";
    }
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

  private acquire(): Promise<void> {
    if (this.active < DOWNLOAD_SLOTS) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.queue.push(() => {
        this.active += 1;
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
