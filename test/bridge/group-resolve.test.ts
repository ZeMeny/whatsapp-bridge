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
const GROUP_NAME = "Example Group";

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

  /** When set, the next open-socket list waits until `releaseGroups` resolves it. */
  holdList = false;
  listEntered = false;
  private releaseList: ((rows: readonly { id: string; name: string }[]) => void) | undefined;

  async listGroups(): Promise<readonly { id: string; name: string }[]> {
    if (!this.opened) return [];
    this.listsAfterOpen += 1;
    if (this.listsAfterOpen <= this.emptyAfterOpen) return [];
    if (!this.holdList) return [{ id: GROUP, name: GROUP_NAME }];
    this.listEntered = true;
    return new Promise((resolve) => {
      this.releaseList = resolve;
    });
  }

  releaseGroups(): void {
    this.holdList = false;
    this.releaseList?.([{ id: GROUP, name: GROUP_NAME }]);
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
    pushName: "Ada",
    message: { conversation: id },
  };
}

function privateMessage(id: string): AdapterMessage {
  return {
    key: { remoteJid: "972501234567@s.whatsapp.net", fromMe: false, id },
    messageTimestamp: 1_763_802_880,
    pushName: "Ada",
    message: { conversation: id },
  };
}

async function start(socket: LateGroupsSocket, existingDir?: string) {
  const dir = existingDir ?? (await tempDir());
  if (!existingDir) await writeBridgeFiles(dir, { directory: false });
  const clock = mondayClock();
  const posts: { url: string; body: string }[] = [];
  const client = new BaileysWhatsAppClient({
    authDir: join(dir, "accounts", "main", "auth"),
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
  it("writes the directory and wakes the routed webhook only once the socket is open", async () => {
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
    const notesPosts = posts.filter((post) => post.url.includes("/notes"));
    expect(notesPosts).toHaveLength(1);
    const payload = messagesPayloadSchema.parse(JSON.parse(notesPosts[0]?.body ?? "{}"));
    expect(payload.routed_to).toBe("notes");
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
    const notesPosts = posts.filter((post) => post.url.includes("/notes"));
    expect(notesPosts).toHaveLength(1);
    expect(messagesPayloadSchema.parse(JSON.parse(notesPosts[0]?.body ?? "{}")).routed_to).toBe(
      "notes",
    );
    await bridge.close();
  });

  it("routes a group notify that arrives while listGroups is still in flight to the routed webhook", async () => {
    const socket = new LateGroupsSocket();
    socket.holdList = true;
    const { bridge, clock, posts } = await start(socket);
    socket.emitConnection({ connection: "open" });
    await settle();
    expect(socket.listEntered).toBe(true);

    socket.emitUpsert({ type: "notify", messages: [privateMessage("private-while-listing")] });
    socket.emitUpsert({ type: "notify", messages: [groupMessage("group-while-listing")] });
    clock.advance(20_000);
    await settle();
    expect(posts.some((post) => post.body.includes("private-while-listing"))).toBe(true);
    expect(posts.some((post) => post.body.includes("group-while-listing"))).toBe(false);

    socket.releaseGroups();
    await settle();
    clock.advance(20_000);
    await settle();
    const groupPosts = posts.filter((post) => post.body.includes("group-while-listing"));
    expect(groupPosts).toHaveLength(1);
    expect(groupPosts[0]?.url).toContain("/notes");
    expect(messagesPayloadSchema.parse(JSON.parse(groupPosts[0]?.body ?? "{}")).routed_to).toBe(
      "notes",
    );
    expect(
      posts.some(
        (post) => post.url.includes("/assistant") && post.body.includes("group-while-listing"),
      ),
    ).toBe(false);
    await bridge.close();
  });

  it("catches up a pending group message on the routed webhook once the restarted socket resolves the name", async () => {
    const firstSocket = new LateGroupsSocket();
    const first = await start(firstSocket);
    firstSocket.emitUpsert({ type: "notify", messages: [groupMessage("group-before-directory")] });
    await settle();
    await expect(readFile(join(first.dir, "chat-directory.json"), "utf8")).rejects.toThrow();
    await first.bridge.close();

    const secondSocket = new LateGroupsSocket();
    const second = await start(secondSocket, first.dir);
    second.clock.advance(30_000);
    await settle();
    expect(second.posts.some((post) => post.body.includes("group-before-directory"))).toBe(false);

    secondSocket.emitConnection({ connection: "open" });
    await settle();
    expect(await readFile(join(second.dir, "chat-directory.json"), "utf8")).toContain(GROUP_NAME);
    second.clock.advance(20_000);
    await settle();
    const groupPosts = second.posts.filter((post) => post.body.includes("group-before-directory"));
    expect(groupPosts).toHaveLength(1);
    expect(groupPosts[0]?.url).toContain("/notes");
    expect(messagesPayloadSchema.parse(JSON.parse(groupPosts[0]?.body ?? "{}")).routed_to).toBe(
      "notes",
    );
    await second.bridge.close();
  });
});
