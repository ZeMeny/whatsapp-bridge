/**
 * Socket traffic on /health.
 *
 * A quiet socket and a deaf one both stay `liveness: ok` until a probe misses.
 * These fields show whether the current socket is receiving frames, and when
 * the last probe was actually answered.
 */

import { afterEach, describe, expect, it } from "vitest";
import { Bridge, LIVENESS_PROBE_INTERVAL_MS, LIVENESS_PROBE_TIMEOUT_MS } from "../../src/bridge.js";
import type { ManualClock } from "../../src/clock.js";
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

afterEach(cleanupDirs);

async function start(): Promise<{
  bridge: Bridge;
  client: FakeWhatsAppClient;
  clock: ManualClock;
  lines: Record<string, unknown>[];
}> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { shabbat: false });
  const clock = mondayClock();
  const client = new FakeWhatsAppClient();
  const lines: Record<string, unknown>[] = [];
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    logger: {
      info(obj) {
        lines.push(obj);
      },
      warn() {},
    },
  });
  return { bridge, client, clock, lines };
}

function iso(clock: ManualClock): string {
  return new Date(clock.now()).toISOString();
}

describe("socket activity on /health", () => {
  it("reports the current socket as empty until a frame or upsert arrives", async () => {
    const { bridge, clock } = await start();
    try {
      const health = bridge.health();
      expect({
        state: health.state,
        liveness: health.liveness,
        last_iq_failure_at: health.last_iq_failure_at,
        version: health.version,
        socket_connected_at: health.socket_connected_at,
        last_frame_at: health.last_frame_at,
        frames_since_connect: health.frames_since_connect,
        upserts_since_connect: health.upserts_since_connect,
        last_probe_ok_at: health.last_probe_ok_at,
      }).toEqual({
        state: "connected",
        liveness: "ok",
        last_iq_failure_at: null,
        version: "0.1.0",
        socket_connected_at: iso(clock),
        last_frame_at: null,
        frames_since_connect: 0,
        upserts_since_connect: { notify: 0, append: 0 },
        last_probe_ok_at: null,
      });
    } finally {
      await bridge.close();
    }
  });

  it("counts frames and keeps notify and append upserts apart", async () => {
    const { bridge, client, clock } = await start();
    try {
      const connectedAt = iso(clock);
      clock.advance(5_000);
      client.receiveFrame();
      client.receiveFrame();
      client.receiveUpsert("notify");
      client.receiveUpsert("notify");
      client.receiveUpsert("append");
      client.receiveUpsert("prepend");
      const health = bridge.health();
      expect({
        socket_connected_at: health.socket_connected_at,
        last_frame_at: health.last_frame_at,
        frames_since_connect: health.frames_since_connect,
        upserts_since_connect: health.upserts_since_connect,
      }).toEqual({
        socket_connected_at: connectedAt,
        last_frame_at: iso(clock),
        frames_since_connect: 2,
        upserts_since_connect: { notify: 2, append: 1 },
      });

      const response = await fetch(`${bridge.baseUrl()}/health`);
      const body = (await response.json()) as {
        frames_since_connect?: number;
        upserts_since_connect?: { notify: number; append: number };
        last_frame_at?: string | null;
      };
      expect(response.status).toBe(200);
      expect({
        frames_since_connect: body.frames_since_connect,
        upserts_since_connect: body.upserts_since_connect,
        last_frame_at: body.last_frame_at,
      }).toEqual({
        frames_since_connect: 2,
        upserts_since_connect: { notify: 2, append: 1 },
        last_frame_at: iso(clock),
      });
    } finally {
      await bridge.close();
    }
  });

  it("ignores frames while the socket is down and resets counters on the next connect", async () => {
    const { bridge, client, clock } = await start();
    try {
      client.receiveFrame();
      client.receiveUpsert("notify");
      clock.advance(1_000);
      client.emitConnection({ state: "disconnected" });
      client.receiveFrame();
      client.receiveUpsert("append");
      expect({
        socket_connected_at: bridge.health().socket_connected_at,
        last_frame_at: bridge.health().last_frame_at,
        frames_since_connect: bridge.health().frames_since_connect,
        upserts_since_connect: bridge.health().upserts_since_connect,
      }).toEqual({
        socket_connected_at: null,
        last_frame_at: null,
        frames_since_connect: 0,
        upserts_since_connect: { notify: 0, append: 0 },
      });

      clock.advance(1_000);
      client.emitConnection({ state: "connected" });
      expect(bridge.health().socket_connected_at).toBe(iso(clock));
      expect(bridge.health().frames_since_connect).toBe(0);
      expect(bridge.health().last_frame_at).toBeNull();
      client.receiveFrame();
      expect(bridge.health().frames_since_connect).toBe(1);
      expect(bridge.health().upserts_since_connect).toEqual({ notify: 0, append: 0 });
    } finally {
      await bridge.close();
    }
  });

  it("records and logs each answered liveness probe", async () => {
    const { bridge, clock, lines } = await start();
    try {
      clock.advance(2 * LIVENESS_PROBE_INTERVAL_MS);
      await settle();
      expect(bridge.health().last_probe_ok_at).toBe(iso(clock));
      expect(bridge.health().liveness).toBe("ok");
      expect(lines.filter((line) => line.event === "liveness_probe_ok")).toEqual([
        { event: "liveness_probe_ok" },
        { event: "liveness_probe_ok" },
      ]);
    } finally {
      await bridge.close();
    }
  });

  it("keeps the last answered probe across a new socket and does not record a miss", async () => {
    const { bridge, client, clock, lines } = await start();
    try {
      clock.advance(LIVENESS_PROBE_INTERVAL_MS);
      await settle();
      const answeredAt = bridge.health().last_probe_ok_at;
      expect(answeredAt).toBe(iso(clock));

      client.holdProbes();
      clock.advance(LIVENESS_PROBE_INTERVAL_MS + LIVENESS_PROBE_TIMEOUT_MS);
      await settle();
      expect(bridge.health().liveness).toBe("degraded");
      expect(bridge.health().last_probe_ok_at).toBe(answeredAt);
      expect(lines.filter((line) => line.event === "liveness_probe_ok")).toHaveLength(1);

      clock.advance(1_000);
      client.emitConnection({ state: "disconnected" });
      client.emitConnection({ state: "connected" });
      expect(bridge.health().last_probe_ok_at).toBe(answeredAt);
      expect(bridge.health().socket_connected_at).toBe(iso(clock));
      expect(bridge.health().frames_since_connect).toBe(0);
    } finally {
      await bridge.close();
    }
  });
});
