import { afterEach, describe, expect, it } from "vitest";
import { InboundRetrieval } from "../../src/media/inbound.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import { BridgeDb } from "../../src/storage/db.js";
import { ManualClock } from "../../src/clock.js";
import { cleanupDirs, tempDir, writeBridgeFiles } from "../helpers.js";

afterEach(cleanupDirs);

const CHAT = "111@s.whatsapp.net";

async function setup(options?: { connected?: boolean; maxBytes?: number; retentionDays?: number }) {
  const dir = await tempDir();
  await writeBridgeFiles(dir);
  const db = await BridgeDb.open(dir);
  const client = new FakeWhatsAppClient();
  if (options?.connected !== false) await client.connect();
  const clock = new ManualClock(Date.parse("2026-11-23T09:00:00.000Z"));
  const service = new InboundRetrieval({
    account: "main",
    dataDir: dir,
    db,
    client,
    clock,
    retentionDays: options?.retentionDays ?? 30,
    maxBytes: options?.maxBytes ?? 52428800,
    timeoutMs: 120000,
  });
  return { dir, db, client, clock, service };
}

function storeMessage(
  db: BridgeDb,
  id: string,
  media: Record<string, unknown>,
  extra?: { fromMe?: boolean; timestamp?: string },
) {
  db.insertMessage(
    {
      account: "main",
      chatId: CHAT,
      id,
      timestamp: extra?.timestamp ?? "2026-11-23T08:00:00.000Z",
      fromMe: extra?.fromMe ?? false,
      kind: "message",
      media: { kind: "document", mimetype: "application/pdf", downloaded: false, ...media },
      wakes: true,
      held: false,
      delivered: false,
    },
    "2026-11-23T08:00:00.000Z",
  );
}

describe("inbound retrieval service", () => {
  it("AC7 shares ordinary downloads and limits upstream concurrency", async () => {
    const { db, client, service } = await setup();
    const bytes = Buffer.from("shared-bytes");
    storeMessage(db, "one", { sizeBytes: bytes.length, viewOnce: false });
    client.stageMedia({
      chatId: CHAT,
      messageId: "one",
      media: { kind: "document", mimetype: "application/pdf", data: bytes },
    });
    client.holdInboundStreams();
    const first = service.retrieve({ chatId: CHAT, id: "one", allowViewOnce: false });
    const second = service.retrieve({ chatId: CHAT, id: "one", allowViewOnce: false });
    await settle();
    expect(client.inboundStreamCalls).toBe(1);
    client.releaseInboundStreams();
    const [a, b] = await Promise.all([first, second]);
    expect(a.size).toBe(bytes.length);
    expect(b.size).toBe(bytes.length);
    await a.handle.close();
    await b.handle.close();

    for (const id of ["a", "b", "c"]) {
      storeMessage(db, id, { sizeBytes: 1, viewOnce: false });
      client.stageMedia({
        chatId: CHAT,
        messageId: id,
        media: { kind: "document", mimetype: "application/pdf", data: Buffer.from(id) },
      });
    }
    client.inboundStreamCalls = 0;
    client.holdInboundStreams();
    const pending = ["a", "b", "c"].map((id) =>
      service.retrieve({ chatId: CHAT, id, allowViewOnce: false }),
    );
    await waitFor(() => client.inboundStreamCalls === 2 && client.activeInboundStreams === 2);
    expect(client.inboundStreamCalls).toBe(2);
    client.releaseInboundStreams(1);
    await waitFor(() => client.inboundStreamCalls === 3);
    client.releaseInboundStreams();
    const opened = await Promise.all(pending);
    for (const item of opened) await item.handle.close();
    db.close();
  });

  it("AC13 enforces the message age boundary on every retrieval path", async () => {
    const { db, client, service, clock } = await setup({ retentionDays: 30 });
    const bytes = Buffer.from("aged");
    const exact = new Date(clock.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const expired = new Date(clock.now() - 30 * 24 * 60 * 60 * 1000 - 1).toISOString();
    storeMessage(db, "exact", { sizeBytes: bytes.length, viewOnce: false }, { timestamp: exact });
    storeMessage(db, "old", { sizeBytes: bytes.length, viewOnce: false }, { timestamp: expired });
    client.stageMedia({
      chatId: CHAT,
      messageId: "exact",
      media: { kind: "document", mimetype: "application/pdf", data: bytes },
    });
    const ok = await service.retrieve({ chatId: CHAT, id: "exact", allowViewOnce: false });
    await ok.handle.close();
    await expect(
      service.retrieve({ chatId: CHAT, id: "old", allowViewOnce: false }),
    ).rejects.toMatchObject({ status: 410 });
    db.close();
  });

  it("AC14 limits declared streamed and cached sizes", async () => {
    const { db, client, service } = await setup({ maxBytes: 8 });
    storeMessage(db, "big", { sizeBytes: 9, viewOnce: false });
    await expect(
      service.retrieve({ chatId: CHAT, id: "big", allowViewOnce: false }),
    ).rejects.toMatchObject({ status: 413, maxBytes: 8 });
    expect(client.inboundStreamCalls).toBe(0);

    storeMessage(db, "stream", { viewOnce: false });
    client.stageMedia({
      chatId: CHAT,
      messageId: "stream",
      media: { kind: "document", mimetype: "application/pdf", data: Buffer.alloc(9, 1) },
    });
    await expect(
      service.retrieve({ chatId: CHAT, id: "stream", allowViewOnce: false }),
    ).rejects.toMatchObject({ status: 413 });

    storeMessage(db, "exact", { sizeBytes: 8, viewOnce: false });
    client.stageMedia({
      chatId: CHAT,
      messageId: "exact",
      media: { kind: "document", mimetype: "application/pdf", data: Buffer.alloc(8, 2) },
    });
    const ok = await service.retrieve({ chatId: CHAT, id: "exact", allowViewOnce: false });
    expect(ok.size).toBe(8);
    await ok.handle.close();
    db.close();
  });

  it("AC20 reuploads expired media once and persists the refreshed location", async () => {
    const { db, client, service } = await setup();
    const bytes = Buffer.from("fresh");
    storeMessage(db, "exp", { sizeBytes: bytes.length, viewOnce: false });
    client.stageMedia({
      chatId: CHAT,
      messageId: "exp",
      media: { kind: "document", mimetype: "application/pdf", data: bytes },
    });
    client.failInboundDownload(404, 1);
    const retrieved = await service.retrieve({ chatId: CHAT, id: "exp", allowViewOnce: false });
    expect(retrieved.size).toBe(bytes.length);
    expect(client.reuploadCalls).toBe(1);
    await retrieved.handle.close();
    db.close();
  });

  it("AC21 does not repeat or incorrectly trigger reuploads", async () => {
    const refused = await setup();
    storeMessage(refused.db, "ref", { sizeBytes: 1, viewOnce: false });
    refused.client.stageMedia({
      chatId: CHAT,
      messageId: "ref",
      media: { kind: "document", mimetype: "application/pdf", data: Buffer.from("x") },
    });
    refused.client.failInboundDownload(410, 2);
    refused.client.refuseInboundReupload();
    await expect(
      refused.service.retrieve({ chatId: CHAT, id: "ref", allowViewOnce: false }),
    ).rejects.toMatchObject({ status: 410 });
    expect(refused.client.reuploadCalls).toBe(1);
    refused.db.close();

    const server = await setup();
    storeMessage(server.db, "five", { sizeBytes: 1, viewOnce: false });
    server.client.stageMedia({
      chatId: CHAT,
      messageId: "five",
      media: { kind: "document", mimetype: "application/pdf", data: Buffer.from("x") },
    });
    server.client.failInboundDownload(500, 1);
    await expect(
      server.service.retrieve({ chatId: CHAT, id: "five", allowViewOnce: false }),
    ).rejects.toMatchObject({ status: 502 });
    expect(server.client.reuploadCalls).toBe(0);
    server.db.close();
  });

  it("AC16 maps disconnection and local storage failures", async () => {
    const disconnected = await setup({ connected: false });
    storeMessage(disconnected.db, "miss", { sizeBytes: 1, viewOnce: false });
    await expect(
      disconnected.service.retrieve({ chatId: CHAT, id: "miss", allowViewOnce: false }),
    ).rejects.toMatchObject({ status: 503 });
    disconnected.db.close();

    const { db, client, service } = await setup();
    const bytes = Buffer.from("cached");
    storeMessage(db, "cached", { sizeBytes: bytes.length, viewOnce: false });
    client.stageMedia({
      chatId: CHAT,
      messageId: "cached",
      media: { kind: "document", mimetype: "application/pdf", data: bytes },
    });
    const first = await service.retrieve({ chatId: CHAT, id: "cached", allowViewOnce: false });
    await first.handle.close();
    await client.disconnect();
    const cached = await service.retrieve({ chatId: CHAT, id: "cached", allowViewOnce: false });
    expect(cached.size).toBe(bytes.length);
    await cached.handle.close();

    storeMessage(db, "disk", { sizeBytes: 1, viewOnce: false });
    client.stageMedia({
      chatId: CHAT,
      messageId: "disk",
      media: { kind: "document", mimetype: "application/pdf", data: Buffer.from("x") },
    });
    await client.connect();
    service.setAvailableBytes(async () => 0);
    await expect(
      service.retrieve({ chatId: CHAT, id: "disk", allowViewOnce: false }),
    ).rejects.toMatchObject({ status: 507 });
    db.close();
  });
});

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("condition not reached");
}
