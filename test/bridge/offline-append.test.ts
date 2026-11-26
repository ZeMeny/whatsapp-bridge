import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { BaileysWhatsAppClient } from "../../src/sessions/baileys.js";
import type {
  AdapterConnectionUpdate,
  AdapterMessage,
  AdapterSocket,
  AdapterUpsert,
  AuthLoaderResult,
} from "../../src/sessions/baileys.js";
import {
  cleanupDirs,
  fetchFeed,
  mondayClock,
  novemberFeed,
  settle,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";

/**
 * Baileys 7.0.0-rc14 emits a message delivered with the stanza `offline`
 * attribute as `messages.upsert` type `append` (`lib/Socket/messages-recv.js`).
 * The attribute is not on the event. An append is kept for a private chat or a
 * group when it has user content and its timestamp is within 14 days.
 */

const PRIVATE = "972501234567@s.whatsapp.net";
const GROUP = "120363012345678901@g.us";
const DAY_SEC = 24 * 60 * 60;

afterEach(cleanupDirs);

class MockSocket implements AdapterSocket {
  ended = false;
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

  async sendPresence(): Promise<void> {}

  async readMessages(): Promise<void> {}

  async requestPairingCode(): Promise<string> {
    return "ABCD2345";
  }

  async downloadMedia(): Promise<Uint8Array> {
    return new Uint8Array([1]);
  }

  async listGroups(): Promise<{ id: string; name: string }[]> {
    return [{ id: GROUP, name: "Example Group" }];
  }

  end(): void {
    this.ended = true;
  }
}

function chatMessage(
  id: string,
  chatId: string,
  timestampSec: number,
  fromMe: boolean,
): AdapterMessage {
  return {
    key: {
      remoteJid: chatId,
      fromMe,
      id,
      ...(chatId.endsWith("@g.us")
        ? { participant: "1234567890@lid", participantAlt: PRIVATE }
        : {}),
    },
    messageTimestamp: timestampSec,
    pushName: "Ada",
    message: { conversation: `note ${id}` },
  };
}

function historySync(timestampSec: number): AdapterMessage {
  return {
    key: { remoteJid: PRIVATE, fromMe: false, id: "history-sync" },
    messageTimestamp: timestampSec,
    message: {
      protocolMessage: {
        type: 5,
        historySyncNotification: { syncType: 0 },
      },
    },
  };
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out");
}

describe("offline append delivery", () => {
  it("stores a private and a group offline append once, and ignores fromMe and history appends", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir, { shabbat: false });
    const clock = mondayClock();
    const sockets: MockSocket[] = [];
    const posts: { url: string; body: string }[] = [];
    const client = new BaileysWhatsAppClient({
      authDir: join(dir, "wa-auth"),
      qrPngPath: join(dir, "qr.png"),
      reconnectDelayMs: () => 0,
      logger: { info() {} },
      authState: async (): Promise<AuthLoaderResult> => ({
        registered: true,
        saveCreds: async () => undefined,
      }),
      socketFactory: () => {
        const socket = new MockSocket();
        sockets.push(socket);
        return socket;
      },
    });
    const bridge = await Bridge.start({
      dataDir: dir,
      client,
      clock,
      fetchImpl: fetchFeed(novemberFeed()),
      postImpl: async (url, headers, body) => {
        void headers;
        posts.push({ url, body });
        return { status: 200 };
      },
      logger: { info() {} },
    });
    try {
      expect(sockets[0]).toBeDefined();
      sockets[0]?.emitConnection({ connection: "open" });
      sockets[0]?.emitConnection({
        connection: "close",
        lastDisconnect: { error: { output: { statusCode: 408 } } },
      });
      await waitFor(() => sockets.length >= 2);
      sockets[1]?.emitConnection({ connection: "open" });

      const deliveredAt = Math.floor(Date.now() / 1000) + 2;
      const privateMessage = chatMessage("offline-private", PRIVATE, deliveredAt, false);
      const groupMessage = chatMessage("offline-group", GROUP, deliveredAt, false);
      const offline: AdapterUpsert = {
        type: "append",
        messages: [privateMessage, groupMessage],
      };
      sockets[1]?.emitUpsert(offline);
      sockets[1]?.emitUpsert(offline);
      sockets[1]?.emitUpsert({
        type: "append",
        messages: [
          chatMessage("offline-self", PRIVATE, deliveredAt, true),
          chatMessage("history-old", PRIVATE, deliveredAt - 45 * DAY_SEC, false),
          historySync(deliveredAt),
          {
            key: { remoteJid: "111111111111111111@newsletter", fromMe: false, id: "news-1" },
            messageTimestamp: deliveredAt,
            pushName: "Ada",
            message: { conversation: "newsletter note" },
          },
          {
            key: { remoteJid: PRIVATE, fromMe: false, id: "call-offer" },
            messageTimestamp: deliveredAt,
            message: { call: { callKey: "offer" } },
          },
        ],
      });

      clock.advance(20_000);
      await settle();
      clock.advance(20_000);
      await settle();

      expect(bridge.history({ chatId: PRIVATE, limit: 10 }).map((message) => message.id)).toEqual([
        "offline-private",
      ]);
      expect(bridge.history({ chatId: GROUP, limit: 10 }).map((message) => message.id)).toEqual([
        "offline-group",
      ]);
      expect(idsIn(posts, "/assistant")).toEqual(["offline-private"]);
      expect(idsIn(posts, "/notes")).toEqual(["offline-group"]);
      expect(JSON.stringify(posts)).not.toContain("news-1");
      expect(JSON.stringify(posts)).not.toContain("call-offer");
      expect(bridge.history({ chatId: "111111111111111111@newsletter", limit: 10 })).toEqual([]);
    } finally {
      await bridge.close();
    }
  });
});

function idsIn(posts: { url: string; body: string }[], urlPart: string): string[] {
  return posts
    .filter((post) => post.url.includes(urlPart))
    .flatMap((post) => {
      const body = JSON.parse(post.body) as {
        type?: string;
        chats?: { messages?: { id: string }[] }[];
      };
      if (body.type !== "messages") return [];
      return (body.chats ?? []).flatMap((chat) =>
        (chat.messages ?? []).map((message) => message.id),
      );
    });
}
