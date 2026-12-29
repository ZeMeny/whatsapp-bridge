import { mkdir, writeFile, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { deriveV2Name } from "../../src/media/inbound-files.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import { BridgeDb } from "../../src/storage/db.js";
import {
  cleanupDirs,
  fetchFeed,
  inbound,
  mondayClock,
  novemberFeed,
  settle,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";

afterEach(cleanupDirs);

const CHAT = "111@s.whatsapp.net";

describe("inbound retention", () => {
  it("AC28 startup and daily sweeps remove expired media protos and metadata", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir);
    const chatDir = join(dir, "media", "111_s.whatsapp.net");
    await mkdir(chatDir, { recursive: true, mode: 0o700 });
    const v2 = join(chatDir, deriveV2Name("main", CHAT, "old"));
    await writeFile(v2, "old", { mode: 0o600 });
    const leftover = join(chatDir, ".wab-inbound-leftover.part");
    await writeFile(leftover, "part", { mode: 0o600 });
    const db = await BridgeDb.open(dir);
    db.insertMessage(
      {
        account: "main",
        chatId: CHAT,
        id: "old",
        timestamp: "2026-10-01T00:00:00.000Z",
        fromMe: false,
        kind: "message",
        text: "keep text",
        media: {
          kind: "document",
          viewOnce: false,
          downloaded: true,
          path: "/previous/host/secret",
        },
        wakes: true,
        held: false,
        delivered: true,
      },
      "2026-10-01T00:00:00.000Z",
    );
    db.close();

    const client = new FakeWhatsAppClient();
    const bridge = await Bridge.start({
      dataDir: dir,
      client,
      clock: mondayClock(),
      fetchImpl: fetchFeed(novemberFeed()),
      postImpl: async () => ({ status: 200 }),
      logger: { info() {} },
    });
    await expect(stat(leftover)).rejects.toMatchObject({ code: "ENOENT" });
    await bridge.sweepMedia();
    await expect(stat(v2)).rejects.toMatchObject({ code: "ENOENT" });
    const reopened = await BridgeDb.open(dir);
    const row = reopened.getMessage("main", CHAT, "old");
    expect(row?.text).toBe("keep text");
    expect(row?.media?.downloaded).toBe(false);
    expect(row?.media?.path).toBeUndefined();
    reopened.close();
    await bridge.close();
  });

  it("AC29 sweeps preserve active downloads and responses", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir);
    const client = new FakeWhatsAppClient();
    const clock = mondayClock();
    const bridge = await Bridge.start({
      dataDir: dir,
      client,
      clock,
      fetchImpl: fetchFeed(novemberFeed()),
      postImpl: async () => ({ status: 200 }),
      logger: { info() {} },
    });
    const bytes = Buffer.from("held-bytes");
    client.stageMedia({
      chatId: CHAT,
      messageId: "live",
      media: { kind: "document", mimetype: "application/pdf", data: bytes },
    });
    client.injectInbound(
      inbound({
        id: "live",
        chatId: CHAT,
        text: undefined,
        sender: { id: CHAT },
        media: {
          kind: "document",
          mimetype: "application/pdf",
          sizeBytes: bytes.length,
          viewOnce: false,
        },
      }),
    );
    await settle();
    client.holdInboundStreams();
    const pending = fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=live`,
      { headers: { authorization: "Bearer test-token" } },
    );
    await waitFor(() => client.inboundStreamCalls === 1);
    const sweep = bridge.sweepMedia();
    client.releaseInboundStreams();
    const response = await pending;
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
    await sweep;
    const again = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=live`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(again.status).toBe(200);
    await again.arrayBuffer();
    await bridge.close();
  });
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition not reached");
}

void utimes;
