/**
 * Safe same-id retry of a timed-out send.
 * The fake records a stanza only when the test says the hook saw one.
 * A late success marks `failed`, `sending`, and `retrying` as `sent`
 * and does not call send again.
 */

import { afterEach, describe, expect, it } from "vitest";
import { Bridge, FRESH_SOCKET_MS, LIVENESS_PROBE_TIMEOUT_MS } from "../../src/bridge.js";
import { ManualClock } from "../../src/clock.js";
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
const OTHER = "120363000000000002@g.us";
const TEXT = "See you Monday";
const SEND_TIMEOUT_MS = 5_000;
const GAP_MS = 4_000;
const FRIDAY = Date.parse("2026-11-20T11:59:00+02:00");
const HAVDALAH = Date.parse("2026-11-21T17:17:00+02:00");

afterEach(cleanupDirs);

async function start(options?: {
  holdBeforeStanza?: boolean;
  holdSends?: boolean;
  shabbat?: boolean;
  clock?: ManualClock;
  dir?: string;
}): Promise<{
  bridge: Bridge;
  client: FakeWhatsAppClient;
  clock: ManualClock;
  logs: Record<string, unknown>[];
  posts: string[];
  dir: string;
}> {
  const dir = options?.dir ?? (await tempDir());
  if (!options?.dir) {
    await writeBridgeFiles(dir, {
      shabbat: options?.shabbat === true,
      sendTimeoutMs: SEND_TIMEOUT_MS,
    });
  }
  const clock = options?.clock ?? mondayClock();
  const client = new FakeWhatsAppClient();
  if (options?.holdBeforeStanza) client.holdBeforeStanza();
  if (options?.holdSends) client.holdSends();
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

function statuses(bridge: Bridge): string[] {
  return bridge.listOutbox().map((row) => row.status);
}

function failedPosts(posts: string[]): number {
  return posts.filter((body) => body.includes('"type":"outbox.failed"')).length;
}

function waId(client: FakeWhatsAppClient): string {
  const id = client.calls[0]?.messageId ?? "";
  if (!id.startsWith("3EB0")) throw new Error("missing WhatsApp id");
  return id;
}

/** A frame after the failure, then the rate-limit gap. */
async function allowRetry(client: FakeWhatsAppClient, clock: ManualClock): Promise<void> {
  clock.advance(1);
  client.emitFrame();
  await settle();
  clock.advance(GAP_MS);
  await settle();
}

describe("safe send retry", () => {
  it("retries a pre-stanza timeout once with the same id", async () => {
    const { bridge, client, clock, posts } = await start({ holdBeforeStanza: true });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      const id = waId(client);
      expect({
        status: statuses(bridge),
        calls: client.calls.length,
        sent: client.sent.length,
        attempts: bridge.listOutbox()[0]?.attempts ?? 0,
      }).toEqual({ status: ["sending"], calls: 1, sent: 0, attempts: 0 });

      clock.advance(SEND_TIMEOUT_MS);
      await settle();
      expect({
        status: statuses(bridge),
        calls: client.calls.length,
        failedPosts: failedPosts(posts),
      }).toEqual({ status: ["sending"], calls: 1, failedPosts: 0 });

      client.rejectBeforeStanza(new Error("timed out"));
      await settle();
      const row = bridge.listOutbox()[0];
      expect({
        status: row?.status,
        id: row?.waMessageId,
        attempts: row?.attempts ?? 0,
        retryCount: row?.retryCount ?? 0,
        stanza: row?.stanzaState,
        failedPosts: failedPosts(posts),
      }).toEqual({
        status: "retrying",
        id,
        attempts: 0,
        retryCount: 0,
        stanza: "clear",
        failedPosts: 0,
      });

      client.releaseBeforeStanzaHold();
      await allowRetry(client, clock);
      expect({
        status: statuses(bridge),
        ids: client.calls.map((message) => message.messageId),
      }).toEqual({ status: ["sent"], ids: [id, id] });
    } finally {
      await bridge.close();
    }
  });

  it("does not send again while the first call is pending", async () => {
    const { bridge, client, clock } = await start({ holdBeforeStanza: true });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      clock.advance(SEND_TIMEOUT_MS + GAP_MS + 10_000);
      await settle();
      expect({ status: statuses(bridge), calls: client.calls.length }).toEqual({
        status: ["sending"],
        calls: 1,
      });

      client.finishBeforeStanza();
      await settle();
      clock.advance(RETRY_WAIT_MS);
      await settle();
      expect({ status: statuses(bridge), calls: client.calls.length }).toEqual({
        status: ["sent"],
        calls: 1,
      });
    } finally {
      await bridge.close();
    }
  });

  it("retries an unproven stanza once", async () => {
    const { bridge, client, clock, logs } = await start({ holdSends: true });
    try {
      bridge.enqueue({ chatId: PN, text: TEXT });
      clock.advance(0);
      await settle();
      const id = waId(client);
      clock.advance(SEND_TIMEOUT_MS);
      await settle();
      client.rejectSend(new Error("connection closed"));
      await settle();
      expect({
        status: bridge.listOutbox()[0]?.status,
        id: bridge.listOutbox()[0]?.waMessageId,
        unproven: logs.some(
          (line) => line.event === "outbox_retry" && line.reason === "unproven_delivery",
        ),
      }).toEqual({ status: "retrying", id, unproven: true });

      client.stopHoldingSends();
      await allowRetry(client, clock);
      expect({
        status: statuses(bridge),
        ids: client.calls.map((message) => message.messageId),
      }).toEqual({ status: ["sent"], ids: [id, id] });
    } finally {
      await bridge.close();
    }
  });

  it("marks the row sent when delivery is proven", async () => {
    const proofs: ((client: FakeWhatsAppClient, id: string) => void)[] = [
      (client, id) => client.ack(id),
      (client, id) => client.emitReceipt(id),
      (client, id) => client.emitServerEcho(id),
    ];
    for (const prove of proofs) {
      const { bridge, client, clock } = await start({ holdSends: true });
      try {
        bridge.enqueue({ chatId: GROUP, text: TEXT });
        clock.advance(0);
        await settle();
        const id = waId(client);
        prove(client, id);
        await settle();
        clock.advance(SEND_TIMEOUT_MS + GAP_MS);
        await settle();
        client.releaseSend();
        await settle();
        expect({
          status: statuses(bridge),
          calls: client.calls.length,
          id: bridge.listOutbox()[0]?.waMessageId,
        }).toEqual({ status: ["sent"], calls: 1, id });
      } finally {
        await bridge.close();
      }
    }
  });

  it("retries once when the hook never ran", async () => {
    const { bridge, client, clock, logs } = await start({ holdBeforeStanza: true });
    try {
      client.disableStanzaHook();
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      const id = waId(client);
      client.rejectBeforeStanza(new Error("closed"));
      await settle();
      expect(bridge.listOutbox()[0]?.stanzaState).toBe("handed");
      expect(logs.some((line) => line.reason === "unproven_delivery" && line.wa_id === id)).toBe(
        true,
      );
      client.releaseBeforeStanzaHold();
      await allowRetry(client, clock);
      expect(client.calls.map((message) => message.messageId)).toEqual([id, id]);
      expect(statuses(bridge)).toEqual(["sent"]);
    } finally {
      await bridge.close();
    }
  });

  it("fails an error ack that arrives after the send resolves", async () => {
    // 479 after a resolved send is unconfirmed. See unconfirmed-error-ack.test.ts.
    for (const code of [463]) {
      const { bridge, client, clock, posts } = await start({ holdSends: true });
      try {
        bridge.enqueue({ chatId: GROUP, text: TEXT });
        clock.advance(0);
        await settle();
        const id = waId(client);
        client.releaseSend();
        await settle();
        expect(statuses(bridge)).toEqual(["sent"]);
        const before = failedPosts(posts);
        client.ackError(id, code);
        await settle();
        clock.advance(GAP_MS + SEND_TIMEOUT_MS);
        await settle();
        expect({
          status: statuses(bridge),
          error: bridge.listOutbox()[0]?.error,
          calls: client.calls.length,
          failedPosts: failedPosts(posts) - before,
        }).toEqual({
          status: ["failed"],
          error: `ack error ${code}`,
          calls: 1,
          failedPosts: 1,
        });
      } finally {
        await bridge.close();
      }
    }
  });

  it("fails an error ack without a retry", async () => {
    for (const code of [463, 479]) {
      const { bridge, client, clock, posts } = await start({ holdBeforeStanza: true });
      try {
        bridge.enqueue({ chatId: GROUP, text: TEXT });
        clock.advance(0);
        await settle();
        const before = failedPosts(posts);
        client.ackError(waId(client), code);
        await settle();
        expect({
          status: statuses(bridge),
          error: bridge.listOutbox()[0]?.error,
          calls: client.calls.length,
          failedPosts: failedPosts(posts) - before,
        }).toEqual({
          status: ["failed"],
          error: `ack error ${code}`,
          calls: 1,
          failedPosts: 1,
        });
        client.finishBeforeStanza();
        await settle();
        clock.advance(GAP_MS + SEND_TIMEOUT_MS);
        await settle();
        expect({ status: statuses(bridge), calls: client.calls.length }).toEqual({
          status: ["failed"],
          calls: 1,
        });
      } finally {
        await bridge.close();
      }
    }
  });

  it("fails the second attempt with retry exhausted", async () => {
    const { bridge, client, clock, posts } = await start({ holdBeforeStanza: true });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      client.rejectBeforeStanza(new Error("timed out"));
      await settle();
      await allowRetry(client, clock);
      expect({ status: statuses(bridge), calls: client.calls.length }).toEqual({
        status: ["sending"],
        calls: 2,
      });
      client.rejectBeforeStanza(new Error("timed out again"));
      await settle();
      clock.advance(GAP_MS + SEND_TIMEOUT_MS);
      await settle();
      expect({
        status: statuses(bridge),
        error: bridge.listOutbox()[0]?.error,
        calls: client.calls.length,
        failedPosts: failedPosts(posts),
      }).toEqual({
        status: ["failed"],
        error: "retry exhausted",
        calls: 2,
        failedPosts: 1,
      });
    } finally {
      await bridge.close();
    }
  });

  it("expires the retry wait", async () => {
    const { bridge, client, clock, posts } = await start({ holdBeforeStanza: true });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      client.rejectBeforeStanza(new Error("timed out"));
      await settle();
      client.failProbes(new Error("usync rejected"));
      clock.advance(RETRY_WAIT_MS - 1);
      await settle();
      expect(statuses(bridge)).toEqual(["retrying"]);
      clock.advance(1);
      await settle();
      expect({
        status: statuses(bridge),
        error: bridge.listOutbox()[0]?.error,
        calls: client.calls.length,
        failedPosts: failedPosts(posts),
      }).toEqual({
        status: ["failed"],
        error: "retry wait expired",
        calls: 1,
        failedPosts: 1,
      });
    } finally {
      await bridge.close();
    }
  });

  it("pauses the retry wait during Shabbat", async () => {
    const clock = new ManualClock(FRIDAY);
    const { bridge, client } = await start({ holdBeforeStanza: true, shabbat: true, clock });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      client.rejectBeforeStanza(new Error("timed out"));
      await settle();
      client.failProbes(new Error("usync rejected"));
      clock.advance(HAVDALAH - clock.now() - 1_000);
      await settle();
      expect({ status: statuses(bridge), calls: client.calls.length }).toEqual({
        status: ["retrying"],
        calls: 1,
      });
    } finally {
      await bridge.close();
    }
  });

  it("keeps chat order and lets another chat send", async () => {
    const { bridge, client, clock } = await start({ holdBeforeStanza: true });
    try {
      bridge.enqueue({ chatId: GROUP, text: "older" });
      bridge.enqueue({ chatId: GROUP, text: "newer" });
      clock.advance(0);
      await settle();
      expect(client.calls.map((message) => message.text)).toEqual(["older"]);
      client.rejectBeforeStanza(new Error("timed out"));
      await settle();
      client.releaseBeforeStanzaHold();
      client.failProbes(new Error("usync rejected"));
      bridge.enqueue({ chatId: OTHER, text: "other" });
      clock.advance(GAP_MS);
      await settle();
      expect(client.calls.map((message) => message.text)).toEqual(["older", "other"]);
      expect(statuses(bridge)).toEqual(["retrying", "queued", "sent"]);
    } finally {
      await bridge.close();
    }
  });

  it("sends the retry once after the quiet window", async () => {
    const clock = new ManualClock(FRIDAY);
    const { bridge, client } = await start({ holdBeforeStanza: true, shabbat: true, clock });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      const id = waId(client);
      client.rejectBeforeStanza(new Error("timed out"));
      await settle();
      client.releaseBeforeStanzaHold();
      client.failProbes(new Error("usync rejected"));
      clock.advance(2 * 60 * 1000);
      await settle();
      expect(bridge.enqueue({ chatId: OTHER, text: "nope", noHold: true })).toEqual({
        rejected: "shabbat",
      });
      expect(bridge.listOutbox()).toHaveLength(1);
      expect(statuses(bridge)).toEqual(["retrying"]);

      clock.advance(HAVDALAH - clock.now() + 1_000);
      await settle();
      client.emitFrame();
      await settle();
      expect({
        status: statuses(bridge),
        ids: client.calls.map((message) => message.messageId),
      }).toEqual({ status: ["sent"], ids: [id, id] });
    } finally {
      await bridge.close();
    }
  });

  it("reloads a retry and fails an unclassified send", async () => {
    const first = await start({ holdBeforeStanza: true });
    let closed = false;
    try {
      first.bridge.enqueue({ chatId: GROUP, text: TEXT });
      first.clock.advance(0);
      await settle();
      const id = waId(first.client);
      first.client.rejectBeforeStanza(new Error("timed out"));
      await settle();
      const stored = first.bridge.listOutbox()[0];
      expect(stored?.stanzaState).toBe("clear");
      const deadline = stored?.retryDeadline;
      await first.bridge.close();
      closed = true;

      const second = await start({ dir: first.dir, clock: mondayClock() });
      try {
        const row = second.bridge.listOutbox()[0];
        expect({
          status: row?.status,
          id: row?.waMessageId,
          stanza: row?.stanzaState,
          retryCount: row?.retryCount ?? 0,
          deadline: row?.retryDeadline,
        }).toEqual({
          status: "retrying",
          id,
          stanza: "clear",
          retryCount: 0,
          deadline,
        });
        await allowRetry(second.client, second.clock);
        expect(second.client.calls.map((message) => message.messageId)).toEqual([id]);
        expect(statuses(second.bridge)).toEqual(["sent"]);
      } finally {
        await second.bridge.close();
      }
    } finally {
      if (!closed) await first.bridge.close();
    }

    const pending = await start({ holdBeforeStanza: true });
    let pendingClosed = false;
    try {
      pending.bridge.enqueue({ chatId: GROUP, text: TEXT });
      pending.clock.advance(0);
      await settle();
      expect(pending.bridge.listOutbox()[0]?.stanzaState).toBeUndefined();
      await pending.bridge.close();
      pendingClosed = true;
      const posts: string[] = [];
      const resumed = await Bridge.start({
        dataDir: pending.dir,
        client: new FakeWhatsAppClient(),
        clock: mondayClock(),
        fetchImpl: fetchFeed(novemberFeed()),
        postImpl: async (_url, _headers, body) => {
          posts.push(body);
          return { status: 200 };
        },
        logger: { info() {}, warn() {} },
      });
      try {
        expect({
          status: statuses(resumed),
          error: resumed.listOutbox()[0]?.error,
          failedPosts: failedPosts(posts),
        }).toEqual({
          status: ["failed"],
          error: "interrupted by restart",
          failedPosts: 1,
        });
      } finally {
        await resumed.close();
      }
    } finally {
      if (!pendingClosed) await pending.bridge.close();
    }
  });

  it("does not treat a silent hook as a clear miss", async () => {
    const { bridge, client, clock, logs } = await start({ holdBeforeStanza: true });
    try {
      client.silenceHookTrace();
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      clock.advance(SEND_TIMEOUT_MS);
      await settle();
      expect({
        status: statuses(bridge),
        stanza: bridge.listOutbox()[0]?.stanzaState,
      }).toEqual({ status: ["sending"], stanza: undefined });
      client.rejectBeforeStanza(new Error("timed out"));
      await settle();
      expect({
        status: bridge.listOutbox()[0]?.status,
        stanza: bridge.listOutbox()[0]?.stanzaState,
        reason: logs.find((line) => line.event === "outbox_retry")?.reason,
      }).toEqual({ status: "retrying", stanza: "handed", reason: "unproven_delivery" });
    } finally {
      await bridge.close();
    }
  });

  it("resumes a silent hook as interrupted by restart", async () => {
    const first = await start({ holdBeforeStanza: true });
    let closed = false;
    try {
      first.client.silenceHookTrace();
      first.bridge.enqueue({ chatId: GROUP, text: TEXT });
      first.clock.advance(0);
      await settle();
      first.clock.advance(SEND_TIMEOUT_MS);
      await settle();
      expect(first.bridge.listOutbox()[0]?.stanzaState).toBeUndefined();
      await first.bridge.close();
      closed = true;
      const posts: string[] = [];
      const second = await Bridge.start({
        dataDir: first.dir,
        client: new FakeWhatsAppClient(),
        clock: mondayClock(),
        fetchImpl: fetchFeed(novemberFeed()),
        postImpl: async (_url, _headers, body) => {
          posts.push(body);
          return { status: 200 };
        },
        logger: { info() {}, warn() {} },
      });
      try {
        expect({
          status: statuses(second),
          error: second.listOutbox()[0]?.error,
          failedPosts: failedPosts(posts),
        }).toEqual({
          status: ["failed"],
          error: "interrupted by restart",
          failedPosts: 1,
        });
      } finally {
        await second.close();
      }
    } finally {
      if (!closed) await first.bridge.close();
    }
  });

  it("leaves a retrying row in place when the process exits", async () => {
    const { bridge, client, clock } = await start({ holdBeforeStanza: true });
    const exits: number[] = [];
    const original = process.exit;
    process.exit = ((code?: number) => {
      exits.push(code ?? 0);
      return undefined as never;
    }) as typeof process.exit;
    try {
      client.emitFrame();
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      client.rejectBeforeStanza(new Error("timed out"));
      await settle();
      expect(statuses(bridge)).toEqual(["retrying"]);
      client.emitConnection({ state: "disconnected" });
      client.emitConnection({ state: "connected" });
      client.emitConnection({ state: "disconnected" });
      expect(exits).toEqual([1]);
      expect(statuses(bridge)).toEqual(["retrying"]);
      expect(bridge.listOutbox()[0]?.error).toBeUndefined();
    } finally {
      process.exit = original;
      await bridge.close();
    }
  });

  it("turns a stored clear send into a retry on resume", async () => {
    const first = await start({ holdBeforeStanza: true });
    let closed = false;
    try {
      first.bridge.enqueue({ chatId: GROUP, text: TEXT });
      first.clock.advance(0);
      await settle();
      const id = waId(first.client);
      first.clock.advance(SEND_TIMEOUT_MS);
      await settle();
      expect(first.bridge.listOutbox()[0]?.stanzaState).toBe("clear");
      await first.bridge.close();
      closed = true;
      const second = await start({ dir: first.dir, clock: mondayClock() });
      try {
        expect({
          status: second.bridge.listOutbox()[0]?.status,
          id: second.bridge.listOutbox()[0]?.waMessageId,
        }).toEqual({ status: "retrying", id });
      } finally {
        await second.bridge.close();
      }
    } finally {
      if (!closed) await first.bridge.close();
    }
  });

  it("sends on a stale idle socket as soon as a probe answers", async () => {
    const idle = await start();
    try {
      idle.client.emitFrame();
      idle.clock.advance(FRESH_SOCKET_MS + 1);
      await settle();
      expect(idle.bridge.health().socket_fresh).toBe(false);
      idle.client.holdProbes();
      idle.bridge.enqueue({ chatId: GROUP, text: TEXT });
      idle.clock.advance(0);
      await settle();
      expect({ status: statuses(idle.bridge), calls: idle.client.calls.length }).toEqual({
        status: ["queued"],
        calls: 0,
      });
      idle.clock.advance(1_000);
      await settle();
      expect(idle.client.calls.length).toBe(0);
      idle.client.releaseProbes();
      await settle();
      expect({
        status: statuses(idle.bridge),
        calls: idle.client.calls.length,
        fresh: idle.bridge.health().socket_fresh,
      }).toEqual({ status: ["sent"], calls: 1, fresh: true });
    } finally {
      await idle.bridge.close();
    }
  });

  it("probes again after a reconnect abandons the in-flight probe", async () => {
    const { bridge, client, clock } = await start();
    try {
      client.holdProbes();
      client.emitFrame();
      clock.advance(FRESH_SOCKET_MS + 1);
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      expect({
        status: statuses(bridge),
        probes: client.probeCalls,
        calls: client.calls.length,
      }).toEqual({
        status: ["queued"],
        probes: 1,
        calls: 0,
      });
      client.emitConnection({ state: "disconnected" });
      client.emitConnection({ state: "connected" });
      client.releaseProbes();
      clock.advance(FRESH_SOCKET_MS + 1);
      await settle();
      expect({
        status: statuses(bridge),
        probes: client.probeCalls,
        calls: client.calls.length,
      }).toEqual({ status: ["sent"], probes: 2, calls: 1 });
    } finally {
      await bridge.close();
    }
  });

  it("uses one probe for every chat waiting on a stale socket", async () => {
    const { bridge, client, clock } = await start();
    try {
      client.emitFrame();
      clock.advance(FRESH_SOCKET_MS + 1);
      client.holdProbes();
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      bridge.enqueue({ chatId: PN, text: TEXT });
      bridge.enqueue({ chatId: OTHER, text: TEXT });
      clock.advance(0);
      await settle();
      expect({ probes: client.probeCalls, calls: client.calls.length }).toEqual({
        probes: 1,
        calls: 0,
      });
      client.releaseProbes();
      await settle();
      clock.advance(GAP_MS);
      await settle();
      clock.advance(GAP_MS);
      await settle();
      expect({
        probes: client.probeCalls,
        calls: client.calls.length,
        status: statuses(bridge),
      }).toEqual({ probes: 1, calls: 3, status: ["sent", "sent", "sent"] });
    } finally {
      await bridge.close();
    }
  });

  it("logs the time from send start to the stanza", async () => {
    const { bridge, client, clock, logs } = await start({ holdBeforeStanza: true });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      const id = waId(client);
      const outboxId = bridge.listOutbox()[0]?.id;
      clock.advance(1_000);
      client.finishBeforeStanza();
      await settle();
      const line = logs.find((entry) => entry.event === "outbox_stanza");
      expect(line).toEqual({
        event: "outbox_stanza",
        id: outboxId,
        server: "g.us",
        wa_id: id,
        ms: 1_000,
        queued_ms: 0,
      });
      const raw = JSON.stringify(line);
      expect(raw).not.toContain(TEXT);
      expect(raw).not.toContain(GROUP);
    } finally {
      await bridge.close();
    }
  });

  it("waits for a fresh frame", async () => {
    const held = await start();
    try {
      held.client.holdProbes();
      held.bridge.enqueue({ chatId: GROUP, text: TEXT });
      held.clock.advance(0);
      await settle();
      expect({ status: statuses(held.bridge), calls: held.client.calls.length }).toEqual({
        status: ["queued"],
        calls: 0,
      });
      held.clock.advance(SEND_TIMEOUT_MS);
      await settle();
      expect(statuses(held.bridge)).toEqual(["queued"]);
      held.clock.advance(LIVENESS_PROBE_TIMEOUT_MS);
      await settle();
      const missed = await fetch(`${held.bridge.baseUrl()}/health`);
      const missedBody = (await missed.json()) as { liveness?: string };
      expect({
        http: missed.status,
        liveness: missedBody.liveness,
        status: statuses(held.bridge),
        calls: held.client.calls.length,
      }).toEqual({ http: 200, liveness: "degraded", status: ["queued"], calls: 0 });
      held.client.releaseProbes();
      await settle();
      expect(statuses(held.bridge)).toEqual(["sent"]);
    } finally {
      await held.bridge.close();
    }

    const rejected = await start();
    try {
      rejected.client.failProbes(new Error("usync rejected"));
      rejected.bridge.enqueue({ chatId: GROUP, text: TEXT });
      rejected.clock.advance(0);
      await settle();
      expect({
        status: statuses(rejected.bridge),
        calls: rejected.client.calls.length,
        liveness: rejected.bridge.health().liveness,
        rejected: rejected.logs.some((line) => line.event === "liveness_probe_rejected"),
      }).toEqual({ status: ["queued"], calls: 0, liveness: "ok", rejected: true });
      rejected.client.emitFrame();
      await settle();
      expect({ status: statuses(rejected.bridge), calls: rejected.client.calls.length }).toEqual({
        status: ["sent"],
        calls: 1,
      });
    } finally {
      await rejected.bridge.close();
    }

    const retry = await start({ holdBeforeStanza: true });
    try {
      retry.bridge.enqueue({ chatId: GROUP, text: TEXT });
      retry.clock.advance(0);
      await settle();
      retry.client.rejectBeforeStanza(new Error("timed out"));
      await settle();
      retry.client.failProbes(new Error("usync rejected"));
      retry.clock.advance(FRESH_SOCKET_MS + GAP_MS);
      await settle();
      expect({ status: statuses(retry.bridge), calls: retry.client.calls.length }).toEqual({
        status: ["retrying"],
        calls: 1,
      });
    } finally {
      await retry.bridge.close();
    }
  });

  it("reports retrying on the outbox and on health", async () => {
    const { bridge, client, clock } = await start({ holdBeforeStanza: true });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      const id = waId(client);
      client.rejectBeforeStanza(new Error("timed out"));
      await settle();
      client.failProbes(new Error("usync rejected"));
      const listed = await fetch(`${bridge.baseUrl()}/v1/outbox?status=retrying`, {
        headers: { authorization: `Bearer ${bridge.token()}` },
      });
      const body = (await listed.json()) as {
        outbox?: { status?: string; waMessageId?: string }[];
      };
      expect(listed.status).toBe(200);
      expect(body.outbox?.[0]).toMatchObject({ status: "retrying", waMessageId: id });

      const health = await fetch(`${bridge.baseUrl()}/health`);
      const report = (await health.json()) as {
        outbox_pending?: number;
        last_frame_at?: string | null;
        socket_fresh?: boolean;
        liveness?: string;
      };
      expect(health.status).toBe(200);
      expect(report.outbox_pending).toBe(1);
      expect(report.liveness).toBe("ok");
      expect(typeof report.last_frame_at).toBe("string");

      clock.advance(FRESH_SOCKET_MS + 1);
      await settle();
      const stale = await fetch(`${bridge.baseUrl()}/health`);
      const staleBody = (await stale.json()) as { socket_fresh?: boolean; liveness?: string };
      expect({
        http: stale.status,
        fresh: staleBody.socket_fresh,
        liveness: staleBody.liveness,
      }).toEqual({ http: 200, fresh: false, liveness: "ok" });
    } finally {
      await bridge.close();
    }
  });

  it("logs the retry without a body", async () => {
    const { bridge, client, clock, logs } = await start({ holdBeforeStanza: true });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      const id = waId(client);
      const outboxId = bridge.listOutbox()[0]?.id;
      client.rejectBeforeStanza(new Error("timed out"));
      await settle();
      const line = logs.find((entry) => entry.event === "outbox_retry");
      expect(line).toEqual({
        event: "outbox_retry",
        id: outboxId,
        server: "g.us",
        wa_id: id,
        reason: "pre_stanza",
      });
      const raw = JSON.stringify(line);
      expect(raw).not.toContain(TEXT);
      expect(raw).not.toContain(GROUP);
      expect(raw).not.toContain("<message");
    } finally {
      await bridge.close();
    }
  });
});
