/**
 * Outbox send timeout, late result, restart, and logs (issue 21).
 * A never-resolving `send()` stays `sending` when the timer fires, then
 * `failed` with `retry wait expired` if it is still pending 3 minutes later.
 * A success after that marks the row `sent` and does not send again.
 * A rejection after that leaves it `failed`. `resume()` does not send a row
 * that already entered `send()` without a stored class. Logs carry no JID
 * and no body.
 */

import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import type { ManualClock } from "../../src/clock.js";
import { RETRY_WAIT_MS } from "../../src/outbox/outbox.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import {
  cleanupDirs,
  fetchFeed,
  mondayClock,
  novemberFeed,
  settle,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";

const PN = "972501234567@s.whatsapp.net";
const GROUP = "120363012345678901@g.us";
const TEXT = "See you Monday";
const SEND_TIMEOUT_MS = 5_000;

afterEach(cleanupDirs);

async function start(options?: { hold?: boolean; holdPaused?: boolean }): Promise<{
  bridge: Bridge;
  client: FakeWhatsAppClient;
  clock: ManualClock;
  logs: Record<string, unknown>[];
  posts: string[];
  dir: string;
}> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { shabbat: false, sendTimeoutMs: SEND_TIMEOUT_MS });
  const clock = mondayClock();
  const client = new FakeWhatsAppClient();
  if (options?.hold) client.holdSends();
  if (options?.holdPaused) client.holdPaused();
  const logs: Record<string, unknown>[] = [];
  const posts: string[] = [];
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    postImpl: async (_url, _headers, body) => {
      posts.push(body);
      return { status: 200 };
    },
    logger: {
      info(obj) {
        logs.push(obj);
      },
      warn(obj) {
        logs.push(obj);
      },
    },
  });
  return { bridge, client, clock, logs, posts, dir };
}

function outboxFailed(posts: string[]): number {
  return posts.filter((body) => body.includes('"type":"outbox.failed"')).length;
}

function storedIds(bridge: Bridge, chatId: string): string[] {
  return bridge.history({ chatId, limit: 10 }).map((message) => message.id);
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

function expectNoChatOrBody(line: Record<string, unknown>, digits: string): void {
  const raw = JSON.stringify(line);
  expect(raw).not.toContain(digits);
  expect(raw).not.toContain(TEXT);
  expect(line).not.toHaveProperty("chatId");
  expect(line).not.toHaveProperty("text");
}

describe("outbox send timeout", () => {
  it("stays sending at the timer and fails only after the retry wait", async () => {
    const { bridge, client, clock, posts } = await start({ hold: true });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      expect(client.sent).toHaveLength(1);
      expect(statuses(bridge)).toEqual(["sending"]);

      clock.advance(SEND_TIMEOUT_MS);
      await settle();
      expect({
        status: statuses(bridge),
        attempts: bridge.listOutbox()[0]?.attempts ?? 0,
        sends: client.sent.length,
        failedPosts: outboxFailed(posts),
      }).toEqual({ status: ["sending"], attempts: 0, sends: 1, failedPosts: 0 });

      clock.advance(RETRY_WAIT_MS);
      await settle();
      expect({
        status: statuses(bridge),
        error: bridge.listOutbox()[0]?.error,
        sends: client.sent.length,
        failedPosts: outboxFailed(posts),
      }).toEqual({
        status: ["failed"],
        error: "retry wait expired",
        sends: 1,
        failedPosts: 1,
      });

      await reconnect(client, clock);
      expect({ status: statuses(bridge), sends: client.sent.length }).toEqual({
        status: ["failed"],
        sends: 1,
      });
    } finally {
      await bridge.close();
    }
  });

  it("marks a late success sent after the row is failed and does not send again", async () => {
    const { bridge, client, clock } = await start({ hold: true });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      clock.advance(SEND_TIMEOUT_MS + RETRY_WAIT_MS);
      await settle();
      expect(statuses(bridge)).toEqual(["failed"]);

      client.releaseSend("late-id");
      await settle();
      clock.advance(120_000);
      await settle();
      expect({
        status: statuses(bridge),
        error: bridge.listOutbox()[0]?.error,
        sends: client.sent.length,
        ids: storedIds(bridge, GROUP),
      }).toEqual({
        status: ["sent"],
        error: undefined,
        sends: 1,
        ids: ["late-id"],
      });
    } finally {
      await bridge.close();
    }
  });

  it("marks the row sent when the held send resolves after the timer", async () => {
    const { bridge, client, clock } = await start({ hold: true });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      clock.advance(SEND_TIMEOUT_MS);
      await settle();
      expect(statuses(bridge)).toEqual(["sending"]);
      client.releaseSend("after-timer");
      await settle();
      clock.advance(120_000);
      await settle();
      expect({
        status: statuses(bridge),
        sends: client.sent.length,
        ids: storedIds(bridge, GROUP),
      }).toEqual({ status: ["sent"], sends: 1, ids: ["after-timer"] });
    } finally {
      await bridge.close();
    }
  });

  it("leaves a failed row failed when the send rejects after the retry wait", async () => {
    const { bridge, client, clock, posts } = await start({ hold: true });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      clock.advance(SEND_TIMEOUT_MS + RETRY_WAIT_MS);
      await settle();
      expect(outboxFailed(posts)).toBe(1);

      client.rejectSend(new Error("connection closed"));
      await settle();
      clock.advance(120_000);
      await settle();
      expect({
        status: statuses(bridge),
        error: bridge.listOutbox()[0]?.error,
        sends: client.sent.length,
        ids: storedIds(bridge, GROUP),
        failedPosts: outboxFailed(posts),
      }).toEqual({
        status: ["failed"],
        error: "retry wait expired",
        sends: 1,
        ids: [],
        failedPosts: 1,
      });
    } finally {
      await bridge.close();
    }
  });

  it("commits sent when send resolves even if paused presence hangs past the timeout", async () => {
    const { bridge, client, clock, posts } = await start({ holdPaused: true });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      expect({
        status: statuses(bridge),
        ids: storedIds(bridge, GROUP),
        sends: client.sent.length,
      }).toEqual({
        status: ["sent"],
        ids: [client.sent[0]?.messageId],
        sends: 1,
      });

      clock.advance(SEND_TIMEOUT_MS);
      await settle();
      client.releasePaused();
      await settle();
      expect({
        status: statuses(bridge),
        error: bridge.listOutbox()[0]?.error,
        ids: storedIds(bridge, GROUP),
        sends: client.sent.length,
        failedPosts: outboxFailed(posts),
      }).toEqual({
        status: ["sent"],
        error: undefined,
        ids: [client.sent[0]?.messageId],
        sends: 1,
        failedPosts: 0,
      });
    } finally {
      await bridge.close();
    }
  });

  it("does not send a restarted row that already entered send", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir, { shabbat: false, sendTimeoutMs: SEND_TIMEOUT_MS });
    const clock = mondayClock();
    const client = new FakeWhatsAppClient();
    client.holdSends();
    const bridge = await Bridge.start({
      dataDir: dir,
      client,
      clock,
      fetchImpl: fetchFeed(novemberFeed()),
      logger: { info() {} },
    });
    let closed = false;
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      expect({ status: statuses(bridge), sends: client.sent.length }).toEqual({
        status: ["sending"],
        sends: 1,
      });
      await bridge.close();
      closed = true;

      const clock2 = mondayClock();
      const client2 = new FakeWhatsAppClient();
      const posts2: string[] = [];
      const bridge2 = await Bridge.start({
        dataDir: dir,
        client: client2,
        clock: clock2,
        fetchImpl: fetchFeed(novemberFeed()),
        postImpl: async (_url, _headers, body) => {
          posts2.push(body);
          return { status: 200 };
        },
        logger: { info() {} },
      });
      try {
        clock2.advance(0);
        await settle();
        expect({
          status: statuses(bridge2),
          error: bridge2.listOutbox()[0]?.error,
          sends: client2.sent.length,
          failedPosts: outboxFailed(posts2),
        }).toEqual({
          status: ["failed"],
          error: "interrupted by restart",
          sends: 0,
          failedPosts: 1,
        });
      } finally {
        await bridge2.close();
      }
    } finally {
      if (!closed) await bridge.close();
    }
  });

  it("logs send start and failure without a JID or a body", async () => {
    const { bridge, clock, logs } = await start({ hold: true });
    try {
      bridge.enqueue({ chatId: PN, text: TEXT });
      clock.advance(0);
      await settle();

      const started = logs.find((line) => line.event === "outbox_send_start");
      expect(started).toMatchObject({ event: "outbox_send_start", server: "s.whatsapp.net" });
      expectNoChatOrBody(started ?? {}, "972501234567");

      clock.advance(SEND_TIMEOUT_MS);
      await settle();
      expect(logs.some((line) => line.event === "outbox_failed")).toBe(false);

      clock.advance(RETRY_WAIT_MS);
      await settle();
      const failed = logs.find((line) => line.event === "outbox_failed");
      expect(failed).toMatchObject({
        event: "outbox_failed",
        server: "s.whatsapp.net",
        reason: "retry wait expired",
      });
      expectNoChatOrBody(failed ?? {}, "972501234567");
    } finally {
      await bridge.close();
    }
  });

  it("logs a completed send without a JID or a body", async () => {
    const { bridge, clock, logs } = await start();
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      expect(statuses(bridge)).toEqual(["sent"]);

      const sent = logs.find((line) => line.event === "outbox_sent");
      expect(sent).toMatchObject({ event: "outbox_sent", server: "g.us" });
      expectNoChatOrBody(sent ?? {}, "120363012345678901");
    } finally {
      await bridge.close();
    }
  });
});
