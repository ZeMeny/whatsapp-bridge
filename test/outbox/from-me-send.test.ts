/**
 * Own outbound messages (issue 22).
 * A successful send must store `fromMe` (the `from_me` column is 1) under the
 * id `send()` returned, and that row must not wake a messages webhook.
 * This fails until the outbox inserts that row.
 */

import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import type { ManualClock } from "../../src/clock.js";
import { BaileysWhatsAppClient } from "../../src/sessions/baileys.js";
import type {
  AdapterConnectionUpdate,
  AdapterSocket,
  AdapterUpsert,
  AuthLoaderResult,
} from "../../src/sessions/baileys.js";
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

const GROUP = "120363012345678901@g.us";
const TEXT = "See you Monday";

afterEach(cleanupDirs);

async function start(): Promise<{
  bridge: Bridge;
  client: FakeWhatsAppClient;
  clock: ManualClock;
  posts: string[];
}> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { shabbat: false });
  const clock = mondayClock();
  const client = new FakeWhatsAppClient();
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
    logger: { info() {} },
  });
  return { bridge, client, clock, posts };
}

describe("outbound fromMe storage", () => {
  it("stores a successful send as fromMe and does not wake a webhook", async () => {
    const { bridge, client, clock, posts } = await start();
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      expect(client.sent).toHaveLength(1);
      const returnedId = client.sent[0]?.messageId ?? "";
      expect(returnedId.startsWith("3EB0")).toBe(true);

      clock.advance(90_000);
      await settle();

      const stored = bridge.history({ chatId: GROUP, limit: 10 }).map((message) => ({
        id: message.id,
        fromMe: message.fromMe,
        wakes: message.wakes,
        text: message.text,
      }));
      const wakes = posts.filter((body) => body.includes('"type":"messages"'));
      expect({ stored, wakes }).toEqual({
        stored: [{ id: returnedId, fromMe: true, wakes: false, text: TEXT }],
        wakes: [],
      });
    } finally {
      await bridge.close();
    }
  });

  it("keeps one row when a fromMe append repeats the returned id", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir, { shabbat: false });
    const clock = mondayClock();
    const sockets: EchoSocket[] = [];
    const client = new BaileysWhatsAppClient({
      authDir: join(dir, "wa-auth"),
      qrPngPath: join(dir, "qr.png"),
      logger: { info() {} },
      authState: async (): Promise<AuthLoaderResult> => ({
        registered: true,
        saveCreds: async () => undefined,
      }),
      socketFactory: () => {
        const socket = new EchoSocket();
        sockets.push(socket);
        return socket;
      },
    });
    const bridge = await Bridge.start({
      dataDir: dir,
      client,
      clock,
      fetchImpl: fetchFeed(novemberFeed()),
      postImpl: async () => ({ status: 200 }),
      logger: { info() {} },
    });
    try {
      sockets[0]?.emitConnection({ connection: "open" });
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      const returnedId = "out-1";
      sockets[0]?.emitUpsert({
        type: "append",
        messages: [
          {
            key: { remoteJid: GROUP, fromMe: true, id: returnedId },
            messageTimestamp: Math.floor(Date.now() / 1000),
            message: { conversation: TEXT },
          },
        ],
      });
      await settle();
      const stored = bridge.history({ chatId: GROUP, limit: 10 });
      expect(stored.map((message) => message.id)).toEqual([returnedId]);
      expect(stored[0]?.fromMe).toBe(true);
    } finally {
      await bridge.close();
    }
  });
});

class EchoSocket implements AdapterSocket {
  private connection: ((update: AdapterConnectionUpdate) => void) | undefined;
  private upsert: ((upsert: AdapterUpsert) => void) | undefined;

  onConnection(listener: (update: AdapterConnectionUpdate) => void): void {
    this.connection = listener;
  }

  onUpsert(listener: (upsert: AdapterUpsert) => void): void {
    this.upsert = listener;
  }

  onCreds(listener: () => void): void {
    void listener;
  }

  emitConnection(update: AdapterConnectionUpdate): void {
    this.connection?.(update);
  }

  emitUpsert(upsert: AdapterUpsert): void {
    this.upsert?.(upsert);
  }

  async sendMessage(): Promise<{ id: string }> {
    return { id: "out-1" };
  }

  async probe(): Promise<void> {}

  async sendPresence(): Promise<void> {}

  async readMessages(): Promise<void> {}

  async requestPairingCode(): Promise<string> {
    return "ABCD2345";
  }

  async downloadMedia(): Promise<Uint8Array> {
    return new Uint8Array([1]);
  }

  end(): void {}
}
