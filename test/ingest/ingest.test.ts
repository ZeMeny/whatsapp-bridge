import { statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ingestMessage } from "../../src/ingest/ingest.js";
import { BridgeDb } from "../../src/storage/db.js";
import { deleteExpiredMedia } from "../../src/storage/retention.js";
import { cleanupDirs, inbound, tempDir } from "../helpers.js";

afterEach(cleanupDirs);

describe("ingest and retention", () => {
  it("stores a message once and does not add a second seen row", async () => {
    const dir = await tempDir();
    const db = await BridgeDb.open(dir);
    const seenAt = "2026-11-23T07:00:01.000Z";
    const first = ingestMessage(db, inbound(), seenAt, "eliezer");
    const second = ingestMessage(db, inbound(), seenAt, "eliezer");
    expect(first.stored).toBe(true);
    expect(first.wakes).toBe(true);
    expect(second).toEqual({ stored: false, wakes: false });
    expect(db.countMessages()).toBe(1);
    expect(db.countSeen("eliezer", inbound().chatId, inbound().id)).toBe(1);
    expect((statSync(dir).mode & 0o777) === 0o700).toBe(true);
    expect((statSync(join(dir, "bridge.db")).mode & 0o777) === 0o600).toBe(true);
    db.close();
  });

  it("stores fromMe, reactions, and edits without waking, and drops status and protocol", async () => {
    const dir = await tempDir();
    const db = await BridgeDb.open(dir);
    const seenAt = "2026-11-23T07:00:01.000Z";
    expect(ingestMessage(db, inbound({ id: "me", fromMe: true }), seenAt, "eliezer").wakes).toBe(
      false,
    );
    expect(
      ingestMessage(
        db,
        inbound({
          id: "react",
          kind: "reaction",
          text: undefined,
          reaction: { emoji: "", targetId: "3EB0A1B2C3D4" },
        }),
        seenAt,
        "eliezer",
      ).wakes,
    ).toBe(false);
    expect(
      ingestMessage(
        db,
        inbound({
          id: "edit",
          kind: "edit",
          text: "corrected",
          edit: { targetId: "3EB0A1B2C3D4" },
        }),
        seenAt,
        "eliezer",
      ).wakes,
    ).toBe(false);
    expect(
      ingestMessage(db, inbound({ id: "status", kind: "status" }), seenAt, "eliezer").stored,
    ).toBe(false);
    expect(
      ingestMessage(db, inbound({ id: "proto", kind: "protocol" }), seenAt, "eliezer").stored,
    ).toBe(false);
    expect(db.getMessage("eliezer", inbound().chatId, "me")?.fromMe).toBe(true);
    expect(db.getMessage("eliezer", inbound().chatId, "react")?.reaction?.emoji).toBe("");
    expect(db.getMessage("eliezer", inbound().chatId, "status")).toBeUndefined();
    expect(db.countMessages()).toBe(3);
    db.close();
  });

  it("stores the account it is given", async () => {
    const dir = await tempDir();
    const db = await BridgeDb.open(dir);
    const seenAt = "2026-11-23T07:00:01.000Z";
    ingestMessage(db, inbound({ id: "kept-id" }), seenAt, "kept");
    expect(db.getMessage("kept", inbound().chatId, "kept-id")?.account).toBe("kept");
    expect(db.getMessage("eliezer", inbound().chatId, "kept-id")).toBeUndefined();
    db.close();
  });

  it("keeps text older than 90 days and deletes only old media files", async () => {
    const dir = await tempDir();
    const db = await BridgeDb.open(dir);
    const old = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString();
    ingestMessage(
      db,
      inbound({ id: "old-text", timestamp: old, text: "still here" }),
      old,
      "eliezer",
    );
    const mediaDir = join(dir, "media");
    const { mkdir, writeFile, utimes } = await import("node:fs/promises");
    await mkdir(mediaDir, { recursive: true });
    const stale = join(mediaDir, "stale.bin");
    const fresh = join(mediaDir, "fresh.bin");
    await writeFile(stale, "old");
    await writeFile(fresh, "new");
    const oldTime = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    const newTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await utimes(stale, oldTime, oldTime);
    await utimes(fresh, newTime, newTime);
    const deleted = await deleteExpiredMedia(mediaDir, Date.now(), 30);
    expect(deleted).toEqual([stale]);
    expect(db.getMessage("eliezer", inbound().chatId, "old-text")?.text).toBe("still here");
    const { stat } = await import("node:fs/promises");
    await expect(stat(fresh)).resolves.toBeTruthy();
    await expect(stat(stale)).rejects.toThrow();
    db.close();
  });
});
