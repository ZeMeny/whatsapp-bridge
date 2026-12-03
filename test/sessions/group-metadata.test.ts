import { describe, expect, it } from "vitest";
import {
  GroupMetadataCache,
  resolveGroupMetadata,
  type CachedGroup,
} from "../../src/sessions/group-metadata.js";

const GROUP = "120363012345678901@g.us";

function metadata(participants: string[]): CachedGroup {
  return {
    id: GROUP,
    subject: "Example",
    participants: participants.map((id) => ({ id })),
  };
}

describe("group metadata cache", () => {
  it("does not call the live IQ when the cache is warm", async () => {
    const cache = new GroupMetadataCache();
    cache.remember(metadata(["111@s.whatsapp.net", "222@s.whatsapp.net"]));
    let loads = 0;
    const resolved = await resolveGroupMetadata(GROUP, cache, () => {
      loads += 1;
      return Promise.resolve(metadata(["333@s.whatsapp.net"]));
    });
    expect(loads).toBe(0);
    expect(resolved.participants.map((participant) => participant.id)).toEqual([
      "111@s.whatsapp.net",
      "222@s.whatsapp.net",
    ]);
  });

  it("loads once on a miss and then serves the cache", async () => {
    const cache = new GroupMetadataCache();
    let loads = 0;
    const load = (): Promise<CachedGroup> => {
      loads += 1;
      return Promise.resolve(metadata(["111@s.whatsapp.net"]));
    };
    await resolveGroupMetadata(GROUP, cache, load);
    await resolveGroupMetadata(GROUP, cache, load);
    expect(loads).toBe(1);
  });

  it("drops a removed participant and ignores a partial update with no cache", () => {
    const cache = new GroupMetadataCache();
    cache.applyUpdate({ id: GROUP, subject: "Renamed" });
    expect(cache.get(GROUP)).toBeUndefined();
    cache.remember(metadata(["111@s.whatsapp.net", "222@s.whatsapp.net"]));
    cache.applyUpdate({ id: GROUP, subject: "Renamed" });
    cache.applyParticipants(GROUP, "remove", [{ id: "222@s.whatsapp.net" }]);
    const found = cache.get(GROUP);
    expect(found?.subject).toBe("Renamed");
    expect(found?.participants.map((participant) => participant.id)).toEqual([
      "111@s.whatsapp.net",
    ]);
  });
});
