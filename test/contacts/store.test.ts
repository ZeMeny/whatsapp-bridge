import { describe, expect, it } from "vitest";
import { normalizeUserId, ContactStore } from "../../src/contacts/store.js";

describe("contact identifier normalization", () => {
  it("strips device suffixes and maps c.us to s.whatsapp.net", () => {
    expect(normalizeUserId("111:7@s.whatsapp.net")).toBe("111@s.whatsapp.net");
    expect(normalizeUserId("111@c.us")).toBe("111@s.whatsapp.net");
    expect(normalizeUserId("222:3@lid")).toBe("222@lid");
  });

  it("keeps phone and LID namespaces distinct", () => {
    expect(normalizeUserId("111@s.whatsapp.net")).toBe("111@s.whatsapp.net");
    expect(normalizeUserId("111@lid")).toBe("111@lid");
    expect(normalizeUserId("111@s.whatsapp.net")).not.toBe(normalizeUserId("111@lid"));
  });

  it("rejects unsupported identifiers", () => {
    expect(normalizeUserId("")).toBeUndefined();
    expect(normalizeUserId("status@broadcast")).toBeUndefined();
    expect(normalizeUserId("abc@s.whatsapp.net")).toBeUndefined();
    expect(normalizeUserId("333@g.us")).toBeUndefined();
  });
});

describe("contact store lookup", () => {
  it("matches only saved identifiers and fails closed on a read error", () => {
    const store = new ContactStore();
    store.replace("main", [
      {
        recordType: "contact",
        recordKey: "111@s.whatsapp.net",
        identifiers: ["111@s.whatsapp.net", "222@lid"],
        saved: true,
      },
    ]);
    expect(store.isKnown("main", ["111@s.whatsapp.net"])).toBe(true);
    expect(store.isKnown("main", ["222@lid"])).toBe(true);
    expect(store.isKnown("main", ["111@lid"])).toBe(false);
    expect(store.isKnown("other", ["111@s.whatsapp.net"])).toBe(false);
    store.markUnknown("main", ["222@lid"]);
    expect(store.isKnown("main", ["111@s.whatsapp.net"])).toBe(false);
    store.failReads();
    expect(store.isKnown("main", ["111@s.whatsapp.net"])).toBe(false);
  });
});
