import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { BaileysWhatsAppClient } from "../../src/sessions/baileys.js";
import type {
  AdapterConnectionUpdate,
  AdapterSocket,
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

const PRIVATE = "972501234567@s.whatsapp.net";

afterEach(cleanupDirs);

class MockSocket implements AdapterSocket {
  sendError: unknown;
  private connection: ((update: AdapterConnectionUpdate) => void) | undefined;

  onConnection(listener: (update: AdapterConnectionUpdate) => void): void {
    this.connection = listener;
  }

  onUpsert(): void {}

  onCreds(): void {}

  emitConnection(update: AdapterConnectionUpdate): void {
    this.connection?.(update);
  }

  async sendMessage(): Promise<{ id: string }> {
    if (this.sendError) throw this.sendError;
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

describe("outbox send failures", () => {
  it("stores the Baileys status and a redacted message instead of only the generic reason", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir, { shabbat: false });
    const clock = mondayClock();
    const sockets: MockSocket[] = [];
    const posts: { body: string }[] = [];
    const client = new BaileysWhatsAppClient({
      authDir: join(dir, "wa-auth"),
      qrPngPath: join(dir, "qr.png"),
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
      postImpl: async (_url, _headers, body) => {
        posts.push({ body });
        return { status: 200 };
      },
      logger: { info() {} },
    });
    try {
      const text = "outbound phrase";
      const socket = sockets[0];
      if (!socket) throw new Error("missing socket");
      socket.sendError = Object.assign(
        new Error(`no session for +972 50-123-4567 and ${PRIVATE}: ${text}`),
        { output: { statusCode: 428 } },
      );
      socket.emitConnection({ connection: "open" });
      bridge.enqueue({ chatId: PRIVATE, text });
      clock.advance(0);
      await settle();
      expect(bridge.listOutbox("retrying")).toHaveLength(1);
      clock.advance(20_000);
      await settle();

      const failed = bridge.listOutbox("failed");
      expect(failed).toHaveLength(1);
      expect(failed[0]?.error).toBe("retry exhausted");
      expect(failed[0]?.error).not.toContain(text);
      expect(failed[0]?.error).not.toContain("972501234567");
      expect(failed[0]?.error).not.toContain("50-123-4567");
      const notice = posts.find((post) => post.body.includes("outbox.failed"));
      expect(notice?.body).not.toContain(text);
      expect(posts.filter((post) => post.body.includes("outbox.failed"))).toHaveLength(1);
    } finally {
      await bridge.close();
    }
  });
});
