/**
 * Phone-number to LID addressing (issue 20).
 * With a stored mapping, `send()` and typing must see the LID. The outbox row
 * keeps the caller's phone-number JID, and the fromMe row is stored under the LID.
 * With no mapping, send and typing keep the PN. A LID destination is unchanged.
 */

import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import type { ManualClock } from "../../src/clock.js";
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

const PN = "972501234567@s.whatsapp.net";
const LID = "1234567890@lid";
const TEXT = "See you Monday";

afterEach(cleanupDirs);

async function start(): Promise<{
  bridge: Bridge;
  client: FakeWhatsAppClient;
  clock: ManualClock;
}> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { shabbat: false });
  const clock = mondayClock();
  const client = new FakeWhatsAppClient();
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    logger: { info() {} },
  });
  return { bridge, client, clock };
}

function statuses(bridge: Bridge): string[] {
  return bridge.listOutbox().map((row) => row.status);
}

function presenceChats(client: FakeWhatsAppClient): string[] {
  return client.presence.flatMap((update) => (update.scope === "chat" ? [update.chatId] : []));
}

describe("PN to LID send addressing", () => {
  it("sends a mapped phone-number JID to the stored LID", async () => {
    const { bridge, client, clock } = await start();
    try {
      client.setLidMapping(PN, LID);
      bridge.enqueue({ chatId: PN, text: TEXT });
      clock.advance(0);
      await settle();

      expect({
        send: client.sent.map((message) => message.chatId),
        presence: presenceChats(client),
        status: statuses(bridge),
        outboxChat: bridge.listOutbox()[0]?.chatId,
        callerHistory: bridge.history({ chatId: PN, limit: 10 }).map((message) => message.id),
        lidHistory: bridge.history({ chatId: LID, limit: 10 }).map((message) => ({
          id: message.id,
          fromMe: message.fromMe,
        })),
      }).toEqual({
        send: [LID],
        presence: [LID, LID],
        status: ["sent"],
        outboxChat: PN,
        callerHistory: [],
        lidHistory: [{ id: client.sent[0]?.messageId, fromMe: true }],
      });
    } finally {
      await bridge.close();
    }
  });

  it("keeps a phone-number JID when no LID mapping is stored", async () => {
    const { bridge, client, clock } = await start();
    try {
      bridge.enqueue({ chatId: PN, text: TEXT });
      clock.advance(0);
      await settle();

      expect({
        send: client.sent.map((message) => message.chatId),
        presence: presenceChats(client),
        status: statuses(bridge),
      }).toEqual({
        send: [PN],
        presence: [PN, PN],
        status: ["sent"],
      });
    } finally {
      await bridge.close();
    }
  });

  it("sends to a LID that already has a device list without changing the JID", async () => {
    const { bridge, client, clock } = await start();
    try {
      // The fake has no usync. This is the control for a LID that already
      // has a device list: the destination stays that LID and the row is sent.
      bridge.enqueue({ chatId: LID, text: TEXT });
      clock.advance(0);
      await settle();

      expect({
        send: client.sent.map((message) => message.chatId),
        presence: presenceChats(client),
        status: statuses(bridge),
      }).toEqual({
        send: [LID],
        presence: [LID, LID],
        status: ["sent"],
      });
    } finally {
      await bridge.close();
    }
  });
});
