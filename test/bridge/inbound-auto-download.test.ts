import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import { messagesPayloadSchema } from "../../src/webhook/schema.js";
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

const KNOWN = "111@s.whatsapp.net";
const UNKNOWN = "444@s.whatsapp.net";

async function start(autoDownload: string[]) {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { autoDownload });
  const client = new FakeWhatsAppClient();
  client.setContactSnapshot([{ id: KNOWN, identifiers: [KNOWN], saved: true, pnJid: KNOWN }]);
  const posts: { body: string }[] = [];
  const clock = mondayClock();
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    postImpl: async (_url, _headers, body) => {
      posts.push({ body });
      return { status: 200 };
    },
    logger: { info() {} },
  });
  await settle();
  return { bridge, client, posts, clock };
}

describe("inbound auto download", () => {
  it("AC27 downloads automatically only for allowed configured messages", async () => {
    const idle = await start([]);
    idle.client.stageMedia({
      chatId: KNOWN,
      messageId: "meta",
      media: { kind: "image", mimetype: "image/jpeg", data: Buffer.from("abc") },
    });
    idle.client.injectInbound(
      inbound({
        id: "meta",
        chatId: KNOWN,
        sender: { id: KNOWN },
        text: undefined,
        media: { kind: "image", mimetype: "image/jpeg", sizeBytes: 3, viewOnce: false },
      }),
    );
    idle.clock.advance(20_000);
    await settle();
    expect(idle.client.inboundStreamCalls).toBe(0);
    await idle.bridge.close();

    const auto = await start([KNOWN]);
    auto.client.stageMedia({
      chatId: KNOWN,
      messageId: "auto",
      media: { kind: "image", mimetype: "image/jpeg", data: Buffer.from("abc") },
    });
    auto.client.injectInbound(
      inbound({
        id: "auto",
        chatId: KNOWN,
        sender: { id: KNOWN },
        text: undefined,
        media: { kind: "image", mimetype: "image/jpeg", sizeBytes: 3, viewOnce: false },
      }),
    );
    await settle();
    auto.clock.advance(20_000);
    await settle();
    const payload = messagesPayloadSchema.parse(JSON.parse(auto.posts[0]?.body ?? "{}"));
    expect(payload.chats[0]?.messages[0]?.media?.downloaded).toBe(true);
    await auto.bridge.close();
  });

  it("AC51 skips auto-download for unknown senders but allows explicit requests", async () => {
    const { bridge, client, posts, clock } = await start([UNKNOWN]);
    client.stageMedia({
      chatId: UNKNOWN,
      messageId: "unk",
      media: { kind: "document", mimetype: "application/pdf", data: Buffer.from("xyz") },
    });
    client.injectInbound(
      inbound({
        id: "unk",
        chatId: UNKNOWN,
        sender: { id: UNKNOWN },
        text: undefined,
        media: { kind: "document", mimetype: "application/pdf", sizeBytes: 3, viewOnce: false },
      }),
    );
    await settle();
    clock.advance(20_000);
    await settle();
    const payload = messagesPayloadSchema.parse(JSON.parse(posts[0]?.body ?? "{}"));
    expect(payload.chats[0]?.messages[0]?.media?.downloaded).toBe(false);
    expect(payload.chats[0]?.messages[0]?.media?.sender_known).toBe(false);
    expect(client.inboundStreamCalls).toBe(0);
    const response = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(UNKNOWN)}&id=unk`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe("xyz");
    await bridge.close();
  });
});
