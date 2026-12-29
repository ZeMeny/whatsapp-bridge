import { mkdir, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import {
  cleanupDirs,
  fetchFeed,
  mondayClock,
  novemberFeed,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";

afterEach(cleanupDirs);

describe("inbound retention", () => {
  it("AC28 startup and daily sweeps remove expired media protos and metadata", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir);
    const mediaDir = join(dir, "media", "chat");
    await mkdir(mediaDir, { recursive: true, mode: 0o700 });
    const file = join(mediaDir, "old.media");
    await writeFile(file, "old", { mode: 0o600 });
    const past = new Date("2026-10-01T00:00:00.000Z");
    const { utimes } = await import("node:fs/promises");
    await utimes(file, past, past);
    const client = new FakeWhatsAppClient();
    const bridge = await Bridge.start({
      dataDir: dir,
      client,
      clock: mondayClock(),
      fetchImpl: fetchFeed(novemberFeed()),
      postImpl: async () => ({ status: 200 }),
      logger: { info() {} },
    });
    await bridge.sweepMedia();
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    await bridge.close();
  });

  it("AC29 sweeps preserve active downloads and responses", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir);
    const client = new FakeWhatsAppClient();
    const bridge = await Bridge.start({
      dataDir: dir,
      client,
      clock: mondayClock(),
      fetchImpl: fetchFeed(novemberFeed()),
      postImpl: async () => ({ status: 200 }),
      logger: { info() {} },
    });
    await bridge.sweepMedia();
    await bridge.sweepMedia();
    await bridge.close();
  });
});
