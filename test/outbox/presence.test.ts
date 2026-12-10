import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import type { ManualClock } from "../../src/clock.js";
import { createBridgeLogger } from "../../src/log.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import { TransportError, type PresenceUpdate } from "../../src/sessions/client.js";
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
const OTHER = "120363012345678902@g.us";

afterEach(cleanupDirs);

function closedSocket(statusCode: number): Error {
  return Object.assign(new Error("Connection Closed"), { output: { statusCode } });
}

async function start(): Promise<{
  bridge: Bridge;
  client: FakeWhatsAppClient;
  clock: ManualClock;
  warnings: Record<string, unknown>[];
}> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { shabbat: false });
  const clock = mondayClock();
  const client = new FakeWhatsAppClient();
  const warnings: Record<string, unknown>[] = [];
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    logger: {
      info() {},
      warn(obj) {
        warnings.push(obj);
      },
    },
  });
  return { bridge, client, clock, warnings };
}

async function reconnect(client: FakeWhatsAppClient, clock: ManualClock): Promise<void> {
  client.emitConnection({ state: "disconnected" });
  client.emitConnection({ state: "connecting" });
  client.emitConnection({ state: "connected" });
  clock.advance(120_000);
  await settle();
}

function statuses(bridge: Bridge): string[] {
  return bridge.listOutbox().map((row) => row.status);
}

describe("outbox presence failures", () => {
  it("keeps the row sent when paused presence throws after the send", async () => {
    const { bridge, client, clock, warnings } = await start();
    try {
      const text = "See you Monday";
      client.failPresence((update: PresenceUpdate) =>
        update.scope === "chat" && update.presence === "paused"
          ? Object.assign(new Error(`Connection Closed for +972 50-123-4567: ${text}`), {
              output: { statusCode: 428 },
            })
          : undefined,
      );
      bridge.enqueue({ chatId: CHAT, text });
      clock.advance(0);
      await settle();

      expect({ status: statuses(bridge), sends: client.sent.length }).toEqual({
        status: ["sent"],
        sends: 1,
      });
      expect(warnings).toContainEqual(
        expect.objectContaining({
          event: "presence_failed",
          chatId: CHAT,
          reason: "(428) Connection Closed for [redacted]: [redacted]",
        }),
      );
      expect(JSON.stringify(warnings)).not.toContain("501234567");
      expect(JSON.stringify(warnings)).not.toContain(text);

      await reconnect(client, clock);
      expect(client.sent).toHaveLength(1);
      expect(statuses(bridge)).toEqual(["sent"]);
    } finally {
      await bridge.close();
    }
  });

  it("does not requeue a transient paused error after the send is committed", async () => {
    const { bridge, client, clock } = await start();
    try {
      client.failPresence((update: PresenceUpdate) =>
        update.scope === "chat" && update.presence === "paused" ? closedSocket(428) : undefined,
      );
      bridge.enqueue({ chatId: CHAT, text: "See you Monday" });
      clock.advance(0);
      await settle();
      expect({
        status: statuses(bridge),
        queued: bridge.listOutbox("queued").length,
        sends: client.sent.length,
      }).toEqual({ status: ["sent"], queued: 0, sends: 1 });

      await reconnect(client, clock);
      expect({
        status: statuses(bridge),
        queued: bridge.listOutbox("queued").length,
        sends: client.sent.length,
      }).toEqual({ status: ["sent"], queued: 0, sends: 1 });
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

      clock.advance(30_000);
      await settle();
      expect(client.sent).toHaveLength(0);
      expect(statuses(bridge)).toEqual(["queued"]);

      await reconnect(client, clock);
      expect(client.sent).toHaveLength(1);
      expect(statuses(bridge)).toEqual(["sent"]);
      expect(bridge.listOutbox("failed")).toEqual([]);
    } finally {
      await bridge.close();
    }
  });

  it("logs a non-transient composing failure and still sends once", async () => {
    const { bridge, client, clock, warnings } = await start();
    try {
      client.failPresence((update: PresenceUpdate) =>
        update.scope === "chat" && update.presence === "composing"
          ? new Error("presence unavailable")
          : undefined,
      );
      bridge.enqueue({ chatId: CHAT, text: "See you Monday" });
      clock.advance(0);
      await settle();
      expect({ status: statuses(bridge), sends: client.sent.length }).toEqual({
        status: ["sent"],
        sends: 1,
      });
      expect(warnings).toContainEqual(
        expect.objectContaining({ event: "presence_failed", reason: "presence unavailable" }),
      );
    } finally {
      await bridge.close();
    }
  });

  it("requeues a not-connected send that never reached sendMessage", async () => {
    const { bridge, client, clock } = await start();
    try {
      let thrown = false;
      client.failSend(() => {
        if (thrown) return undefined;
        thrown = true;
        return new TransportError("not_connected", "WhatsApp client is disconnected");
      });
      bridge.enqueue({ chatId: CHAT, text: "See you Monday" });
      clock.advance(0);
      await settle();
      expect({ status: statuses(bridge), sends: client.sent.length }).toEqual({
        status: ["queued"],
        sends: 0,
      });
      clock.advance(30_000);
      await settle();
      expect(client.sent).toHaveLength(0);

      await reconnect(client, clock);
      expect(client.sent).toHaveLength(1);
      expect(statuses(bridge)).toEqual(["sent"]);
    } finally {
      await bridge.close();
    }
  });

  it("retries a sendMessage failure once and then exhausts it", async () => {
    const { bridge, client, clock } = await start();
    try {
      client.failSend(() => closedSocket(428));
      bridge.enqueue({ chatId: CHAT, text: "See you Monday" });
      clock.advance(0);
      await settle();
      expect({ status: statuses(bridge), sends: client.sent.length }).toEqual({
        status: ["retrying"],
        sends: 0,
      });

      clock.advance(1);
      client.emitFrame();
      await settle();
      clock.advance(4_000);
      await settle();
      expect({
        status: statuses(bridge),
        sends: client.sent.length,
        error: bridge.listOutbox()[0]?.error,
      }).toEqual({ status: ["failed"], sends: 0, error: "retry exhausted" });

      await reconnect(client, clock);
      expect(client.sent).toHaveLength(0);
      expect(statuses(bridge)).toEqual(["failed"]);
    } finally {
      await bridge.close();
    }
  });

  it("fails the row after two transient attempts and does not send", async () => {
    const { bridge, client, clock } = await start();
    try {
      client.failPresence((update: PresenceUpdate) =>
        update.scope === "chat" && update.presence === "composing"
          ? Object.assign(new Error("Timed Out"), { output: { statusCode: 408 } })
          : undefined,
      );
      bridge.enqueue({ chatId: CHAT, text: "See you Monday" });
      clock.advance(0);
      await settle();
      expect(statuses(bridge)).toEqual(["queued"]);

      await reconnect(client, clock);
      expect({ status: statuses(bridge), sends: client.sent.length }).toEqual({
        status: ["failed"],
        sends: 0,
      });
      expect(bridge.listOutbox("failed")[0]?.error).toBe("(408) Timed Out");

      await reconnect(client, clock);
      expect(client.sent).toHaveLength(0);
      expect(statuses(bridge)).toEqual(["failed"]);
    } finally {
      await bridge.close();
    }
  });

  it("writes a redacted presence warning through the process logger", async () => {
    const mainSource = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
    const bridgeStart = mainSource.slice(mainSource.indexOf("await Bridge.start"));
    expect(bridgeStart).toContain("logger.warn");

    const dir = await tempDir();
    await writeBridgeFiles(dir, { shabbat: false });
    const clock = mondayClock();
    const fileLogger = await createBridgeLogger(join(dir, "logs"), clock.now());
    const client = new FakeWhatsAppClient();
    const text = "See you Monday";
    client.failPresence((update: PresenceUpdate) =>
      update.scope === "chat" && update.presence === "paused"
        ? Object.assign(new Error(`Connection Closed for +972 50-123-4567: ${text}`), {
            output: { statusCode: 428 },
          })
        : undefined,
    );
    const bridge = await Bridge.start({
      dataDir: dir,
      client,
      clock,
      fetchImpl: fetchFeed(novemberFeed()),
      logger: {
        info(obj) {
          fileLogger.info(obj);
        },
        warn(obj) {
          fileLogger.warn(obj);
        },
      },
    });
    try {
      bridge.enqueue({ chatId: CHAT, text });
      clock.advance(0);
      await settle();
      const log = await readFile(join(dir, "logs", "bridge-2026-11-23.log"), "utf8");
      const warning = log
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event?: string; reason?: string })
        .find((line) => line.event === "presence_failed");
      expect(warning?.reason).toBe("(428) Connection Closed for [redacted]: [redacted]");
      expect(log).not.toContain("501234567");
      expect(log).not.toContain(text);
    } finally {
      await bridge.close();
    }
  });

  it("sends a later chat while a requeued row still blocks its own chat", async () => {
    const { bridge, client, clock } = await start();
    try {
      let thrown = false;
      client.failPresence((update: PresenceUpdate) => {
        if (thrown || update.scope !== "chat" || update.chatId !== CHAT) return undefined;
        if (update.presence !== "composing") return undefined;
        thrown = true;
        return closedSocket(428);
      });
      bridge.enqueue({ chatId: CHAT, text: "first" });
      clock.advance(0);
      await settle();
      expect(client.sent).toHaveLength(0);

      clock.advance(1);
      bridge.enqueue({ chatId: CHAT, text: "second" });
      clock.advance(1);
      bridge.enqueue({ chatId: OTHER, text: "other" });
      clock.advance(5_000);
      await settle();
      expect(client.sent.map((message) => message.text)).toEqual(["other"]);

      await reconnect(client, clock);
      expect(client.sent.map((message) => message.text)).toEqual(["other", "first", "second"]);
    } finally {
      await bridge.close();
    }
  });

  it("uses up the attempt cap when no connected event arrives", async () => {
    const { bridge, client, clock } = await start();
    try {
      client.failPresence((update: PresenceUpdate) =>
        update.scope === "chat" && update.presence === "composing" ? closedSocket(408) : undefined,
      );
      bridge.enqueue({ chatId: CHAT, text: "See you Monday" });
      clock.advance(0);
      await settle();
      expect(statuses(bridge)).toEqual(["queued"]);

      clock.advance(60_000);
      await settle();
      expect({ status: statuses(bridge), sends: client.sent.length }).toEqual({
        status: ["failed"],
        sends: 0,
      });
    } finally {
      await bridge.close();
    }
  });

  it("does not grant a fresh attempt pair after a restart", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir, { shabbat: false });
    const clock = mondayClock();
    const client = new FakeWhatsAppClient();
    client.failPresence(() => closedSocket(428));
    const bridge = await Bridge.start({
      dataDir: dir,
      client,
      clock,
      fetchImpl: fetchFeed(novemberFeed()),
      logger: { info() {} },
    });
    bridge.enqueue({ chatId: CHAT, text: "See you Monday" });
    clock.advance(0);
    await settle();
    expect(statuses(bridge)).toEqual(["queued"]);
    await bridge.close();

    const clock2 = mondayClock();
    const client2 = new FakeWhatsAppClient();
    client2.failPresence(() => closedSocket(428));
    const bridge2 = await Bridge.start({
      dataDir: dir,
      client: client2,
      clock: clock2,
      fetchImpl: fetchFeed(novemberFeed()),
      logger: { info() {} },
    });
    try {
      clock2.advance(1_000);
      await settle();
      expect({ status: statuses(bridge2), sends: client2.sent.length }).toEqual({
        status: ["failed"],
        sends: 0,
      });
    } finally {
      await bridge2.close();
    }
  });

  it("does not treat a non-transient status as a closed socket", async () => {
    const { bridge, client, clock } = await start();
    try {
      client.failPresence((update: PresenceUpdate) =>
        update.scope === "chat" && update.presence === "composing"
          ? Object.assign(new Error("Connection Closed"), { output: { statusCode: 500 } })
          : undefined,
      );
      bridge.enqueue({ chatId: CHAT, text: "See you Monday" });
      clock.advance(0);
      await settle();
      expect({ status: statuses(bridge), sends: client.sent.length }).toEqual({
        status: ["sent"],
        sends: 1,
      });
    } finally {
      await bridge.close();
    }
  });
});
