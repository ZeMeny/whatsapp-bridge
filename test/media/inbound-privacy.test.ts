import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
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

describe("inbound privacy", () => {
  it("AC39 excludes secrets and message content from logs and errors", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir);
    const logs: Record<string, unknown>[] = [];
    const client = new FakeWhatsAppClient();
    const bridge = await Bridge.start({
      dataDir: dir,
      client,
      clock: mondayClock(),
      fetchImpl: fetchFeed(novemberFeed()),
      postImpl: async () => ({ status: 200 }),
      logger: {
        info: (obj) => logs.push(obj),
        warn: (obj) => logs.push(obj),
      },
    });
    client.stageMedia({
      chatId: "111@s.whatsapp.net",
      messageId: "priv",
      media: {
        kind: "document",
        mimetype: "application/pdf",
        data: Buffer.from("SECRET-CONTENT"),
        filename: "secret-name.pdf",
      },
    });
    client.injectInbound(
      inbound({
        id: "priv",
        chatId: "111@s.whatsapp.net",
        text: undefined,
        sender: { id: "111@s.whatsapp.net" },
        media: {
          kind: "document",
          caption: "secret-caption",
          filename: "secret-name.pdf",
          viewOnce: false,
        },
      }),
    );
    await settle();
    const response = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent("111@s.whatsapp.net")}&id=priv`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    const dumped = JSON.stringify(logs);
    expect(dumped).not.toContain("SECRET-CONTENT");
    expect(dumped).not.toContain("secret-caption");
    expect(dumped).not.toContain("secret-name.pdf");
    expect(dumped).not.toContain("test-token");
    expect(dumped).not.toContain("111@s.whatsapp.net");
    await bridge.close();
  });
});
