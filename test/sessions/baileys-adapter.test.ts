import { stat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readdirSync, readFileSync, statSync } from "node:fs";
import tls from "node:tls";
import {
  BufferJSON,
  CompanionWebClientType,
  DisconnectReason,
  generateWAMessage,
  getCompanionWebClientType,
} from "baileys";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TransportError,
  type InboundMessage,
  type WhatsAppClient,
} from "../../src/sessions/client.js";
import {
  BaileysWhatsAppClient,
  baileysQuotedMessage,
  linkSocketConfig,
  QR_WINDOW_MS,
  type AccountNotice,
  type AuthCredsSnapshot,
  type AdapterConnectionUpdate,
  type LinkPurpose,
  type AdapterMessage,
  type AdapterSendInput,
  type AdapterSocket,
  type AdapterUpsert,
  type AuthLoaderResult,
} from "../../src/sessions/baileys.js";
import type { MarkReadInput, PresenceUpdate } from "../../src/sessions/client.js";

const roots: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const dir of roots.splice(0)) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        await rm(dir, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 19) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }
});

function useFakeTime(iso = "2026-11-21T12:00:00.000Z"): void {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  vi.setSystemTime(new Date(iso));
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

class MockSocket implements AdapterSocket {
  readonly sent: AdapterSendInput[] = [];
  readonly presence: PresenceUpdate[] = [];
  readonly reads: MarkReadInput[] = [];
  readonly downloads: string[] = [];
  readonly pairingPhones: string[] = [];
  ended = false;
  pairingCode = "ABCD2345";
  failDownload = false;
  sendError: unknown;
  presenceError: unknown;
  private connection: ((update: AdapterConnectionUpdate) => void) | undefined;
  private upsert: ((upsert: AdapterUpsert) => void) | undefined;
  private creds: (() => void) | undefined;
  private frame: (() => void) | undefined;
  private mediaUpdate:
    | ((update: {
        key: NonNullable<AdapterMessage["key"]>;
        update: { message?: Record<string, unknown> };
      }) => void)
    | undefined;

  onConnection(listener: (update: AdapterConnectionUpdate) => void): void {
    this.connection = listener;
  }

  onUpsert(listener: (upsert: AdapterUpsert) => void): void {
    this.upsert = listener;
  }

  onCreds(listener: () => void): void {
    this.creds = listener;
  }

  onFrame(listener: () => void): void {
    this.frame = listener;
  }

  onMediaUpdate(
    listener: (update: {
      key: NonNullable<AdapterMessage["key"]>;
      update: { message?: Record<string, unknown> };
    }) => void,
  ): void {
    this.mediaUpdate = listener;
  }

  emitMediaUpdate(update: {
    key: NonNullable<AdapterMessage["key"]>;
    update: { message?: Record<string, unknown> };
  }): void {
    this.mediaUpdate?.(update);
  }

  emitConnection(update: AdapterConnectionUpdate): void {
    this.connection?.(update);
  }

  emitUpsert(upsert: AdapterUpsert): void {
    this.upsert?.(upsert);
  }

  /** One inbound frame. The payload is not kept. */
  emitFrame(): void {
    this.frame?.();
  }

  emitCreds(): void {
    this.creds?.();
  }

  async sendMessage(input: AdapterSendInput): Promise<{ id: string }> {
    if (this.sendError) throw this.sendError;
    this.sent.push(input);
    return { id: `out-${this.sent.length}` };
  }

  async sendPresence(update: PresenceUpdate): Promise<void> {
    if (this.presenceError) throw this.presenceError;
    this.presence.push(update);
  }

  async readMessages(input: MarkReadInput): Promise<void> {
    this.reads.push(input);
  }

  async requestPairingCode(phoneDigits: string): Promise<string> {
    this.pairingPhones.push(phoneDigits);
    return this.pairingCode;
  }

  async downloadMedia(): Promise<Uint8Array> {
    this.downloads.push("called");
    if (this.failDownload) throw new Error("cdn missing");
    return new Uint8Array([1, 2, 3, 4]);
  }

  async downloadMediaStream(): Promise<import("node:stream").Readable> {
    const { Readable } = await import("node:stream");
    this.downloads.push("stream");
    if (this.failDownload) throw new Error("cdn missing");
    return Readable.from([Buffer.from([1, 2, 3, 4])]);
  }

  end(): void {
    this.ended = true;
  }
}

async function setup(options?: {
  registered?: boolean;
  meId?: string;
  logger?: { info: (obj: Record<string, unknown>) => void };
}): Promise<{
  client: BaileysWhatsAppClient;
  sockets: MockSocket[];
  purposes: LinkPurpose[];
  auth: { saves: number };
  root: string;
  qrPath: string;
  authDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "wab-baileys-"));
  roots.push(root);
  const authDir = join(root, "auth");
  const qrPath = join(root, "qr.png");
  const sockets: MockSocket[] = [];
  const purposes: LinkPurpose[] = [];
  const auth = { saves: 0 };
  const client = new BaileysWhatsAppClient({
    authDir,
    qrPngPath: qrPath,
    reconnectDelayMs: (attempt) => 1_000 * 2 ** attempt,
    ...(options?.logger ? { logger: options.logger } : {}),
    authState: async (): Promise<AuthLoaderResult> => ({
      registered: options?.registered ?? false,
      meId: options?.meId,
      saveCreds: async () => {
        auth.saves += 1;
      },
    }),
    socketFactory: (purpose) => {
      purposes.push(purpose);
      const socket = new MockSocket();
      sockets.push(socket);
      return socket;
    },
  });
  return { client, sockets, purposes, auth, root, qrPath, authDir };
}

/** Start a pairing-code request and deliver the first QR on the socket that serves it. */
async function beginPairing(
  client: BaileysWhatsAppClient,
  sockets: MockSocket[],
  phone = "+972500000000",
): Promise<{ socket: MockSocket; code: Promise<string> }> {
  const code = client.requestPairingCode(phone);
  await flush();
  const socket = sockets.at(-1);
  if (!socket) throw new Error("missing socket");
  socket.emitConnection({ qr: "qr-pair" });
  return { socket, code };
}

function message(overrides: Partial<AdapterMessage> = {}): AdapterMessage {
  return {
    key: {
      remoteJid: "120363012345678901@g.us",
      fromMe: false,
      id: "3EB0A1B2C3D4",
      participant: "1234567890@lid",
      participantAlt: "972501234567@s.whatsapp.net",
    },
    messageTimestamp: 1_763_802_880,
    pushName: "Ada",
    message: { conversation: "Can I swap with Sam this week?" },
    ...overrides,
  };
}

function silentLogger(): {
  level: string;
  child: (obj: Record<string, unknown>) => ReturnType<typeof silentLogger>;
  trace: () => void;
  debug: () => void;
  info: () => void;
  warn: () => void;
  error: () => void;
} {
  const logger = {
    level: "silent",
    child(obj: Record<string, unknown>) {
      void obj;
      return logger;
    },
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
  return logger;
}

async function expectTransportCode(
  work: Promise<unknown>,
  code: TransportError["code"],
): Promise<void> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(TransportError);
    expect((error as TransportError).code).toBe(code);
    return;
  }
  expect.fail(`expected TransportError ${code}`);
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

describe("BaileysWhatsAppClient", () => {
  it("implements WhatsAppClient and starts disconnected", async () => {
    const { client } = await setup();
    const typed: WhatsAppClient = client;
    expect(typed.getState()).toBe("disconnected");
  });

  it("writes a mode-600 PNG, refreshes it, and stops five minutes later until relink", async () => {
    useFakeTime();
    const { client, sockets, qrPath } = await setup();
    const notices: AccountNotice[] = [];
    const qrs: string[] = [];
    client.onAccount((notice) => notices.push(notice));
    client.on("qr", (event) => qrs.push(event.qr));

    await client.connect();
    expect(client.getState()).toBe("needs_relink");
    const socket = sockets[0];
    expect(socket).toBeDefined();
    socket?.emitConnection({ connection: "connecting", qr: "qr-one" });
    await vi.waitFor(() => expect(qrs).toEqual(["qr-one"]));

    const first = await readFile(qrPath);
    expect(first.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(modeOf(qrPath)).toBe(0o600);
    expect(modeOf(join(qrPath, ".."))).toBe(0o700);
    expect(notices).toEqual([
      {
        type: "account.qr_ready",
        qrPngPath: qrPath,
        expiresAt: "2026-11-21T12:05:00.000Z",
      },
    ]);

    socket?.emitConnection({ qr: "qr-two" });
    await vi.waitFor(() => expect(qrs).toEqual(["qr-one", "qr-two"]));
    const second = await readFile(qrPath);
    expect(Buffer.compare(first, second)).not.toBe(0);
    expect(notices).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await flush();
    expect(socket?.ended).toBe(true);
    expect(client.getState()).toBe("needs_relink");
    await vi.waitFor(async () => {
      await expect(stat(qrPath)).rejects.toThrow();
    });
    socket?.emitConnection({ qr: "qr-late" });
    await flush();
    expect(qrs).toEqual(["qr-one", "qr-two"]);
    expect(sockets).toHaveLength(1);
    await expect(stat(qrPath)).rejects.toThrow();

    await client.connect();
    expect(sockets).toHaveLength(1);

    await client.relink();
    expect(sockets).toHaveLength(2);
    sockets[1]?.emitConnection({ qr: "qr-relink" });
    await vi.waitFor(() => expect(qrs).toContain("qr-relink"));
    expect(modeOf(qrPath)).toBe(0o600);
  });

  it("moves to connected after a simulated scan and deletes the PNG", async () => {
    useFakeTime();
    const { client, sockets, qrPath } = await setup();
    const notices: AccountNotice[] = [];
    client.onAccount((notice) => notices.push(notice));
    await client.connect();
    sockets[0]?.emitConnection({ qr: "qr-scan" });
    await vi.waitFor(async () => {
      expect((await stat(qrPath)).isFile()).toBe(true);
    });
    await vi.waitFor(() =>
      expect(notices.map((notice) => notice.type)).toContain("account.qr_ready"),
    );

    sockets[0]?.emitConnection({ connection: "open" });
    await vi.waitFor(() => expect(client.getState()).toBe("connected"));
    await vi.waitFor(async () => {
      await expect(stat(qrPath)).rejects.toThrow();
    });
    await vi.waitFor(() =>
      expect(notices.map((notice) => notice.type)).toEqual([
        "account.qr_ready",
        "account.connected",
      ]),
    );
  });

  it("maps loggedOut to needs_relink and does not keep reconnecting on a second logout", async () => {
    const { client, sockets } = await setup({ registered: true });
    const states: Array<{ state: string; reason?: string }> = [];
    const notices: AccountNotice[] = [];
    client.on("connection", (update) =>
      states.push({ state: update.state, reason: update.reason }),
    );
    client.onAccount((notice) => notices.push(notice));

    await client.connect();
    sockets[0]?.emitConnection({ connection: "open" });
    await flush();
    expect(client.getState()).toBe("connected");

    sockets[0]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } },
    });
    await flush();
    expect(client.getState()).toBe("needs_relink");
    expect(states).toContainEqual({ state: "needs_relink", reason: "logged_out" });
    expect(notices).toContainEqual({ type: "account.logged_out" });
    expect(sockets.length).toBeGreaterThanOrEqual(2);

    const restarted = sockets.at(-1);
    restarted?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 401 } } },
    });
    await flush();
    expect(client.getState()).toBe("needs_relink");
    const after = sockets.length;
    await flush();
    expect(sockets).toHaveLength(after);
  });

  it("reconnects a registered session with backoff and resets after it opens", async () => {
    useFakeTime();
    const { client, sockets } = await setup({ registered: true });
    const notices: AccountNotice[] = [];
    client.onAccount((notice) => notices.push(notice));
    await client.connect();
    expect(client.getState()).toBe("connecting");
    sockets[0]?.emitConnection({ connection: "open" });
    await flush();
    expect(client.getState()).toBe("connected");
    expect(notices).toEqual([]);

    sockets[0]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 408 } } },
    });
    expect(client.getState()).toBe("connecting");
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);

    sockets[1]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 408 } } },
    });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(3);

    sockets[2]?.emitConnection({ connection: "open" });
    await flush();
    expect(client.getState()).toBe("connected");
    expect(notices).toEqual([]);
    sockets[2]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 408 } } },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(4);
  });

  it("does not reconnect after disconnect", async () => {
    useFakeTime();
    const { client, sockets } = await setup({ registered: true });
    await client.connect();
    sockets[0]?.emitConnection({ connection: "open" });
    await flush();
    await client.disconnect();
    expect(client.getState()).toBe("disconnected");
    expect(sockets[0]?.ended).toBe(true);
    sockets[0]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 408 } } },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  });

  it("logs every connection close with its status code", async () => {
    useFakeTime();
    const closes: Array<Record<string, unknown>> = [];
    const { client, sockets } = await setup({
      registered: true,
      logger: {
        info(obj) {
          closes.push(obj);
        },
      },
    });
    await client.connect();
    sockets[0]?.emitConnection({ connection: "open" });
    await flush();

    sockets[0]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.timedOut } } },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    sockets[1]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { statusCode: DisconnectReason.loggedOut } },
    });
    await flush();
    sockets[2]?.emitConnection({ connection: "close" });
    await flush();
    await client.disconnect();
    sockets[2]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionClosed } } },
    });
    await flush();

    expect(closes.filter((line) => line.event === "connection_close")).toEqual([
      { event: "connection_close", statusCode: 408 },
      { event: "connection_close", statusCode: 401 },
      { event: "connection_close", statusCode: null },
      { event: "connection_close", statusCode: 428 },
    ]);
    expect(sockets).toHaveLength(3);
  });

  it("logs one socket summary with lifetime, frames, upserts, and the close code", async () => {
    useFakeTime();
    const lines: Array<Record<string, unknown>> = [];
    const { client, sockets } = await setup({
      registered: true,
      logger: {
        info(obj) {
          lines.push(obj);
        },
      },
    });
    await client.connect();
    const socket = sockets[0];
    socket?.emitConnection({ connection: "open" });
    await flush();
    socket?.emitFrame();
    socket?.emitFrame();
    socket?.emitUpsert({ type: "notify", messages: [] });
    socket?.emitUpsert({ type: "append", messages: [] });
    socket?.emitUpsert({ type: "prepend", messages: [] });
    await vi.advanceTimersByTimeAsync(30_000);
    socket?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionClosed } } },
    });
    await flush();

    expect(lines.filter((line) => line.event === "socket_summary")).toEqual([
      {
        event: "socket_summary",
        lifetimeMs: 30_000,
        frames: 2,
        upserts: { notify: 1, append: 1 },
        statusCode: 428,
      },
    ]);
    await client.disconnect();
  });

  it("logs a summary when the socket closes before it opens", async () => {
    useFakeTime();
    const lines: Array<Record<string, unknown>> = [];
    const { client, sockets } = await setup({
      registered: true,
      logger: {
        info(obj) {
          lines.push(obj);
        },
      },
    });
    await client.connect();
    sockets[0]?.emitFrame();
    sockets[0]?.emitUpsert({ type: "notify", messages: [] });
    sockets[0]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.timedOut } } },
    });
    await flush();

    expect(lines).toContainEqual({
      event: "socket_summary",
      lifetimeMs: null,
      frames: 0,
      upserts: { notify: 0, append: 0 },
      statusCode: 408,
    });
    await client.disconnect();
  });

  it("leaves frames and upserts from before open out of the socket summary", async () => {
    useFakeTime();
    const lines: Array<Record<string, unknown>> = [];
    const { client, sockets } = await setup({
      registered: true,
      logger: {
        info(obj) {
          lines.push(obj);
        },
      },
    });
    await client.connect();
    const socket = sockets[0];
    socket?.emitFrame();
    socket?.emitUpsert({ type: "notify", messages: [] });
    socket?.emitConnection({ connection: "open" });
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    socket?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.timedOut } } },
    });
    await flush();

    expect(lines).toContainEqual({
      event: "socket_summary",
      lifetimeMs: 5_000,
      frames: 0,
      upserts: { notify: 0, append: 0 },
      statusCode: 408,
    });
    await client.disconnect();
  });

  it("starts the next socket summary from zero", async () => {
    useFakeTime();
    const lines: Array<Record<string, unknown>> = [];
    const { client, sockets } = await setup({
      registered: true,
      logger: {
        info(obj) {
          lines.push(obj);
        },
      },
    });
    await client.connect();
    sockets[0]?.emitConnection({ connection: "open" });
    await flush();
    sockets[0]?.emitFrame();
    sockets[0]?.emitFrame();
    sockets[0]?.emitFrame();
    sockets[0]?.emitUpsert({ type: "notify", messages: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    sockets[0]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.timedOut } } },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    sockets[1]?.emitConnection({ connection: "open" });
    await flush();
    sockets[1]?.emitFrame();
    sockets[1]?.emitUpsert({ type: "append", messages: [] });
    await vi.advanceTimersByTimeAsync(2_000);
    sockets[1]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionClosed } } },
    });
    await flush();

    const summaries = lines.filter((line) => line.event === "socket_summary");
    expect(summaries).toEqual([
      {
        event: "socket_summary",
        lifetimeMs: 1_000,
        frames: 3,
        upserts: { notify: 1, append: 0 },
        statusCode: 408,
      },
      {
        event: "socket_summary",
        lifetimeMs: 2_000,
        frames: 1,
        upserts: { notify: 0, append: 1 },
        statusCode: 428,
      },
    ]);
    await client.disconnect();
  });

  it("logs a socket summary once when the same socket closes twice", async () => {
    useFakeTime();
    const lines: Array<Record<string, unknown>> = [];
    const { client, sockets } = await setup({
      registered: true,
      logger: {
        info(obj) {
          lines.push(obj);
        },
      },
    });
    await client.connect();
    sockets[0]?.emitConnection({ connection: "open" });
    await flush();
    sockets[0]?.emitFrame();
    sockets[0]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.timedOut } } },
    });
    sockets[0]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionClosed } } },
    });
    await flush();

    expect(lines.filter((line) => line.event === "socket_summary")).toEqual([
      {
        event: "socket_summary",
        lifetimeMs: 0,
        frames: 1,
        upserts: { notify: 0, append: 0 },
        statusCode: 408,
      },
    ]);
    expect(lines.filter((line) => line.event === "connection_close")).toHaveLength(2);
    await client.disconnect();
  });

  it("logs the close code and the downtime when the socket opens again", async () => {
    useFakeTime();
    const lines: Array<Record<string, unknown>> = [];
    const { client, sockets } = await setup({
      registered: true,
      logger: {
        info(obj) {
          lines.push(obj);
        },
      },
    });
    await client.connect();
    sockets[0]?.emitConnection({ connection: "open" });
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    sockets[0]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionLost } } },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    sockets[1]?.emitConnection({ connection: "open" });
    await flush();

    expect(lines).toContainEqual({ event: "connection_close", statusCode: 408 });
    expect(lines).toContainEqual({ event: "reconnect", statusCode: 408, downtimeMs: 1_000 });
    await client.disconnect();
  });

  it("ignores a close from a socket that is no longer current", async () => {
    useFakeTime();
    const lines: Array<Record<string, unknown>> = [];
    const { client, sockets } = await setup({
      registered: true,
      logger: {
        info(obj) {
          lines.push(obj);
        },
      },
    });
    await client.connect();
    sockets[0]?.emitConnection({ connection: "open" });
    await flush();
    sockets[0]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionLost } } },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    sockets[1]?.emitConnection({ connection: "open" });
    await flush();
    sockets[1]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionClosed } } },
    });
    sockets[0]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 500 } } },
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    sockets[2]?.emitConnection({ connection: "open" });
    await flush();

    expect(lines.some((line) => line.statusCode === 500)).toBe(false);
    expect(lines).toContainEqual({ event: "reconnect", statusCode: 428, downtimeMs: 2_000 });
    await client.disconnect();
  });

  it("drops append and prepend and maps notify messages", async () => {
    const meId = "972500000000:1@s.whatsapp.net";
    const { client, sockets } = await setup({ registered: true, meId });
    const delivered: InboundMessage[] = [];
    client.on("message", (inbound) => delivered.push(inbound));
    await client.connect();
    sockets[0]?.emitConnection({ connection: "open" });
    await flush();
    const socket = sockets[0];

    // This append is a year-old backlog, not an offline delivery, so it stays dropped.
    socket?.emitUpsert({
      type: "append",
      messages: [message({ key: { ...message().key, id: "history" } })],
    });
    socket?.emitUpsert({
      type: "prepend",
      messages: [message({ key: { ...message().key, id: "prepended" } })],
    });
    socket?.emitUpsert({
      type: "notify",
      requestId: "offline-1",
      messages: [
        message(),
        message({
          key: { ...message().key, id: "quoted" },
          message: {
            extendedTextMessage: {
              text: "Can I swap with Sam this week?",
              contextInfo: {
                stanzaId: "3EB0FFEE",
                participant: "972500000000@s.whatsapp.net",
                quotedMessage: { conversation: "Reminder" },
                mentionedJid: ["972500000000@s.whatsapp.net"],
              },
            },
          },
        }),
        message({
          key: { ...message().key, id: "media" },
          message: {
            imageMessage: {
              mimetype: "image/jpeg",
              caption: "invoice",
              fileLength: 245_000,
              url: "https://example.invalid/secret",
              mediaKey: "secret-key",
            },
          },
        }),
        message({
          key: { ...message().key, id: "react" },
          messageTimestamp: { toNumber: () => 1_763_802_880 },
          message: {
            reactionMessage: {
              text: "👍",
              key: { id: "3EB0A1B2C3D4", remoteJid: "120363012345678901@g.us" },
            },
          },
        }),
        message({
          key: { ...message().key, id: "react-clear" },
          message: {
            reactionMessage: {
              text: "",
              key: { id: "3EB0A1B2C3D4" },
            },
          },
        }),
        message({
          key: { ...message().key, id: "react-missing" },
          message: { reactionMessage: { key: { id: "3EB0A1B2C3D4" } } },
        }),
        message({
          key: { ...message().key, id: "edit" },
          message: {
            editedMessage: {
              message: {
                protocolMessage: {
                  type: 14,
                  key: { id: "3EB0A1B2C3D4" },
                  editedMessage: { conversation: "corrected" },
                },
              },
            },
          },
        }),
        message({
          key: { ...message().key, id: "proto" },
          message: { protocolMessage: { type: 0, key: { id: "3EB0A1B2C3D4" } } },
        }),
        message({
          key: {
            remoteJid: "status@broadcast",
            id: "status-1",
            fromMe: false,
          },
          message: { conversation: "status" },
        }),
        message({
          key: {
            remoteJid: "972501234567@s.whatsapp.net",
            id: "from-me",
            fromMe: true,
          },
          message: { conversation: "sent by the account" },
        }),
        { key: { remoteJid: " ", id: " " }, message: { conversation: "nope" } },
      ],
    });

    const iso = new Date(1_763_802_880 * 1000).toISOString();
    expect(delivered.map((item) => item.id)).toEqual([
      "3EB0A1B2C3D4",
      "quoted",
      "media",
      "react",
      "react-clear",
      "react-missing",
      "edit",
      "proto",
      "status-1",
      "from-me",
    ]);
    expect(delivered[0]).toEqual({
      id: "3EB0A1B2C3D4",
      chatId: "120363012345678901@g.us",
      timestamp: iso,
      fromMe: false,
      kind: "message",
      sender: { id: "1234567890@lid", phone: "+972501234567", name: "Ada" },
      text: "Can I swap with Sam this week?",
    });
    expect(delivered[1]?.quoted).toEqual({ id: "3EB0FFEE", fromMe: true, text: "Reminder" });
    expect(delivered[1]?.mentions).toEqual(["972500000000@s.whatsapp.net"]);
    expect(delivered[2]?.media).toEqual({
      kind: "image",
      mimetype: "image/jpeg",
      caption: "invoice",
      sizeBytes: 245_000,
      viewOnce: false,
      voice: false,
    });
    expect(delivered[2]?.text).toBe("invoice");
    expect(JSON.stringify(delivered[2])).not.toContain("mediaKey");
    expect(JSON.stringify(delivered[2])).not.toContain("example.invalid");
    expect(delivered[3]?.reaction).toEqual({ emoji: "👍", targetId: "3EB0A1B2C3D4" });
    expect(delivered[4]?.reaction).toEqual({ emoji: "", targetId: "3EB0A1B2C3D4" });
    expect(delivered[5]?.reaction).toEqual({ emoji: "", targetId: "3EB0A1B2C3D4" });
    expect(delivered[6]).toMatchObject({
      kind: "edit",
      text: "corrected",
      edit: { targetId: "3EB0A1B2C3D4" },
    });
    expect(delivered[7]?.kind).toBe("protocol");
    expect(delivered[8]).toMatchObject({ kind: "status", text: "status", fromMe: false });
    expect(delivered[9]).toMatchObject({
      kind: "message",
      fromMe: true,
      text: "sent by the account",
    });
    expect(delivered[9]?.sender).toBeUndefined();
  });

  it("keeps an offline append inside 14 days, including after a restart, and drops the rest", async () => {
    const day = 24 * 60 * 60;
    const now = Math.floor(Date.now() / 1000);
    const { client, sockets } = await setup({ registered: true });
    const delivered: string[] = [];
    client.on("message", (inbound) => delivered.push(inbound.id));
    await client.connect();
    sockets[0]?.emitConnection({ connection: "open" });
    await flush();
    sockets[0]?.emitUpsert({
      type: "notify",
      messages: [message({ key: { ...message().key, id: "live" } })],
    });
    sockets[0]?.emitUpsert({
      type: "append",
      messages: [
        message({
          key: { ...message().key, id: "keep-13d" },
          messageTimestamp: now - 13 * day,
        }),
        message({
          key: { ...message().key, id: "drop-15d" },
          messageTimestamp: now - 15 * day,
        }),
        message({
          key: { ...message().key, id: "keep-5m" },
          messageTimestamp: now + 5 * 60,
        }),
        message({
          key: { ...message().key, id: "drop-15m" },
          messageTimestamp: now + 15 * 60,
        }),
        message({
          key: { remoteJid: "1234567890@lid", fromMe: false, id: "keep-lid" },
          messageTimestamp: now,
          message: { conversation: "lid note" },
        }),
        message({
          key: { remoteJid: "111111111111111111@newsletter", fromMe: false, id: "news" },
          messageTimestamp: now,
          message: { conversation: "newsletter note" },
        }),
        message({
          key: { remoteJid: "972501234567@s.whatsapp.net", fromMe: false, id: "call" },
          messageTimestamp: now,
          message: { call: { callKey: "offer" } },
        }),
        message({
          key: { remoteJid: "status@broadcast", fromMe: false, id: "status-append" },
          messageTimestamp: now,
          message: { conversation: "status note" },
        }),
        {
          key: { ...message().key, id: "stub" },
          messageTimestamp: now,
          messageStubType: 1,
        },
      ],
    });
    expect(delivered).toEqual(["live", "keep-13d", "keep-5m", "keep-lid"]);
    await client.disconnect();

    const restarted = await setup({ registered: true });
    const again: string[] = [];
    restarted.client.on("message", (inbound) => again.push(inbound.id));
    await restarted.client.connect();
    restarted.sockets[0]?.emitConnection({ connection: "open" });
    await flush();
    restarted.sockets[0]?.emitUpsert({
      type: "append",
      messages: [
        message({
          key: { ...message().key, id: "after-restart" },
          messageTimestamp: now - 13 * day,
        }),
      ],
    });
    expect(again).toEqual(["after-restart"]);
    await restarted.client.disconnect();
  });

  it("sends, sets presence, marks read, and downloads cached media", async () => {
    const { client, sockets } = await setup({ registered: true });
    await client.connect();
    const socket = sockets[0];
    const bytes = new Uint8Array([9, 8, 7]);
    const outbound = {
      chatId: "972501234567@s.whatsapp.net",
      text: "On my way",
      replyToId: "3EB0A1B2C3D4",
      mentions: ["972500000000@s.whatsapp.net"],
      media: {
        kind: "image" as const,
        mimetype: "image/jpeg",
        data: bytes,
        filename: "photo.jpg",
        caption: "gate",
      },
    };
    await expectTransportCode(client.send(outbound), "not_connected");
    socket?.emitConnection({ connection: "open" });
    await flush();

    const sent = await client.send(outbound);
    bytes[0] = 0;
    outbound.mentions.push("extra");
    expect(sent).toEqual({ id: "out-1" });
    expect(socket?.sent).toEqual([
      {
        chatId: "972501234567@s.whatsapp.net",
        text: "On my way",
        replyToId: "3EB0A1B2C3D4",
        mentions: ["972500000000@s.whatsapp.net"],
        media: {
          kind: "image",
          mimetype: "image/jpeg",
          data: new Uint8Array([9, 8, 7]),
          filename: "photo.jpg",
          caption: "gate",
        },
      },
    ]);

    await client.setPresence({ scope: "account", presence: "available" });
    await client.setPresence({
      scope: "chat",
      chatId: "972501234567@s.whatsapp.net",
      presence: "composing",
    });
    await client.markRead({ chatId: "972501234567@s.whatsapp.net", messageIds: ["m1"] });
    expect(socket?.presence).toEqual([
      { scope: "account", presence: "available" },
      { scope: "chat", chatId: "972501234567@s.whatsapp.net", presence: "composing" },
    ]);
    expect(socket?.reads).toEqual([{ chatId: "972501234567@s.whatsapp.net", messageIds: ["m1"] }]);

    await expectTransportCode(
      client.downloadMedia({ chatId: "972501234567@s.whatsapp.net", messageId: "missing" }),
      "media_unavailable",
    );
    socket?.emitUpsert({
      type: "notify",
      messages: [
        message({
          key: { remoteJid: "972501234567@s.whatsapp.net", id: "pic", fromMe: false },
          message: { imageMessage: { mimetype: "image/jpeg", fileLength: 4 } },
        }),
      ],
    });
    const downloaded = await client.downloadMedia({
      chatId: "972501234567@s.whatsapp.net",
      messageId: "pic",
    });
    expect(downloaded).toEqual({
      kind: "image",
      mimetype: "image/jpeg",
      data: new Uint8Array([1, 2, 3, 4]),
    });
    if (socket) socket.failDownload = true;
    await expectTransportCode(
      client.downloadMedia({ chatId: "972501234567@s.whatsapp.net", messageId: "pic" }),
      "media_unavailable",
    );
  });

  it("keeps the Baileys status and redacts the text in a send failure", async () => {
    const { client, sockets } = await setup({ registered: true });
    await client.connect();
    const socket = sockets[0];
    socket?.emitConnection({ connection: "open" });
    await flush();
    const text = "outbound phrase";
    if (socket) {
      socket.sendError = Object.assign(
        new Error(`no session for 972501234567@s.whatsapp.net: ${text}`),
        {
          output: { statusCode: 428 },
        },
      );
    }
    await expect(
      client.send({ chatId: "972501234567@s.whatsapp.net", text }),
    ).rejects.toMatchObject({
      code: "invalid_message",
      message: "(428) no session for [jid]: [redacted]",
    });
    if (socket) {
      socket.sendError = Object.assign(new Error("no session for the chat"), {
        output: { statusCode: 428 },
      });
    }
    await expect(
      client.send({ chatId: "972501234567@s.whatsapp.net", text: "session" }),
    ).rejects.toMatchObject({
      code: "invalid_message",
      message: "(428) no session for the chat",
    });
    const long = "x".repeat(400);
    if (socket) {
      socket.sendError = Object.assign(new Error(long), { output: { statusCode: 463 } });
    }
    await expect(
      client.send({ chatId: "972501234567@s.whatsapp.net", text: "outbound phrase" }),
    ).rejects.toSatisfy((error: unknown) => {
      const message = error instanceof Error ? error.message : "";
      return message.startsWith("(463) ") && message.length <= 200 && message.includes("463");
    });
    await client.disconnect();
  });

  it("includes the underlying status code in a setPresence failure", async () => {
    const { client, sockets } = await setup({ registered: true });
    await client.connect();
    const socket = sockets[0];
    socket?.emitConnection({ connection: "open" });
    await flush();
    if (socket) {
      socket.presenceError = Object.assign(new Error("Connection Closed"), {
        output: { statusCode: 428 },
      });
    }
    await expect(
      client.setPresence({
        scope: "chat",
        chatId: "972501234567@s.whatsapp.net",
        presence: "composing",
      }),
    ).rejects.toMatchObject({
      code: "invalid_message",
      message: "(428) Connection Closed",
    });
    await client.disconnect();
  });

  it("returns an 8-character pairing code and rejects a bad one", async () => {
    const { client, sockets } = await setup();
    await client.connect();
    const pending = client.requestPairingCode("+972 50-000-0000");
    await flush();
    expect(sockets[0]?.pairingPhones).toEqual([]);
    const socket = sockets.at(-1);
    if (!socket) throw new Error("missing socket");
    socket.pairingCode = "abcd-2345";
    socket.emitConnection({ qr: "qr-pair" });
    await expect(pending).resolves.toBe("ABCD2345");
    expect(socket.pairingPhones).toEqual(["972500000000"]);

    socket.pairingCode = "ABC";
    await expectTransportCode(client.requestPairingCode("+972500000000"), "invalid_message");
    socket.emitConnection({ connection: "open" });
    await flush();
    socket.pairingCode = "ABCD2345";
    await expectTransportCode(client.requestPairingCode("+972500000000"), "not_connected");
  });

  it("uses a browser name Baileys maps to a real companion, not OTHER_WEB_CLIENT", () => {
    // companion-reg-client-utils.js: an unknown browser name becomes type 9.
    // requestPairingCode sends that id as companion_platform_id (socket.js).
    for (const purpose of ["qr", "pairing"] as const) {
      const link = linkSocketConfig(purpose);
      expect(getCompanionWebClientType(link.browser)).toBe(CompanionWebClientType.CHROME);
      expect(link.browser[1]).toBe("Chrome");
    }
    expect(linkSocketConfig("qr").qrTimeout).toBeUndefined();
    expect(linkSocketConfig("pairing").qrTimeout).toBeGreaterThanOrEqual(QR_WINDOW_MS);
  });

  it("requests the pairing code only after the first QR on an unregistered pairing socket", async () => {
    const { client, sockets, purposes } = await setup();
    await client.connect();
    expect(purposes).toEqual(["qr"]);
    const pending = client.requestPairingCode("+972 50-000-0000");
    await flush();
    expect(sockets.every((socket) => socket.pairingPhones.length === 0)).toBe(true);
    expect(purposes).toEqual(["qr", "pairing"]);
    const socket = sockets.at(-1);
    if (!socket) throw new Error("missing socket");
    expect(sockets[0]?.ended).toBe(true);
    expect(socket.ended).toBe(false);
    socket.emitConnection({ connection: "connecting" });
    await flush();
    expect(socket.pairingPhones).toEqual([]);
    socket.emitConnection({ qr: "qr-pair" });
    await expect(pending).resolves.toBe("ABCD2345");
    expect(socket.pairingPhones).toEqual(["972500000000"]);
  });

  it("does not request a pairing code when the account is already registered", async () => {
    const { client, sockets, purposes } = await setup({ registered: true });
    await client.connect();
    const socket = sockets[0];
    socket?.emitConnection({ qr: "qr-registered" });
    await flush();
    await expectTransportCode(client.requestPairingCode("+972500000000"), "not_connected");
    expect(socket?.pairingPhones).toEqual([]);
    expect(socket?.ended).toBe(false);
    expect(purposes).toEqual(["qr"]);
  });

  it("keeps the pairing socket when WhatsApp refreshes the QR", async () => {
    const { client, sockets } = await setup();
    const qrs: string[] = [];
    client.on("qr", (event) => qrs.push(event.qr));
    await client.connect();
    const { socket, code } = await beginPairing(client, sockets);
    await expect(code).resolves.toBe("ABCD2345");
    const count = sockets.length;
    socket.emitConnection({ qr: "qr-next" });
    await vi.waitFor(() => expect(qrs).toContain("qr-next"));
    expect(socket.ended).toBe(false);
    expect(socket.pairingPhones).toEqual(["972500000000"]);
    expect(sockets).toHaveLength(count);
  });

  it("does not close the pairing socket when the QR window ends", async () => {
    useFakeTime();
    const { client, sockets, qrPath } = await setup();
    await client.connect();
    const { socket, code } = await beginPairing(client, sockets);
    await expect(code).resolves.toBe("ABCD2345");
    await vi.waitFor(async () => {
      expect((await stat(qrPath)).isFile()).toBe(true);
    });
    const count = sockets.length;
    await vi.advanceTimersByTimeAsync(QR_WINDOW_MS);
    await flush();
    expect(socket.ended).toBe(false);
    expect(sockets).toHaveLength(count);
    expect(client.getState()).toBe("needs_relink");
    await vi.waitFor(async () => {
      await expect(stat(qrPath)).rejects.toThrow();
    });
    socket.emitConnection({ qr: "qr-after-window" });
    await flush();
    expect(socket.pairingPhones).toEqual(["972500000000"]);
    await expect(stat(qrPath)).rejects.toThrow();
  });

  it("does not replace the socket after a pairing code when the link closes", async () => {
    useFakeTime();
    const { client, sockets } = await setup();
    await client.connect();
    const { socket, code } = await beginPairing(client, sockets);
    await expect(code).resolves.toBe("ABCD2345");
    const count = sockets.length;

    socket.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.timedOut } } },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(sockets).toHaveLength(count);
    expect(client.getState()).toBe("needs_relink");

    const again = client.requestPairingCode("+972500000000");
    await flush();
    const restarted = sockets.at(-1);
    if (!restarted) throw new Error("missing socket");
    expect(sockets.length).toBe(count + 1);
    expect(restarted).not.toBe(socket);
    restarted.emitConnection({ qr: "qr-again" });
    await expect(again).resolves.toBe("ABCD2345");
  });

  it("does not open a logged-out replacement after a pairing code was handed out", async () => {
    const { client, sockets } = await setup();
    const notices: AccountNotice[] = [];
    client.onAccount((notice) => notices.push(notice));
    await client.connect();
    const { socket, code } = await beginPairing(client, sockets);
    await expect(code).resolves.toBe("ABCD2345");
    const count = sockets.length;

    socket.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } },
    });
    await flush();
    expect(sockets).toHaveLength(count);
    expect(client.getState()).toBe("needs_relink");
    expect(notices).toContainEqual({ type: "account.logged_out" });
    await flush();
    expect(sockets).toHaveLength(count);
  });

  it("opens one new socket with the saved creds after pair-success closes 515", async () => {
    const realSetTimeout = globalThis.setTimeout;
    useFakeTime();
    const pairedMe = {
      id: "972500000000:1@s.whatsapp.net",
      lid: "1234567890@lid",
      name: "Main",
    };
    const saved: AuthCredsSnapshot & { registered: boolean } = { registered: false };
    let live: (AuthCredsSnapshot & { registered: boolean }) | undefined;
    const opened: Array<{
      purpose: LinkPurpose;
      registered: boolean;
      me?: AuthCredsSnapshot["me"];
    }> = [];
    const closes: Array<Record<string, unknown>> = [];
    const root = await mkdtemp(join(tmpdir(), "wab-pair-515-"));
    roots.push(root);
    const sockets: MockSocket[] = [];
    const client = new BaileysWhatsAppClient({
      authDir: join(root, "auth"),
      qrPngPath: join(root, "qr.png"),
      reconnectDelayMs: (attempt) => 1_000 * 2 ** attempt,
      logger: {
        info(obj) {
          closes.push(obj);
        },
      },
      authState: async () => {
        const creds = {
          registered: saved.registered,
          me: saved.me ? { ...saved.me } : undefined,
          pairingCode: saved.pairingCode,
        };
        live = creds;
        return {
          registered: creds.registered,
          meId: creds.me?.id,
          meLid: creds.me?.lid,
          creds,
          saveCreds: async () => {
            saved.registered = creds.registered;
            saved.me = creds.me ? { ...creds.me } : undefined;
            saved.pairingCode = creds.pairingCode;
          },
        };
      },
      socketFactory: (purpose) => {
        opened.push({
          purpose,
          registered: live?.registered === true,
          me: live?.me ? { ...live.me } : undefined,
        });
        const socket = new MockSocket();
        sockets.push(socket);
        return socket;
      },
    });
    const notices: AccountNotice[] = [];
    const states: string[] = [];
    client.onAccount((notice) => notices.push(notice));
    client.on("connection", (update) => states.push(update.state));

    await client.connect();
    const pending = client.requestPairingCode("+972500000000");
    await flush();
    const socket = sockets.at(-1);
    if (!socket || !live) throw new Error("missing pairing socket");
    socket.emitConnection({ qr: "qr-pair" });
    await expect(pending).resolves.toBe("ABCD2345");
    const count = sockets.length;

    live.registered = true;
    live.me = { ...pairedMe };
    live.pairingCode = undefined;
    socket.emitCreds();
    socket.emitConnection({
      connection: "close",
      lastDisconnect: {
        error: { output: { statusCode: DisconnectReason.restartRequired } },
      },
    });
    await flush();

    expect(DisconnectReason.restartRequired).toBe(515);
    expect(closes).toContainEqual({ event: "connection_close", statusCode: 515 });
    expect(sockets).toHaveLength(count + 1);
    expect(opened.at(-1)).toEqual({ purpose: "qr", registered: true, me: pairedMe });
    expect(saved.registered).toBe(true);
    expect(saved.me).toEqual(pairedMe);
    expect(client.getState()).toBe("connecting");

    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(sockets).toHaveLength(count + 1);

    sockets.at(-1)?.emitConnection({ connection: "open" });
    await flush();
    expect(client.getState()).toBe("connected");
    expect(states.slice(-2)).toEqual(["connecting", "connected"]);
    const connectedNotices = () => notices.filter((notice) => notice.type === "account.connected");
    await vi.waitFor(() => expect(connectedNotices()).toEqual([{ type: "account.connected" }]));
    expect(saved.me).toEqual(pairedMe);
    expect(saved.registered).toBe(true);

    sockets.at(-1)?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.timedOut } } },
    });
    expect(client.getState()).toBe("connecting");
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(sockets).toHaveLength(count + 2);
    sockets.at(-1)?.emitConnection({ connection: "open" });
    await flush();
    expect(client.getState()).toBe("connected");
    // The notice is emitted after the PNG delete. Fake timers return before that.
    await new Promise((resolve) => realSetTimeout(resolve, 100));
    expect(connectedNotices()).toEqual([{ type: "account.connected" }]);
  });

  it("reloads the me requestPairingCode saved and still opens a registration socket", async () => {
    const saved: AuthCredsSnapshot & { registered: boolean } = { registered: false };
    let live: (AuthCredsSnapshot & { registered: boolean }) | undefined;
    const opened: Array<{ purpose: LinkPurpose; meId?: string; pairingCode?: string }> = [];
    const root = await mkdtemp(join(tmpdir(), "wab-me-"));
    roots.push(root);
    const sockets: MockSocket[] = [];
    const client = new BaileysWhatsAppClient({
      authDir: join(root, "auth"),
      qrPngPath: join(root, "qr.png"),
      authState: async () => {
        const creds = {
          registered: saved.registered,
          me: saved.me ? { ...saved.me } : undefined,
          pairingCode: saved.pairingCode,
        };
        live = creds;
        return {
          registered: creds.registered,
          meId: creds.me?.id,
          meLid: creds.me?.lid,
          creds,
          saveCreds: async () => {
            saved.registered = creds.registered;
            saved.me = creds.me ? { ...creds.me } : undefined;
            saved.pairingCode = creds.pairingCode;
          },
        };
      },
      socketFactory: (purpose) => {
        opened.push({ purpose, meId: live?.me?.id, pairingCode: live?.pairingCode });
        const socket = new MockSocket();
        sockets.push(socket);
        const request = socket.requestPairingCode.bind(socket);
        socket.requestPairingCode = async (phone: string) => {
          // baileys socket.js sets these, then emits creds.update, before the IQ returns.
          if (live) {
            live.me = { id: `${phone}@s.whatsapp.net`, name: "~" };
            live.pairingCode = socket.pairingCode;
          }
          socket.emitCreds();
          return request(phone);
        };
        return socket;
      },
    });

    await client.connect();
    const pending = client.requestPairingCode("+972500000000");
    await flush();
    const socket = sockets.at(-1);
    if (!socket) throw new Error("missing socket");
    socket.emitConnection({ qr: "qr-pair" });
    await expect(pending).resolves.toBe("ABCD2345");
    await flush();
    expect(saved.registered).toBe(false);
    expect(saved.me).toEqual({ id: "972500000000@s.whatsapp.net", name: "~" });
    expect(saved.pairingCode).toBe("ABCD2345");

    socket.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.timedOut } } },
    });
    await flush();

    const again = client.requestPairingCode("+972500000000");
    await flush();
    expect(opened.at(-1)).toEqual({ purpose: "pairing", meId: undefined, pairingCode: undefined });
    expect(saved.me).toBeUndefined();
    expect(saved.pairingCode).toBeUndefined();
    expect(saved.registered).toBe(false);
    sockets.at(-1)?.emitConnection({ qr: "qr-again" });
    await expect(again).resolves.toBe("ABCD2345");
  });

  it("keeps me when the reloaded account is registered", async () => {
    const saved: AuthCredsSnapshot & { registered: boolean } = {
      registered: true,
      me: { id: "972500000000:1@s.whatsapp.net", name: "Main" },
    };
    let live: (AuthCredsSnapshot & { registered: boolean }) | undefined;
    const opened: Array<{ meId?: string }> = [];
    const root = await mkdtemp(join(tmpdir(), "wab-reg-"));
    roots.push(root);
    const client = new BaileysWhatsAppClient({
      authDir: join(root, "auth"),
      qrPngPath: join(root, "qr.png"),
      authState: async () => {
        const creds = {
          registered: saved.registered,
          me: saved.me ? { ...saved.me } : undefined,
          pairingCode: saved.pairingCode,
        };
        live = creds;
        return {
          registered: creds.registered,
          meId: creds.me?.id,
          creds,
          saveCreds: async () => {
            saved.registered = creds.registered;
            saved.me = creds.me ? { ...creds.me } : undefined;
            saved.pairingCode = creds.pairingCode;
          },
        };
      },
      socketFactory: () => {
        opened.push({ meId: live?.me?.id });
        return new MockSocket();
      },
    });
    await client.connect();
    expect(opened).toEqual([{ meId: "972500000000:1@s.whatsapp.net" }]);
    expect(saved.me?.id).toBe("972500000000:1@s.whatsapp.net");
    expect(client.getState()).toBe("connecting");
  });

  it("clears a leftover me before a logged-out restart of an unregistered account", async () => {
    const saved: AuthCredsSnapshot & { registered: boolean } = {
      registered: false,
      me: { id: "972500000000@s.whatsapp.net", name: "~" },
      pairingCode: "ABCD2345",
    };
    let live: (AuthCredsSnapshot & { registered: boolean }) | undefined;
    const opened: Array<{ meId?: string; pairingCode?: string }> = [];
    const root = await mkdtemp(join(tmpdir(), "wab-logout-me-"));
    roots.push(root);
    const sockets: MockSocket[] = [];
    const client = new BaileysWhatsAppClient({
      authDir: join(root, "auth"),
      qrPngPath: join(root, "qr.png"),
      authState: async () => {
        const creds = {
          registered: saved.registered,
          me: saved.me ? { ...saved.me } : undefined,
          pairingCode: saved.pairingCode,
        };
        live = creds;
        return {
          registered: creds.registered,
          meId: creds.me?.id,
          creds,
          saveCreds: async () => {
            saved.registered = creds.registered;
            saved.me = creds.me ? { ...creds.me } : undefined;
            saved.pairingCode = creds.pairingCode;
          },
        };
      },
      socketFactory: () => {
        opened.push({ meId: live?.me?.id, pairingCode: live?.pairingCode });
        const socket = new MockSocket();
        sockets.push(socket);
        return socket;
      },
    });

    await client.connect();
    expect(opened[0]).toEqual({ meId: undefined, pairingCode: undefined });
    sockets[0]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } },
    });
    await flush();
    expect(sockets).toHaveLength(2);
    expect(opened[1]).toEqual({ meId: undefined, pairingCode: undefined });
    sockets[1]?.emitConnection({
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } },
    });
    await flush();
    expect(sockets).toHaveLength(2);
    expect(saved.me).toBeUndefined();
    expect(saved.pairingCode).toBeUndefined();
    expect(saved.registered).toBe(false);
  });

  it("drops me and pairingCode from creds.json before the next unregistered socket", async () => {
    const root = await mkdtemp(join(tmpdir(), "wab-creds-file-"));
    roots.push(root);
    const authDir = join(root, "auth");
    const first = new BaileysWhatsAppClient({
      authDir,
      qrPngPath: join(root, "qr.png"),
      socketFactory: () => new MockSocket(),
    });
    await first.connect();
    const credsPath = join(authDir, "creds.json");
    const creds = JSON.parse(await readFile(credsPath, "utf8"), BufferJSON.reviver) as {
      me?: { id: string; name?: string };
      pairingCode?: string;
      registered?: boolean;
      noiseKey?: unknown;
    };
    const noiseKey = creds.noiseKey;
    creds.me = { id: "972500000000@s.whatsapp.net", name: "~" };
    creds.pairingCode = "ABCD2345";
    creds.registered = false;
    await writeFile(credsPath, JSON.stringify(creds, BufferJSON.replacer), { mode: 0o600 });
    await first.disconnect();

    const sockets: MockSocket[] = [];
    const next = new BaileysWhatsAppClient({
      authDir,
      qrPngPath: join(root, "qr-2.png"),
      socketFactory: () => {
        const socket = new MockSocket();
        sockets.push(socket);
        return socket;
      },
    });
    await next.connect();
    const again = JSON.parse(await readFile(credsPath, "utf8"), BufferJSON.reviver) as {
      me?: { id: string };
      pairingCode?: string;
      registered?: boolean;
      noiseKey?: unknown;
    };
    expect(again.registered).toBe(false);
    expect(again.me).toBeUndefined();
    expect(again.pairingCode).toBeUndefined();
    expect(again.noiseKey).toEqual(noiseKey);
    sockets[0]?.emitConnection({ qr: "qr-after-restart" });
    await flush();
    expect(next.getState()).toBe("needs_relink");
    await next.disconnect();
  });

  it("reads a stored lid-mapping without querying for one", async () => {
    const source = readFileSync(new URL("../../src/sessions/baileys.ts", import.meta.url), "utf8");
    expect(source).not.toContain("getLIDForPN");
    expect(source).not.toContain("getLIDsForPNs");

    const root = await mkdtemp(join(tmpdir(), "wab-lid-"));
    roots.push(root);
    const authDir = join(root, "auth");
    const client = new BaileysWhatsAppClient({
      authDir,
      qrPngPath: join(root, "qr.png"),
      logger: { info() {} },
      socketFactory: () => new MockSocket(),
    });
    await client.connect();
    const pn = "972501234567@s.whatsapp.net";
    expect(await client.lidForPn(pn)).toBeUndefined();
    await writeFile(join(authDir, "lid-mapping-972501234567.json"), JSON.stringify("1234567890"));
    expect(await client.lidForPn(pn)).toBe("1234567890@lid");
    expect(await client.lidForPn("1234567890@lid")).toBeUndefined();
    expect(await client.lidForPn("120363012345678901@g.us")).toBeUndefined();
    await client.disconnect();
  });

  it("persists multi-file auth with mode 700 and 600 and saves on creds.update", async () => {
    const root = await mkdtemp(join(tmpdir(), "wab-auth-"));
    roots.push(root);
    const authDir = join(root, "auth");
    const sockets: MockSocket[] = [];
    const client = new BaileysWhatsAppClient({
      authDir,
      qrPngPath: join(root, "qr.png"),
      socketFactory: () => {
        const socket = new MockSocket();
        sockets.push(socket);
        return socket;
      },
    });
    await client.connect();
    expect(modeOf(authDir)).toBe(0o700);
    const credsPath = join(authDir, "creds.json");
    expect(modeOf(credsPath)).toBe(0o600);
    const creds = JSON.parse(await readFile(credsPath, "utf8")) as { registered?: boolean };
    expect(creds.registered).toBe(false);

    sockets[0]?.emitCreds();
    await flush();
    expect(modeOf(credsPath)).toBe(0o600);

    await client.relink();
    const again = JSON.parse(await readFile(credsPath, "utf8")) as { registered?: boolean };
    expect(again.registered).toBe(false);
    expect(client.getState()).toBe("needs_relink");
  });

  it("refuses to open a real WhatsApp socket unless that is explicit", async () => {
    const root = await mkdtemp(join(tmpdir(), "wab-refuse-"));
    roots.push(root);
    const client = new BaileysWhatsAppClient({
      authDir: join(root, "auth"),
      qrPngPath: join(root, "qr.png"),
    });
    await expectTransportCode(client.connect(), "not_connected");
  });

  it("does not dial the network while the mock socket is in use", async () => {
    const calls: string[] = [];
    const trap = (name: string) => (): never => {
      calls.push(name);
      throw new Error(name);
    };
    vi.stubGlobal("fetch", trap("fetch"));
    const httpRequest = vi.spyOn(http, "request").mockImplementation(trap("http.request"));
    const httpsRequest = vi.spyOn(https, "request").mockImplementation(trap("https.request"));
    const netConnect = vi.spyOn(net, "connect").mockImplementation(trap("net.connect"));
    const tlsConnect = vi.spyOn(tls, "connect").mockImplementation(trap("tls.connect"));
    try {
      const { client, sockets } = await setup({ registered: true });
      await client.connect();
      sockets[0]?.emitConnection({ connection: "open" });
      await flush();
      await client.send({ chatId: "972501234567@s.whatsapp.net", text: "hi" });
      await client.disconnect();
      expect(calls).toEqual([]);
      expect(httpRequest).not.toHaveBeenCalled();
      expect(httpsRequest).not.toHaveBeenCalled();
      expect(netConnect).not.toHaveBeenCalled();
      expect(tlsConnect).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("passes replyFromMe through to the quoted key", async () => {
    const { client, sockets } = await setup({ registered: true });
    await client.connect();
    sockets[0]?.emitConnection({ connection: "open" });
    await flush();
    await client.send({
      chatId: "972501234567@s.whatsapp.net",
      text: "ours",
      replyToId: "mine",
      replyFromMe: true,
    });
    await client.send({
      chatId: "972501234567@s.whatsapp.net",
      text: "theirs",
      replyToId: "theirs",
      replyFromMe: false,
    });
    expect(sockets[0]?.sent.map((input) => [input.replyToId, input.replyFromMe])).toEqual([
      ["mine", true],
      ["theirs", undefined],
    ]);
    await client.disconnect();
  });

  it("builds same-chat contextInfo for an inbound quote and a fromMe quote", async () => {
    const root = await mkdtemp(join(tmpdir(), "wab-quote-"));
    roots.push(root);
    const authDir = join(root, "auth");
    await mkdir(authDir, { recursive: true });
    const phone = "972500000000:1@s.whatsapp.net";
    const ownLid = "999000111:4@lid";
    await writeFile(
      join(authDir, "creds.json"),
      JSON.stringify({ registered: true, me: { id: phone, lid: ownLid } }),
    );
    const sockets: MockSocket[] = [];
    const client = new BaileysWhatsAppClient({
      authDir,
      qrPngPath: join(root, "qr.png"),
      socketFactory: () => {
        const socket = new MockSocket();
        sockets.push(socket);
        return socket;
      },
    });
    await client.connect();
    sockets[0]?.emitConnection({ connection: "open" });
    await flush();

    const destination = "1234567890@lid";
    const sender = "555666777@lid";
    const peerPn = "972501234567@s.whatsapp.net";
    await client.send({
      chatId: destination,
      text: "reply",
      replyToId: "quoted-1",
      replyFromMe: false,
      quote: { text: "stored body", participant: sender },
    });
    await client.send({
      chatId: destination,
      text: "reply",
      replyToId: "quoted-mine",
      replyFromMe: true,
      quote: { text: "my earlier text", participant: sender },
    });
    await client.send({
      chatId: destination,
      text: "reply",
      replyToId: "quoted-pn",
      replyFromMe: false,
      quote: { text: "from the phone jid", participant: peerPn },
    });
    await writeFile(join(authDir, "lid-mapping-972501234567.json"), JSON.stringify("555666777"));
    await client.send({
      chatId: destination,
      text: "reply",
      replyToId: "quoted-mapped",
      replyFromMe: false,
      quote: { text: "mapped phone", participant: peerPn },
    });
    await client.send({
      chatId: peerPn,
      text: "reply",
      replyToId: "quoted-own-pn",
      replyFromMe: true,
      quote: { text: "mine on the phone chat" },
    });

    const seen = [];
    for (const input of sockets[0]?.sent ?? []) {
      const quoted = baileysQuotedMessage(input);
      const generated = await generateWAMessage(
        input.chatId,
        { text: input.text ?? "" },
        {
          quoted,
          // Production sendMessage passes creds.me.id here. The quote must not
          // inherit that phone JID when the chat is a LID.
          userJid: phone,
          logger: silentLogger(),
          upload: async () => {
            throw new Error("media upload is not used for a text quote");
          },
        },
      );
      const info = generated.message?.extendedTextMessage?.contextInfo;
      seen.push({
        participant: info?.participant,
        stanzaId: info?.stanzaId,
        conversation: info?.quotedMessage?.conversation,
        remoteJid: info?.remoteJid ?? undefined,
      });
    }
    expect(seen).toEqual([
      {
        participant: sender,
        stanzaId: "quoted-1",
        conversation: "stored body",
        remoteJid: undefined,
      },
      {
        participant: "999000111@lid",
        stanzaId: "quoted-mine",
        conversation: "my earlier text",
        remoteJid: undefined,
      },
      {
        participant: destination,
        stanzaId: "quoted-pn",
        conversation: "from the phone jid",
        remoteJid: undefined,
      },
      {
        participant: sender,
        stanzaId: "quoted-mapped",
        conversation: "mapped phone",
        remoteJid: undefined,
      },
      {
        participant: "972500000000@s.whatsapp.net",
        stanzaId: "quoted-own-pn",
        conversation: "mine on the phone chat",
        remoteJid: undefined,
      },
    ]);
    await client.disconnect();
  });

  it("does not attach an empty stub when a reply id has no stored quote", () => {
    expect(
      baileysQuotedMessage({
        chatId: "1234567890@lid",
        text: "reply",
        replyToId: "missing",
        replyFromMe: false,
      }),
    ).toBeUndefined();
  });

  it("downloads media from disk after the in-memory cache is gone", async () => {
    const first = await setup({ registered: true });
    await first.client.connect();
    first.sockets[0]?.emitConnection({ connection: "open" });
    await flush();
    first.sockets[0]?.emitUpsert({
      type: "notify",
      messages: [
        message({
          key: { remoteJid: "972501234567@s.whatsapp.net", id: "pic", fromMe: false },
          message: { imageMessage: { mimetype: "image/jpeg", mediaKey: "keep-me", fileLength: 4 } },
        }),
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const second = new BaileysWhatsAppClient({
      authDir: first.authDir,
      qrPngPath: join(first.root, "qr-2.png"),
      authState: async () => ({ registered: true, saveCreds: async () => undefined }),
      socketFactory: () => first.sockets[0] ?? new MockSocket(),
    });
    await second.connect();
    first.sockets[0]?.emitConnection({ connection: "open" });
    await flush();
    const downloaded = await second.downloadMedia({
      chatId: "972501234567@s.whatsapp.net",
      messageId: "pic",
    });
    expect(downloaded.kind).toBe("image");
    expect(downloaded.data).toEqual(new Uint8Array([1, 2, 3, 4]));
    await first.client.disconnect();
    await second.disconnect();
  });

  it("reads local lid-mapping files and distinguishes missing reverse and corrupt entries", async () => {
    const { client, authDir } = await setup({ registered: true, meId: "111@s.whatsapp.net" });
    await mkdir(authDir, { recursive: true });
    expect(client.readLidMapping("111")).toEqual({ status: "missing" });
    expect(client.readLidMapping("222_reverse")).toEqual({ status: "missing" });

    await writeFile(join(authDir, "lid-mapping-111.json"), JSON.stringify("222"));
    await writeFile(join(authDir, "lid-mapping-222_reverse.json"), JSON.stringify("111"));
    expect(client.readLidMapping("111")).toEqual({ status: "ok", value: "222" });
    expect(client.readLidMapping("222_reverse")).toEqual({ status: "ok", value: "111" });

    await writeFile(join(authDir, "lid-mapping-333.json"), "{not-json");
    expect(client.readLidMapping("333")).toEqual({ status: "error" });
    await writeFile(join(authDir, "lid-mapping-444.json"), JSON.stringify({ lid: "555" }));
    expect(client.readLidMapping("444")).toEqual({ status: "error" });
    expect(client.readLidMapping("not-numeric")).toEqual({ status: "error" });
  });

  it("pins Baileys to the patched rc and keeps the dependency inside the adapter", () => {
    expect(DisconnectReason.loggedOut).toBe(401);
    const packageJson = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as {
      dependencies?: Record<string, string>;
    };
    expect(packageJson.dependencies?.baileys).toBe("7.0.0-rc14");
    expect(packageJson.dependencies?.qrcode).toBe("1.5.4");
    const lock = JSON.parse(
      readFileSync(new URL("../../package-lock.json", import.meta.url), "utf8"),
    ) as {
      packages: Record<string, { version?: string }>;
    };
    expect(lock.packages["node_modules/baileys"]?.version).toBe("7.0.0-rc14");

    const files = walk("src").filter((file) => file.endsWith(".ts"));
    for (const file of files) {
      if (file.endsWith(`${join("src", "sessions", "baileys.ts")}`)) continue;
      if (file.endsWith(`${join("src", "sessions", "baileys-contacts.ts")}`)) continue;
      const source = readFileSync(file, "utf8");
      expect(source).not.toContain('from "baileys"');
      expect(source).not.toContain("from 'baileys'");
    }
    const adapter = readFileSync(new URL("../../src/sessions/baileys.ts", import.meta.url), "utf8");
    expect(adapter).not.toMatch(/export\s+(type\s+)?\{[^}]*\}\s+from\s+["']baileys["']/);
    expect(adapter).not.toMatch(/import\s*\{[^}]*fetchLatestBaileysVersion/);
  });

  it("AC22 persists media location updates independently of delivery status", async () => {
    const { client, sockets, authDir } = await setup({ registered: true });
    await client.connect();
    sockets[0]?.emitConnection({ connection: "open" });
    await flush();
    sockets[0]?.emitUpsert({
      type: "notify",
      messages: [
        message({
          key: { remoteJid: "972501234567@s.whatsapp.net", id: "loc", fromMe: false },
          message: {
            imageMessage: {
              mimetype: "image/jpeg",
              mediaKey: "keep-me",
              fileLength: 4,
              url: "https://example.invalid/old",
              directPath: "/old",
            },
          },
        }),
      ],
    });
    await flush();
    sockets[0]?.emitMediaUpdate?.({
      key: { remoteJid: "972501234567@s.whatsapp.net", id: "loc", fromMe: false },
      update: {
        message: {
          imageMessage: {
            mimetype: "image/jpeg",
            mediaKey: "keep-me",
            url: "https://example.invalid/new",
            directPath: "/new",
            viewOnce: true,
          },
        },
      },
    });
    await flush();
    await client.inboundMedia?.flush?.();
    const stored = JSON.parse(
      await readFile(
        join(
          authDir,
          "inbound-media",
          `${Buffer.from("972501234567@s.whatsapp.net").toString("base64url")}--${Buffer.from("loc").toString("base64url")}.json`,
        ),
        "utf8",
      ),
    ) as { message?: { imageMessage?: { directPath?: string; viewOnce?: boolean } } };
    expect(stored.message?.imageMessage?.directPath).toBe("/new");
    expect(stored.message?.imageMessage?.viewOnce).not.toBe(false);
    await client.disconnect();
  });

  it("AC22 loads a disk proto after restart before applying a media location update", async () => {
    const { client, sockets, authDir } = await setup({ registered: true });
    await client.connect();
    sockets[0]?.emitConnection({ connection: "open" });
    await flush();
    sockets[0]?.emitUpsert({
      type: "notify",
      messages: [
        message({
          key: { remoteJid: "972501234567@s.whatsapp.net", id: "disk", fromMe: false },
          message: {
            imageMessage: {
              mimetype: "image/jpeg",
              mediaKey: "keep-me",
              fileLength: 4,
              url: "https://example.invalid/old",
              directPath: "/old",
            },
          },
        }),
      ],
    });
    await flush();
    await client.inboundMedia?.flush?.();
    client.inboundMedia?.clearMemory?.();
    sockets[0]?.emitMediaUpdate?.({
      key: { remoteJid: "972501234567@s.whatsapp.net", id: "disk", fromMe: false },
      update: {
        message: {
          imageMessage: {
            mimetype: "image/jpeg",
            mediaKey: "keep-me",
            url: "https://example.invalid/disk",
            directPath: "/disk",
          },
        },
      },
    });
    await flush();
    await client.inboundMedia?.flush?.();
    const stored = JSON.parse(
      await readFile(
        join(
          authDir,
          "inbound-media",
          `${Buffer.from("972501234567@s.whatsapp.net").toString("base64url")}--${Buffer.from("disk").toString("base64url")}.json`,
        ),
        "utf8",
      ),
    ) as { message?: { imageMessage?: { directPath?: string } } };
    expect(stored.message?.imageMessage?.directPath).toBe("/disk");
    await client.disconnect();
  });
});

function walk(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...walk(path));
    else found.push(path);
  }
  return found;
}
