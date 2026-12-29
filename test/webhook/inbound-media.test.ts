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

describe("inbound media webhooks", () => {
  it("AC30 adds safe media fields to messages and digests", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir);
    const client = new FakeWhatsAppClient();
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
    client.injectInbound(
      inbound({
        id: "doc1",
        text: undefined,
        media: {
          kind: "document",
          mimetype: "application/pdf",
          sizeBytes: 4,
          filename: "note.pdf",
          viewOnce: false,
          voice: false,
        },
      }),
    );
    clock.advance(20_000);
    await settle();
    const payload = messagesPayloadSchema.parse(JSON.parse(posts[0]?.body ?? "{}"));
    const media = payload.chats[0]?.messages[0]?.media;
    expect(media?.download_url).toContain("/v1/media/content?");
    expect(media?.fetch_hint).toContain("wab media download");
    expect(media?.voice).toBe(false);
    expect(media?.view_once).toBe(false);
    expect(JSON.stringify(payload)).not.toContain("mediaKey");
    await bridge.close();
  });

  it("AC31 omits restricted hints quotes commands and preserves limits", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir);
    const client = new FakeWhatsAppClient();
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
    client.injectInbound(
      inbound({
        id: "vo",
        text: undefined,
        media: { kind: "image", viewOnce: true, voice: false },
      }),
    );
    clock.advance(20_000);
    await settle();
    const payload = messagesPayloadSchema.parse(JSON.parse(posts[0]?.body ?? "{}"));
    const media = payload.chats[0]?.messages[0]?.media;
    expect(media?.view_once).toBe(true);
    expect(media?.download_url).toBeUndefined();
    expect(media?.fetch_hint).toBeUndefined();
    expect(JSON.stringify(payload)).not.toContain("allow_view_once");
    await bridge.close();
  });
});
