import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import { messagesPayloadSchema } from "../../src/webhook/schema.js";
import {
  cleanupDirs,
  fetchFeed,
  fridayClock,
  inbound,
  mondayClock,
  novemberFeed,
  settle,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";

afterEach(cleanupDirs);

const GROUP = "120363012345678901@g.us";

async function boot(options?: {
  clock?: ReturnType<typeof mondayClock>;
  directory?: boolean;
  client?: FakeWhatsAppClient;
  dir?: string;
  status?: () => number;
}) {
  const dir = options?.dir ?? (await tempDir());
  if (!options?.dir) await writeBridgeFiles(dir, { directory: options?.directory });
  const clock = options?.clock ?? mondayClock();
  const client = options?.client ?? new FakeWhatsAppClient();
  const posts: { url: string; body: string }[] = [];
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    postImpl: async (url, _headers, body) => {
      posts.push({ url, body });
      return { status: options?.status?.() ?? 200 };
    },
    logger: { info() {} },
  });
  return { dir, clock, client, posts, bridge };
}

describe("review fixes", () => {
  it("sets replyFromMe from the stored message", async () => {
    const { bridge, client, clock } = await boot();
    const chat = "972501234567@s.whatsapp.net";
    client.injectInbound(inbound({ id: "mine", chatId: chat, fromMe: true, text: "ours" }));
    client.injectInbound(inbound({ id: "theirs", chatId: chat, fromMe: false, text: "theirs" }));
    for (const replyTo of ["mine", "theirs"]) {
      const response = await fetch(`${bridge.baseUrl()}/v1/send`, {
        method: "POST",
        headers: { authorization: "Bearer test-token", "content-type": "application/json" },
        body: JSON.stringify({ chat, text: `reply ${replyTo}`, reply_to: replyTo }),
      });
      expect(response.status).toBe(202);
    }
    clock.advance(10_000);
    await settle();
    clock.advance(4_000);
    await settle();
    const replies = client.sent.filter((message) => message.replyToId !== undefined);
    expect(replies.map((message) => [message.replyToId, message.replyFromMe])).toEqual([
      ["mine", true],
      ["theirs", false],
    ]);
    await bridge.close();
  });

  it("routes Example Group from the linked group list without a directory file", async () => {
    const client = new FakeWhatsAppClient();
    client.setChats([{ id: GROUP, name: "Example Group" }]);
    const { bridge, posts, clock } = await boot({ client, directory: false });
    client.injectInbound(inbound({ id: "group-live", chatId: GROUP, text: "from the group" }));
    clock.advance(20_000);
    await settle();
    const notes = posts.filter((post) => post.url.includes("/notes"));
    const assistant = posts.filter(
      (post) => post.url.includes("/assistant") && post.body.includes("group-live"),
    );
    expect(notes).toHaveLength(1);
    expect(assistant).toHaveLength(0);
    expect(messagesPayloadSchema.parse(JSON.parse(notes[0]?.body ?? "{}")).routed_to).toBe("notes");
    await bridge.close();
  });

  it("keeps outbox ids unique and sends a held row after a restart", async () => {
    const friday = await boot({ clock: fridayClock() });
    const first = await fetch(`${friday.bridge.baseUrl()}/v1/send`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ chat: "972501234567@s.whatsapp.net", text: "after shabbat" }),
    });
    expect(first.status).toBe(202);
    await friday.bridge.close();

    const monday = await boot({ dir: friday.dir, clock: mondayClock() });
    const again = await fetch(`${monday.bridge.baseUrl()}/v1/send`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ chat: "972501234567@s.whatsapp.net", text: "monday" }),
    });
    expect(again.status).toBe(202);
    monday.clock.advance(5_000);
    await settle();
    monday.clock.advance(4_000);
    await settle();
    expect(monday.client.sent.map((message) => message.text).sort()).toEqual([
      "after shabbat",
      "monday",
    ]);
    await monday.bridge.close();
  });

  it("releases a Shabbat digest on a process that starts after havdalah", async () => {
    const friday = await boot({ clock: fridayClock() });
    friday.client.injectInbound(inbound({ id: "held-wake", text: "during" }));
    await friday.bridge.close();
    const monday = await boot({ dir: friday.dir, clock: mondayClock() });
    monday.clock.advance(1_000);
    await settle();
    const digests = monday.posts.filter((post) => post.body.includes("shabbat.digest"));
    expect(digests).toHaveLength(1);
    await monday.bridge.close();
  });

  it("resends a failed webhook with the same batch id after a restart", async () => {
    let fail = true;
    const first = await boot({
      status: () => (fail ? 500 : 200),
    });
    first.client.injectInbound(inbound({ id: "retry-restart" }));
    first.clock.advance(20_000);
    await settle();
    const failed = JSON.parse(first.posts[0]?.body ?? "{}") as { batch_id?: string };
    expect(failed.batch_id).toBeTruthy();
    await first.bridge.close();
    fail = false;
    const second = await boot({ dir: first.dir, clock: mondayClock(), status: () => 200 });
    second.clock.advance(1_000);
    await settle();
    const bodies = second.posts.map(
      (post) => JSON.parse(post.body) as { batch_id?: string; type?: string },
    );
    expect(
      bodies.some((body) => body.batch_id === failed.batch_id && body.type === "messages"),
    ).toBe(true);
    await second.bridge.close();
  });

  it("holds a pending wake that is replayed after Shabbat has started", async () => {
    const monday = await boot();
    monday.client.injectInbound(inbound({ id: "still-quiet", text: "not flushed" }));
    await monday.bridge.close();
    const friday = await boot({ dir: monday.dir, clock: fridayClock() });
    friday.clock.advance(30_000);
    await settle();
    expect(friday.posts.filter((post) => post.body.includes("still-quiet"))).toHaveLength(0);
    const havdalah = Date.parse("2026-11-21T17:17:00+02:00");
    friday.clock.advance(havdalah - friday.clock.now() + 1_000);
    await settle();
    expect(
      friday.posts.some(
        (post) => post.body.includes("shabbat.digest") && post.body.includes("still-quiet"),
      ),
    ).toBe(true);
    await friday.bridge.close();
  });

  it("refuses a read receipt during Shabbat and treats a LID mention as addressed", async () => {
    const fridayClient = new FakeWhatsAppClient();
    const friday = await boot({ clock: fridayClock(), client: fridayClient });
    const read = await fetch(`${friday.bridge.baseUrl()}/v1/read`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ chat: "972501234567@s.whatsapp.net", up_to_id: "m1" }),
    });
    expect(read.status).toBe(409);
    expect(friday.client.reads).toEqual([]);
    await friday.bridge.close();

    const mondayClient = new FakeWhatsAppClient();
    mondayClient.setAccountJids(["999999@lid"]);
    const monday = await boot({ client: mondayClient });
    mondayClient.injectInbound(
      inbound({
        id: "lid-mention",
        chatId: GROUP,
        text: "hey",
        mentions: ["999999@lid"],
      }),
    );
    monday.clock.advance(20_000);
    await settle();
    const payload = messagesPayloadSchema.parse(
      JSON.parse(monday.posts.find((post) => post.body.includes("lid-mention"))?.body ?? "{}"),
    );
    expect(payload.chats[0]?.messages[0]?.addressed_to_bot).toBe(true);
    expect(payload.chats[0]?.messages[0]?.mentions_me).toBe(true);
    await monday.bridge.close();
  });

  it("emits outbox.failed without the message text and prints a pairing code", async () => {
    const { bridge, client, posts, clock } = await boot();
    client.send = () => Promise.reject(new Error("socket closed"));
    const sent = await fetch(`${bridge.baseUrl()}/v1/send`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ chat: "972501234567@s.whatsapp.net", text: "SECRET_OUTBOUND_TEXT" }),
    });
    expect(sent.status).toBe(202);
    clock.advance(0);
    await settle();
    clock.advance(1);
    client.emitFrame();
    await settle();
    clock.advance(4_000);
    await settle();
    const failed = posts.find((post) => post.body.includes("outbox.failed"));
    expect(failed).toBeTruthy();
    expect(failed?.body).not.toContain("SECRET_OUTBOUND_TEXT");
    client.emitConnection({ state: "needs_relink" });
    const pair = await fetch(`${bridge.baseUrl()}/v1/pair`, {
      method: "POST",
      headers: { authorization: "Bearer test-token" },
    });
    expect(pair.status).toBe(200);
    expect(await pair.json()).toEqual({ code: "ABCD2345" });
    await bridge.close();
  });

  it("sends messages that did not fit in the first batch", async () => {
    const { bridge, client, posts, clock } = await boot();
    for (let index = 0; index < 51; index += 1) {
      client.injectInbound(
        inbound({
          id: `cap-${index}`,
          text: "x".repeat(80),
          timestamp: new Date(Date.parse("2026-11-23T07:00:00.000Z") + index).toISOString(),
        }),
      );
    }
    clock.advance(20_000);
    await settle();
    clock.advance(20_000);
    await settle();
    const payloads = posts
      .map(
        (post) =>
          JSON.parse(post.body) as { type: string; chats?: { messages: { id: string }[] }[] },
      )
      .filter((body) => body.type === "messages");
    const ids = payloads.flatMap(
      (body) => body.chats?.flatMap((chat) => chat.messages.map((message) => message.id)) ?? [],
    );
    expect(new Set(ids).size).toBe(51);
    expect(payloads[0]?.chats?.[0]?.messages.length).toBe(50);
    await bridge.close();
  });
});
