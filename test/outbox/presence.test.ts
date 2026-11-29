import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import type { ManualClock } from "../../src/clock.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import type { PresenceUpdate } from "../../src/sessions/client.js";
import {
  cleanupDirs,
  fetchFeed,
  mondayClock,
  novemberFeed,
  settle,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";

const CHAT = "120363012345678901@g.us";

afterEach(cleanupDirs);

function closedSocket(statusCode: number): Error {
  return Object.assign(new Error("Connection Closed"), { output: { statusCode } });
}

async function start(): Promise<{
  bridge: Bridge;
  client: FakeWhatsAppClient;
  clock: ManualClock;
}> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { shabbat: false });
  const clock = mondayClock();
  const client = new FakeWhatsAppClient();
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    logger: { info() {} },
  });
  return { bridge, client, clock };
}

function statuses(bridge: Bridge): string[] {
  return bridge.listOutbox().map((row) => row.status);
}

describe("outbox presence failures", () => {
  it("keeps the row sent when paused presence throws after the send", async () => {
    const { bridge, client, clock } = await start();
    try {
      client.failPresence((update: PresenceUpdate) =>
        update.scope === "chat" && update.presence === "paused" ? closedSocket(428) : undefined,
      );
      bridge.enqueue({ chatId: CHAT, text: "See you Monday" });
      clock.advance(0);
      await settle();

      expect({ status: statuses(bridge), sends: client.sent.length }).toEqual({
        status: ["sent"],
        sends: 1,
      });

      client.emitConnection({ state: "disconnected" });
      client.emitConnection({ state: "connected" });
      clock.advance(120_000);
      await settle();
      expect(client.sent).toHaveLength(1);
      expect(statuses(bridge)).toEqual(["sent"]);
    } finally {
      await bridge.close();
    }
  });

  it("requeues a composing failure when the socket is closed and sends once after reconnect", async () => {
    const { bridge, client, clock } = await start();
    try {
      let thrown = false;
      client.failPresence((update: PresenceUpdate) => {
        if (thrown || update.scope !== "chat" || update.presence !== "composing") return undefined;
        thrown = true;
        return closedSocket(428);
      });
      bridge.enqueue({ chatId: CHAT, text: "See you Monday" });
      clock.advance(0);
      await settle();

      expect({ status: statuses(bridge), sends: client.sent.length }).toEqual({
        status: ["queued"],
        sends: 0,
      });
      expect(bridge.listOutbox("failed")).toEqual([]);

      clock.advance(120_000);
      await settle();
      expect(client.sent).toHaveLength(0);
      expect(statuses(bridge)).toEqual(["queued"]);

      client.emitConnection({ state: "disconnected" });
      client.emitConnection({ state: "connecting" });
      client.emitConnection({ state: "connected" });
      clock.advance(120_000);
      await settle();
      expect(client.sent).toHaveLength(1);
      expect(statuses(bridge)).toEqual(["sent"]);
      expect(bridge.listOutbox("failed")).toEqual([]);
    } finally {
      await bridge.close();
    }
  });
});
