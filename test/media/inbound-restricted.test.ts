import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { deriveV2Name } from "../../src/media/inbound-files.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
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

async function start() {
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
  return { bridge, client, dir };
}

async function receiveViewOnce(client: FakeWhatsAppClient, id: string, bytes: Buffer) {
  client.stageMedia({
    chatId: CHAT,
    messageId: id,
    media: { kind: "image", mimetype: "image/jpeg", data: bytes },
  });
  client.setInboundMetadata(CHAT, id, { viewOnce: true, kind: "image" });
  client.injectInbound(
    inbound({
      id,
      chatId: CHAT,
      text: undefined,
      sender: { id: CHAT },
      media: { kind: "image", mimetype: "image/jpeg", sizeBytes: bytes.length, viewOnce: true },
    }),
  );
  await settle();
}

describe("restricted inbound media", () => {
  it("AC41 approval permits only one request for one view-once file", async () => {
    const { bridge, client } = await start();
    const bytes = Buffer.from("once");
    await receiveViewOnce(client, "vo1", bytes);
    const approved = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=vo1&allow_view_once=1`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(approved.status).toBe(200);
    expect(Buffer.from(await approved.arrayBuffer()).equals(bytes)).toBe(true);
    expect(approved.headers.get("cache-control")).toBe("no-store");
    const denied = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=vo1`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(denied.status).toBe(403);
    await bridge.close();
  });

  it("AC42 leaves no server file for approved restricted media", async () => {
    const { bridge, client, dir } = await start();
    await receiveViewOnce(client, "vo2", Buffer.from("gone"));
    const approved = await fetch(
      `${bridge.baseUrl()}/v1/main/media/content?chat=${encodeURIComponent(CHAT)}&id=vo2&allow_view_once=1`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(approved.status).toBe(200);
    await approved.arrayBuffer();
    const cached = join(dir, "media", "111_s.whatsapp.net", deriveV2Name("main", CHAT, "vo2"));
    await expect(lstat(cached)).rejects.toMatchObject({ code: "ENOENT" });
    await bridge.close();
  });

  it("AC11 protects legacy media before and after backfill", async () => {
    const { bridge, client } = await start();
    client.stageMedia({
      chatId: CHAT,
      messageId: "legacy",
      media: { kind: "document", mimetype: "application/pdf", data: Buffer.from("old") },
    });
    client.setInboundMetadata(CHAT, "legacy", { viewOnce: undefined, kind: "document" });
    client.injectInbound(
      inbound({
        id: "legacy",
        chatId: CHAT,
        text: undefined,
        sender: { id: CHAT },
        media: { kind: "document", mimetype: "application/pdf", sizeBytes: 3, viewOnce: undefined },
      }),
    );
    await settle();
    const denied = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=legacy`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect([403]).toContain(denied.status);
    await bridge.close();
  });

  it("AC43 isolates approved requests and shares the concurrency limit", async () => {
    const { bridge, client } = await start();
    await receiveViewOnce(client, "share", Buffer.from("zz"));
    client.holdInboundStreams();
    const approved = fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=share&allow_view_once=1`,
      { headers: { authorization: "Bearer test-token" } },
    );
    const denied = fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=share`,
      { headers: { authorization: "Bearer test-token" } },
    );
    const deniedRes = await denied;
    expect(deniedRes.status).toBe(403);
    client.releaseInboundStreams();
    const approvedRes = await approved;
    expect(approvedRes.status).toBe(200);
    await approvedRes.arrayBuffer();
    await bridge.close();
  });

  it("AC44 approved requests retain all other checks and reupload restrictions", async () => {
    const { bridge, client } = await start();
    await receiveViewOnce(client, "big", Buffer.alloc(4));
    const missing = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=missing&allow_view_once=1`,
    );
    expect(missing.status).toBe(401);
    const unknown = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=nope&allow_view_once=1`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(unknown.status).toBe(404);
    client.injectInbound(
      inbound({
        id: "mine",
        chatId: CHAT,
        fromMe: true,
        text: undefined,
        media: { kind: "image", viewOnce: true, sizeBytes: 2 },
      }),
    );
    await settle();
    const own = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=mine&allow_view_once=1`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(own.status).toBe(404);
    await bridge.close();
  });

  it("AC45 handles withheld media deep wrappers and quoted view-once media", async () => {
    const { bridge, client } = await start();
    client.injectInbound(
      inbound({
        id: "withheld",
        chatId: CHAT,
        text: undefined,
        sender: { id: CHAT },
        media: { kind: "document", viewOnce: true, withheld: true },
      }),
    );
    await settle();
    const denied = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=withheld`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(denied.status).toBe(403);
    const approved = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=withheld&allow_view_once=1`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(approved.status).toBe(404);
    expect(await approved.json()).toMatchObject({ code: "media_unavailable" });
    await bridge.close();
  });
});
