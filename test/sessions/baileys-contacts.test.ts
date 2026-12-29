import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import {
  ALL_WA_PATCH_NAMES,
  encodeSyncdPatch,
  hkdf,
  newLTHashState,
  proto,
  type BinaryNode,
  type WAPatchName,
} from "baileys";
import { afterEach, describe, expect, it } from "vitest";
import { readContactSnapshot } from "../../src/sessions/baileys-contacts.js";

const KEY_ID = Buffer.from("synthetic-app-state-key").toString("base64");
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

interface FixtureKey {
  keyId: string;
  keyData: Buffer;
  getAppStateSyncKey: (id: string) => Promise<{ keyData: Buffer } | undefined>;
}

function fixtureKey(): FixtureKey {
  const keyData = randomBytes(32);
  return {
    keyId: KEY_ID,
    keyData,
    async getAppStateSyncKey(id: string) {
      return id === KEY_ID ? { keyData } : undefined;
    },
  };
}

function contactPatch(input: {
  id: string;
  fullName?: string;
  firstName?: string;
  username?: string;
  lidJid?: string;
  pnJid?: string;
  operation?: proto.SyncdMutation.SyncdOperation;
  collection?: WAPatchName;
  lid?: boolean;
}) {
  const collection = input.collection ?? (input.lid ? "regular_high" : "critical_unblock_low");
  return {
    type: collection,
    index: input.lid ? ["lid_contact", input.id] : ["contact", input.id],
    syncAction: input.lid
      ? {
          lidContactAction: {
            ...(input.fullName !== undefined ? { fullName: input.fullName } : {}),
            ...(input.firstName !== undefined ? { firstName: input.firstName } : {}),
            ...(input.username !== undefined ? { username: input.username } : {}),
          },
        }
      : {
          contactAction: {
            ...(input.fullName !== undefined ? { fullName: input.fullName } : {}),
            ...(input.firstName !== undefined ? { firstName: input.firstName } : {}),
            ...(input.username !== undefined ? { username: input.username } : {}),
            ...(input.lidJid !== undefined ? { lidJid: input.lidJid } : {}),
            ...(input.pnJid !== undefined ? { pnJid: input.pnJid } : {}),
          },
        },
    apiVersion: input.lid ? 3 : 2,
    operation: input.operation ?? proto.SyncdMutation.SyncdOperation.SET,
  };
}

async function encodeSequence(
  key: FixtureKey,
  collection: WAPatchName,
  actions: ReturnType<typeof contactPatch>[],
) {
  let state = newLTHashState();
  const patches: proto.ISyncdPatch[] = [];
  const records: proto.ISyncdRecord[] = [];
  for (const action of actions) {
    const encoded = await encodeSyncdPatch(
      { ...action, type: collection },
      key.keyId,
      state,
      key.getAppStateSyncKey,
    );
    state = encoded.state;
    patches.push(encoded.patch);
    const record = encoded.patch.mutations?.[0]?.record;
    if (record) records.push(record);
  }
  const last = patches.at(-1);
  const snapshot =
    last && records.length > 0
      ? {
          version: { version: state.version },
          records,
          mac: last.snapshotMac,
          keyId: last.keyId,
        }
      : undefined;
  return { state, patches, snapshot };
}

function encryptAppState(plain: Uint8Array): {
  mediaKey: Buffer;
  directPath: string;
  bytes: Buffer;
} {
  const mediaKey = randomBytes(32);
  const expanded = hkdf(mediaKey, 112, { info: "WhatsApp App State Keys" });
  const iv = expanded.subarray(0, 16);
  const cipherKey = expanded.subarray(16, 48);
  const macKey = expanded.subarray(48, 80);
  const cipher = createCipheriv("aes-256-cbc", cipherKey, iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const mac = createHmac("sha256", macKey)
    .update(Buffer.concat([iv, encrypted]))
    .digest()
    .subarray(0, 10);
  return {
    mediaKey,
    directPath: `/v/synthetic/${randomBytes(6).toString("hex")}`,
    bytes: Buffer.concat([encrypted, mac]),
  };
}

function blobRef(blob: { mediaKey: Buffer; directPath: string }): Buffer {
  return Buffer.from(
    proto.ExternalBlobReference.encode({
      mediaKey: blob.mediaKey,
      directPath: blob.directPath,
    }).finish(),
  );
}

interface CollectionReply {
  version?: string;
  error?: string;
  snapshot?: proto.ISyncdSnapshot;
  patches?: proto.ISyncdPatch[];
  hasMore?: boolean;
  external?: boolean;
}

function installDownloads(blobs: Map<string, Buffer>): void {
  globalThis.fetch = (async (url: string | URL) => {
    const body = blobs.get(String(url));
    if (!body) return new Response("missing", { status: 404 });
    return new Response(body, { status: 200 });
  }) as typeof fetch;
}

function iqResult(
  replies: Partial<Record<WAPatchName, CollectionReply>>,
  blobs: Map<string, Buffer>,
): BinaryNode {
  const collections: BinaryNode[] = [];
  for (const name of ALL_WA_PATCH_NAMES) {
    const reply = replies[name] ?? { version: "0" };
    const content: BinaryNode[] = [];
    if (reply.snapshot) {
      const blob = encryptAppState(proto.SyncdSnapshot.encode(reply.snapshot).finish());
      blobs.set(`https://mmg.whatsapp.net${blob.directPath}`, blob.bytes);
      content.push({ tag: "snapshot", attrs: {}, content: blobRef(blob) });
    }
    for (const [index, patch] of (reply.patches ?? []).entries()) {
      const versioned = {
        ...patch,
        version: patch.version ?? {
          version: Number(reply.version ?? "0") - (reply.patches?.length ?? 1) + index + 1,
        },
      };
      if (reply.external) {
        const mutations = proto.SyncdMutations.encode({
          mutations: versioned.mutations ?? [],
        }).finish();
        const blob = encryptAppState(mutations);
        blobs.set(`https://mmg.whatsapp.net${blob.directPath}`, blob.bytes);
        const externalPatch = {
          ...versioned,
          mutations: [],
          externalMutations: {
            mediaKey: blob.mediaKey,
            directPath: blob.directPath,
          },
        };
        content.push({
          tag: "patch",
          attrs: {},
          content: Buffer.from(proto.SyncdPatch.encode(externalPatch).finish()),
        });
      } else {
        content.push({
          tag: "patch",
          attrs: {},
          content: Buffer.from(proto.SyncdPatch.encode(versioned).finish()),
        });
      }
    }
    collections.push({
      tag: "collection",
      attrs: {
        name,
        version: reply.version ?? "0",
        ...(reply.hasMore ? { has_more_patches: "true" } : {}),
        ...(reply.error ? { error: reply.error } : {}),
      },
      content,
    });
  }
  return {
    tag: "iq",
    attrs: { type: "result" },
    content: [{ tag: "sync", attrs: {}, content: collections }],
  };
}

function fakeQuery(handler: (node: BinaryNode) => BinaryNode | Promise<BinaryNode>) {
  const calls: BinaryNode[] = [];
  return {
    calls,
    async query(node: BinaryNode): Promise<BinaryNode> {
      calls.push(node);
      if (node.attrs.xmlns !== "w:sync:app:state" || node.attrs.type !== "set") {
        throw new Error("unexpected query");
      }
      return handler(node);
    },
  };
}

function requested(node: BinaryNode): { name: string; version: string; snapshot: string }[] {
  const sync = Array.isArray(node.content) ? node.content[0] : undefined;
  const collections = Array.isArray(sync?.content) ? sync.content : [];
  return collections.map((collection) => ({
    name: collection.attrs.name ?? "",
    version: collection.attrs.version ?? "",
    snapshot: collection.attrs.return_snapshot ?? "",
  }));
}

describe("read-only contact app-state sync", () => {
  it("AC47 reads saved contacts without changing existing sync state", async () => {
    const key = fixtureKey();
    const contacts = await encodeSequence(key, "critical_unblock_low", [
      contactPatch({
        id: "111:4@s.whatsapp.net",
        fullName: "Pat",
        lidJid: "222@lid",
      }),
      contactPatch({ id: "444@s.whatsapp.net", firstName: "  Sam  " }),
    ]);
    const lids = await encodeSequence(key, "regular_high", [
      contactPatch({ id: "555@lid", fullName: "Lid Saved", lid: true }),
    ]);
    const blobs = new Map<string, Buffer>();
    installDownloads(blobs);
    const storedVersions = new Map<WAPatchName, number>(
      ALL_WA_PATCH_NAMES.map((name) => [
        name,
        name === "critical_unblock_low" || name === "regular_high" ? 9 : 0,
      ]),
    );
    const writes: string[] = [];
    const query = fakeQuery((node) => {
      const asked = requested(node);
      expect(asked).toHaveLength(ALL_WA_PATCH_NAMES.length);
      expect(asked.every((item) => item.version === "0" && item.snapshot === "true")).toBe(true);
      return iqResult(
        {
          critical_unblock_low: { version: "2", snapshot: contacts.snapshot },
          regular_high: { version: "1", snapshot: lids.snapshot },
        },
        blobs,
      );
    });
    const snapshot = await readContactSnapshot({
      query: (node) => query.query(node),
      getAppStateSyncKey: key.getAppStateSyncKey,
      getStoredVersion: async (name) => storedVersions.get(name),
      setStoredVersion: async (name) => {
        writes.push(name);
      },
    });
    expect(writes).toEqual([]);
    expect(storedVersions.get("critical_unblock_low")).toBe(9);
    expect(storedVersions.get("regular_high")).toBe(9);
    expect(query.calls).toHaveLength(1);
    const saved = snapshot.contacts.filter((row) => row.saved);
    expect(saved.map((row) => row.id).sort()).toEqual(
      ["111@s.whatsapp.net", "444@s.whatsapp.net", "555@lid"].sort(),
    );
    expect(saved.find((row) => row.id === "111@s.whatsapp.net")?.identifiers).toEqual(
      expect.arrayContaining(["111@s.whatsapp.net", "222@lid"]),
    );
    expect(snapshot.historySyncEnabled).toBe(false);
    expect(snapshot.relinked).toBe(false);
    expect(snapshot.resetVersions).toBe(false);
  });

  it("does not treat username-only actions as saved contacts", async () => {
    const key = fixtureKey();
    const encoded = await encodeSequence(key, "critical_unblock_low", [
      contactPatch({ id: "111@s.whatsapp.net", username: "pat-user" }),
      contactPatch({ id: "222@s.whatsapp.net", fullName: "   " }),
    ]);
    const blobs = new Map<string, Buffer>();
    installDownloads(blobs);
    const query = fakeQuery(() =>
      iqResult({ critical_unblock_low: { version: "2", snapshot: encoded.snapshot } }, blobs),
    );
    const snapshot = await readContactSnapshot({
      query: (node) => query.query(node),
      getAppStateSyncKey: key.getAppStateSyncKey,
    });
    expect(snapshot.contacts.every((row) => row.saved === false)).toBe(true);
  });

  it("applies later patches, removals, and external patch mutations", async () => {
    const key = fixtureKey();
    const initial = await encodeSequence(key, "critical_unblock_low", [
      contactPatch({ id: "111@s.whatsapp.net", fullName: "Pat" }),
      contactPatch({ id: "333@s.whatsapp.net", fullName: "Gone" }),
    ]);
    let state = initial.state;
    const removal = await encodeSyncdPatch(
      contactPatch({
        id: "333@s.whatsapp.net",
        operation: proto.SyncdMutation.SyncdOperation.REMOVE,
      }),
      key.keyId,
      state,
      key.getAppStateSyncKey,
    );
    state = removal.state;
    const added = await encodeSyncdPatch(
      contactPatch({ id: "444@s.whatsapp.net", firstName: "Riley" }),
      key.keyId,
      state,
      key.getAppStateSyncKey,
    );
    const blobs = new Map<string, Buffer>();
    installDownloads(blobs);
    let page = 0;
    const query = fakeQuery((node) => {
      page += 1;
      const asked = requested(node).find((item) => item.name === "critical_unblock_low");
      if (page === 1) {
        expect(asked?.version).toBe("0");
        return iqResult(
          {
            critical_unblock_low: {
              version: "2",
              snapshot: initial.snapshot,
              hasMore: true,
            },
          },
          blobs,
        );
      }
      expect(asked?.version).toBe("2");
      expect(asked?.snapshot).toBe("false");
      return iqResult(
        {
          critical_unblock_low: {
            version: "4",
            patches: [removal.patch, added.patch],
          },
        },
        blobs,
      );
    });
    const paged = await readContactSnapshot({
      query: (node) => query.query(node),
      getAppStateSyncKey: key.getAppStateSyncKey,
    });
    expect(
      paged.contacts
        .filter((row) => row.saved)
        .map((row) => row.id)
        .sort(),
    ).toEqual(["111@s.whatsapp.net", "444@s.whatsapp.net"]);

    const externalQuery = fakeQuery(() =>
      iqResult(
        {
          critical_unblock_low: {
            version: "3",
            snapshot: initial.snapshot,
            patches: [removal.patch],
            external: true,
          },
        },
        blobs,
      ),
    );
    const external = await readContactSnapshot({
      query: (node) => externalQuery.query(node),
      getAppStateSyncKey: key.getAppStateSyncKey,
    });
    expect(external.contacts.some((row) => row.id === "333@s.whatsapp.net")).toBe(false);
  });

  it("fails closed on missing collections, bad MACs, skipped records, and missing keys", async () => {
    const key = fixtureKey();
    const encoded = await encodeSequence(key, "critical_unblock_low", [
      contactPatch({ id: "111@s.whatsapp.net", fullName: "Pat" }),
    ]);
    const blobs = new Map<string, Buffer>();
    installDownloads(blobs);

    const missing = fakeQuery(() => {
      const result = iqResult(
        { critical_unblock_low: { version: "1", snapshot: encoded.snapshot } },
        blobs,
      );
      const sync = Array.isArray(result.content) ? result.content[0] : undefined;
      if (sync && Array.isArray(sync.content)) {
        sync.content = sync.content.filter((node) => node.attrs.name !== "regular");
      }
      return result;
    });
    await expect(
      readContactSnapshot({
        query: (node) => missing.query(node),
        getAppStateSyncKey: key.getAppStateSyncKey,
      }),
    ).rejects.toThrow(/incomplete|missing/i);

    const badMacSnapshot = {
      ...encoded.snapshot,
      mac: randomBytes(32),
    };
    const badMac = fakeQuery(() =>
      iqResult({ critical_unblock_low: { version: "1", snapshot: badMacSnapshot } }, blobs),
    );
    await expect(
      readContactSnapshot({
        query: (node) => badMac.query(node),
        getAppStateSyncKey: key.getAppStateSyncKey,
      }),
    ).rejects.toThrow(/integrity|mac|incomplete/i);

    const corrupt = structuredClone(encoded.snapshot);
    const blob = corrupt?.records?.[0]?.value?.blob;
    if (blob && blob.length > 0) blob[0] = (blob[0] ?? 0) ^ 0xff;
    const skipped = fakeQuery(() =>
      iqResult({ critical_unblock_low: { version: "1", snapshot: corrupt } }, blobs),
    );
    await expect(
      readContactSnapshot({
        query: (node) => skipped.query(node),
        getAppStateSyncKey: key.getAppStateSyncKey,
      }),
    ).rejects.toThrow(/incomplete|decode|integrity/i);

    const missingKey = fakeQuery(() =>
      iqResult({ critical_unblock_low: { version: "1", snapshot: encoded.snapshot } }, blobs),
    );
    await expect(
      readContactSnapshot({
        query: (node) => missingKey.query(node),
        getAppStateSyncKey: async () => undefined,
      }),
    ).rejects.toThrow(/key|incomplete/i);
  });

  it("accepts an empty collection only under the version-0 rule", async () => {
    const key = fixtureKey();
    const blobs = new Map<string, Buffer>();
    installDownloads(blobs);
    const empty = fakeQuery(() => iqResult({}, blobs));
    const snapshot = await readContactSnapshot({
      query: (node) => empty.query(node),
      getAppStateSyncKey: key.getAppStateSyncKey,
      getStoredVersion: async () => 0,
    });
    expect(snapshot.contacts).toEqual([]);

    const advanced = fakeQuery(() => iqResult({}, blobs));
    await expect(
      readContactSnapshot({
        query: (node) => advanced.query(node),
        getAppStateSyncKey: key.getAppStateSyncKey,
        getStoredVersion: async () => 4,
      }),
    ).rejects.toThrow(/incomplete|empty/i);
  });

  it("fails when pagination makes no progress or the deadline expires", async () => {
    const key = fixtureKey();
    const blobs = new Map<string, Buffer>();
    installDownloads(blobs);
    const stuck = fakeQuery(() =>
      iqResult({ critical_unblock_low: { version: "0", hasMore: true } }, blobs),
    );
    await expect(
      readContactSnapshot({
        query: (node) => stuck.query(node),
        getAppStateSyncKey: key.getAppStateSyncKey,
      }),
    ).rejects.toThrow(/progress|incomplete/i);

    await expect(
      readContactSnapshot({
        query: () => new Promise(() => undefined),
        getAppStateSyncKey: key.getAppStateSyncKey,
        deadlineMs: 20,
      }),
    ).rejects.toThrow(/deadline|timeout/i);
  });

  it("fails closed on a patch LTHash mismatch or a version gap", async () => {
    const key = fixtureKey();
    const first = await encodeSequence(key, "critical_unblock_low", [
      contactPatch({ id: "111@s.whatsapp.net", fullName: "Pat" }),
    ]);
    const second = await encodeSyncdPatch(
      contactPatch({ id: "444@s.whatsapp.net", firstName: "Riley" }),
      key.keyId,
      first.state,
      key.getAppStateSyncKey,
    );
    const blobs = new Map<string, Buffer>();
    installDownloads(blobs);

    const orphan = fakeQuery(() =>
      iqResult(
        {
          critical_unblock_low: {
            version: "2",
            patches: [second.patch],
          },
        },
        blobs,
      ),
    );
    await expect(
      readContactSnapshot({
        query: (node) => orphan.query(node),
        getAppStateSyncKey: key.getAppStateSyncKey,
      }),
    ).rejects.toThrow(/integrity|mac|incomplete|gap/i);

    const third = await encodeSyncdPatch(
      contactPatch({ id: "555@s.whatsapp.net", fullName: "Gap" }),
      key.keyId,
      second.state,
      key.getAppStateSyncKey,
    );
    const gapped = fakeQuery(() =>
      iqResult(
        {
          critical_unblock_low: {
            version: "3",
            snapshot: first.snapshot,
            patches: [{ ...third.patch, version: { version: 3 } }],
          },
        },
        blobs,
      ),
    );
    await expect(
      readContactSnapshot({
        query: (node) => gapped.query(node),
        getAppStateSyncKey: key.getAppStateSyncKey,
      }),
    ).rejects.toThrow(/version gap/i);

    const tamperedMac = Buffer.from(second.patch.snapshotMac ?? []);
    if (tamperedMac.length > 0) tamperedMac[0] = (tamperedMac[0] ?? 0) ^ 0xff;
    const badSnapshotMac = fakeQuery(() =>
      iqResult(
        {
          critical_unblock_low: {
            version: "2",
            snapshot: first.snapshot,
            patches: [{ ...second.patch, snapshotMac: tamperedMac }],
          },
        },
        blobs,
      ),
    );
    await expect(
      readContactSnapshot({
        query: (node) => badSnapshotMac.query(node),
        getAppStateSyncKey: key.getAppStateSyncKey,
      }),
    ).rejects.toThrow(/integrity|mac|incomplete/i);
  });
});
