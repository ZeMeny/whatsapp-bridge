import { describe, expect, it } from "vitest";
import {
  applyGroupUpdate,
  bindGroupCache,
  GroupMetadataCache,
  type CachedGroup,
} from "../../src/sessions/group-metadata.js";

const GROUP = "120363012345678901@g.us";
const OTHER = "120363012345678902@g.us";
const LIVE = "999@s.whatsapp.net";

function metadata(participants: string[], subject = "Example"): CachedGroup {
  return group(GROUP, participants, subject);
}

function group(id: string, participants: string[], subject = "Example"): CachedGroup {
  return {
    id,
    subject,
    participants: participants.map((participant) => ({ id: participant })),
  };
}

/**
 * The socket calls `warm` when the connection opens, then the session
 * becomes connected. A group send uses `cachedGroupMetadata`, the callback
 * Baileys runs before sendNode. A hit must not call live `groupMetadata`.
 */
function connect(groups: ReturnType<typeof bindGroupCache>): { state: string } {
  const session = { state: "connecting" };
  void groups.warm();
  session.state = "connected";
  return session;
}

describe("group cache warm-up on connect", () => {
  it("does not call live groupMetadata on a group send after connect warm-up", async () => {
    const cache = new GroupMetadataCache();
    let fetches = 0;
    let live = 0;
    const groups = bindGroupCache(
      {
        groupFetchAllParticipating: () => {
          fetches += 1;
          return Promise.resolve({
            [GROUP]: metadata(["111@s.whatsapp.net", "222@s.whatsapp.net"]),
          });
        },
        groupMetadata: () => {
          live += 1;
          return Promise.resolve(metadata([LIVE]));
        },
      },
      cache,
    );
    const session = connect(groups);
    await groups.warm();
    expect(session.state).toBe("connected");

    const sent = await groups.cachedGroupMetadata(GROUP);
    expect(live).toBe(0);
    expect(fetches).toBe(1);
    expect(sent.participants.map((participant) => participant.id)).toEqual([
      "111@s.whatsapp.net",
      "222@s.whatsapp.net",
    ]);
  });

  it("does not break connect when warm-up fails or times out, and a later send uses a live lookup", async () => {
    const logs: Record<string, unknown>[] = [];
    const log = {
      info: (obj: Record<string, unknown>) => {
        logs.push(obj);
      },
      warn: (obj: Record<string, unknown>) => {
        logs.push(obj);
      },
    };

    const failed = new GroupMetadataCache();
    let failedLive = 0;
    const failing = bindGroupCache(
      {
        groupFetchAllParticipating: () => Promise.reject(new Error(`warm failed for ${GROUP}`)),
        groupMetadata: () => {
          failedLive += 1;
          return Promise.resolve(metadata([LIVE]));
        },
      },
      failed,
      { log },
    );
    const failedSession = connect(failing);
    await expect(failing.warm()).resolves.toBeUndefined();
    expect(failedSession.state).toBe("connected");
    const afterFailure = await failing.cachedGroupMetadata(GROUP);
    expect(failedLive).toBe(1);
    expect(afterFailure.participants.map((participant) => participant.id)).toEqual([LIVE]);
    expect(logs.some((entry) => entry.event === "group_cache_warm_failed")).toBe(true);
    expect(logs.some((entry) => JSON.stringify(entry).includes(GROUP))).toBe(false);

    logs.length = 0;
    const hung = new GroupMetadataCache();
    let hungLive = 0;
    let fetches = 0;
    let rejectHung: (error: Error) => void = () => undefined;
    const hanging = bindGroupCache(
      {
        groupFetchAllParticipating: () => {
          fetches += 1;
          if (fetches === 1) {
            return new Promise<Readonly<Record<string, CachedGroup>>>((_resolve, reject) => {
              rejectHung = reject;
            });
          }
          return Promise.resolve({ [GROUP]: metadata(["111@s.whatsapp.net"], "After") });
        },
        groupMetadata: () => {
          hungLive += 1;
          return Promise.resolve(metadata([LIVE]));
        },
      },
      hung,
      { log, timeoutMs: 20 },
    );
    const hungSession = connect(hanging);
    await expect(hanging.warm()).resolves.toBeUndefined();
    expect(hungSession.state).toBe("connected");
    const afterTimeout = await hanging.cachedGroupMetadata(GROUP);
    expect(hungLive).toBe(1);
    expect(fetches).toBe(1);
    expect(afterTimeout.participants.map((participant) => participant.id)).toEqual([LIVE]);
    expect(logs).toEqual([{ event: "group_cache_warm_failed", reason: "timeout" }]);
    rejectHung(new Error("late failure"));
    await new Promise((resolve) => setImmediate(resolve));
    await expect(hanging.listGroups()).resolves.toEqual([{ id: GROUP, name: "After" }]);
    expect(fetches).toBe(2);

    const lateCache = new GroupMetadataCache();
    let releaseLate: (groups: Readonly<Record<string, CachedGroup>>) => void = () => undefined;
    const late = bindGroupCache(
      {
        groupFetchAllParticipating: () =>
          new Promise<Readonly<Record<string, CachedGroup>>>((resolve) => {
            releaseLate = resolve;
          }),
        groupMetadata: () => Promise.resolve(metadata([LIVE])),
      },
      lateCache,
      { timeoutMs: 20 },
    );
    await late.warm();
    releaseLate({
      [GROUP]: metadata(["111@s.whatsapp.net"], "Late"),
      [OTHER]: group(OTHER, ["333@s.whatsapp.net"], "Other"),
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(lateCache.get(GROUP)).toBeUndefined();
    expect(lateCache.get(OTHER)).toBeUndefined();
    await expect(late.listGroups()).resolves.toEqual([
      { id: GROUP, name: "Late" },
      { id: OTHER, name: "Other" },
    ]);
  });

  it("fetches participating groups once per connect", async () => {
    let fetches = 0;
    let release: (groups: Readonly<Record<string, CachedGroup>>) => void = () => undefined;
    const cache = new GroupMetadataCache();
    const groups = bindGroupCache(
      {
        groupFetchAllParticipating: () => {
          fetches += 1;
          return new Promise<Readonly<Record<string, CachedGroup>>>((resolve) => {
            release = resolve;
          });
        },
        groupMetadata: () => Promise.reject(new Error("live lookup")),
      },
      cache,
    );
    const warm = groups.warm();
    const listed = groups.listGroups();
    expect(fetches).toBe(1);
    release({ [GROUP]: metadata(["111@s.whatsapp.net"], "Directory") });
    await warm;
    await expect(listed).resolves.toEqual([{ id: GROUP, name: "Directory" }]);
    await expect(groups.listGroups()).resolves.toEqual([{ id: GROUP, name: "Directory" }]);
    expect(fetches).toBe(1);
    await expect(groups.cachedGroupMetadata(GROUP)).resolves.toMatchObject({
      subject: "Directory",
    });
  });

  it("fetches participating groups again when the first list is empty", async () => {
    let fetches = 0;
    const groups = bindGroupCache(
      {
        groupFetchAllParticipating: () => {
          fetches += 1;
          if (fetches === 1) return Promise.resolve({});
          return Promise.resolve({ [GROUP]: metadata(["111@s.whatsapp.net"], "Later") });
        },
        groupMetadata: () => Promise.reject(new Error("live lookup")),
      },
      new GroupMetadataCache(),
    );
    const listed = groups.listGroups();
    await groups.warm();
    await expect(listed).resolves.toEqual([]);
    expect(fetches).toBe(1);
    await expect(groups.listGroups()).resolves.toEqual([{ id: GROUP, name: "Later" }]);
    expect(fetches).toBe(2);
  });

  it("does not store an older socket's snapshot over a newer warm", async () => {
    const cache = new GroupMetadataCache();
    let epoch = 1;
    let releaseOld: (groups: Readonly<Record<string, CachedGroup>>) => void = () => undefined;
    const older = bindGroupCache(
      {
        groupFetchAllParticipating: () =>
          new Promise<Readonly<Record<string, CachedGroup>>>((resolve) => {
            releaseOld = resolve;
          }),
        groupMetadata: () => Promise.reject(new Error("live lookup")),
      },
      cache,
      { stillCurrent: () => epoch === 1 },
    );
    const warmOld = older.warm();
    epoch = 2;
    const newer = bindGroupCache(
      {
        groupFetchAllParticipating: () =>
          Promise.resolve({
            [GROUP]: group(GROUP, ["111@s.whatsapp.net", "222@s.whatsapp.net"], "New"),
          }),
        groupMetadata: () => Promise.reject(new Error("live lookup")),
      },
      cache,
      { stillCurrent: () => epoch === 2 },
    );
    await newer.warm();
    cache.applyParticipants(GROUP, "remove", [{ id: "222@s.whatsapp.net" }]);
    releaseOld({
      [GROUP]: group(
        GROUP,
        ["111@s.whatsapp.net", "222@s.whatsapp.net", "333@s.whatsapp.net"],
        "Old",
      ),
    });
    await warmOld;

    const found = cache.get(GROUP);
    expect(found?.subject).toBe("New");
    expect(found?.participants.map((participant) => participant.id)).toEqual([
      "111@s.whatsapp.net",
    ]);
    await expect(older.listGroups()).resolves.toEqual([{ id: GROUP, name: "Old" }]);
  });

  it("does not store a late warm from a socket that is no longer current", async () => {
    const cache = new GroupMetadataCache();
    const newer = bindGroupCache(
      {
        groupFetchAllParticipating: () =>
          Promise.resolve({
            [GROUP]: group(GROUP, ["111@s.whatsapp.net", "222@s.whatsapp.net"], "New"),
          }),
        groupMetadata: () => Promise.reject(new Error("live lookup")),
      },
      cache,
      { stillCurrent: () => true },
    );
    await newer.warm();
    cache.applyParticipants(GROUP, "remove", [{ id: "222@s.whatsapp.net" }]);

    let releaseOld: (groups: Readonly<Record<string, CachedGroup>>) => void = () => undefined;
    const older = bindGroupCache(
      {
        groupFetchAllParticipating: () =>
          new Promise<Readonly<Record<string, CachedGroup>>>((resolve) => {
            releaseOld = resolve;
          }),
        groupMetadata: () => Promise.reject(new Error("live lookup")),
      },
      cache,
      { stillCurrent: () => false },
    );
    const late = older.warm();
    releaseOld({
      [GROUP]: group(GROUP, ["111@s.whatsapp.net", "222@s.whatsapp.net"], "Old"),
    });
    await late;

    const found = cache.get(GROUP);
    expect(found?.subject).toBe("New");
    expect(found?.participants.map((participant) => participant.id)).toEqual([
      "111@s.whatsapp.net",
    ]);
  });

  it("keeps a participant change that arrives while the participating-groups fetch is in flight", async () => {
    const cache = new GroupMetadataCache();
    cache.remember(group(GROUP, ["111@s.whatsapp.net", "222@s.whatsapp.net"]));
    let release: (groups: Readonly<Record<string, CachedGroup>>) => void = () => undefined;
    const groups = bindGroupCache(
      {
        groupFetchAllParticipating: () =>
          new Promise<Readonly<Record<string, CachedGroup>>>((resolve) => {
            release = resolve;
          }),
        groupMetadata: () => Promise.reject(new Error("live lookup")),
      },
      cache,
    );
    const warm = groups.warm();
    cache.applyParticipants(GROUP, "remove", [{ id: "222@s.whatsapp.net" }]);
    const baseline = groups.fetchBaseline();
    applyGroupUpdate(
      cache,
      {
        id: GROUP,
        subject: "FromEvent",
        participants: [{ id: "111@s.whatsapp.net" }, { id: "222@s.whatsapp.net" }],
      },
      baseline,
    );
    release({
      [GROUP]: group(GROUP, ["111@s.whatsapp.net", "222@s.whatsapp.net"], "Snapshot"),
      [OTHER]: group(OTHER, ["333@s.whatsapp.net"], "Other"),
    });
    await warm;

    const found = cache.get(GROUP);
    expect(found?.subject).toBe("Example");
    expect(found?.participants.map((participant) => participant.id)).toEqual([
      "111@s.whatsapp.net",
    ]);
    expect(cache.get(OTHER)?.participants.map((participant) => participant.id)).toEqual([
      "333@s.whatsapp.net",
    ]);

    const again = bindGroupCache(
      {
        groupFetchAllParticipating: () =>
          Promise.resolve({
            [GROUP]: group(GROUP, ["111@s.whatsapp.net", "444@s.whatsapp.net"], "Replaced"),
          }),
        groupMetadata: () => Promise.reject(new Error("live lookup")),
      },
      cache,
    );
    await again.warm();
    expect(cache.get(GROUP)?.subject).toBe("Replaced");
    expect(cache.get(GROUP)?.participants.map((participant) => participant.id)).toEqual([
      "111@s.whatsapp.net",
      "444@s.whatsapp.net",
    ]);
  });

  it("lets the directory retry when storing the snapshot throws", async () => {
    let fetches = 0;
    class BoomCache extends GroupMetadataCache {
      throws = true;
      override remember(metadata: CachedGroup): void {
        if (this.throws) {
          this.throws = false;
          throw new Error("remember failed");
        }
        super.remember(metadata);
      }
    }
    const groups = bindGroupCache(
      {
        groupFetchAllParticipating: () => {
          fetches += 1;
          return Promise.resolve({ [GROUP]: metadata(["111@s.whatsapp.net"], "Saved") });
        },
        groupMetadata: () => Promise.reject(new Error("live lookup")),
      },
      new BoomCache(),
    );
    await groups.warm();
    await expect(groups.listGroups()).resolves.toEqual([{ id: GROUP, name: "Saved" }]);
    expect(fetches).toBe(2);
  });

  it("clears a warm-up that rejects after the timeout so the directory can fetch again", async () => {
    let fetches = 0;
    let rejectFetch: (error: Error) => void = () => undefined;
    const groups = bindGroupCache(
      {
        groupFetchAllParticipating: () => {
          fetches += 1;
          if (fetches === 1) {
            return new Promise<Readonly<Record<string, CachedGroup>>>((_resolve, reject) => {
              rejectFetch = reject;
            });
          }
          return Promise.resolve({ [GROUP]: metadata(["111@s.whatsapp.net"], "After") });
        },
        groupMetadata: () => Promise.reject(new Error("live lookup")),
      },
      new GroupMetadataCache(),
      { timeoutMs: 20 },
    );
    await groups.warm();
    rejectFetch(new Error("late failure"));
    await new Promise((resolve) => setImmediate(resolve));
    await expect(groups.listGroups()).resolves.toEqual([{ id: GROUP, name: "After" }]);
    expect(fetches).toBe(2);
  });
});
