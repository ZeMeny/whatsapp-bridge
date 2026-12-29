import { createHash } from "node:crypto";
import { Readable } from "node:stream";

/** Distinct synthetic chunks used by streaming download tests. */
export function syntheticChunks(seed: string, count = 3, size = 16): Buffer[] {
  const chunks: Buffer[] = [];
  for (let index = 0; index < count; index += 1) {
    const chunk = Buffer.alloc(size);
    chunk.write(`${seed}:${index}`);
    chunks.push(chunk);
  }
  return chunks;
}

export function concatChunks(chunks: readonly Uint8Array[]): Buffer {
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function sha256Bytes(data: Uint8Array): Buffer {
  return createHash("sha256").update(data).digest();
}

/** A readable that yields the given chunks, then ends. */
export function streamFromChunks(chunks: readonly Uint8Array[]): Readable {
  return Readable.from(chunks.map((chunk) => Buffer.from(chunk)));
}

/** Hold a stream until the test releases the next chunk or ends it. */
export function deferredStream(): {
  stream: Readable;
  push: (chunk: Uint8Array) => void;
  end: () => void;
  fail: (error: Error) => void;
} {
  const stream = new Readable({ read() {} });
  return {
    stream,
    push(chunk) {
      stream.push(Buffer.from(chunk));
    },
    end() {
      stream.push(null);
    },
    fail(error) {
      stream.destroy(error);
    },
  };
}

export const SYNTHETIC_CHAT = "111@s.whatsapp.net";
export const SYNTHETIC_GROUP = "333@g.us";
export const SYNTHETIC_SENDER = "111@s.whatsapp.net";
export const SYNTHETIC_ID = "MSG1";
