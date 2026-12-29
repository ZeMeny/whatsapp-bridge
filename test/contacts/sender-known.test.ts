import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import { digestPayloadSchema, messagesPayloadSchema } from "../../src/webhook/schema.js";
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
import type { SavedContactSnapshot } from "../../src/sessions/client.js";
import type { ManualClock } from "../../src/clock.js";
import { mapBaileysMessage } from "../../src/sessions/baileys.js";
import { readFileSync } from "node:fs";

afterEach(cleanupDirs);

const PN = "111@s.whatsapp.net";
const LID = "222@lid";
const GROUP = "120363012345678901@g.us";

async function start(options?: {
  clock?: ManualClock;
  contacts?: SavedContactSnapshot[];
  holdSync?: boolean;
  failSync?: boolean;
  shabbat?: boolean;
}) {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { shabbat: options?.shabbat });
  const clock = options?.clock ?? mondayClock();
  const client = new FakeWhatsAppClient();
  if (options?.contacts) client.setContactSnapshot(options.contacts);
  if (options?.holdSync) client.holdContactSnapshot();
  if (options?.failSync) client.failContactSnapshot();
  const posts: { url: string; body: string }[] = [];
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
  await settle();
  return { bridge, client, posts, clock, dir };
}

function mediaMessage(overrides: Parameters<typeof inbound>[0] = {}) {
  return inbound({
    id: "media-1",
    chatId: PN,
    text: undefined,
    sender: { id: PN, name: "Pat" },
    media: { kind: "image", mimetype: "image/jpeg", sizeBytes: 3 },
    ...overrides,
  });
}

async function deliver(clock: ManualClock): Promise<void> {
  clock.advance(20_000);
  await settle();
}

describe("webhook sender_known", () => {
  it("AC47 marks saved contacts in messages and digests", async () => {
    const contacts: SavedContactSnapshot[] = [
      { id: PN, identifiers: [PN, LID], saved: true, pnJid: PN, lidJid: LID },
    ];
    const monday = await start({ contacts });
    monday.client.injectInbound(mediaMessage());
    await deliver(monday.clock);
    const payload = messagesPayloadSchema.parse(JSON.parse(monday.posts[0]?.body ?? "{}"));
    expect(payload.chats[0]?.messages[0]?.media?.sender_known).toBe(true);
    await monday.bridge.close();

    const friday = await start({ contacts, clock: fridayClock(), shabbat: true });
    friday.client.injectInbound(
      mediaMessage({ id: "digest-1", timestamp: "2026-11-20T10:02:00.000Z" }),
    );
    friday.clock.advance(30_000);
    await settle();
    const havdalah = Date.parse("2026-11-21T17:17:00+02:00");
    friday.clock.advance(havdalah - friday.clock.now() + 1_000);
    await settle();
    const digest = digestPayloadSchema.parse(JSON.parse(friday.posts[0]?.body ?? "{}"));
    expect(digest.type).toBe("shabbat.digest");
    expect(digest.chats[0]?.messages[0]?.media?.sender_known).toBe(true);
    await friday.bridge.close();
  });

  it("AC48 does not trust profile names or contacts from another account", async () => {
    const unknown = await start({
      contacts: [
        { id: PN, identifiers: [PN], saved: false },
        { id: "444@s.whatsapp.net", identifiers: ["444@s.whatsapp.net"], saved: true },
      ],
    });
    unknown.client.injectInbound(
      mediaMessage({
        sender: { id: PN, name: "Pat", phone: "+111" },
      }),
    );
    unknown.client.injectInbound(
      mediaMessage({
        id: "alias-chat",
        chatId: "972501234567@s.whatsapp.net",
        sender: { id: "972501234567@s.whatsapp.net", name: "Ada" },
      }),
    );
    await deliver(unknown.clock);
    const payload = messagesPayloadSchema.parse(JSON.parse(unknown.posts[0]?.body ?? "{}"));
    expect(
      payload.chats[0]?.messages.every((message) => message.media?.sender_known === false),
    ).toBe(true);
    unknown.client.emitContactsUpsert([{ id: PN, name: "Pat" }]);
    unknown.client.injectInbound(mediaMessage({ id: "media-2" }));
    await deliver(unknown.clock);
    const again = messagesPayloadSchema.parse(JSON.parse(unknown.posts.at(-1)?.body ?? "{}"));
    expect(again.chats[0]?.messages[0]?.media?.sender_known).toBe(false);
    await unknown.bridge.close();

    const saved = await start({
      contacts: [{ id: PN, identifiers: [PN], saved: true }],
    });
    saved.client.injectInbound(mediaMessage());
    await deliver(saved.clock);
    saved.client.emitContactsUpsert([{ id: PN, name: "New Push" }]);
    saved.client.injectInbound(mediaMessage({ id: "media-3" }));
    await deliver(saved.clock);
    const kept = messagesPayloadSchema.parse(JSON.parse(saved.posts.at(-1)?.body ?? "{}"));
    expect(kept.chats[0]?.messages[0]?.media?.sender_known).toBe(true);
    await saved.bridge.close();
  });

  it("AC49 resolves sender identities in both directions and rejects conflicts", async () => {
    const mapped = await start({
      contacts: [{ id: PN, identifiers: [PN], saved: true }],
    });
    mapped.client.setLidMapping(PN, LID);
    mapped.client.injectInbound(
      mediaMessage({
        chatId: LID,
        sender: { id: LID },
      }),
    );
    await deliver(mapped.clock);
    const lidSender = messagesPayloadSchema.parse(JSON.parse(mapped.posts[0]?.body ?? "{}"));
    expect(lidSender.chats[0]?.messages[0]?.media?.sender_known).toBe(true);
    await mapped.bridge.close();

    const reverse = await start({
      contacts: [{ id: LID, identifiers: [LID], saved: true }],
    });
    reverse.client.setLidMapping(PN, LID);
    reverse.client.injectInbound(mediaMessage({ sender: { id: "111:9@c.us" } }));
    await deliver(reverse.clock);
    const phoneSender = messagesPayloadSchema.parse(JSON.parse(reverse.posts[0]?.body ?? "{}"));
    expect(phoneSender.chats[0]?.messages[0]?.media?.sender_known).toBe(true);
    await reverse.bridge.close();

    const digits = await start({
      contacts: [{ id: PN, identifiers: [PN], saved: true }],
    });
    digits.client.injectInbound(
      mediaMessage({
        chatId: "111@lid",
        sender: { id: "111@lid" },
      }),
    );
    await deliver(digits.clock);
    const unmapped = messagesPayloadSchema.parse(JSON.parse(digits.posts[0]?.body ?? "{}"));
    expect(unmapped.chats[0]?.messages[0]?.media?.sender_known).toBe(false);
    await digits.bridge.close();

    const conflict = await start({
      contacts: [{ id: PN, identifiers: [PN, LID], saved: true, pnJid: PN, lidJid: LID }],
    });
    conflict.client.setLidMapping(PN, "999@lid");
    conflict.client.injectInbound(mediaMessage({ sender: { id: PN, alternateId: LID } }));
    await deliver(conflict.clock);
    const conflicted = messagesPayloadSchema.parse(JSON.parse(conflict.posts[0]?.body ?? "{}"));
    expect(conflicted.chats[0]?.messages[0]?.media?.sender_known).toBe(false);
    await conflict.bridge.close();

    const group = await start({
      contacts: [{ id: PN, identifiers: [PN], saved: true }],
    });
    group.client.injectInbound(
      mediaMessage({
        chatId: GROUP,
        sender: { id: PN },
      }),
    );
    await deliver(group.clock);
    const groupPayload = messagesPayloadSchema.parse(JSON.parse(group.posts[0]?.body ?? "{}"));
    expect(groupPayload.chats[0]?.messages[0]?.media?.sender_known).toBe(true);

    group.client.injectInbound(
      mediaMessage({
        id: "media-nosender",
        chatId: GROUP,
        sender: undefined,
      }),
    );
    await deliver(group.clock);
    const missing = messagesPayloadSchema.parse(JSON.parse(group.posts.at(-1)?.body ?? "{}"));
    expect(missing.chats[0]?.messages[0]?.media?.sender_known).toBe(false);
    await group.bridge.close();

    const mismatched = await start({
      contacts: [{ id: PN, identifiers: [PN], saved: true }],
    });
    mismatched.client.injectInbound(
      mediaMessage({
        chatId: PN,
        sender: { id: "999@lid" },
      }),
    );
    await deliver(mismatched.clock);
    const unrelated = messagesPayloadSchema.parse(JSON.parse(mismatched.posts[0]?.body ?? "{}"));
    expect(unrelated.chats[0]?.messages[0]?.media?.sender_known).toBe(false);
    await mismatched.bridge.close();

    const alternate = await start({
      contacts: [{ id: PN, identifiers: [PN], saved: true }],
    });
    alternate.client.injectInbound(
      mediaMessage({
        chatId: PN,
        sender: { id: PN, alternateId: LID },
      }),
    );
    await deliver(alternate.clock);
    const withAlt = messagesPayloadSchema.parse(JSON.parse(alternate.posts[0]?.body ?? "{}"));
    expect(withAlt.chats[0]?.messages[0]?.media?.sender_known).toBe(true);
    await alternate.bridge.close();

    const mappedConflict = await start({
      contacts: [{ id: PN, identifiers: [PN], saved: true }],
    });
    mappedConflict.client.setLidMapping(PN, "999@lid");
    mappedConflict.client.injectInbound(
      mediaMessage({
        chatId: PN,
        sender: { id: PN, alternateId: LID },
      }),
    );
    await deliver(mappedConflict.clock);
    const conflictedAlt = messagesPayloadSchema.parse(
      JSON.parse(mappedConflict.posts[0]?.body ?? "{}"),
    );
    expect(conflictedAlt.chats[0]?.messages[0]?.media?.sender_known).toBe(false);
    await mappedConflict.bridge.close();
  });

  it("strips the internal alternate identifier from history", async () => {
    const started = await start({
      contacts: [{ id: PN, identifiers: [PN, LID], saved: true }],
    });
    started.client.injectInbound(
      mediaMessage({
        sender: { id: PN, alternateId: LID },
      }),
    );
    await settle();
    const history = started.bridge.history({ chatId: PN, limit: 10 });
    expect(history[0]?.sender?.alternateId).toBeUndefined();
    expect(JSON.stringify(history)).not.toContain("alternateId");
    await started.bridge.close();
  });

  it("stores a sender-specific alternate identifier only on media messages", () => {
    const group = mapBaileysMessage(
      {
        key: {
          remoteJid: GROUP,
          fromMe: false,
          id: "g-media",
          participant: LID,
          participantAlt: PN,
          remoteJidAlt: "999@s.whatsapp.net",
        },
        messageTimestamp: 1_763_802_880,
        message: { imageMessage: { mimetype: "image/jpeg" } },
      },
      [],
    );
    expect(group?.sender?.id).toBe(LID);
    expect(group?.sender?.alternateId).toBe(PN);

    const privateMedia = mapBaileysMessage(
      {
        key: {
          remoteJid: PN,
          remoteJidAlt: LID,
          fromMe: false,
          id: "p-media",
        },
        messageTimestamp: 1_763_802_880,
        message: { imageMessage: { mimetype: "image/jpeg" } },
      },
      [],
    );
    expect(privateMedia?.sender?.alternateId).toBe(LID);

    const text = mapBaileysMessage(
      {
        key: {
          remoteJid: PN,
          remoteJidAlt: LID,
          fromMe: false,
          id: "p-text",
        },
        messageTimestamp: 1_763_802_880,
        message: { conversation: "hello" },
      },
      [],
    );
    expect(text?.sender?.alternateId).toBeUndefined();
  });

  it("AC50 delivers media webhooks with sender_known false after a failed refresh", async () => {
    const started = await start({
      contacts: [{ id: PN, identifiers: [PN], saved: true }],
    });
    started.client.injectInbound(mediaMessage({ id: "before-fail" }));
    await deliver(started.clock);
    const before = messagesPayloadSchema.parse(JSON.parse(started.posts[0]?.body ?? "{}"));
    expect(before.chats[0]?.messages[0]?.media?.sender_known).toBe(true);

    started.client.failContactSnapshot();
    started.clock.advance(15 * 60 * 1000);
    await settle();
    started.client.injectInbound(mediaMessage({ id: "after-fail" }));
    await deliver(started.clock);
    expect(started.posts.length).toBeGreaterThan(1);
    const after = messagesPayloadSchema.parse(JSON.parse(started.posts.at(-1)?.body ?? "{}"));
    expect(after.chats[0]?.messages[0]?.id).toBe("after-fail");
    expect(after.chats[0]?.messages[0]?.media?.sender_known).toBe(false);
    await started.bridge.close();
  });

  it("emits sender_known false when contact sync has not completed", async () => {
    const held = await start({
      contacts: [{ id: PN, identifiers: [PN], saved: true }],
      holdSync: true,
    });
    held.client.injectInbound(mediaMessage());
    await deliver(held.clock);
    const payload = messagesPayloadSchema.parse(JSON.parse(held.posts[0]?.body ?? "{}"));
    expect(payload.chats[0]?.messages[0]?.media?.sender_known).toBe(false);
    held.client.releaseContactSnapshot();
    await held.bridge.close();
  });

  it("documents fail-closed sender_known classification", () => {
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
    expect(readme).toContain("sender_known");
    expect(readme).toContain("sender_known: false");
  });
});
