import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { describe, expect, it, vi } from "vitest";
import {
  TransportError,
  type ConnectionState,
  type InboundMessage,
  type WhatsAppClient,
} from "../../src/sessions/client.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";

function inbound(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: "3EB0A1B2C3D4",
    chatId: "120363012345678901@g.us",
    timestamp: "2026-11-22T09:14:40.000Z",
    fromMe: false,
    kind: "message",
    sender: { id: "1234567890@lid", phone: "+972501234567", name: "Chaya" },
    text: "Can I swap with Yossi this week?",
    ...overrides,
  };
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

describe("FakeWhatsAppClient", () => {
  it("implements the WhatsAppClient transport", () => {
    const client: WhatsAppClient = new FakeWhatsAppClient();
    expect(client.getState()).toBe("disconnected");
  });

  it("delivers an injected inbound message to subscribers", () => {
    const client = new FakeWhatsAppClient();
    const delivered: InboundMessage[] = [];
    client.on("message", (message) => delivered.push(message));

    const message = inbound({
      quoted: { id: "3EB0FFEE", fromMe: true, text: "Reminder" },
      mentions: ["972552597578@s.whatsapp.net"],
      media: {
        kind: "image",
        mimetype: "image/jpeg",
        sizeBytes: 3,
        caption: "invoice",
        filename: "invoice.jpg",
      },
    });
    client.injectInbound(message);

    expect(delivered).toEqual([message]);
    expect(delivered[0]?.media).not.toHaveProperty("data");
  });

  it("delivers fromMe, reaction, edit, protocol, and status events unchanged", () => {
    const client = new FakeWhatsAppClient();
    const delivered: InboundMessage[] = [];
    client.on("message", (message) => delivered.push(message));

    client.injectInbound(inbound({ fromMe: true, sender: undefined, text: "sent by the account" }));
    client.injectInbound(
      inbound({
        id: "react-1",
        kind: "reaction",
        text: undefined,
        reaction: { emoji: "👍", targetId: "3EB0A1B2C3D4" },
      }),
    );
    client.injectInbound(
      inbound({
        id: "edit-1",
        kind: "edit",
        text: "corrected",
        edit: { targetId: "3EB0A1B2C3D4" },
      }),
    );
    client.injectInbound(inbound({ id: "proto-1", kind: "protocol", text: undefined }));
    client.injectInbound(inbound({ id: "status-1", kind: "status", text: "status" }));

    expect(delivered.map((message) => message.kind)).toEqual([
      "message",
      "reaction",
      "edit",
      "protocol",
      "status",
    ]);
    expect(delivered[0]?.fromMe).toBe(true);
    expect(delivered[1]?.reaction).toEqual({ emoji: "👍", targetId: "3EB0A1B2C3D4" });
  });

  it("delivers a reaction with an empty emoji as a cleared reaction", () => {
    const client = new FakeWhatsAppClient();
    const delivered: InboundMessage[] = [];
    client.on("message", (message) => delivered.push(message));

    client.injectInbound(
      inbound({
        id: "react-clear",
        kind: "reaction",
        text: undefined,
        reaction: { emoji: "", targetId: "3EB0A1B2C3D4" },
      }),
    );

    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.reaction).toEqual({ emoji: "", targetId: "3EB0A1B2C3D4" });
  });

  it("rejects an inbound message that breaks the transport contract", () => {
    const client = new FakeWhatsAppClient();
    expect(() => client.injectInbound(inbound({ id: "  " }))).toThrow(TransportError);
    expect(() => client.injectInbound(inbound({ kind: "reaction", text: undefined }))).toThrow(
      TransportError,
    );
    expect(() =>
      client.injectInbound(
        inbound({
          kind: "reaction",
          text: undefined,
          reaction: { emoji: "", targetId: "  " },
        }),
      ),
    ).toThrow(TransportError);
    expect(() => client.injectInbound(inbound({ timestamp: "not-a-date" }))).toThrow(
      TransportError,
    );
  });

  it("stops delivering after unsubscribe and does not cross event channels", () => {
    const client = new FakeWhatsAppClient();
    const messages: string[] = [];
    const qrs: string[] = [];
    const states: ConnectionState[] = [];
    const stop = client.on("message", (message) => messages.push(message.id));
    client.on("qr", (event) => qrs.push(event.qr));
    client.on("connection", (update) => states.push(update.state));

    client.injectInbound(inbound());
    stop();
    client.injectInbound(inbound({ id: "second" }));
    client.emitQr("qr-payload");

    expect(messages).toEqual(["3EB0A1B2C3D4"]);
    expect(qrs).toEqual(["qr-payload"]);
    expect(states).toEqual([]);
  });

  it("records send results and keeps an isolated copy", async () => {
    const client = new FakeWhatsAppClient();
    await client.connect();
    const media = new Uint8Array([9, 8, 7]);
    const message = {
      chatId: "972501234567@s.whatsapp.net",
      text: "On my way",
      replyToId: "3EB0A1B2C3D4",
      mentions: ["972552597578@s.whatsapp.net"],
      media: {
        kind: "image" as const,
        mimetype: "image/jpeg",
        data: media,
        filename: "photo.jpg",
        caption: "gate",
      },
    };

    const first = await client.send(message);
    const second = await client.send({ chatId: message.chatId, text: "second" });
    const mediaOnly = await client.send({
      chatId: message.chatId,
      media: { kind: "sticker", mimetype: "image/webp", data: new Uint8Array([4]) },
    });
    message.text = "changed";
    media[0] = 0;
    message.mentions.push("extra");

    expect(first.id).toBe("fake-1");
    expect(second.id).toBe("fake-2");
    expect(mediaOnly.id).toBe("fake-3");
    expect(client.sent).toEqual([
      {
        chatId: "972501234567@s.whatsapp.net",
        text: "On my way",
        replyToId: "3EB0A1B2C3D4",
        mentions: ["972552597578@s.whatsapp.net"],
        media: {
          kind: "image",
          mimetype: "image/jpeg",
          data: new Uint8Array([9, 8, 7]),
          filename: "photo.jpg",
          caption: "gate",
        },
      },
      { chatId: message.chatId, text: "second" },
      {
        chatId: message.chatId,
        media: { kind: "sticker", mimetype: "image/webp", data: new Uint8Array([4]) },
      },
    ]);
  });

  it("moves between connecting, connected, and needs_relink", async () => {
    const client = new FakeWhatsAppClient();
    const seen: ConnectionState[] = [];
    const reasons: Array<string | undefined> = [];
    client.on("connection", (update) => {
      seen.push(update.state);
      reasons.push(update.reason);
    });

    expect(client.getState()).toBe("disconnected");
    await client.connect();
    await client.connect();
    client.emitConnection({ state: "needs_relink", reason: "logged_out" });

    expect(seen).toEqual(["connecting", "connected", "needs_relink"]);
    expect(reasons).toEqual([undefined, undefined, "logged_out"]);
    expect(client.getState()).toBe("needs_relink");

    await client.disconnect();
    expect(client.getState()).toBe("disconnected");
    expect(seen).toEqual(["connecting", "connected", "needs_relink", "disconnected"]);
  });

  it("emits a QR payload without rendering it", () => {
    const client = new FakeWhatsAppClient();
    const qrs: string[] = [];
    const stop = client.on("qr", (event) => qrs.push(event.qr));
    client.emitQr("qr-one");
    client.emitQr("qr-two");
    stop();
    client.emitQr("qr-three");

    expect(qrs).toEqual(["qr-one", "qr-two"]);
  });

  it("records typing, account presence, and mark-as-read", async () => {
    const client = new FakeWhatsAppClient();
    await client.connect();
    const messageIds = ["m1", "m2"];

    await client.setPresence({ scope: "account", presence: "available" });
    await client.setPresence({ scope: "account", presence: "unavailable" });
    await client.setPresence({
      scope: "chat",
      chatId: "120363012345678901@g.us",
      presence: "composing",
    });
    await client.setPresence({
      scope: "chat",
      chatId: "120363012345678901@g.us",
      presence: "paused",
    });
    await client.markRead({ chatId: "120363012345678901@g.us", messageIds });
    messageIds.push("m3");

    expect(client.presence).toEqual([
      { scope: "account", presence: "available" },
      { scope: "account", presence: "unavailable" },
      { scope: "chat", chatId: "120363012345678901@g.us", presence: "composing" },
      { scope: "chat", chatId: "120363012345678901@g.us", presence: "paused" },
    ]);
    expect(client.reads).toEqual([{ chatId: "120363012345678901@g.us", messageIds: ["m1", "m2"] }]);
  });

  it("downloads staged media bytes for one message and records the call", async () => {
    const client = new FakeWhatsAppClient();
    await client.connect();
    await expectTransportCode(
      client.downloadMedia({ chatId: "120363012345678901@g.us", messageId: "missing" }),
      "media_unavailable",
    );

    const bytes = new Uint8Array([1, 2, 3, 4]);
    client.stageMedia({
      chatId: "120363012345678901@g.us",
      messageId: "3EB0A1B2C3D4",
      media: {
        kind: "document",
        mimetype: "application/pdf",
        data: bytes,
        filename: "invoice.pdf",
      },
    });
    bytes[0] = 9;

    const downloaded = await client.downloadMedia({
      chatId: "120363012345678901@g.us",
      messageId: "3EB0A1B2C3D4",
    });
    expect(downloaded).toEqual({
      kind: "document",
      mimetype: "application/pdf",
      data: new Uint8Array([1, 2, 3, 4]),
      filename: "invoice.pdf",
    });
    downloaded.data[0] = 8;
    const again = await client.downloadMedia({
      chatId: "120363012345678901@g.us",
      messageId: "3EB0A1B2C3D4",
    });
    expect(again.data).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(client.downloads).toEqual([
      { chatId: "120363012345678901@g.us", messageId: "3EB0A1B2C3D4" },
      { chatId: "120363012345678901@g.us", messageId: "3EB0A1B2C3D4" },
    ]);
    await expectTransportCode(
      client.downloadMedia({ chatId: "other@s.whatsapp.net", messageId: "3EB0A1B2C3D4" }),
      "media_unavailable",
    );
    expect(client.downloads).toHaveLength(2);
  });

  it("rejects outbound operations unless the client is connected", async () => {
    const client = new FakeWhatsAppClient();
    const send = { chatId: "972501234567@s.whatsapp.net", text: "hello" };
    await expectTransportCode(client.send(send), "not_connected");
    await expectTransportCode(
      client.setPresence({ scope: "account", presence: "available" }),
      "not_connected",
    );
    await expectTransportCode(
      client.markRead({ chatId: send.chatId, messageIds: ["m1"] }),
      "not_connected",
    );
    await expectTransportCode(
      client.downloadMedia({ chatId: send.chatId, messageId: "m1" }),
      "not_connected",
    );

    await client.connect();
    client.emitConnection({ state: "needs_relink", reason: "logged_out" });
    await expectTransportCode(client.send(send), "not_connected");
    expect(client.sent).toEqual([]);
    expect(client.presence).toEqual([]);
    expect(client.reads).toEqual([]);
    expect(client.downloads).toEqual([]);
  });

  it("rejects an outbound message with no chat, text, or media", async () => {
    const client = new FakeWhatsAppClient();
    await client.connect();
    await expectTransportCode(client.send({ chatId: "  ", text: "hi" }), "invalid_message");
    await expectTransportCode(
      client.send({ chatId: "972501234567@s.whatsapp.net" }),
      "invalid_message",
    );
    await expectTransportCode(
      client.send({ chatId: "972501234567@s.whatsapp.net", text: "   " }),
      "invalid_message",
    );
    await expectTransportCode(
      client.markRead({ chatId: "972501234567@s.whatsapp.net", messageIds: [] }),
      "invalid_message",
    );
    expect(client.sent).toEqual([]);
  });

  it("does not call network APIs", async () => {
    const calls: string[] = [];
    const trap = (name: string) => (): never => {
      calls.push(name);
      throw new Error(name);
    };

    vi.stubGlobal("fetch", trap("fetch"));
    vi.stubGlobal(
      "WebSocket",
      class {
        constructor() {
          calls.push("WebSocket");
          throw new Error("WebSocket");
        }
      },
    );
    const httpRequest = vi.spyOn(http, "request").mockImplementation(trap("http.request"));
    const httpsRequest = vi.spyOn(https, "request").mockImplementation(trap("https.request"));
    const netConnect = vi.spyOn(net, "connect").mockImplementation(trap("net.connect"));
    const tlsConnect = vi.spyOn(tls, "connect").mockImplementation(trap("tls.connect"));

    try {
      const client = new FakeWhatsAppClient();
      client.on("message", () => undefined);
      client.on("connection", () => undefined);
      client.on("qr", () => undefined);
      await client.connect();
      await client.send({ chatId: "972501234567@s.whatsapp.net", text: "hi" });
      await client.setPresence({
        scope: "chat",
        chatId: "972501234567@s.whatsapp.net",
        presence: "recording",
      });
      await client.markRead({ chatId: "972501234567@s.whatsapp.net", messageIds: ["m1"] });
      client.stageMedia({
        chatId: "972501234567@s.whatsapp.net",
        messageId: "m1",
        media: { kind: "audio", mimetype: "audio/ogg", data: new Uint8Array([1]) },
      });
      await client.downloadMedia({ chatId: "972501234567@s.whatsapp.net", messageId: "m1" });
      client.injectInbound(inbound());
      client.emitQr("qr-payload");
      client.emitConnection({ state: "needs_relink", reason: "logged_out" });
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

  it("does not depend on Baileys or import a network client", () => {
    const packageJson = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const dependencyNames = [
      ...Object.keys(packageJson.dependencies ?? {}),
      ...Object.keys(packageJson.devDependencies ?? {}),
    ];
    expect(dependencyNames).not.toContain("baileys");
    expect(dependencyNames).not.toContain("@whiskeysockets/baileys");

    const lockfile = readFileSync(new URL("../../package-lock.json", import.meta.url), "utf8");
    expect(lockfile).not.toContain("node_modules/baileys");
    expect(lockfile).not.toContain("node_modules/@whiskeysockets/baileys");

    const sources = ["client.ts", "fake.ts"].map((name) =>
      readFileSync(new URL(`../../src/sessions/${name}`, import.meta.url), "utf8"),
    );
    const forbidden = [
      "baileys",
      "@whiskeysockets/baileys",
      "node:net",
      "node:http",
      "node:https",
      "node:tls",
      "node:dns",
      "node:dgram",
      "undici",
    ];
    for (const source of sources) {
      for (const specifier of forbidden) {
        expect(source).not.toContain(`"${specifier}"`);
        expect(source).not.toContain(`'${specifier}'`);
      }
    }
  });
});
