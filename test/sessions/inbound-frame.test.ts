/**
 * The real socket wrapper counts Baileys `frame` events.
 * `frame` is emitted once per decoded inbound frame (`lib/Socket/socket.js`).
 * The test mocks `makeWASocket` and does not open a WhatsApp connection.
 */

import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { fetchLatestWaWebVersion, makeWASocket } = vi.hoisted(() => ({
  fetchLatestWaWebVersion: vi.fn(),
  makeWASocket: vi.fn(),
}));

vi.mock("baileys", async () => {
  const actual = await vi.importActual<typeof import("baileys")>("baileys");
  return {
    ...actual,
    default: makeWASocket,
    makeWASocket,
    fetchLatestWaWebVersion,
  };
});

import { BaileysWhatsAppClient } from "../../src/sessions/baileys.js";

type Listener = (payload: unknown) => void;

const roots: string[] = [];
const clients: BaileysWhatsAppClient[] = [];

afterEach(async () => {
  vi.useRealTimers();
  fetchLatestWaWebVersion.mockReset();
  makeWASocket.mockReset();
  await Promise.all(clients.splice(0).map((client) => client.disconnect()));
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function useFakeTime(): void {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  vi.setSystemTime(new Date("2026-11-21T12:00:00.000Z"));
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

describe("inbound frames on the Baileys socket", () => {
  it("counts a frame event toward the socket summary and not the frame body", async () => {
    useFakeTime();
    fetchLatestWaWebVersion.mockResolvedValue({
      version: [2, 3000, 1056658690],
      isLatest: true,
    });
    const listeners = new Map<string, Set<Listener>>();
    const ws = new EventEmitter();
    makeWASocket.mockImplementation(() => ({
      ev: {
        on(event: string, listener: Listener) {
          const set = listeners.get(event) ?? new Set<Listener>();
          set.add(listener);
          listeners.set(event, set);
        },
      },
      ws,
      end() {
        return undefined;
      },
      groupFetchAllParticipating: async () => ({}),
    }));

    const root = await mkdtemp(join(tmpdir(), "wab-frames-"));
    roots.push(root);
    const lines: Record<string, unknown>[] = [];
    const client = new BaileysWhatsAppClient({
      authDir: join(root, "auth"),
      qrPngPath: join(root, "qr.png"),
      allowRealSocket: true,
      reconnectDelayMs: () => 60_000,
      logger: {
        info(obj) {
          lines.push(obj);
        },
      },
    });
    clients.push(client);
    await client.connect();

    const emit = (event: string, payload: unknown): void => {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    };
    emit("connection.update", { connection: "open" });
    await flush();
    ws.emit("frame", { tag: "message", body: "private text that must not be logged" });
    ws.emit("frame", { tag: "ack" });
    emit("messages.upsert", { type: "notify", messages: [{ key: { id: "secret" } }] });
    emit("messages.upsert", { type: "append", messages: [] });
    await vi.advanceTimersByTimeAsync(4_000);
    emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 428 } } },
    });
    await flush();

    expect(lines.filter((line) => line.event === "socket_summary")).toEqual([
      {
        event: "socket_summary",
        lifetimeMs: 4_000,
        frames: 2,
        upserts: { notify: 1, append: 1 },
        statusCode: 428,
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain("private text");
    expect(JSON.stringify(lines)).not.toContain("secret");
  });
});
