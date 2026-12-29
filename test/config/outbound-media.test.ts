import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/load.js";
import { BridgeDb } from "../../src/storage/db.js";
import { cleanupDirs, tempDir } from "../helpers.js";

afterEach(cleanupDirs);

function example(): string {
  return readFileSync(new URL("../../config.example.yaml", import.meta.url), "utf8");
}

describe("outbound media config and migration", () => {
  it("AC23 loads default and configured outbound media settings", () => {
    const defaults = parseConfig(example());
    expect(defaults.media.max_outbound_bytes).toBeUndefined();
    expect(defaults.outbox?.send_timeout_ms).toBe(30000);
    expect(defaults.outbox?.media_send_timeout_ms).toBeUndefined();

    const configured = parseConfig(
      `${example()}\n`
        .replace("retention_days: 30", "retention_days: 30\n  max_outbound_bytes: 1048576")
        .replace(
          "outbox: { send_timeout_ms: 30000 }",
          "outbox: { send_timeout_ms: 15000, media_send_timeout_ms: 45000 }",
        ),
    );
    expect(configured.media.max_outbound_bytes).toBe(1048576);
    expect(configured.outbox?.send_timeout_ms).toBe(15000);
    expect(configured.outbox?.media_send_timeout_ms).toBe(45000);

    const onlyMediaTimeout = parseConfig(
      example().replace(
        "outbox: { send_timeout_ms: 30000 }",
        "outbox: { media_send_timeout_ms: 90000 }",
      ),
    );
    expect(onlyMediaTimeout.outbox?.send_timeout_ms).toBeUndefined();
    expect(onlyMediaTimeout.outbox?.media_send_timeout_ms).toBe(90000);

    expect(() =>
      parseConfig(
        example().replace("retention_days: 30", "retention_days: 30\n  max_outbound_bytes: 0"),
      ),
    ).toThrow();
    expect(() =>
      parseConfig(
        example().replace(
          "outbox: { send_timeout_ms: 30000 }",
          "outbox: { send_timeout_ms: 30000, media_send_timeout_ms: -1 }",
        ),
      ),
    ).toThrow();
  });

  it("adds outbox.media_json on reopen and leaves old rows with null metadata", async () => {
    const dir = await tempDir();
    const filePath = join(dir, "bridge.db");
    const legacy = new DatabaseSync(filePath);
    legacy.exec(`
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
        retry_deadline TEXT
      );
    `);
    legacy
      .prepare(
        `INSERT INTO outbox (id, account, chat_id, text, status, created_at, attempts)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "ob-legacy",
        "main",
        "chat@s.whatsapp.net",
        "hello",
        "queued",
        "2026-11-23T07:00:00.000Z",
        0,
      );
    legacy.close();

    const db = await BridgeDb.open(dir);
    const row = db.getOutbox("ob-legacy");
    expect(row?.text).toBe("hello");
    expect(row?.status).toBe("queued");
    expect(row?.mediaJson).toBeUndefined();
    db.insertOutbox({
      id: "ob-new",
      account: "main",
      chatId: "chat@s.whatsapp.net",
      status: "queued",
      createdAt: "2026-11-23T07:01:00.000Z",
      mediaPath: "/tmp/staged",
      mediaJson: { kind: "document", mimetype: "application/pdf", size: 12, filename: "note.pdf" },
    });
    expect(db.getOutbox("ob-new")?.mediaJson).toEqual({
      kind: "document",
      mimetype: "application/pdf",
      size: 12,
      filename: "note.pdf",
    });
    db.close();

    const reopened = await BridgeDb.open(dir);
    expect(reopened.getOutbox("ob-legacy")?.mediaJson).toBeUndefined();
    expect(reopened.getOutbox("ob-new")?.mediaJson?.filename).toBe("note.pdf");
    reopened.close();
  });
});
