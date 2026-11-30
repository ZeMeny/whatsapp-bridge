/**
 * `last_inbound_at` is the newest message that someone else sent.
 * A fromMe echo, including one stored after our own send, does not move it.
 */

import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import {
  cleanupDirs,
  fetchFeed,
  inbound,
  mondayClock,
  novemberFeed,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";

afterEach(cleanupDirs);

describe("last inbound time", () => {
  it("ignores fromMe rows", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir, { shabbat: false });
    const client = new FakeWhatsAppClient();
    const bridge = await Bridge.start({
      dataDir: dir,
      client,
      clock: mondayClock(),
      fetchImpl: fetchFeed(novemberFeed()),
      logger: { info() {} },
    });
    try {
      expect(bridge.health().last_inbound_at).toBeNull();
      client.injectInbound(
        inbound({
          id: "echo",
          fromMe: true,
          timestamp: "2026-11-23T09:00:00.000Z",
          sender: undefined,
          text: "sent by us",
        }),
      );
      expect(bridge.health().last_inbound_at).toBeNull();
      client.injectInbound(
        inbound({
          id: "them",
          fromMe: false,
          timestamp: "2026-11-23T07:00:00.000Z",
          text: "from them",
        }),
      );
      expect(bridge.health().last_inbound_at).toBe("2026-11-23T07:00:00.000Z");
      client.injectInbound(
        inbound({
          id: "echo-later",
          fromMe: true,
          timestamp: "2026-11-23T10:00:00.000Z",
          sender: undefined,
          text: "sent by us later",
        }),
      );
      expect(bridge.health().last_inbound_at).toBe("2026-11-23T07:00:00.000Z");
    } finally {
      await bridge.close();
    }
  });
});
