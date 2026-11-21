import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import {
  BaileysWhatsAppClient,
  type AdapterConnectionUpdate,
  type AdapterMessage,
  type AdapterSendInput,
  type AdapterSocket,
  type AdapterUpsert,
} from "../../src/sessions/baileys.js";
import { messagesPayloadSchema } from "../../src/webhook/schema.js";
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

const GROUP = "120363012345678901@g.us";
const GROUP_NAME = "דלוין עד 120";

class LateGroupsSocket implements AdapterSocket {
  readonly sent: AdapterSendInput[] = [];
  opened = false;
  /** How many times listGroups ran after the socket was open. */
  listsAfterOpen = 0;
  emptyAfterOpen = 0;
  private connection: ((update: AdapterConnectionUpdate) => void) | undefined;
  private upsert: ((upsert: AdapterUpsert) => void) | undefined;

  onConnection(listener: (update: AdapterConnectionUpdate) => void): void {
    this.connection = listener;
  }

  onUpsert(listener: (upsert: AdapterUpsert) => void): void {
    this.upsert = listener;
  }

  onCreds(): void {}

  emitConnection(update: AdapterConnectionUpdate): void {
    if (update.connection === "open") this.opened = true;
    this.connection?.(update);
  }

  emitUpsert(upsert: AdapterUpsert): void {
    this.upsert?.(upsert);
  }

  async sendMessage(input: AdapterSendInput): Promise<{ id: string }> {
    this.sent.push(input);
    return { id: "out-1" };
  }

  async sendPresence(): Promise<void> {}

  async readMessages(): Promise<void> {}

  async requestPairingCode(): Promise<string> {
    return "ABCD2345";
  }

  async downloadMedia(): Promise<Uint8Array> {
    return new Uint8Array();
  }

  async listGroups(): Promise<readonly { id: string; name: string }[]> {
    if (!this.opened) return [];
    this.listsAfterOpen += 1;
    if (this.listsAfterOpen <= this.emptyAfterOpen) return [];
    return [{ id: GROUP, name: GROUP_NAME }];
  }

  end(): void {}
}

function groupMessage(id: string): AdapterMessage {
  return {
    key: {
      remoteJid: GROUP,
      fromMe: false,
      id,
      participant: "1234567890@lid",
      participantAlt: "972501234567@s.whatsapp.net",
    },
    messageTimestamp: 1_763_802_880,
    pushName: "Chaya",
    message: { conversation: id },
  };
}

async function start(socket: LateGroupsSocket) {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { directory: false });
  const clock = mondayClock();
  const posts: { url: string; body: string }[] = [];
  const client = new BaileysWhatsAppClient({
    authDir: join(dir, "accounts", "eliezer", "auth"),
    qrPngPath: join(dir, "qr.png"),
    authState: async () => ({ registered: true, saveCreds: async () => undefined }),
    socketFactory: () => socket,
  });
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    postImpl: async (url, _headers, body) => {
      posts.push({ url, body });
      return { status: 200 };
    },
    logger: { info() {} },
  });
  return { dir, clock, posts, bridge, client };
}

describe("group names after the socket opens", () => {
  it("writes the directory and wakes Dama only once the socket is open", async () => {
    const socket = new LateGroupsSocket();
    const { dir, bridge, clock, posts, client } = await start(socket);
    const directoryPath = join(dir, "chat-directory.json");
    await expect(readFile(directoryPath, "utf8")).rejects.toThrow();
    expect(client.getState()).toBe("connecting");

    socket.emitConnection({ connection: "open" });
    await settle();
    expect(client.getState()).toBe("connected");
    const saved = await readFile(directoryPath, "utf8");
    expect(saved).toContain(GROUP_NAME);

    socket.emitUpsert({ type: "notify", messages: [groupMessage("group-after-open")] });
    clock.advance(20_000);
    await settle();
    const dama = posts.filter((post) => post.url.includes("/dama"));
    expect(dama).toHaveLength(1);
    const payload = messagesPayloadSchema.parse(JSON.parse(dama[0]?.body ?? "{}"));
    expect(payload.routed_to).toBe("dama");
    expect(payload.chats[0]?.chat_name).toBe(GROUP_NAME);
    await bridge.close();
  });

  it("retries when the first group list after connect is empty", async () => {
    const socket = new LateGroupsSocket();
    socket.emptyAfterOpen = 1;
    const { dir, bridge, clock, posts } = await start(socket);
    const directoryPath = join(dir, "chat-directory.json");
    socket.emitConnection({ connection: "open" });
    await settle();
    await expect(readFile(directoryPath, "utf8")).rejects.toThrow();

    clock.advance(1_000);
    await settle();
    const saved = await readFile(directoryPath, "utf8");
    expect(saved).toContain(GROUP_NAME);

    socket.emitUpsert({ type: "notify", messages: [groupMessage("group-after-retry")] });
    clock.advance(20_000);
    await settle();
    const dama = posts.filter((post) => post.url.includes("/dama"));
    expect(dama).toHaveLength(1);
    expect(messagesPayloadSchema.parse(JSON.parse(dama[0]?.body ?? "{}")).routed_to).toBe("dama");
    await bridge.close();
  });
});
