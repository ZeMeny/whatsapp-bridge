import type { Readable } from "node:stream";
import type { MediaKind } from "./client.js";
import { inspectInboundMedia, type InspectableMessage } from "./inbound-media-inspect.js";

const KIND_KEYS: Record<MediaKind, string> = {
  image: "imageMessage",
  audio: "audioMessage",
  video: "videoMessage",
  document: "documentMessage",
  sticker: "stickerMessage",
};

export interface InboundMediaMetadata {
  kind?: MediaKind;
  mimetype?: string;
  sizeBytes?: number;
  filename?: string;
  sha256?: Buffer;
  viewOnce?: boolean;
  voice: boolean;
  withheld: boolean;
  uninspectable: boolean;
  mediaKeyPresent: boolean;
}

export interface InboundMediaTransport {
  readMetadata(input: {
    chatId: string;
    messageId: string;
  }): Promise<InboundMediaMetadata | undefined>;
  downloadStream(input: {
    chatId: string;
    messageId: string;
    signal?: AbortSignal;
  }): Promise<Readable>;
  reupload?(input: { chatId: string; messageId: string }): Promise<InboundMediaMetadata>;
  persistLocation?(input: {
    chatId: string;
    messageId: string;
    url?: string;
    directPath?: string;
  }): Promise<void>;
  flush?(): Promise<void>;
  clearMemory?(): void;
  blockWrites?(): void;
  allowWrites?(): void;
  listProtos?(): Promise<{ chatId: string; messageId: string }[]>;
  deleteProto?(chatId: string, messageId: string): Promise<void>;
}

export function upstreamStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as {
    output?: { statusCode?: unknown };
    statusCode?: unknown;
    status?: unknown;
  };
  for (const value of [record.output?.statusCode, record.statusCode, record.status]) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

export function normalizeMediaBytes(value: unknown): Buffer | undefined {
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string" && value.trim() !== "") {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) return undefined;
    try {
      const decoded = Buffer.from(normalized, "base64");
      return decoded.byteLength > 0 ? decoded : undefined;
    } catch {
      return undefined;
    }
  }
  if (isRecord(value) && value.type === "Buffer" && Array.isArray(value.data)) {
    if (!value.data.every((item) => typeof item === "number")) return undefined;
    return Buffer.from(value.data);
  }
  return undefined;
}

export function cloneMappedMediaMessage(
  raw: {
    key?: Record<string, unknown> | InspectableMessage["key"] | null;
    message?: Record<string, unknown> | null;
  },
  kind: MediaKind,
): { key?: unknown; message: Record<string, unknown> } {
  const inspection = inspectInboundMedia(raw as InspectableMessage);
  const key = KIND_KEYS[kind];
  const content = inspection.content?.[key];
  if (!isRecord(content)) {
    return { key: raw.key, message: {} };
  }
  const media = { ...content };
  for (const field of ["mediaKey", "fileSha256", "fileEncSha256"] as const) {
    if (media[field] === undefined) continue;
    const bytes = normalizeMediaBytes(media[field]);
    if (bytes) media[field] = bytes;
  }
  return {
    key: raw.key,
    message: { [key]: media },
  };
}

export async function downloadMappedMediaStream(options: {
  raw: {
    key?: Record<string, unknown> | InspectableMessage["key"] | null;
    message?: Record<string, unknown> | null;
  };
  kind: MediaKind;
  download: (message: unknown) => Promise<Readable>;
}): Promise<Readable> {
  const cloned = cloneMappedMediaMessage(options.raw, options.kind);
  return options.download(cloned);
}

export function metadataFromInspection(
  raw: InspectableMessage,
  fallback?: { kind?: MediaKind; mimetype?: string; sizeBytes?: number; filename?: string },
): InboundMediaMetadata {
  const inspection = inspectInboundMedia(raw);
  const content = inspection.content;
  const key = inspection.kind ? KIND_KEYS[inspection.kind] : undefined;
  const media = key && content && isRecord(content[key]) ? content[key] : undefined;
  const sha256 = media ? normalizeMediaBytes(media.fileSha256) : undefined;
  const mediaKey = media ? normalizeMediaBytes(media.mediaKey) : undefined;
  const metadata: InboundMediaMetadata = {
    voice: inspection.voice,
    withheld: inspection.withheld,
    uninspectable: inspection.overflow,
    mediaKeyPresent: mediaKey !== undefined && mediaKey.byteLength > 0,
  };
  if (inspection.kind) metadata.kind = inspection.kind;
  else if (fallback?.kind) metadata.kind = fallback.kind;
  if (inspection.mimetype) metadata.mimetype = inspection.mimetype;
  else if (fallback?.mimetype) metadata.mimetype = fallback.mimetype;
  if (inspection.sizeBytes !== undefined) metadata.sizeBytes = inspection.sizeBytes;
  else if (fallback?.sizeBytes !== undefined) metadata.sizeBytes = fallback.sizeBytes;
  if (inspection.filename) metadata.filename = inspection.filename;
  else if (fallback?.filename) metadata.filename = fallback.filename;
  if (media && media.fileSha256 !== undefined && (!sha256 || sha256.byteLength !== 32)) {
    metadata.sha256 = Buffer.alloc(0);
  } else if (sha256 && sha256.byteLength === 32) {
    metadata.sha256 = sha256;
  }
  if (inspection.overflow) metadata.viewOnce = undefined;
  else metadata.viewOnce = inspection.viewOnce;
  return metadata;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
