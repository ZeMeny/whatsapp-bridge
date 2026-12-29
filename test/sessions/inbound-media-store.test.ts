import { constants } from "node:fs";
import { mkdir, open, readFile, symlink, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { ingestMessage } from "../../src/ingest/ingest.js";
import { inspectInboundMedia } from "../../src/sessions/inbound-media-inspect.js";
import { InboundMediaStore, protoFileName } from "../../src/sessions/inbound-media-store.js";
import { mapBaileysMessage, type AdapterMessage } from "../../src/sessions/baileys.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import { BridgeDb } from "../../src/storage/db.js";
import {
  cleanupDirs,
  fetchFeed,
  inbound,
  mondayClock,
  novemberFeed,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";

afterEach(cleanupDirs);

const CHAT = "111@s.whatsapp.net";

function raw(overrides: Partial<AdapterMessage> = {}): AdapterMessage {
  return {
    key: { remoteJid: CHAT, fromMe: false, id: "VO1" },
    messageTimestamp: 1_763_802_880,
    message: { imageMessage: { mimetype: "image/jpeg", fileLength: 4 } },
    ...overrides,
  };
}

function wrap(inner: Record<string, unknown>, key: string): Record<string, unknown> {
  return { [key]: { message: inner } };
}

describe("inbound media store", () => {
  it("AC10 detects and stores every view-once form", async () => {
    const forms: AdapterMessage[] = [
      raw({
        key: { remoteJid: CHAT, fromMe: false, id: "k1", isViewOnce: true },
        message: { imageMessage: { mimetype: "image/jpeg" } },
      }),
      raw({
        key: { remoteJid: CHAT, fromMe: false, id: "k2" },
        message: wrap({ imageMessage: { mimetype: "image/jpeg" } }, "viewOnceMessage"),
      }),
      raw({
        key: { remoteJid: CHAT, fromMe: false, id: "k3" },
        message: wrap({ videoMessage: { mimetype: "video/mp4" } }, "viewOnceMessageV2"),
      }),
      raw({
        key: { remoteJid: CHAT, fromMe: false, id: "k4" },
        message: wrap({ imageMessage: { mimetype: "image/jpeg" } }, "viewOnceMessageV2Extension"),
      }),
      raw({
        key: { remoteJid: CHAT, fromMe: false, id: "k5" },
        message: wrap(
          wrap({ imageMessage: { mimetype: "image/jpeg" } }, "viewOnceMessageV2"),
          "ephemeralMessage",
        ),
      }),
      raw({
        key: { remoteJid: CHAT, fromMe: false, id: "k6" },
        message: { imageMessage: { mimetype: "image/jpeg", viewOnce: true } },
      }),
    ];

    const dir = await tempDir();
    const db = await BridgeDb.open(dir);
    const store = new InboundMediaStore(join(dir, "auth"));
    for (const message of forms) {
      const mapped = mapBaileysMessage(message, []);
      expect(mapped?.media?.viewOnce).toBe(true);
      expect(inspectInboundMedia(message).viewOnce).toBe(true);
      ingestMessage(db, mapped!, "2026-11-23T07:00:00.000Z", "main");
      store.remember(mapped!.chatId, mapped!.id, message, { viewOnce: true });
      expect(db.getMessage("main", CHAT, mapped!.id)?.media?.viewOnce).toBe(true);
    }
    await store.flush();
    const quoted = raw({
      key: { remoteJid: CHAT, fromMe: false, id: "reply" },
      message: {
        extendedTextMessage: {
          text: "see this",
          contextInfo: {
            stanzaId: "quoted",
            quotedMessage: wrap({ imageMessage: { viewOnce: true } }, "viewOnceMessage"),
          },
        },
      },
    });
    expect(mapBaileysMessage(quoted, [])?.media).toBeUndefined();
    expect(inspectInboundMedia(quoted).viewOnce).toBe(false);

    store.remember(CHAT, "k1", forms[0]!, { viewOnce: true });
    store.remember(CHAT, "k1", raw({ key: { remoteJid: CHAT, fromMe: false, id: "k1" } }), {
      viewOnce: false,
    });
    expect(store.peek(CHAT, "k1")?.viewOnce).toBe(true);
    await store.flush();
    db.close();
  });

  it("AC12 records voice notes separately from ordinary audio", async () => {
    const voice = mapBaileysMessage(
      raw({
        key: { remoteJid: CHAT, fromMe: false, id: "voice" },
        message: { audioMessage: { mimetype: "audio/ogg", ptt: true } },
      }),
      [],
    );
    const audio = mapBaileysMessage(
      raw({
        key: { remoteJid: CHAT, fromMe: false, id: "audio" },
        message: { audioMessage: { mimetype: "audio/mpeg", ptt: false } },
      }),
      [],
    );
    expect(voice?.media).toMatchObject({ kind: "audio", voice: true });
    expect(audio?.media).toMatchObject({ kind: "audio", voice: false });

    const dir = await tempDir();
    const db = await BridgeDb.open(dir);
    ingestMessage(db, voice!, "2026-11-23T07:00:00.000Z", "main");
    ingestMessage(db, audio!, "2026-11-23T07:00:00.000Z", "main");
    expect(db.getMessage("main", CHAT, "voice")?.media?.voice).toBe(true);
    expect(db.getMessage("main", CHAT, "audio")?.media?.voice).toBe(false);
    db.close();
  });

  it("AC24 saves protos atomically and handles write failures", async () => {
    const dir = await tempDir();
    const authDir = join(dir, "auth");
    const warnings: Record<string, unknown>[] = [];
    const store = new InboundMediaStore(authDir, {
      warn: (obj) => warnings.push(obj),
    });
    const proto = raw({ key: { remoteJid: CHAT, fromMe: false, id: "saved" } });
    store.remember(CHAT, "saved", proto, { viewOnce: false });
    await store.flush();
    const file = join(authDir, "inbound-media", protoFileName(CHAT, "saved"));
    const info = await stat(file);
    expect(info.mode & 0o777).toBe(0o600);
    expect((await stat(join(authDir, "inbound-media"))).mode & 0o777).toBe(0o700);

    const restarted = new InboundMediaStore(authDir);
    const loaded = await restarted.read(CHAT, "saved");
    expect(loaded?.proto).toMatchObject({ key: { id: "saved" } });

    const failing = new InboundMediaStore(authDir, {
      warn: (obj) => warnings.push(obj),
      writeFile: async () => {
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      },
    });
    failing.remember(CHAT, "fail", proto, { viewOnce: false });
    await failing.flush();
    expect(failing.peek(CHAT, "fail")?.proto).toBeTruthy();
    expect(warnings.some((entry) => entry.event === "inbound_proto_write_failed")).toBe(true);
    expect(JSON.stringify(warnings)).not.toContain("disk full");
  });

  it("refuses unsafe proto paths and backfills legacy rows without clearing a true flag", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir);
    const authDir = join(dir, "accounts/main/auth");
    await mkdir(join(authDir, "inbound-media"), { recursive: true, mode: 0o700 });
    const proto = raw({
      key: { remoteJid: CHAT, fromMe: false, id: "legacy", isViewOnce: true },
      message: wrap({ imageMessage: { mimetype: "image/jpeg" } }, "viewOnceMessage"),
    });
    await writeFile(
      join(authDir, "inbound-media", protoFileName(CHAT, "legacy")),
      JSON.stringify(proto),
      {
        mode: 0o600,
      },
    );

    const db = await BridgeDb.open(dir);
    db.insertMessage(
      {
        account: "main",
        chatId: CHAT,
        id: "legacy",
        timestamp: "2026-11-23T07:00:00.000Z",
        fromMe: false,
        kind: "message",
        media: { kind: "image", mimetype: "image/jpeg", downloaded: false },
        wakes: true,
        held: false,
        delivered: false,
      },
      "2026-11-23T07:00:00.000Z",
    );
    db.insertMessage(
      {
        account: "main",
        chatId: CHAT,
        id: "kept",
        timestamp: "2026-11-23T07:00:00.000Z",
        fromMe: false,
        kind: "message",
        media: { kind: "image", viewOnce: true, downloaded: false },
        wakes: true,
        held: false,
        delivered: false,
      },
      "2026-11-23T07:00:00.000Z",
    );
    db.close();

    const client = new FakeWhatsAppClient();
    const bridge = await Bridge.start({
      dataDir: dir,
      client,
      clock: mondayClock(),
      fetchImpl: fetchFeed(novemberFeed()),
      postImpl: async () => ({ status: 200 }),
      logger: { info() {} },
    });
    const reopened = await BridgeDb.open(dir);
    expect(reopened.getMessage("main", CHAT, "legacy")?.media?.viewOnce).toBe(true);
    expect(reopened.getMessage("main", CHAT, "kept")?.media?.viewOnce).toBe(true);
    reopened.close();
    await bridge.close();

    const store = new InboundMediaStore(authDir);
    const target = join(dir, "outside.json");
    await writeFile(target, "{}", { mode: 0o600 });
    await symlink(target, join(authDir, "inbound-media", protoFileName(CHAT, "link")));
    await expect(store.read(CHAT, "link")).rejects.toMatchObject({ code: "unsafe_path" });

    const handle = await open(target, constants.O_RDONLY);
    await handle.close();
    expect(await readFile(target, "utf8")).toBe("{}");
  });

  it("stores withheld and over-depth markers and maps media through 16 wrappers", () => {
    const withheld = mapBaileysMessage(
      raw({
        key: { remoteJid: CHAT, fromMe: false, id: "withheld", isViewOnce: true },
        message: {},
      }),
      [],
    );
    expect(withheld?.media).toMatchObject({
      kind: "document",
      viewOnce: true,
      withheld: true,
    });

    let nested: Record<string, unknown> = { imageMessage: { mimetype: "image/jpeg" } };
    for (let depth = 0; depth < 8; depth += 1) nested = wrap(nested, "ephemeralMessage");
    const deep = mapBaileysMessage(
      raw({ key: { remoteJid: CHAT, fromMe: false, id: "deep8" }, message: nested }),
      [],
    );
    expect(deep?.media?.kind).toBe("image");

    nested = { imageMessage: { mimetype: "image/jpeg" } };
    for (let depth = 0; depth < 17; depth += 1) nested = wrap(nested, "ephemeralMessage");
    const overflow = mapBaileysMessage(
      raw({ key: { remoteJid: CHAT, fromMe: false, id: "deep17" }, message: nested }),
      [],
    );
    expect(overflow?.media).toMatchObject({ uninspectable: true });
    expect(
      inspectInboundMedia({ message: nested, key: { id: "deep17", remoteJid: CHAT } }).overflow,
    ).toBe(true);
  });

  it("merges media metadata without dropping restrictive flags", async () => {
    const dir = await tempDir();
    const db = await BridgeDb.open(dir);
    ingestMessage(
      db,
      inbound({
        id: "m1",
        chatId: CHAT,
        text: undefined,
        media: { kind: "image", viewOnce: true, voice: false },
      }),
      "2026-11-23T07:00:00.000Z",
      "main",
    );
    db.mergeMedia("main", CHAT, "m1", { path: "/tmp/not-used", downloaded: true });
    expect(db.getMessage("main", CHAT, "m1")?.media).toMatchObject({
      viewOnce: true,
      downloaded: true,
    });
    db.clearMediaDownload("main", CHAT, "m1");
    expect(db.getMessage("main", CHAT, "m1")?.media).toMatchObject({
      viewOnce: true,
      downloaded: false,
    });
    expect(db.getMessage("main", CHAT, "m1")?.media?.path).toBeUndefined();
    db.close();
  });
});
