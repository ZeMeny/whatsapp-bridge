/**
 * Reply quotes after a phone-number to LID rewrite (issue 25).
 * The outbox row keeps the phone JID. The send target is the stored LID.
 * Lookup tries that LID, then the original chat id. A row that lives only
 * in some other chat is not quoted. A hit passes the stored body and sender.
 * A miss sends with no quote.
 */

import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import type { ManualClock } from "../../src/clock.js";
import type { OutboundMessage } from "../../src/sessions/client.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import {
  cleanupDirs,
  fetchFeed,
  inbound,
  mondayClock,
  novemberFeed,
  settle,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";

const PN = "972501234567@s.whatsapp.net";
const LID = "1234567890@lid";
const THEIR = "555666777@lid";
const MINE = "999000111@lid";
const GROUP = "120363012345678901@g.us";
const TEXT = "See you Monday";

afterEach(cleanupDirs);

async function start(): Promise<{
  bridge: Bridge;
  client: FakeWhatsAppClient;
  clock: ManualClock;
  logs: Record<string, unknown>[];
}> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { shabbat: false });
  const clock = mondayClock();
  const client = new FakeWhatsAppClient();
  const logs: Record<string, unknown>[] = [];
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    logger: {
      info(obj) {
        logs.push(obj);
      },
      warn(obj) {
        logs.push(obj);
      },
    },
  });
  return { bridge, client, clock, logs };
}

function quoteOf(
  message: OutboundMessage | undefined,
): { text?: string; participant?: string } | undefined {
  return (message as { quote?: { text?: string; participant?: string } } | undefined)?.quote;
}

function sentView(message: OutboundMessage | undefined): {
  chatId?: string;
  text?: string;
  replyToId?: string;
  replyFromMe?: boolean;
  quote?: { text?: string; participant?: string };
} {
  return {
    chatId: message?.chatId,
    text: message?.text,
    replyToId: message?.replyToId,
    replyFromMe: message?.replyFromMe,
    quote: quoteOf(message),
  };
}

function expectNoChatOrBody(line: Record<string, unknown>, digits: string, body: string): void {
  const raw = JSON.stringify(line);
  expect(raw).not.toContain(digits);
  expect(raw).not.toContain(body);
  expect(line).not.toHaveProperty("chatId");
  expect(line).not.toHaveProperty("text");
}

describe("reply quotes after a PN to LID rewrite", () => {
  it("quotes a message stored under the LID, inbound and fromMe", async () => {
    const { bridge, client, clock, logs } = await start();
    try {
      client.setLidMapping(PN, LID);
      client.injectInbound(
        inbound({
          id: "from-them",
          chatId: LID,
          fromMe: false,
          text: "their text",
          sender: { id: THEIR },
        }),
      );
      client.injectInbound(
        inbound({
          id: "from-me",
          chatId: LID,
          fromMe: true,
          text: "my text",
          sender: { id: MINE },
        }),
      );
      expect(
        bridge
          .history({ chatId: LID, limit: 10 })
          .map((message) => message.id)
          .sort(),
      ).toEqual(["from-me", "from-them"]);

      bridge.enqueue({ chatId: PN, text: "reply to them", replyTo: "from-them" });
      bridge.enqueue({ chatId: PN, text: "reply to me", replyTo: "from-me" });
      clock.advance(10_000);
      await settle();
      clock.advance(4_000);
      await settle();

      expect(client.sent.map((message) => sentView(message))).toEqual([
        {
          chatId: LID,
          text: "reply to them",
          replyToId: "from-them",
          replyFromMe: false,
          quote: { text: "their text", participant: THEIR },
        },
        {
          chatId: LID,
          text: "reply to me",
          replyToId: "from-me",
          replyFromMe: true,
          quote: { text: "my text", participant: MINE },
        },
      ]);
      expect(logs.some((line) => line.event === "outbox_quote_missing")).toBe(false);
      expect(bridge.listOutbox().map((row) => row.status)).toEqual(["sent", "sent"]);
      expect(bridge.listOutbox().every((row) => row.chatId === PN)).toBe(true);
    } finally {
      await bridge.close();
    }
  });

  it("uses a media placeholder when the stored message has no text", async () => {
    const { bridge, client, clock } = await start();
    try {
      client.setLidMapping(PN, LID);
      client.injectInbound(
        inbound({
          id: "pic",
          chatId: LID,
          text: undefined,
          sender: { id: THEIR },
          media: { kind: "image", mimetype: "image/jpeg" },
        }),
      );
      bridge.enqueue({ chatId: PN, text: "about the photo", replyTo: "pic" });
      clock.advance(0);
      await settle();

      expect(sentView(client.sent[0])).toEqual({
        chatId: LID,
        text: "about the photo",
        replyToId: "pic",
        replyFromMe: false,
        quote: { text: "[image]", participant: THEIR },
      });
    } finally {
      await bridge.close();
    }
  });

  it("prefers the destination row, then the original phone chat", async () => {
    const { bridge, client, clock } = await start();
    try {
      client.setLidMapping(PN, LID);
      client.injectInbound(
        inbound({
          id: "same",
          chatId: PN,
          timestamp: "2026-11-23T08:00:00.000Z",
          text: "from pn",
          sender: { id: PN },
        }),
      );
      client.injectInbound(
        inbound({
          id: "same",
          chatId: LID,
          timestamp: "2026-11-23T07:00:00.000Z",
          text: "from lid",
          sender: { id: THEIR },
        }),
      );
      client.injectInbound(
        inbound({
          id: "only-pn",
          chatId: PN,
          text: "still on the phone jid",
          sender: { id: PN },
        }),
      );

      bridge.enqueue({ chatId: PN, text: "reply lid", replyTo: "same" });
      bridge.enqueue({ chatId: PN, text: "reply pn", replyTo: "only-pn" });
      clock.advance(10_000);
      await settle();
      clock.advance(4_000);
      await settle();

      expect(client.sent.map((message) => sentView(message))).toEqual([
        {
          chatId: LID,
          text: "reply lid",
          replyToId: "same",
          replyFromMe: false,
          quote: { text: "from lid", participant: THEIR },
        },
        {
          chatId: LID,
          text: "reply pn",
          replyToId: "only-pn",
          replyFromMe: false,
          quote: { text: "still on the phone jid", participant: PN },
        },
      ]);
    } finally {
      await bridge.close();
    }
  });

  it("does not quote a message stored only in another chat", async () => {
    const { bridge, client, clock, logs } = await start();
    try {
      client.setLidMapping(PN, LID);
      client.injectInbound(
        inbound({
          id: "only-group",
          chatId: GROUP,
          text: "in the group",
          sender: { id: THEIR },
        }),
      );
      bridge.enqueue({ chatId: PN, text: TEXT, replyTo: "only-group" });
      clock.advance(0);
      await settle();

      expect(bridge.listOutbox().map((row) => row.status)).toEqual(["sent"]);
      expect(sentView(client.sent[0])).toEqual({
        chatId: LID,
        text: TEXT,
        replyToId: undefined,
        replyFromMe: false,
        quote: undefined,
      });
      expect(JSON.stringify(client.sent[0])).not.toContain("in the group");
      expect(JSON.stringify(client.sent[0])).not.toContain(THEIR);
      const warning = logs.find((line) => line.event === "outbox_quote_missing");
      expect(warning).toMatchObject({ event: "outbox_quote_missing", server: "lid" });
      expectNoChatOrBody(warning ?? {}, "972501234567", TEXT);
      expect(JSON.stringify(warning)).not.toContain("in the group");
    } finally {
      await bridge.close();
    }
  });

  it("sends without a quote when the reply id is not stored", async () => {
    const { bridge, client, clock, logs } = await start();
    try {
      client.setLidMapping(PN, LID);
      bridge.enqueue({ chatId: PN, text: TEXT, replyTo: "not-stored" });
      clock.advance(0);
      await settle();

      expect(bridge.listOutbox().map((row) => row.status)).toEqual(["sent"]);
      expect(sentView(client.sent[0])).toEqual({
        chatId: LID,
        text: TEXT,
        replyToId: undefined,
        replyFromMe: false,
        quote: undefined,
      });
      expect(JSON.stringify(client.sent[0])).not.toContain('"conversation":""');
      const warning = logs.find((line) => line.event === "outbox_quote_missing");
      expect(warning).toMatchObject({ event: "outbox_quote_missing", server: "lid" });
      expectNoChatOrBody(warning ?? {}, "972501234567", TEXT);
      expect(JSON.stringify(warning)).not.toContain("not-stored");
    } finally {
      await bridge.close();
    }
  });

  it("leaves a send with no reply_to on the rewritten LID unchanged", async () => {
    const { bridge, client, clock } = await start();
    try {
      client.setLidMapping(PN, LID);
      bridge.enqueue({ chatId: PN, text: TEXT });
      clock.advance(0);
      await settle();

      expect({
        send: client.sent,
        presence: client.presence.flatMap((update) =>
          update.scope === "chat" ? [update.chatId] : [],
        ),
        status: bridge.listOutbox().map((row) => row.status),
        outboxChat: bridge.listOutbox()[0]?.chatId,
        lidHistory: bridge.history({ chatId: LID, limit: 10 }).map((message) => ({
          id: message.id,
          fromMe: message.fromMe,
        })),
      }).toEqual({
        send: [
          {
            chatId: LID,
            text: TEXT,
            replyToId: undefined,
            replyFromMe: false,
            mentions: undefined,
            media: undefined,
            messageId: client.sent[0]?.messageId,
          },
        ],
        presence: [LID, LID],
        status: ["sent"],
        outboxChat: PN,
        lidHistory: [{ id: client.sent[0]?.messageId, fromMe: true }],
      });
    } finally {
      await bridge.close();
    }
  });
});
