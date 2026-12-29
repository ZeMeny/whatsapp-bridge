import { afterEach, describe, expect, it } from "vitest";
import { ContactStore } from "../../src/contacts/store.js";
import { ContactSync } from "../../src/contacts/sync.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import { BridgeDb } from "../../src/storage/db.js";
import { cleanupDirs, mondayClock, tempDir } from "../helpers.js";

afterEach(cleanupDirs);

async function setup() {
  const dir = await tempDir();
  const db = await BridgeDb.open(dir);
  const store = new ContactStore();
  const client = new FakeWhatsAppClient();
  const clock = mondayClock();
  const warnings: Record<string, unknown>[] = [];
  const sync = new ContactSync({
    account: "main",
    db,
    store,
    client,
    clock,
    log: {
      warn(obj) {
        warnings.push(obj);
      },
    },
  });
  sync.start();
  return { dir, db, store, client, clock, sync, warnings };
}

const savedPat = {
  id: "111@s.whatsapp.net",
  identifiers: ["111@s.whatsapp.net", "222@lid"],
  saved: true,
  pnJid: "111@s.whatsapp.net",
  lidJid: "222@lid",
};

describe("contact sync lifecycle", () => {
  it("AC50 fails closed and clears contacts after removal logout or relink", async () => {
    const { db, store, client, clock, sync, warnings } = await setup();
    expect(sync.isAvailable()).toBe(false);
    expect(sync.senderKnown(["111@s.whatsapp.net"])).toBe(false);

    client.holdContactSnapshot();
    await client.connect();
    sync.onConnection({ state: "connected" });
    expect(sync.isAvailable()).toBe(false);
    expect(sync.senderKnown(["111@s.whatsapp.net"])).toBe(false);

    client.setContactSnapshot([savedPat]);
    client.releaseContactSnapshot();
    await flush();
    expect(sync.isAvailable()).toBe(true);
    expect(sync.senderKnown(["111@s.whatsapp.net"])).toBe(true);
    expect(db.listSavedContacts("main").some((row) => row.saved)).toBe(true);

    client.failContactSnapshot();
    clock.advance(15 * 60 * 1000);
    await flush();
    expect(sync.isAvailable()).toBe(false);
    expect(sync.senderKnown(["111@s.whatsapp.net"])).toBe(false);
    expect(warnings.some((entry) => entry.event === "contact_sync_failed")).toBe(true);

    client.setContactSnapshot([]);
    clock.advance(60 * 1000);
    await flush();
    expect(sync.isAvailable()).toBe(true);
    expect(sync.senderKnown(["111@s.whatsapp.net"])).toBe(false);

    client.setContactSnapshot([savedPat]);
    clock.advance(15 * 60 * 1000);
    await flush();
    expect(sync.senderKnown(["222@lid"])).toBe(true);

    client.holdContactSnapshot();
    clock.advance(15 * 60 * 1000);
    await flush();
    sync.invalidateAndClear();
    client.setContactSnapshot([savedPat]);
    client.releaseContactSnapshot();
    await flush();
    expect(sync.isAvailable()).toBe(false);
    expect(sync.senderKnown(["111@s.whatsapp.net"])).toBe(false);
    expect(db.listSavedContacts("main")).toEqual([]);
    expect(store.list("main")).toEqual([]);

    sync.close();
    db.close();
  });

  it("coalesces contact upserts, invalidates empty names, and ignores named events as proof", async () => {
    const { client, clock, sync, db } = await setup();
    client.setContactSnapshot([savedPat]);
    await client.connect();
    sync.onConnection({ state: "connected" });
    await flush();
    expect(sync.senderKnown(["111@s.whatsapp.net"])).toBe(true);

    client.emitContactsUpsert([{ id: "111@s.whatsapp.net" }]);
    expect(sync.senderKnown(["111@s.whatsapp.net"])).toBe(false);

    client.setContactSnapshot([
      {
        id: "333@s.whatsapp.net",
        identifiers: ["333@s.whatsapp.net"],
        saved: true,
      },
    ]);
    client.emitContactsUpsert([{ id: "333@s.whatsapp.net", name: "Push Only" }]);
    expect(sync.senderKnown(["333@s.whatsapp.net"])).toBe(false);
    clock.advance(5_000);
    await flush();
    expect(sync.senderKnown(["333@s.whatsapp.net"])).toBe(true);

    client.emitContactsUpsert([{ id: "333@s.whatsapp.net", name: "Still Named" }]);
    client.emitContactsUpsert([{ id: "333@s.whatsapp.net", name: "Still Named" }]);
    clock.advance(4_999);
    await flush();
    const before = db.listSavedContacts("main");
    clock.advance(1);
    await flush();
    expect(db.listSavedContacts("main").length).toBe(before.length);

    sync.close();
    db.close();
  });

  it("does not restore an invalidated contact from a sync that started earlier", async () => {
    const { client, clock, sync, db } = await setup();
    client.setContactSnapshot([savedPat]);
    await client.connect();
    sync.onConnection({ state: "connected" });
    await flush();

    client.holdContactSnapshot();
    clock.advance(15 * 60 * 1000);
    await flush();
    client.emitContactsUpsert([{ id: "111@s.whatsapp.net", name: "" }]);
    expect(sync.senderKnown(["111@s.whatsapp.net"])).toBe(false);
    client.setContactSnapshot([savedPat]);
    client.releaseContactSnapshot();
    await flush();
    expect(sync.senderKnown(["111@s.whatsapp.net"])).toBe(false);

    clock.advance(5_000);
    await flush();
    expect(sync.senderKnown(["111@s.whatsapp.net"])).toBe(true);

    sync.close();
    db.close();
  });

  it("refuses classification when clearing the store fails", async () => {
    const { client, sync, db } = await setup();
    client.setContactSnapshot([savedPat]);
    await client.connect();
    sync.onConnection({ state: "connected" });
    await flush();
    db.clearSavedContacts = () => {
      throw new Error("disk failed");
    };
    expect(() => sync.invalidateAndClear()).toThrow(/clear/i);
    expect(sync.senderKnown(["111@s.whatsapp.net"])).toBe(false);
    sync.close();
    db.close();
  });
});

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}
