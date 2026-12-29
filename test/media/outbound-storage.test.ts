import { lstat, mkdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import {
  StagingError,
  ensureOutboundDir,
  outboundFilePath,
  reserveUpload,
  releaseUpload,
  stageUpload,
} from "../../src/media/outbound.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import {
  cleanupDirs,
  fetchFeed,
  fridayClock,
  mondayClock,
  novemberFeed,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";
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

  it("rejects a symlink media directory", async () => {
    const dir = await tempDir();
    const outside = join(dir, "outside-media");
    await mkdir(outside);
    await symlink(outside, join(dir, "media"));
    await expect(ensureOutboundDir(dir)).rejects.toBeInstanceOf(StagingError);
    await expect(lstat(join(outside, "outbound"))).rejects.toThrow();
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

  it("AC19 startup and daily sweeps remove orphans and partial files", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir, { shabbat: true });
    const outbound = join(dir, "media", "outbound");
    await mkdir(outbound, { recursive: true });
    await writeFile(join(outbound, "orphan-file"), "gone");
    await writeFile(join(outbound, "leftover.part"), "partial");
    const outside = join(dir, "outside-secret");
    await writeFile(outside, "keep-me");
    await symlink(outside, join(outbound, "stray-link"));

    const clock = fridayClock();
    const bridge = await Bridge.start({
      dataDir: dir,
      client: new FakeWhatsAppClient(),
      clock,
      fetchImpl: fetchFeed(novemberFeed()),
      postImpl: async () => ({ status: 200 }),
      logger: { info() {} },
    });
    const held = await fetch(
      `${bridge.baseUrl()}/v1/send-file?chat=${encodeURIComponent("972501234567@s.whatsapp.net")}`,
      {
        method: "POST",
        headers: { authorization: "Bearer test-token", "content-type": "application/octet-stream" },
        body: pdfBytes(),
      },
    );
    expect(held.status).toBe(202);
    const heldId = ((await held.json()) as { id: string }).id;
    await writeFile(join(outbound, "daily-orphan"), "gone");
    await writeFile(join(outbound, "daily.part"), "partial");
    await bridge.sweepMedia();
    const names = await collect(dir);
    expect(names).toEqual([heldId]);
    expect(await readFile(outside, "utf8")).toBe("keep-me");
    await bridge.close();

    const restarted = await Bridge.start({
      dataDir: dir,
      client: new FakeWhatsAppClient(),
      clock,
      fetchImpl: fetchFeed(novemberFeed()),
      postImpl: async () => ({ status: 200 }),
      logger: { info() {} },
    });
    expect(await collect(dir)).toEqual([heldId]);
    await restarted.close();
  });

  it("AC19 daily sweep keeps concurrent in-flight uploads", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir, { shabbat: false });
    const bridge = await Bridge.start({
      dataDir: dir,
      client: new FakeWhatsAppClient(),
      clock: mondayClock(),
      fetchImpl: fetchFeed(novemberFeed()),
      postImpl: async () => ({ status: 200 }),
      logger: { info() {} },
    });
    const id = "ob-inflight";
    reserveUpload(id);
    await mkdir(join(dir, "media", "outbound"), { recursive: true });
    await writeFile(join(dir, "media", "outbound", `${id}.part`), "partial");
    await bridge.sweepMedia();
    expect(await collect(dir)).toContain(`${id}.part`);
    releaseUpload(id);
    await bridge.sweepMedia();
    expect(await collect(dir)).not.toContain(`${id}.part`);
    await bridge.close();
  });

  it("keeps concurrent upload staged files across overlapping sweeps", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir, { shabbat: true });
    const clock = fridayClock();
    const bridge = await Bridge.start({
      dataDir: dir,
      client: new FakeWhatsAppClient(),
      clock,
      fetchImpl: fetchFeed(novemberFeed()),
      postImpl: async () => ({ status: 200 }),
      logger: { info() {} },
    });
    const chat = "972501234567@s.whatsapp.net";
    const outbound = join(dir, "media", "outbound");

    for (let attempt = 0; attempt < 20; attempt += 1) {
      await mkdir(outbound, { recursive: true });
      for (let n = 0; n < 200; n += 1) {
        await writeFile(join(outbound, `orphan-${attempt}-${n}`), "x");
      }
      const firstSweep = bridge.sweepMedia();
      const secondSweep = bridge.sweepMedia();
      const response = await fetch(
        `${bridge.baseUrl()}/v1/send-file?chat=${encodeURIComponent(chat)}`,
        {
          method: "POST",
          headers: {
            authorization: "Bearer test-token",
            "content-type": "application/octet-stream",
          },
          body: pdfBytes(),
        },
      );
      await Promise.all([firstSweep, secondSweep]);
      expect(response.status).toBe(202);
      const id = ((await response.json()) as { id: string }).id;
      const row = bridge.listOutbox().find((item) => item.id === id);
      expect(row?.status === "held_shabbat" || row?.status === "queued").toBe(true);
      expect((await lstat(join(outbound, id))).isFile()).toBe(true);
    }
    await bridge.close();
  });

  it("AC20 retention deletes expired inbound media and keeps staged outbound files", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir, { shabbat: true });
    const clock = fridayClock();
    const bridge = await Bridge.start({
      dataDir: dir,
      client: new FakeWhatsAppClient(),
      clock,
      fetchImpl: fetchFeed(novemberFeed()),
      postImpl: async () => ({ status: 200 }),
      logger: { info() {} },
    });
    const held = await fetch(
      `${bridge.baseUrl()}/v1/send-file?chat=${encodeURIComponent("972501234567@s.whatsapp.net")}`,
      {
        method: "POST",
        headers: { authorization: "Bearer test-token", "content-type": "application/octet-stream" },
        body: pdfBytes(),
      },
    );
    const heldId = ((await held.json()) as { id: string }).id;
    const inbound = join(dir, "media", "inbound-old.bin");
    await writeFile(inbound, "old");
    const old = new Date(clock.now() - 40 * 24 * 60 * 60 * 1000);
    await utimes(inbound, old, old);
    const staged = join(dir, "media", "outbound", heldId);
    await utimes(staged, old, old);
    await bridge.sweepMedia();
    await expect(lstat(inbound)).rejects.toThrow();
    expect((await lstat(staged)).isFile()).toBe(true);
    await bridge.close();
  });
});

async function* chunks(bytes: Buffer): AsyncGenerator<Buffer> {
  if (bytes.length === 0) return;
  yield bytes.subarray(0, Math.min(3, bytes.length));
  if (bytes.length > 3) yield bytes.subarray(3);
}
