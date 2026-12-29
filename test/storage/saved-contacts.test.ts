import { mkdir, writeFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeDb } from "../../src/storage/db.js";
import { deleteExpiredMedia } from "../../src/storage/retention.js";
import { cleanupDirs, inbound, tempDir } from "../helpers.js";
import { ingestMessage } from "../../src/ingest/ingest.js";

afterEach(cleanupDirs);

describe("saved contact storage", () => {
  it("reopening an old database adds saved_contacts and preserves existing rows", async () => {
    const dir = await tempDir();
    const filePath = join(dir, "bridge.db");
    const legacy = new DatabaseSync(filePath);
    legacy.exec(`
      CREATE TABLE messages (
        account TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        from_me INTEGER NOT NULL,
        kind TEXT NOT NULL,
        sender_json TEXT,
        text TEXT,
        quoted_json TEXT,
        mentions_json TEXT,
        media_json TEXT,
        reaction_json TEXT,
        edit_json TEXT,
        wakes INTEGER NOT NULL,
        held INTEGER NOT NULL DEFAULT 0,
        delivered INTEGER NOT NULL DEFAULT 0,
        batch_id TEXT,
        PRIMARY KEY (account, chat_id, msg_id)
      );
      CREATE TABLE seen (
        account TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        seen_at TEXT NOT NULL,
        PRIMARY KEY (account, chat_id, msg_id)
      );
      CREATE TABLE chats (
        account TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        name TEXT,
        PRIMARY KEY (account, chat_id)
      );
      CREATE TABLE webhook_health (
        bot TEXT PRIMARY KEY,
        failure_started_at INTEGER,
        last_failure_at INTEGER,
        last_success_at INTEGER,
        failures_json TEXT
      );
      CREATE TABLE outbox (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        text TEXT,
        reply_to TEXT,
        mentions_json TEXT,
        media_path TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        not_before TEXT,
        sent_at TEXT,
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        wa_message_id TEXT,
        stanza_state TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        retry_deadline TEXT,
        media_json TEXT
      );
    `);
    legacy
      .prepare(
        `INSERT INTO messages (
          account, chat_id, msg_id, timestamp, from_me, kind, text, wakes, held, delivered
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "main",
        "111@s.whatsapp.net",
        "kept",
        "2026-11-23T07:00:00.000Z",
        0,
        "message",
        "keep this row",
        1,
        0,
        0,
      );
    legacy.close();

    const db = await BridgeDb.open(dir);
    expect(db.getMessage("main", "111@s.whatsapp.net", "kept")?.text).toBe("keep this row");
    db.replaceSavedContacts("main", [
      {
        recordType: "contact",
        recordKey: "111@s.whatsapp.net",
        identifiers: ["111@s.whatsapp.net"],
        saved: true,
      },
    ]);
    expect(db.listSavedContacts("main")).toEqual([
      {
        recordType: "contact",
        recordKey: "111@s.whatsapp.net",
        identifiers: ["111@s.whatsapp.net"],
        saved: true,
      },
    ]);
    db.close();

    const reopened = await BridgeDb.open(dir);
    expect(reopened.getMessage("main", "111@s.whatsapp.net", "kept")?.text).toBe("keep this row");
    expect(reopened.listSavedContacts("main")).toHaveLength(1);
    reopened.close();
  });

  it("keeps two accounts isolated", async () => {
    const dir = await tempDir();
    const db = await BridgeDb.open(dir);
    db.replaceSavedContacts("main", [
      {
        recordType: "contact",
        recordKey: "111@s.whatsapp.net",
        identifiers: ["111@s.whatsapp.net"],
        saved: true,
      },
    ]);
    db.replaceSavedContacts("other", [
      {
        recordType: "contact",
        recordKey: "222@lid",
        identifiers: ["222@lid"],
        saved: true,
      },
    ]);
    expect(db.listSavedContacts("main").map((row) => row.recordKey)).toEqual([
      "111@s.whatsapp.net",
    ]);
    expect(db.listSavedContacts("other").map((row) => row.recordKey)).toEqual(["222@lid"]);
    db.clearSavedContacts("main");
    expect(db.listSavedContacts("main")).toEqual([]);
    expect(db.listSavedContacts("other")).toHaveLength(1);
    db.close();
  });

  it("rolls back a failed replacement", async () => {
    const dir = await tempDir();
    const db = await BridgeDb.open(dir);
    db.replaceSavedContacts("main", [
      {
        recordType: "contact",
        recordKey: "111@s.whatsapp.net",
        identifiers: ["111@s.whatsapp.net"],
        saved: true,
      },
    ]);
    const circular: { self?: unknown } = {};
    circular.self = circular;
    expect(() =>
      db.replaceSavedContacts("main", [
        {
          recordType: "contact",
          recordKey: "222@lid",
          identifiers: circular as unknown as string[],
          saved: true,
        },
      ]),
    ).toThrow();
    expect(db.listSavedContacts("main")).toEqual([
      {
        recordType: "contact",
        recordKey: "111@s.whatsapp.net",
        identifiers: ["111@s.whatsapp.net"],
        saved: true,
      },
    ]);
    db.close();
  });

  it("leaves saved contacts intact when media retention runs", async () => {
    const dir = await tempDir();
    const db = await BridgeDb.open(dir);
    ingestMessage(db, inbound({ id: "kept-text" }), "2026-11-23T07:00:01.000Z", "main");
    db.replaceSavedContacts("main", [
      {
        recordType: "contact",
        recordKey: "111@s.whatsapp.net",
        identifiers: ["111@s.whatsapp.net"],
        saved: true,
      },
    ]);
    const mediaDir = join(dir, "media");
    await mkdir(mediaDir, { recursive: true });
    const stale = join(mediaDir, "stale.bin");
    await writeFile(stale, "old");
    const oldTime = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    await utimes(stale, oldTime, oldTime);
    await deleteExpiredMedia(mediaDir, Date.now(), 30);
    expect(db.listSavedContacts("main")).toHaveLength(1);
    expect(db.getMessage("main", inbound().chatId, "kept-text")?.text).toBe(
      "Can I swap with Sam this week?",
    );
    db.close();
  });

  it("marks matching contacts unknown and does not store names", async () => {
    const dir = await tempDir();
    const db = await BridgeDb.open(dir);
    db.replaceSavedContacts("main", [
      {
        recordType: "contact",
        recordKey: "111@s.whatsapp.net",
        identifiers: ["111@s.whatsapp.net", "222@lid"],
        saved: true,
      },
      {
        recordType: "mapping",
        recordKey: "111@s.whatsapp.net",
        identifiers: ["111@s.whatsapp.net", "222@lid"],
        saved: false,
      },
    ]);
    db.markSavedContactsUnknown("main", ["222@lid"]);
    const rows = db.listSavedContacts("main");
    expect(rows.find((row) => row.recordType === "contact")?.saved).toBe(false);
    expect(JSON.stringify(rows)).not.toMatch(/fullName|firstName|notify|Ada/);
    db.close();
  });

  it("ignores webhook health writes after the database closes", async () => {
    const dir = await tempDir();
    const db = await BridgeDb.open(dir);
    db.saveWebhookHealth({ bot: "assistant", failures: [] });
    db.close();
    expect(() =>
      db.saveWebhookHealth({
        bot: "assistant",
        lastFailureAt: 1,
        failures: [1],
      }),
    ).not.toThrow();
  });
});
