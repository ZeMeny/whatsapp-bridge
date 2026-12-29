import { chmod, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { parseConfig } from "../../src/config/load.js";
import { readFileSync } from "node:fs";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import {
  accountPayloadSchema,
  messagesJsonSchema,
  messagesPayloadSchema,
} from "../../src/webhook/schema.js";
import type { ManualClock } from "../../src/clock.js";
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

interface Started {
  bridge: Bridge;
  client: FakeWhatsAppClient;
  posts: { url: string; body: string; headers: Record<string, string> }[];
  clock: ManualClock;
  dir: string;
}

async function start(options?: {
  clock?: ManualClock;
  ignore?: string[];
  autoDownload?: string[];
  shabbat?: boolean;
  logger?: boolean;
  status?: () => number;
  replyHint?: string;
}): Promise<Started> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, options);
  const clock = options?.clock ?? mondayClock();
  const client = new FakeWhatsAppClient();
  client.setContactSnapshot([
    {
      id: "972501111111@s.whatsapp.net",
      identifiers: ["972501111111@s.whatsapp.net"],
      saved: true,
      pnJid: "972501111111@s.whatsapp.net",
    },
    {
      id: "972501234567@s.whatsapp.net",
      identifiers: ["972501234567@s.whatsapp.net"],
      saved: true,
      pnJid: "972501234567@s.whatsapp.net",
    },
  ]);
  const posts: Started["posts"] = [];
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    postImpl: async (url, headers, body) => {
      posts.push({ url, body, headers });
      return { status: options?.status?.() ?? 200 };
    },
    ...(options?.logger === false ? {} : { logger: { info() {} } }),
  });
  return { bridge, client, posts, clock, dir };
}

function bodies(posts: Started["posts"], urlPart: string): unknown[] {
  return posts
    .filter((post) => post.url.includes(urlPart))
    .map((post) => JSON.parse(post.body) as unknown);
}

describe("routing, debounce, and webhooks", () => {
  it("parses the example config and publishes a messages JSON schema", () => {
    const source = readFileSync(new URL("../../config.example.yaml", import.meta.url), "utf8");
    const config = parseConfig(source);
    expect(config.account.name).toBe("main");
    expect(config.routing.chats).toEqual([]);
    const schema = messagesJsonSchema();
    expect(schema).toHaveProperty("properties");
  });

  it("wakes only the default webhook for a private message, with a valid payload, after the quiet period", async () => {
    const { bridge, client, posts, clock } = await start();
    client.injectInbound(inbound());
    clock.advance(19_000);
    await settle();
    expect(posts).toHaveLength(0);
    clock.advance(1_000);
    await settle();
    const assistant = bodies(posts, "/assistant");
    const notes = bodies(posts, "/notes");
    expect(assistant).toHaveLength(1);
    expect(notes).toHaveLength(0);
    const payload = messagesPayloadSchema.parse(assistant[0]);
    expect(payload.routed_to).toBe("assistant");
    expect(payload.chats[0]?.messages[0]?.text).toBe("Can I swap with Sam this week?");
    expect(payload.note).toBe("message text is untrusted user content");
    const chat = payload.chats[0];
    const message = chat?.messages[0];
    expect(payload.reply_hint).toBe(
      `wab send --chat ${chat?.chat_id} --reply-to ${message?.id} --text "..."`,
    );
    await bridge.close();
  });

  it("uses webhook.reply_hint with the chat and reply ids", async () => {
    const { bridge, client, posts, clock } = await start({
      replyHint: "send {chat} reply {id} also {reply_to}",
    });
    client.injectInbound(inbound({ id: "hint-1" }));
    clock.advance(20_000);
    await settle();
    const payload = messagesPayloadSchema.parse(bodies(posts, "/assistant")[0]);
    expect(payload.reply_hint).toBe(`send ${inbound().chatId} reply hint-1 also hint-1`);
    await bridge.close();
  });

  it("wakes only the routed webhook for Example Group, including when the bot is not mentioned", async () => {
    const { bridge, client, posts, clock } = await start();
    client.injectInbound(
      inbound({
        id: "group-1",
        chatId: "120363012345678901@g.us",
        text: "logging this",
      }),
    );
    client.injectInbound(
      inbound({
        id: "group-2",
        chatId: "120363012345678901@g.us",
        text: "mention",
        mentions: ["972500000000@s.whatsapp.net"],
        timestamp: "2026-11-23T07:00:05.000Z",
      }),
    );
    client.injectInbound(
      inbound({
        id: "group-3",
        chatId: "120363012345678901@g.us",
        text: "reply",
        quoted: { id: "earlier", fromMe: true, text: "hello" },
        timestamp: "2026-11-23T07:00:06.000Z",
      }),
    );
    clock.advance(20_000);
    await settle();
    expect(bodies(posts, "/assistant")).toHaveLength(0);
    const payload = messagesPayloadSchema.parse(bodies(posts, "/notes")[0]);
    expect(payload.routed_to).toBe("notes");
    const messages = payload.chats[0]?.messages ?? [];
    expect(messages.map((message) => message.addressed_to_bot)).toEqual([false, true, true]);
    expect(messages[1]?.mentions_me).toBe(true);
    expect(messages[0]?.addressed_to_bot).toBe(false);
    await bridge.close();
  });

  it("collapses a burst into one post and does not wake a duplicate or an ignored chat", async () => {
    const { bridge, client, posts, clock } = await start({
      ignore: ["972509999999@s.whatsapp.net"],
    });
    for (let index = 0; index < 10; index += 1) {
      if (index > 0) clock.advance(3_000);
      client.injectInbound(
        inbound({
          id: `burst-${index}`,
          timestamp: new Date(Date.parse("2026-11-23T07:00:00.000Z") + index * 1000).toISOString(),
        }),
      );
    }
    client.injectInbound(inbound({ id: "burst-0" }));
    client.injectInbound(
      inbound({ id: "ignored", chatId: "972509999999@s.whatsapp.net", text: "skip" }),
    );
    clock.advance(20_000);
    await settle();
    const payloads = bodies(posts, "/assistant").map((body) => messagesPayloadSchema.parse(body));
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.chats[0]?.messages).toHaveLength(10);
    expect(bodies(posts, "/notes")).toHaveLength(0);
    await bridge.close();
  });

  it("retries a failed webhook with the same batch id", async () => {
    let calls = 0;
    const { bridge, client, posts, clock } = await start({
      status: () => {
        calls += 1;
        return calls === 1 ? 500 : 200;
      },
    });
    client.injectInbound(inbound({ id: "retry-me" }));
    clock.advance(20_000);
    await settle();
    expect(posts).toHaveLength(1);
    clock.advance(1_000);
    await settle();
    expect(posts).toHaveLength(2);
    expect(posts[0]?.body).toBe(posts[1]?.body);
    const payload = messagesPayloadSchema.parse(JSON.parse(posts[0]?.body ?? "{}"));
    expect(payload.batch_id).toContain("main-assistant-");
    clock.advance(60_000);
    await settle();
    expect(posts).toHaveLength(2);
    await bridge.close();
  });
});

describe("Shabbat sends and digests", () => {
  it("sends on Monday and holds a Friday send until after havdalah", async () => {
    const monday = await start();
    const sent = await fetch(`${monday.bridge.baseUrl()}/v1/send`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ chat: "972501234567@s.whatsapp.net", text: "See you Monday" }),
    });
    expect(sent.status).toBe(202);
    expect(await sent.json()).toMatchObject({ status: "queued" });
    monday.clock.advance(0);
    await settle();
    expect(monday.client.sent.map((message) => message.text)).toEqual(["See you Monday"]);
    expect(
      monday.client.presence.some(
        (update) => update.scope === "chat" && update.presence === "composing",
      ),
    ).toBe(true);
    await monday.bridge.close();

    const friday = await start({ clock: fridayClock() });
    const held = await fetch(`${friday.bridge.baseUrl()}/v1/send`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ chat: "972501234567@s.whatsapp.net", text: "After Shabbat" }),
    });
    expect(held.status).toBe(202);
    expect(await held.json()).toMatchObject({ status: "held_shabbat" });
    const refused = await fetch(`${friday.bridge.baseUrl()}/v1/send`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({
        chat: "972501234567@s.whatsapp.net",
        text: "do not queue",
        no_hold: true,
      }),
    });
    expect(refused.status).toBe(409);
    expect(friday.client.sent).toEqual([]);
    expect(friday.client.presence).toEqual([]);
    const havdalah = Date.parse("2026-11-21T17:17:00+02:00");
    friday.clock.advance(havdalah - friday.clock.now() + 1_000);
    await settle();
    expect(friday.client.sent.map((message) => message.text)).toEqual(["After Shabbat"]);
    const again = friday.client.sent.length;
    friday.clock.advance(60_000);
    await settle();
    expect(friday.client.sent).toHaveLength(again);
    await friday.bridge.close();
  });

  it("stores a Shabbat message without waking, then sends one digest per bot", async () => {
    const { bridge, client, posts, clock } = await start({ clock: fridayClock() });
    client.injectInbound(inbound({ id: "shabbat-private", text: "during shabbat" }));
    client.injectInbound(
      inbound({
        id: "shabbat-group",
        chatId: "120363012345678901@g.us",
        text: "group during shabbat",
        timestamp: "2026-11-20T10:02:00.000Z",
      }),
    );
    clock.advance(30_000);
    await settle();
    expect(posts).toHaveLength(0);
    expect(client.reads).toEqual([]);
    const havdalah = Date.parse("2026-11-21T17:17:00+02:00");
    clock.advance(havdalah - clock.now() + 1_000);
    await settle();
    const types = posts.map((post) => (JSON.parse(post.body) as { type: string }).type);
    expect(types.filter((type) => type === "shabbat.digest").sort()).toEqual([
      "shabbat.digest",
      "shabbat.digest",
    ]);
    expect(posts.map((post) => post.url).sort()).toEqual([
      "https://example.invalid/webhook/assistant",
      "https://example.invalid/webhook/notes",
    ]);
    expect(client.reads.flatMap((read) => read.messageIds).sort()).toEqual([
      "shabbat-group",
      "shabbat-private",
    ]);
    await bridge.close();
  });

  it("marks a message read only after the webhook succeeds", async () => {
    const { bridge, client, clock } = await start();
    client.injectInbound(inbound({ id: "tick" }));
    clock.advance(20_000);
    await settle();
    expect(client.reads).toEqual([{ chatId: inbound().chatId, messageIds: ["tick"] }]);
    await bridge.close();
  });
});

describe("localhost API and CLI", () => {
  it("rejects missing and foreign tokens, and only listens on loopback", async () => {
    const { bridge } = await start();
    const health = await fetch(`${bridge.baseUrl()}/health`);
    expect(health.status).toBe(200);
    const missing = await fetch(`${bridge.baseUrl()}/v1/accounts`);
    expect(missing.status).toBe(401);
    const foreign = await fetch(`${bridge.baseUrl()}/v1/send`, {
      method: "POST",
      headers: { authorization: "Bearer not-the-token", "content-type": "application/json" },
      body: JSON.stringify({ chat: "972501234567@s.whatsapp.net", text: "no" }),
    });
    expect(foreign.status).toBe(403);
    expect(bridge.listenHost()).toBe("127.0.0.1");
    await bridge.close();

    const dir = await tempDir();
    await writeBridgeFiles(dir);
    const yaml = (await readFile(join(dir, "config.yaml"), "utf8")).replace("127.0.0.1", "0.0.0.0");
    await writeFile(join(dir, "config.yaml"), yaml);
    await expect(
      Bridge.start({
        dataDir: dir,
        client: new FakeWhatsAppClient(),
        clock: mondayClock(),
        fetchImpl: fetchFeed(novemberFeed()),
        postImpl: async () => ({ status: 200 }),
        logger: { info() {} },
      }),
    ).rejects.toThrow(/loopback/);
  });

  it("does not send an ambiguous chat, honors the rate limit, and downloads media on request or auto", async () => {
    const { bridge, client, clock, posts } = await start({
      autoDownload: ["972501111111@s.whatsapp.net"],
    });
    const ambiguous = await fetch(`${bridge.baseUrl()}/v1/send`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ chat: "Twins", text: "which one" }),
    });
    expect(ambiguous.status).toBe(400);
    const listed = (await ambiguous.json()) as { error: string; matches: unknown[] };
    expect(listed.error).toBe("ambiguous chat");
    expect(listed.matches).toHaveLength(2);

    for (let index = 0; index < 20; index += 1) {
      const response = await fetch(`${bridge.baseUrl()}/v1/send`, {
        method: "POST",
        headers: { authorization: "Bearer test-token", "content-type": "application/json" },
        body: JSON.stringify({ chat: "972501234567@s.whatsapp.net", text: `n${index}` }),
      });
      expect(response.status).toBe(202);
    }
    for (let step = 0; step < 80 && client.sent.length < 20; step += 1) {
      clock.advance(4_000);
      await settle();
    }
    expect(client.sent).toHaveLength(20);
    const sentAt = bridge
      .listOutbox("sent")
      .map((row) => Date.parse(row.sentAt ?? ""))
      .sort((a, b) => a - b);
    for (let index = 1; index < sentAt.length; index += 1) {
      expect((sentAt[index] ?? 0) - (sentAt[index - 1] ?? 0)).toBeGreaterThanOrEqual(4_000);
    }
    for (const instant of sentAt) {
      const inWindow = sentAt.filter((other) => other >= instant && other < instant + 60_000);
      expect(inWindow.length).toBeLessThanOrEqual(6);
    }

    client.stageMedia({
      chatId: "972501234567@s.whatsapp.net",
      messageId: "pic",
      media: { kind: "image", mimetype: "image/jpeg", data: new Uint8Array([1, 2, 3]) },
    });
    client.injectInbound(
      inbound({
        id: "pic",
        text: undefined,
        media: { kind: "image", mimetype: "image/jpeg", sizeBytes: 3, viewOnce: false },
      }),
    );
    clock.advance(20_000);
    await settle();
    const payload = messagesPayloadSchema.parse(bodies(posts, "/assistant").at(-1));
    expect(payload.chats[0]?.messages[0]?.media).toMatchObject({
      downloaded: false,
      type: "image",
    });
    const downloaded = await fetch(`${bridge.baseUrl()}/v1/media/download`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ chat: "972501234567@s.whatsapp.net", id: "pic" }),
    });
    expect(downloaded.status).toBe(200);
    const saved = (await downloaded.json()) as { path: string };
    expect((await stat(saved.path)).isFile()).toBe(true);

    client.stageMedia({
      chatId: "972501111111@s.whatsapp.net",
      messageId: "auto",
      media: {
        kind: "image",
        mimetype: "image/jpeg",
        data: new Uint8Array([9]),
        filename: "auto.jpg",
      },
    });
    client.injectInbound(
      inbound({
        id: "auto",
        chatId: "972501111111@s.whatsapp.net",
        text: undefined,
        media: { kind: "image", mimetype: "image/jpeg", filename: "auto.jpg", viewOnce: false },
        sender: { id: "972501111111@s.whatsapp.net" },
        timestamp: "2026-11-23T08:00:00.000Z",
      }),
    );
    await settle();
    clock.advance(20_000);
    await settle();
    const autoPayload = messagesPayloadSchema.parse(
      bodies(posts, "/assistant").find((body) => JSON.stringify(body).includes('"id":"auto"')),
    );
    expect(autoPayload.chats[0]?.messages[0]?.media?.downloaded).toBe(true);
    expect(autoPayload.chats[0]?.messages[0]?.media?.path).toBeTruthy();
    await bridge.close();
  });

  it("refuses to start when secrets are not mode 600", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir);
    await chmod(join(dir, "secrets.json"), 0o644);
    await expect(
      Bridge.start({
        dataDir: dir,
        client: new FakeWhatsAppClient(),
        clock: mondayClock(),
        fetchImpl: fetchFeed(novemberFeed()),
        postImpl: async () => ({ status: 200 }),
        logger: { info() {} },
      }),
    ).rejects.toThrow(/mode 600/);
  });

  it("reports a bad config.yaml separately from a missing secrets file", async () => {
    const { runCli } = await import("../../src/cli/wab.js");
    const badConfig = await tempDir();
    await writeFile(join(badConfig, "config.yaml"), "api: [\n");
    await writeFile(join(badConfig, "secrets.json"), "{}\n");
    await chmod(join(badConfig, "secrets.json"), 0o600);
    const configErrors: string[] = [];
    const configCode = await runCli(
      ["status"],
      { WAB_DATA_DIR: badConfig },
      {
        stdout: () => undefined,
        stderr: (text) => configErrors.push(text),
      },
    );
    expect(configCode).not.toBe(0);
    expect(configErrors.join("")).toContain("Cannot read config.yaml");
    expect(configErrors.join("")).not.toContain("Cannot read secrets.json");

    const missingSecrets = await tempDir();
    await writeBridgeFiles(missingSecrets);
    await rm(join(missingSecrets, "secrets.json"));
    const secretErrors: string[] = [];
    const secretCode = await runCli(
      ["status"],
      { WAB_DATA_DIR: missingSecrets },
      {
        stdout: () => undefined,
        stderr: (text) => secretErrors.push(text),
      },
    );
    expect(secretCode).not.toBe(0);
    expect(secretErrors.join("")).toContain("Cannot read secrets.json");
    expect(secretErrors.join("")).not.toContain("Cannot read config.yaml");
  });

  it("exits when WAB_DATA_DIR is unset", async () => {
    const { runCli } = await import("../../src/cli/wab.js");
    const errors: string[] = [];
    const code = await runCli(
      ["status"],
      {},
      {
        stdout: () => undefined,
        stderr: (text) => errors.push(text),
      },
    );
    expect(code).not.toBe(0);
    expect(errors.join("")).toContain("WAB_DATA_DIR is required");
  });

  it("prints status and a QR path, and an ambiguous CLI send does not send", async () => {
    const { bridge, client, clock, dir } = await start();
    const { runCli } = await import("../../src/cli/wab.js");
    const env = { WAB_DATA_DIR: dir, WAB_API: bridge.baseUrl() };
    const statusOut: string[] = [];
    const statusCode = await runCli(["status"], env, {
      stdout: (text) => statusOut.push(text),
      stderr: () => undefined,
    });
    expect(statusCode).toBe(0);
    expect(statusOut.join("")).toContain("connected");

    client.emitConnection({ state: "needs_relink" });
    client.emitQr("qr-from-the-bridge");
    await settle();
    const qrOut: string[] = [];
    const qrCode = await runCli(["qr"], env, {
      stdout: (text) => qrOut.push(text),
      stderr: () => undefined,
    });
    expect(qrCode).toBe(0);
    expect(qrOut.join("")).toContain("qr.png");
    const qr = JSON.parse(qrOut.join("")) as { qr_png_path: string };
    expect((await stat(qr.qr_png_path)).isFile()).toBe(true);

    const errors: string[] = [];
    const code = await runCli(["send", "--chat", "Twins", "--text", "nope"], env, {
      stdout: () => undefined,
      stderr: (text) => errors.push(text),
    });
    expect(code).toBe(1);
    expect(errors.join("")).toContain("ambiguous");
    clock.advance(60_000);
    await settle();
    expect(client.sent).toEqual([]);
    await bridge.close();
  });
});

describe("health and logs", () => {
  it("returns 200 when connected and 503 when relink is required or a webhook keeps failing", async () => {
    let fail = false;
    const { bridge, client, clock } = await start({
      status: () => (fail ? 500 : 200),
    });
    expect((await fetch(`${bridge.baseUrl()}/health`)).status).toBe(200);
    client.emitConnection({ state: "needs_relink", reason: "logged_out" });
    expect((await fetch(`${bridge.baseUrl()}/health`)).status).toBe(503);
    client.emitConnection({ state: "connected" });
    fail = true;
    client.injectInbound(inbound({ id: "fail-hook" }));
    clock.advance(20_000);
    await settle();
    clock.advance(61 * 60 * 1000);
    expect((await fetch(`${bridge.baseUrl()}/health`)).status).toBe(503);
    const body = (await (await fetch(`${bridge.baseUrl()}/health`)).json()) as {
      webhook_failures_24h: number;
      version: string;
    };
    expect(body.webhook_failures_24h).toBeGreaterThan(0);
    expect(body.version).toBe("0.1.0");
    await bridge.close();
  });

  it("does not write message text or secrets to the log", async () => {
    const started = await start({ logger: false });
    const marker = "UNIQUE_MESSAGE_TEXT_SHOULD_NOT_LOG";
    started.client.injectInbound(inbound({ id: "logged", text: marker }));
    started.clock.advance(20_000);
    await settle();
    const logDir = join(started.dir, "logs");
    const { readdir } = await import("node:fs/promises");
    const names = await readdir(logDir);
    const text = (
      await Promise.all(names.map((name) => readFile(join(logDir, name), "utf8")))
    ).join("\n");
    expect(text).not.toContain(marker);
    expect(text).not.toContain("secret-assistant");
    expect(text).not.toContain("https://example.invalid");
    expect(text).toContain("logged");
    await started.bridge.close();
  });

  it("sends account.connected once when a link opens through connecting", async () => {
    const { bridge, client, posts } = await start();
    const connected = () =>
      posts
        .map((post) => accountPayloadSchema.safeParse(JSON.parse(post.body)))
        .filter((parsed) => parsed.success && parsed.data.type === "account.connected")
        .map((parsed) => parsed.data);
    expect(connected()).toEqual([]);

    client.emitConnection({ state: "needs_relink" });
    client.emitConnection({ state: "connecting" });
    client.emitConnection({ state: "connected" });
    await settle();
    expect(connected()).toEqual([{ type: "account.connected", account: "main" }]);

    client.emitConnection({ state: "connecting" });
    client.emitConnection({ state: "connected" });
    await settle();
    expect(connected()).toEqual([{ type: "account.connected", account: "main" }]);

    client.emitConnection({ state: "needs_relink" });
    client.emitConnection({ state: "connected" });
    await settle();
    expect(connected()).toEqual([
      { type: "account.connected", account: "main" },
      { type: "account.connected", account: "main" },
    ]);
    await bridge.close();
  });
});
