/**
 * Connected-but-deaf socket (#29, #30).
 *
 * A group send that never leaves groupMetadata is retried once, and /health
 * records the unanswered IQ. Two consecutive liveness probes with no reply
 * set liveness to deaf, return 503, and exit so run.sh can start a new process.
 * One miss is degraded and does not exit. An in-process reconnect did not
 * recover the 2026-12-03 incident.
 */

import { afterEach, describe, expect, it } from "vitest";
import { Bridge, LIVENESS_PROBE_INTERVAL_MS, LIVENESS_PROBE_TIMEOUT_MS } from "../../src/bridge.js";
import type { ManualClock } from "../../src/clock.js";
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

const GROUP = "120363012345678901@g.us";
const TEXT = "See you Monday";
const SEND_TIMEOUT_MS = 5_000;

afterEach(cleanupDirs);

async function start(options?: { holdMetadata?: boolean; holdProbes?: boolean }): Promise<{
  bridge: Bridge;
  client: FakeWhatsAppClient;
  clock: ManualClock;
  dir: string;
}> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { shabbat: false, sendTimeoutMs: SEND_TIMEOUT_MS });
  const clock = mondayClock();
  const client = new FakeWhatsAppClient();
  if (options?.holdMetadata) client.holdGroupMetadata();
  if (options?.holdProbes) client.holdProbes();
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    logger: { info() {}, warn() {} },
  });
  return { bridge, client, clock, dir };
}

function statuses(bridge: Bridge): string[] {
  return bridge.listOutbox().map((row) => row.status);
}

async function health(bridge: Bridge): Promise<{
  status: number;
  state: string;
  liveness: string | null;
  lastIqFailureAt: string | null;
}> {
  const response = await fetch(`${bridge.baseUrl()}/health`);
  const body = (await response.json()) as {
    state?: string;
    liveness?: string;
    last_iq_failure_at?: string | null;
  };
  return {
    status: response.status,
    state: body.state ?? "",
    liveness: body.liveness ?? null,
    lastIqFailureAt: body.last_iq_failure_at ?? null,
  };
}

/** Replace process.exit so a recovery exit is observable and does not stop the runner. */
function captureExit(): { exits: number[]; restore: () => void } {
  const exits: number[] = [];
  const original = process.exit;
  process.exit = ((code?: number) => {
    exits.push(code ?? 0);
    return undefined as never;
  }) as typeof process.exit;
  return {
    exits,
    restore() {
      process.exit = original;
    },
  };
}

async function reconnect(client: FakeWhatsAppClient, clock: ManualClock): Promise<void> {
  client.emitConnection({ state: "disconnected" });
  client.emitConnection({ state: "connecting" });
  client.emitConnection({ state: "connected" });
  // The retry waits out the reconnect backoff, then the send timeout is armed
  // on a microtask. Settle between those jumps so the second hang can fail.
  clock.advance(1_000);
  await settle();
  clock.advance(SEND_TIMEOUT_MS);
  await settle();
}

describe("deaf socket", () => {
  it("retries a groupMetadata hang once, records it on /health, and does not call sendNode", async () => {
    const { bridge, client, clock } = await start({ holdMetadata: true });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      expect({
        status: statuses(bridge),
        metadataQueries: client.groupMetadataQueries.length,
        sendNode: client.sent.length,
      }).toEqual({ status: ["sending"], metadataQueries: 1, sendNode: 0 });

      clock.advance(SEND_TIMEOUT_MS);
      await settle();
      client.rejectGroupMetadata(new Error("timed out waiting for message"));
      await settle();
      await reconnect(client, clock);

      const row = bridge.listOutbox()[0];
      expect({
        status: statuses(bridge),
        error: row?.error,
        attempts: row?.attempts ?? 0,
        metadataQueries: client.groupMetadataQueries.length,
        sendNode: client.sent.length,
        health: await health(bridge),
      }).toEqual({
        status: ["failed"],
        error: "send timed out",
        attempts: 1,
        metadataQueries: 2,
        sendNode: 0,
        health: {
          status: 200,
          state: "connected",
          liveness: "ok",
          lastIqFailureAt: expect.any(String) as unknown as string,
        },
      });
    } finally {
      await bridge.close();
    }
  });

  it("does not retry a hang that already reached sendNode", async () => {
    const { bridge, client, clock } = await start();
    client.holdSends();
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      expect(client.sent).toHaveLength(1);

      clock.advance(SEND_TIMEOUT_MS);
      await settle();
      client.rejectSend(new Error("timed out waiting for message"));
      await settle();
      await reconnect(client, clock);

      const row = bridge.listOutbox()[0];
      expect({
        status: statuses(bridge),
        error: row?.error,
        attempts: row?.attempts ?? 0,
        sendNode: client.sent.length,
      }).toEqual({
        status: ["failed"],
        error: "send timed out",
        attempts: 0,
        sendNode: 1,
      });
    } finally {
      await bridge.close();
    }
  });

  it("marks liveness degraded after one missed probe and does not exit", async () => {
    const exit = captureExit();
    const { bridge, client, clock } = await start({ holdProbes: true });
    try {
      clock.advance(LIVENESS_PROBE_INTERVAL_MS + LIVENESS_PROBE_TIMEOUT_MS);
      await settle();
      expect({
        probeCalls: client.probeCalls,
        state: client.getState(),
        exits: exit.exits,
        health: await health(bridge),
      }).toEqual({
        probeCalls: 1,
        state: "connected",
        exits: [],
        health: {
          status: 200,
          state: "connected",
          liveness: "degraded",
          lastIqFailureAt: null,
        },
      });
    } finally {
      exit.restore();
      await bridge.close();
    }
  });

  it("returns 503 and exits after two consecutive missed probes", async () => {
    const exit = captureExit();
    const { bridge, client, clock } = await start({ holdProbes: true });
    try {
      clock.advance(2 * LIVENESS_PROBE_INTERVAL_MS + LIVENESS_PROBE_TIMEOUT_MS);
      await settle();
      expect({
        probeCalls: client.probeCalls,
        state: client.getState(),
        exits: exit.exits,
        health: await health(bridge),
      }).toEqual({
        probeCalls: 2,
        state: "connected",
        exits: [1],
        health: {
          status: 503,
          state: "connected",
          liveness: "deaf",
          lastIqFailureAt: null,
        },
      });
    } finally {
      exit.restore();
      await bridge.close();
    }
  });

  it("clears a single miss when the next probe is answered", async () => {
    const exit = captureExit();
    const { bridge, client, clock } = await start({ holdProbes: true });
    try {
      clock.advance(LIVENESS_PROBE_INTERVAL_MS + LIVENESS_PROBE_TIMEOUT_MS);
      await settle();
      expect((await health(bridge)).liveness).toBe("degraded");
      client.releaseProbes();
      await settle();
      clock.advance(LIVENESS_PROBE_INTERVAL_MS);
      await settle();
      expect({
        probeCalls: client.probeCalls,
        exits: exit.exits,
        health: await health(bridge),
      }).toEqual({
        probeCalls: 2,
        exits: [],
        health: {
          status: 200,
          state: "connected",
          liveness: "ok",
          lastIqFailureAt: null,
        },
      });
    } finally {
      exit.restore();
      await bridge.close();
    }
  });

  it("keeps /health at 200 when the liveness probe gets a reply", async () => {
    const exit = captureExit();
    const { bridge, client, clock } = await start();
    try {
      client.injectInbound(inbound());
      clock.advance(3 * LIVENESS_PROBE_INTERVAL_MS);
      await settle();
      expect({
        probeCalls: client.probeCalls,
        exits: exit.exits,
        health: await health(bridge),
      }).toEqual({
        probeCalls: 3,
        exits: [],
        health: {
          status: 200,
          state: "connected",
          liveness: "ok",
          lastIqFailureAt: null,
        },
      });
    } finally {
      exit.restore();
      await bridge.close();
    }
  });
});
