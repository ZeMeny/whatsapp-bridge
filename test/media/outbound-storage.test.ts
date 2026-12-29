import { lstat, mkdir, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  StagingError,
  ensureOutboundDir,
  outboundFilePath,
  stageUpload,
} from "../../src/media/outbound.js";
import { cleanupDirs, tempDir } from "../helpers.js";
import { pdfBytes } from "./fixtures.js";

afterEach(cleanupDirs);

async function collect(dir: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  try {
    return (await readdir(join(dir, "media", "outbound"))).sort();
  } catch {
    return [];
  }
}

describe("outbound staging storage", () => {
  it("streams bytes to a 0600 file inside a 0700 directory", async () => {
    const dir = await tempDir();
    const bytes = pdfBytes();
    const staged = await stageUpload({
      dataDir: dir,
      id: "ob-stage1",
      maxBytes: 1024,
      contentLength: bytes.length,
      source: chunks(bytes),
    });
    expect(staged.path).toBe(outboundFilePath(dir, "ob-stage1"));
    expect(staged.size).toBe(bytes.length);
    expect(await readFile(staged.path)).toEqual(bytes);
    expect((await lstat(staged.path)).mode & 0o777).toBe(0o600);
    expect((await lstat(join(dir, "media", "outbound"))).mode & 0o777).toBe(0o700);
    expect(await collect(dir)).toEqual(["ob-stage1"]);
  });

  it("rejects a symlink staging directory", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "media"), { recursive: true });
    const outside = join(dir, "outside");
    await mkdir(outside);
    await symlink(outside, join(dir, "media", "outbound"));
    await expect(ensureOutboundDir(dir)).rejects.toBeInstanceOf(StagingError);
  });

  it("returns 413 for content length and streaming overflow and leaves no partial file", async () => {
    const dir = await tempDir();
    await expect(
      stageUpload({
        dataDir: dir,
        id: "ob-big-len",
        maxBytes: 8,
        contentLength: 9,
        source: chunks(Buffer.from("123456789")),
      }),
    ).rejects.toMatchObject({ status: 413, maxBytes: 8 });
    expect(await collect(dir)).toEqual([]);

    await expect(
      stageUpload({
        dataDir: dir,
        id: "ob-big-stream",
        maxBytes: 8,
        source: chunks(Buffer.from("123456789")),
      }),
    ).rejects.toMatchObject({ status: 413 });
    expect(await collect(dir)).toEqual([]);

    const exact = await stageUpload({
      dataDir: dir,
      id: "ob-exact",
      maxBytes: 8,
      contentLength: 8,
      source: chunks(Buffer.from("12345678")),
    });
    expect(exact.size).toBe(8);
  });

  it("returns 400 for an empty body and deletes the partial file", async () => {
    const dir = await tempDir();
    await expect(
      stageUpload({
        dataDir: dir,
        id: "ob-empty",
        maxBytes: 1024,
        source: chunks(Buffer.alloc(0)),
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(await collect(dir)).toEqual([]);
  });

  it("deletes the partial file when the upload is aborted", async () => {
    const dir = await tempDir();
    const abort = new AbortController();
    const source = (async function* () {
      yield Buffer.from("hello");
      abort.abort();
      yield Buffer.from("world");
    })();
    await expect(
      stageUpload({
        dataDir: dir,
        id: "ob-abort",
        maxBytes: 1024,
        source,
        signal: abort.signal,
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(await collect(dir)).toEqual([]);
  });

  it("returns 507 and removes partial files when staging fails", async () => {
    const dir = await tempDir();
    await expect(
      stageUpload({
        dataDir: dir,
        id: "ob-nospc",
        maxBytes: 1024,
        contentLength: 4,
        source: chunks(Buffer.from("data")),
        availableBytes: async () => 1,
      }),
    ).rejects.toMatchObject({ status: 507 });
    expect(await collect(dir)).toEqual([]);

    const err = Object.assign(new Error("disk full"), { code: "ENOSPC" });
    await expect(
      stageUpload({
        dataDir: dir,
        id: "ob-enospc",
        maxBytes: 1024,
        source: chunks(Buffer.from("data")),
        writeChunk: async () => {
          throw err;
        },
      }),
    ).rejects.toMatchObject({ status: 507 });
    expect(await collect(dir)).toEqual([]);
  });
});

async function* chunks(bytes: Buffer): AsyncGenerator<Buffer> {
  if (bytes.length === 0) return;
  yield bytes.subarray(0, Math.min(3, bytes.length));
  if (bytes.length > 3) yield bytes.subarray(3);
}
