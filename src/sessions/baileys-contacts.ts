/**
 * Read-only WhatsApp app-state contact snapshot.
 * Baileys types stay in this adapter module. The reader never writes sync
 * versions, never enables history sync, and never asks for a relink.
 */

import {
  ALL_WA_PATCH_NAMES,
  decodeSyncdMutations,
  decodeSyncdPatch,
  decodeSyncdSnapshot,
  downloadExternalPatch,
  extractSyncdPatches,
  hkdf,
  hmacSign,
  newLTHashState,
  proto,
  S_WHATSAPP_NET,
  type BinaryNode,
  type LTHashState,
  type WAPatchName,
} from "baileys";
import { normalizeUserId } from "../contacts/store.js";

export const CONTACT_SYNC_DEADLINE_MS = 60_000;

export interface ContactSnapshotRecord {
  id: string;
  identifiers: string[];
  saved: boolean;
  lidJid?: string;
  pnJid?: string;
}

export interface ContactSnapshot {
  contacts: ContactSnapshotRecord[];
  historySyncEnabled: false;
  relinked: false;
  resetVersions: false;
}

export interface ContactSnapshotOptions {
  query: (node: BinaryNode) => Promise<BinaryNode>;
  getAppStateSyncKey: (
    keyId: string,
  ) => Promise<proto.Message.IAppStateSyncKeyData | null | undefined>;
  getStoredVersion?: (name: WAPatchName) => Promise<number | undefined>;
  /** Present only so tests can prove the reader never writes versions. */
  setStoredVersion?: (name: WAPatchName, version: number) => Promise<void>;
  deadlineMs?: number;
  downloadOptions?: RequestInit;
}

interface CollectionState {
  hash: LTHashState;
  records: Map<string, AppliedRecord>;
}

interface AppliedRecord {
  collection: WAPatchName;
  index: string[];
  action: proto.ISyncActionValue | null | undefined;
}

interface CapturingLogger {
  warnings: string[];
  level: string;
  child: () => CapturingLogger;
  trace: () => void;
  debug: () => void;
  info: () => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
}

class ContactSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContactSyncError";
  }
}

/** Read every app-state collection from version 0 and return saved-contact rows. */
export async function readContactSnapshot(
  options: ContactSnapshotOptions,
): Promise<ContactSnapshot> {
  void options.setStoredVersion;
  const deadlineMs = options.deadlineMs ?? CONTACT_SYNC_DEADLINE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readContactSnapshotOnce(options),
      new Promise<ContactSnapshot>((_, reject) => {
        timer = setTimeout(() => {
          reject(new ContactSyncError("contact sync deadline exceeded"));
        }, deadlineMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readContactSnapshotOnce(options: ContactSnapshotOptions): Promise<ContactSnapshot> {
  const pending = new Set<WAPatchName>(ALL_WA_PATCH_NAMES);
  const states = new Map<WAPatchName, CollectionState>();
  const requestedVersion = new Map<WAPatchName, number>();
  for (const name of ALL_WA_PATCH_NAMES) {
    states.set(name, { hash: newLTHashState(), records: new Map() });
    requestedVersion.set(name, 0);
  }
  const logger = capturingLogger();
  let first = true;
  while (pending.size > 0) {
    const nodes: BinaryNode[] = [...pending].map((name) => ({
      tag: "collection",
      attrs: {
        name,
        version: String(requestedVersion.get(name) ?? 0),
        return_snapshot: first || (requestedVersion.get(name) ?? 0) === 0 ? "true" : "false",
      },
    }));
    const result = await options.query({
      tag: "iq",
      attrs: {
        to: S_WHATSAPP_NET,
        xmlns: "w:sync:app:state",
        type: "set",
      },
      content: [{ tag: "sync", attrs: {}, content: nodes }],
    });
    assertCollectionsPresent(result, pending);
    const decoded = await extractSyncdPatches(result, options.downloadOptions ?? {});
    for (const name of [...pending]) {
      const collectionNode = collectionNodeOf(result, name);
      if (collectionNode?.attrs.error) {
        throw new ContactSyncError(`contact collection ${name} returned an error`);
      }
      const extracted = decoded[name];
      if (!extracted) throw new ContactSyncError(`contact collection ${name} is missing`);
      const state = states.get(name);
      if (!state) throw new ContactSyncError(`contact collection ${name} is missing`);
      const before = state.hash.version;
      await applyCollection({
        name,
        extracted,
        collectionNode,
        state,
        options,
        logger,
      });
      if (logger.warnings.length > 0) {
        throw new ContactSyncError("contact sync integrity warning");
      }
      if (extracted.hasMorePatches) {
        if (state.hash.version <= before) {
          throw new ContactSyncError("contact sync pagination made no progress");
        }
        requestedVersion.set(name, state.hash.version);
      } else {
        pending.delete(name);
      }
    }
    first = false;
  }
  return {
    contacts: collectContacts(states),
    historySyncEnabled: false,
    relinked: false,
    resetVersions: false,
  };
}

async function applyCollection(input: {
  name: WAPatchName;
  extracted: {
    patches: proto.ISyncdPatch[];
    hasMorePatches: boolean;
    snapshot?: proto.ISyncdSnapshot;
  };
  collectionNode: BinaryNode | undefined;
  state: CollectionState;
  options: ContactSnapshotOptions;
  logger: CapturingLogger;
}): Promise<void> {
  const { name, extracted, collectionNode, state, options, logger } = input;
  const hasSnapshot = extracted.snapshot !== undefined;
  const hasPatches = extracted.patches.length > 0;
  if (!hasSnapshot && !hasPatches) {
    const reported = Number(collectionNode?.attrs.version ?? "0");
    const stored = (await options.getStoredVersion?.(name)) ?? 0;
    if (reported === 0 && !extracted.hasMorePatches && stored === 0) return;
    throw new ContactSyncError(`contact collection ${name} is incomplete`);
  }
  if (hasSnapshot && extracted.snapshot) {
    await applySnapshot(name, extracted.snapshot, state, options, logger);
  }
  if (hasPatches) {
    if (!hasSnapshot && state.hash.version === 0) {
      state.hash = newLTHashState();
    }
    for (const patch of extracted.patches) {
      await applyPatch(name, patch, state, options, logger);
    }
  }
}

async function applySnapshot(
  name: WAPatchName,
  snapshot: proto.ISyncdSnapshot,
  state: CollectionState,
  options: ContactSnapshotOptions,
  logger: CapturingLogger,
): Promise<void> {
  const records = snapshot.records ?? [];
  const decoded = await decodeSyncdSnapshot(
    name,
    snapshot,
    options.getAppStateSyncKey,
    undefined,
    true,
    logger,
  );
  if (logger.warnings.length > 0) {
    throw new ContactSyncError("contact sync integrity warning");
  }
  let successful = Object.keys(decoded.mutationMap).length;
  if (successful < records.length) {
    successful = 0;
    await decodeSyncdMutations(
      records,
      newLTHashState(),
      options.getAppStateSyncKey,
      () => {
        successful += 1;
      },
      true,
    );
    if (successful < records.length) {
      throw new ContactSyncError("contact snapshot decode is incomplete");
    }
  }
  state.hash = decoded.state;
  state.records = new Map();
  for (const mutation of Object.values(decoded.mutationMap)) {
    applyMutation(state, name, mutation.index, mutation.syncAction.value, "set");
  }
}

async function applyPatch(
  name: WAPatchName,
  patch: proto.ISyncdPatch,
  state: CollectionState,
  options: ContactSnapshotOptions,
  logger: CapturingLogger,
): Promise<void> {
  const copy: proto.ISyncdPatch = {
    ...patch,
    mutations: [...(patch.mutations ?? [])],
  };
  if (copy.externalMutations) {
    const external = await downloadExternalPatch(
      copy.externalMutations,
      options.downloadOptions ?? {},
    );
    copy.mutations = [...(copy.mutations ?? []), ...(external.mutations ?? [])];
    copy.externalMutations = undefined;
  }
  const mutations = copy.mutations ?? [];
  const patchVersion = versionOf(copy.version?.version);
  if (patchVersion === undefined || patchVersion !== state.hash.version + 1) {
    throw new ContactSyncError("contact patch version gap");
  }
  const decoded: { index: string[]; value: proto.ISyncActionValue | null | undefined }[] = [];
  const result = await decodeSyncdPatch(
    copy,
    name,
    state.hash,
    options.getAppStateSyncKey,
    (mutation) => {
      decoded.push({ index: mutation.index, value: mutation.syncAction.value });
    },
    true,
  );
  if (logger.warnings.length > 0) {
    throw new ContactSyncError("contact sync integrity warning");
  }
  if (decoded.length !== mutations.length) {
    throw new ContactSyncError("contact patch decode count mismatch");
  }
  await assertPatchSnapshotMac(name, copy, result.hash, patchVersion, options);
  state.hash = {
    ...state.hash,
    hash: result.hash,
    indexValueMap: result.indexValueMap,
    version: patchVersion,
  };
  for (let index = 0; index < mutations.length; index += 1) {
    const mutation = mutations[index];
    const item = decoded[index];
    if (!mutation || !item) throw new ContactSyncError("contact patch decode count mismatch");
    const operation =
      mutation.operation === proto.SyncdMutation.SyncdOperation.REMOVE ? "remove" : "set";
    applyMutation(state, name, item.index, item.value, operation);
  }
}

function applyMutation(
  state: CollectionState,
  collection: WAPatchName,
  index: string[],
  action: proto.ISyncActionValue | null | undefined,
  operation: "set" | "remove",
): void {
  const key = `${collection}\0${JSON.stringify(index)}`;
  if (operation === "remove") {
    state.records.delete(key);
    return;
  }
  state.records.set(key, { collection, index, action });
}

function collectContacts(states: Map<WAPatchName, CollectionState>): ContactSnapshotRecord[] {
  const contacts: ContactSnapshotRecord[] = [];
  for (const state of states.values()) {
    for (const record of state.records.values()) {
      const parsed = contactFromRecord(record);
      if (parsed) contacts.push(parsed);
    }
  }
  return contacts;
}

function contactFromRecord(record: AppliedRecord): ContactSnapshotRecord | undefined {
  const action = record.action;
  const contact = action?.contactAction;
  const lidContact = action?.lidContactAction;
  if (!contact && !lidContact) return undefined;
  const rawId = record.index[1] ?? "";
  const id = normalizeUserId(rawId);
  if (!id) return undefined;
  const lidJid = contact?.lidJid
    ? normalizeUserId(contact.lidJid)
    : id.endsWith("@lid")
      ? id
      : undefined;
  const pnJid = contact?.pnJid
    ? normalizeUserId(contact.pnJid)
    : id.endsWith("@s.whatsapp.net")
      ? id
      : undefined;
  if (conflicts(id, lidJid, pnJid)) return undefined;
  const identifiers = uniqueIds([id, lidJid, pnJid]);
  const fullName = (contact?.fullName ?? lidContact?.fullName ?? "").trim();
  const firstName = (contact?.firstName ?? lidContact?.firstName ?? "").trim();
  const snapshot: ContactSnapshotRecord = {
    id,
    identifiers,
    saved: fullName !== "" || firstName !== "",
  };
  if (lidJid) snapshot.lidJid = lidJid;
  if (pnJid) snapshot.pnJid = pnJid;
  return snapshot;
}

function conflicts(id: string, lidJid: string | undefined, pnJid: string | undefined): boolean {
  const phones = new Set<string>();
  const lids = new Set<string>();
  for (const value of [id, lidJid, pnJid]) {
    if (!value) continue;
    if (value.endsWith("@lid")) lids.add(value);
    else phones.add(value);
  }
  return phones.size > 1 || lids.size > 1;
}

function uniqueIds(values: readonly (string | undefined)[]): string[] {
  const ids: string[] = [];
  for (const value of values) {
    if (value && !ids.includes(value)) ids.push(value);
  }
  return ids;
}

function capturingLogger(): CapturingLogger {
  const logger: CapturingLogger = {
    warnings: [],
    level: "warn",
    child() {
      return logger;
    },
    trace() {},
    debug() {},
    info() {},
    warn(_obj, msg) {
      logger.warnings.push(msg ?? "warn");
    },
    error(_obj, msg) {
      logger.warnings.push(msg ?? "error");
    },
  };
  return logger;
}

function assertCollectionsPresent(result: BinaryNode, pending: Set<WAPatchName>): void {
  for (const name of pending) {
    if (!collectionNodeOf(result, name)) {
      throw new ContactSyncError(`contact collection ${name} is missing`);
    }
  }
}

function collectionNodeOf(result: BinaryNode, name: string): BinaryNode | undefined {
  const sync = Array.isArray(result.content)
    ? result.content.find((node) => node.tag === "sync")
    : undefined;
  if (!sync || !Array.isArray(sync.content)) return undefined;
  return sync.content.find((node) => node.tag === "collection" && node.attrs.name === name);
}

async function assertPatchSnapshotMac(
  name: WAPatchName,
  patch: proto.ISyncdPatch,
  hash: Uint8Array,
  version: number,
  options: ContactSnapshotOptions,
): Promise<void> {
  const keyId = patch.keyId?.id;
  const snapshotMac = patch.snapshotMac;
  if (!keyId || !snapshotMac) {
    throw new ContactSyncError("contact patch integrity data is missing");
  }
  const base64Key = Buffer.from(keyId).toString("base64");
  const key = await options.getAppStateSyncKey(base64Key);
  if (!key?.keyData) throw new ContactSyncError("contact patch key is missing");
  const expanded = hkdf(Buffer.from(key.keyData), 160, { info: "WhatsApp Mutation Keys" });
  const snapshotMacKey = expanded.subarray(96, 128);
  const versionBytes = Buffer.alloc(8);
  versionBytes.writeUInt32BE(version, 4);
  const computed = hmacSign(
    Buffer.concat([Buffer.from(hash), versionBytes, Buffer.from(name, "utf8")]),
    snapshotMacKey,
    "sha256",
  );
  if (Buffer.compare(Buffer.from(computed), Buffer.from(snapshotMac)) !== 0) {
    throw new ContactSyncError("contact patch integrity mac mismatch");
  }
}

function versionOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim() !== "") {
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
  }
  if (typeof value === "object" && value !== null && "toNumber" in value) {
    const number = (value as { toNumber: () => unknown }).toNumber();
    return typeof number === "number" && Number.isFinite(number) ? number : undefined;
  }
  return undefined;
}
