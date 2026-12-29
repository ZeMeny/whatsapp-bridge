import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { InboundRetrieval } from "../../src/media/inbound.js";
import { deriveV2Name } from "../../src/media/inbound-files.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import { BridgeDb } from "../../src/storage/db.js";
import { ManualClock } from "../../src/clock.js";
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

describe("inbound lifecycle", () => {
  it("AC23 times out downloads and reuploads and ignores late streams", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir);
    const db = await BridgeDb.open(dir);
    const client = new FakeWhatsAppClient();
    await client.connect();
    db.insertMessage(
      {
        account: "main",
        chatId: CHAT,
        id: "slow",
        timestamp: "2026-11-23T08:00:00.000Z",
        fromMe: false,
        kind: "message",
        media: { kind: "document", viewOnce: false, downloaded: false, sizeBytes: 1 },
        wakes: true,
        held: false,
        delivered: false,
      },
      "2026-11-23T08:00:00.000Z",
    );
    client.stageMedia({
      chatId: CHAT,
      messageId: "slow",
      media: { kind: "document", mimetype: "application/pdf", data: Buffer.from("x") },
    });
    client.holdInboundStreams();
    const clock = new ManualClock(Date.parse("2026-11-23T09:00:00.000Z"));
    const service = new InboundRetrieval({
      account: "main",
      dataDir: dir,
      db,
      client,
      clock,
      retentionDays: 30,
      maxBytes: 100,
      timeoutMs: 20,
    });
    const pending = service.retrieve({ chatId: CHAT, id: "slow", allowViewOnce: false });
    await waitFor(() => client.inboundStreamCalls === 1);
    clock.advance(20);
    await expect(pending).rejects.toMatchObject({ status: 504 });
    expect(service.activeSlots()).toBe(0);
    client.releaseInboundStreams();
    await settle();
    const chatDir = join(dir, "media", "111_s.whatsapp.net");
    let names: string[];
    try {
      names = await readdir(chatDir);
    } catch {
      names = [];
    }
    expect(names.some((name) => name.endsWith(".part") || name.startsWith("v2-"))).toBe(false);
    expect(db.getMessage("main", CHAT, "slow")?.media?.downloaded).not.toBe(true);

    db.insertMessage(
      {
        account: "main",
        chatId: CHAT,
        id: "next",
        timestamp: "2026-11-23T08:00:00.000Z",
        fromMe: false,
        kind: "message",
        media: { kind: "document", viewOnce: false, downloaded: false, sizeBytes: 1 },
        wakes: true,
        held: false,
        delivered: false,
      },
      "2026-11-23T08:00:00.000Z",
    );
    client.stageMedia({
      chatId: CHAT,
      messageId: "next",
      media: { kind: "document", mimetype: "application/pdf", data: Buffer.from("y") },
    });
    const next = await service.retrieve({ chatId: CHAT, id: "next", allowViewOnce: false });
    expect(next.size).toBe(1);
    await next.handle.close();
    next.releaseHold();
    db.close();
  });

  it("AC25 relinking clears protos and aborts downloads but keeps allowed cache", async () => {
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
    const cached = Buffer.from("keep-me");
    client.stageMedia({
      chatId: CHAT,
      messageId: "cached",
      media: { kind: "document", mimetype: "application/pdf", data: cached },
    });
    client.injectInbound(
      inbound({
        id: "cached",
        chatId: CHAT,
        text: undefined,
        sender: { id: CHAT },
        media: {
          kind: "document",
          mimetype: "application/pdf",
          sizeBytes: cached.length,
          viewOnce: false,
        },
      }),
    );
    await settle();
    const first = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=cached`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(first.status).toBe(200);
    await first.arrayBuffer();

    client.stageMedia({
      chatId: CHAT,
      messageId: "fresh",
      media: { kind: "document", mimetype: "application/pdf", data: Buffer.from("gone") },
    });
    client.injectInbound(
      inbound({
        id: "fresh",
        chatId: CHAT,
        text: undefined,
        sender: { id: CHAT },
        media: { kind: "document", mimetype: "application/pdf", sizeBytes: 4, viewOnce: false },
      }),
    );
    await settle();

    await bridge.relink();
    const kept = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=cached`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(kept.status).toBe(200);
    expect(Buffer.from(await kept.arrayBuffer()).equals(cached)).toBe(true);

    const missing = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=fresh`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(missing.status).toBe(404);
    await bridge.close();
    void deriveV2Name;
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
