import { describe, expect, it } from "vitest";
import {
  bindGroupCache,
  GroupMetadataCache,
  type CachedGroup,
} from "../../src/sessions/group-metadata.js";

const GROUP = "120363012345678901@g.us";
const LIVE = "999@s.whatsapp.net";

function metadata(participants: string[], subject = "Example"): CachedGroup {
  return {
    id: GROUP,
    subject,
    participants: participants.map((id) => ({ id })),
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
    const hanging = bindGroupCache(
      {
        groupFetchAllParticipating: () => {
          fetches += 1;
          return new Promise<Readonly<Record<string, CachedGroup>>>(() => undefined);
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
});
