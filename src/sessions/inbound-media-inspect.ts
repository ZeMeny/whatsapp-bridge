import type { MediaKind } from "./client.js";

export const MEDIA_WRAPPERS = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
  "editedMessage",
  "associatedChildMessage",
  "groupStatusMessage",
  "groupStatusMessageV2",
] as const;

const VIEW_ONCE_WRAPPERS = new Set([
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
]);

const MEDIA_KEYS = {
  imageMessage: "image",
  audioMessage: "audio",
  videoMessage: "video",
  documentMessage: "document",
  stickerMessage: "sticker",
} as const satisfies Record<string, MediaKind>;

export const MEDIA_UNWRAP_LIMIT = 16;
export const TEXT_UNWRAP_LIMIT = 5;

export interface InspectableMessage {
  key?: {
    isViewOnce?: boolean | null;
    id?: string | null;
    remoteJid?: string | null;
  } | null;
  message?: Record<string, unknown> | null;
}

export interface MediaInspection {
  viewOnce: boolean;
  voice: boolean;
  overflow: boolean;
  withheld: boolean;
  kind?: MediaKind;
  mimetype?: string;
  sizeBytes?: number;
  caption?: string;
  filename?: string;
  content?: Record<string, unknown>;
}

/** Inspect the message's own wrapper chain. Quoted content is never entered. */
export function inspectInboundMedia(raw: InspectableMessage): MediaInspection {
  const walked = unwrapOwn(raw.message ?? undefined, MEDIA_UNWRAP_LIMIT);
  const media = walked.content ? mediaFields(walked.content) : undefined;
  const keyViewOnce = raw.key?.isViewOnce === true;
  const innerViewOnce = media?.viewOnce === true;
  const viewOnce = keyViewOnce || walked.viewOnce || innerViewOnce;
  const overflow = walked.overflow;
  const withheld = viewOnce && !overflow && media === undefined;
  const inspection: MediaInspection = {
    viewOnce,
    voice: media?.voice === true,
    overflow,
    withheld,
  };
  if (walked.content) inspection.content = walked.content;
  if (media?.kind) inspection.kind = media.kind;
  if (media?.mimetype) inspection.mimetype = media.mimetype;
  if (media?.sizeBytes !== undefined) inspection.sizeBytes = media.sizeBytes;
  if (media?.caption) inspection.caption = media.caption;
  if (media?.filename) inspection.filename = media.filename;
  return inspection;
}

export function unwrapText(
  message: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return unwrapOwn(message, TEXT_UNWRAP_LIMIT).content;
}

function unwrapOwn(
  message: Record<string, unknown> | undefined,
  limit: number,
): { content?: Record<string, unknown>; viewOnce: boolean; overflow: boolean } {
  if (!message) return { viewOnce: false, overflow: false };
  let current = message;
  let viewOnce = false;
  for (let depth = 0; depth < limit; depth += 1) {
    const wrapper = MEDIA_WRAPPERS.find((key) => isRecord(current[key]));
    if (!wrapper) return { content: current, viewOnce, overflow: false };
    if (VIEW_ONCE_WRAPPERS.has(wrapper)) viewOnce = true;
    const inner = current[wrapper];
    if (!isRecord(inner) || !isRecord(inner.message)) {
      return { content: current, viewOnce, overflow: false };
    }
    current = inner.message;
  }
  const stillWrapped = MEDIA_WRAPPERS.some((key) => isRecord(current[key]));
  if (stillWrapped) {
    if (VIEW_ONCE_WRAPPERS.has(MEDIA_WRAPPERS.find((key) => isRecord(current[key])) ?? "")) {
      viewOnce = true;
    }
    return { content: current, viewOnce, overflow: true };
  }
  return { content: current, viewOnce, overflow: false };
}

function mediaFields(content: Record<string, unknown>):
  | {
      kind: MediaKind;
      viewOnce: boolean;
      voice: boolean;
      mimetype?: string;
      sizeBytes?: number;
      caption?: string;
      filename?: string;
    }
  | undefined {
  for (const [key, kind] of Object.entries(MEDIA_KEYS) as [keyof typeof MEDIA_KEYS, MediaKind][]) {
    const raw = content[key];
    if (!isRecord(raw)) continue;
    const fields: {
      kind: MediaKind;
      viewOnce: boolean;
      voice: boolean;
      mimetype?: string;
      sizeBytes?: number;
      caption?: string;
      filename?: string;
    } = {
      kind,
      viewOnce: raw.viewOnce === true,
      voice: key === "audioMessage" && raw.ptt === true,
    };
    if (typeof raw.mimetype === "string" && raw.mimetype.trim() !== "")
      fields.mimetype = raw.mimetype;
    if (typeof raw.caption === "string" && raw.caption !== "") fields.caption = raw.caption;
    if (typeof raw.fileName === "string" && raw.fileName.trim() !== "")
      fields.filename = raw.fileName;
    const size = asNumber(raw.fileLength);
    if (size !== undefined && size >= 0) fields.sizeBytes = size;
    return fields;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") {
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
  }
  if (!isRecord(value)) return undefined;
  if (typeof value.toNumber === "function") {
    try {
      const number = (value as { toNumber: () => number }).toNumber();
      return Number.isFinite(number) ? number : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}
