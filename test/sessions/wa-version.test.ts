/**
 * The socket must open with a resolved WA Web version.
 * WhatsApp rejects the revision bundled with Baileys 7.0.0-rc14 (2.3000.1043857760)
 * with status 405. These tests mock the lookup. They do not open a socket or use the network.
 */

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

const PINNED: [number, number, number] = [2, 3000, 1056658690];
const BUNDLED: [number, number, number] = [2, 3000, 1043857760];

type VersionResult = {
  version: [number, number, number];
  isLatest: boolean;
};

type ConnectionListener = (update: {
  connection?: "open" | "connecting" | "close";
  lastDisconnect?: { error?: unknown };
}) => void;

const roots: string[] = [];
const clients: BaileysWhatsAppClient[] = [];
const connectionListeners: ConnectionListener[] = [];

afterEach(async () => {
  fetchLatestWaWebVersion.mockReset();
  makeWASocket.mockReset();
  connectionListeners.splice(0);
  await Promise.all(clients.splice(0).map((client) => client.disconnect()));
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function installSocket(): void {
  makeWASocket.mockImplementation(() => ({
    ev: {
      on(event: string, listener: ConnectionListener) {
        if (event === "connection.update") connectionListeners.push(listener);
      },
    },
    end() {
      return undefined;
    },
  }));
}

function socketConfig(call = 0): { version?: unknown } {
  const config = makeWASocket.mock.calls[call]?.[0] as { version?: unknown } | undefined;
  return config ?? {};
}

function emitClose(statusCode: number): void {
  const listener = connectionListeners.at(-1);
  if (!listener) throw new Error("socket has no connection listener");
  listener({
    connection: "close",
    lastDisconnect: { error: { output: { statusCode } } },
  });
}

async function openClient(waVersion?: readonly [number, number, number]): Promise<{
  client: BaileysWhatsAppClient;
  logs: Record<string, unknown>[];
}> {
  installSocket();
  const root = await mkdtemp(join(tmpdir(), "wab-wa-version-"));
  roots.push(root);
  const logs: Record<string, unknown>[] = [];
  const client = new BaileysWhatsAppClient({
    authDir: join(root, "auth"),
    qrPngPath: join(root, "qr.png"),
    allowRealSocket: true,
    reconnectDelayMs: () => 0,
    ...(waVersion ? { waVersion } : {}),
    logger: {
      info(obj) {
        logs.push(obj);
      },
    },
  });
  clients.push(client);
  await client.connect();
  return { client, logs };
}

describe("WA Web version passed to the socket", () => {
  it("passes the live revision when the lookup reports isLatest, including on reconnect", async () => {
    const first: [number, number, number] = [2, 3000, 2000000001];
    const second: [number, number, number] = [2, 3000, 2000000002];
    const revisions = [first, second];
    fetchLatestWaWebVersion.mockImplementation(async () => {
      const version = revisions.shift() ?? second;
      return { version, isLatest: true } satisfies VersionResult;
    });

    const { logs } = await openClient();

    expect(fetchLatestWaWebVersion).toHaveBeenCalledTimes(1);
    expect(socketConfig(0)).toMatchObject({
      version: first,
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
    });
    expect(logs).toContainEqual({ event: "wa_version", version: first, source: "live" });

    emitClose(405);
    await vi.waitFor(() => expect(makeWASocket).toHaveBeenCalledTimes(2));

    expect(fetchLatestWaWebVersion).toHaveBeenCalledTimes(2);
    expect(socketConfig(1).version).toEqual(second);
    expect(logs).toContainEqual({ event: "wa_version", version: second, source: "live" });
  });

  it("uses the pinned revision when the live lookup is not current, never the bundled one", async () => {
    fetchLatestWaWebVersion.mockResolvedValue({
      version: BUNDLED,
      isLatest: false,
    } satisfies VersionResult);

    const { logs } = await openClient();

    expect(socketConfig(0).version).toEqual(PINNED);
    expect(socketConfig(0).version).not.toEqual(BUNDLED);
    const version = socketConfig(0).version as [number, number, number];
    expect(version[2]).not.toBe(1043857760);
    expect(logs).toContainEqual({
      event: "wa_version",
      version: PINNED,
      source: "pinned",
      reason: "not_latest",
    });
  });

  it("aborts a hanging version lookup after about 5 seconds and still opens with the pinned revision", async () => {
    let started = 0;
    let signal: AbortSignal | undefined;
    fetchLatestWaWebVersion.mockImplementation((options?: RequestInit) => {
      started = Date.now();
      signal = options?.signal ?? undefined;
      // Never settles, even after abort. The open has to stop waiting on its own.
      return new Promise<VersionResult>(() => undefined);
    });

    const { logs } = await openClient();
    const elapsed = Date.now() - started;

    expect(signal?.aborted).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(4_500);
    expect(elapsed).toBeLessThan(10_000);
    expect(socketConfig(0).version).toEqual(PINNED);
    expect(socketConfig(0).version).not.toEqual(BUNDLED);
    expect(logs).toContainEqual({
      event: "wa_version",
      version: PINNED,
      source: "pinned",
      reason: "timeout",
    });
  }, 15_000);

  it("uses the pinned revision when the lookup throws", async () => {
    fetchLatestWaWebVersion.mockRejectedValue(new Error("lookup failed"));

    const { logs } = await openClient();

    expect(socketConfig(0).version).toEqual(PINNED);
    expect(socketConfig(0).version).not.toEqual(BUNDLED);
    expect(logs).toContainEqual({
      event: "wa_version",
      version: PINNED,
      source: "pinned",
      reason: "error",
    });
    expect(JSON.stringify(logs)).not.toContain("lookup failed");
  });

  it("uses the pinned revision when a latest version is not three integers", async () => {
    fetchLatestWaWebVersion.mockResolvedValue({ version: [2, 3000], isLatest: true });

    const { logs } = await openClient();

    expect(socketConfig(0).version).toEqual(PINNED);
    expect(logs).toContainEqual({
      event: "wa_version",
      version: PINNED,
      source: "pinned",
      reason: "invalid",
    });
  });

  it("uses a configured version and does not look one up", async () => {
    const forced: [number, number, number] = [2, 3000, 1056658700];

    const { logs } = await openClient(forced);

    expect(fetchLatestWaWebVersion).not.toHaveBeenCalled();
    expect(socketConfig(0).version).toEqual(forced);
    expect(logs).toContainEqual({ event: "wa_version", version: forced, source: "config" });
  });
});
