import { failureReason } from "./failure-reason.js";

/**
 * Group metadata kept so a later send can skip Baileys' live `groupMetadata` IQ.
 * A hit must include participants. Baileys treats that array as fresh enough to
 * skip the query. A miss returns undefined and the caller loads it once.
 * On connect, one participating-groups fetch fills this cache and the chat
 * directory. A warm-up failure is logged and ignored. Types stay structural so
 * this file does not import Baileys.
 */
export interface CachedParticipant {
  id: string;
  admin?: "admin" | "superadmin" | null;
}

export interface CachedGroup {
  id: string;
  subject?: string;
  participants: CachedParticipant[];
  addressingMode?: string;
  ephemeralDuration?: number;
}

type ParticipantAction = "add" | "remove" | "promote" | "demote" | "modify";

export class GroupMetadataCache<T extends CachedGroup = CachedGroup> {
  private readonly byId = new Map<string, T>();
  /** Write counter. A fetch captures it so a later snapshot can leave newer entries alone. */
  private writes = 0;
  private readonly writtenAt = new Map<string, number>();

  get(jid: string): T | undefined {
    const found = this.byId.get(jid);
    if (!found || !Array.isArray(found.participants) || found.participants.length === 0) {
      return undefined;
    }
    return found;
  }

  /** Counter after the last store. A fetch captures this when the IQ starts. */
  revision(): number {
    return this.writes;
  }

  /** True when `id` was stored after `revision` was captured. */
  writtenAfter(id: string, revision: number): boolean {
    return (this.writtenAt.get(id) ?? 0) > revision;
  }

  remember(metadata: T): void {
    if (!metadata.id || !Array.isArray(metadata.participants)) return;
    this.byId.set(metadata.id, metadata);
    this.noteWrite(metadata.id);
  }

  applyUpdate(update: Partial<T> & { id?: string }): void {
    const id = update.id;
    if (!id) return;
    const current = this.byId.get(id);
    if (!current) {
      if (Array.isArray(update.participants) && update.participants.length > 0) {
        this.byId.set(id, update as T);
        this.noteWrite(id);
      }
      return;
    }
    const participants = Array.isArray(update.participants)
      ? update.participants
      : current.participants;
    this.byId.set(id, { ...current, ...update, id, participants });
    this.noteWrite(id);
  }

  applyParticipants(
    id: string,
    action: ParticipantAction,
    participants: readonly CachedParticipant[],
  ): void {
    const current = this.byId.get(id);
    if (!current) return;
    const next = current.participants.map((participant) => ({ ...participant }));
    if (action === "remove") {
      const drop = new Set(participants.map((participant) => participant.id));
      this.byId.set(id, {
        ...current,
        participants: next.filter((participant) => !drop.has(participant.id)),
      });
      this.noteWrite(id);
      return;
    }
    for (const participant of participants) {
      const index = next.findIndex((item) => item.id === participant.id);
      if (action === "add") {
        if (index < 0) next.push({ ...participant });
        continue;
      }
      if (index < 0) continue;
      const existing = next[index];
      if (!existing) continue;
      if (action === "promote") existing.admin = "admin";
      else if (action === "demote") existing.admin = null;
    }
    this.byId.set(id, { ...current, participants: next });
    this.noteWrite(id);
  }

  private noteWrite(id: string): void {
    this.writes += 1;
    this.writtenAt.set(id, this.writes);
  }
}

/**
 * Apply one `groups.update`. A participant list that belongs to a fetch still
 * in flight does not replace an entry written after that fetch started.
 * A subject-only update still applies.
 */
export function applyGroupUpdate<T extends CachedGroup>(
  cache: GroupMetadataCache<T>,
  update: Partial<T> & { id?: string },
  baseline: number | undefined,
): void {
  if (
    baseline !== undefined &&
    update.id !== undefined &&
    Array.isArray(update.participants) &&
    cache.writtenAfter(update.id, baseline)
  ) {
    return;
  }
  cache.applyUpdate(update);
}

/**
 * Cache hit returns the stored metadata and does not call `load`.
 * A miss loads once, stores the result, and the next call hits.
 * `load` is the live groupMetadata IQ.
 */
export async function resolveGroupMetadata<T extends CachedGroup>(
  jid: string,
  cache: GroupMetadataCache<T>,
  load: (jid: string) => Promise<T>,
): Promise<T> {
  const hit = cache.get(jid);
  if (hit) return hit;
  const loaded = await load(jid);
  cache.remember(loaded);
  return loaded;
}

/**
 * How long a connect warm-up waits. The IQ is not aborted, but a result that
 * arrives after this wait is not stored.
 */
export const GROUP_CACHE_WARM_TIMEOUT_MS = 10_000;

interface ParticipatingGroups<T extends CachedGroup> {
  groupMetadata(jid: string): Promise<T>;
  groupFetchAllParticipating(): Promise<Readonly<Record<string, T>>>;
}

interface GroupCacheLog {
  info: (obj: Record<string, unknown>) => void;
  warn?: (obj: Record<string, unknown>) => void;
}

export interface BoundGroupCache<T extends CachedGroup> {
  /** Baileys' group-send callback. A warm cache does not call live groupMetadata. */
  cachedGroupMetadata(jid: string): Promise<T>;
  /** Chat directory. Shares the warm-up's participating-groups fetch. */
  listGroups(): Promise<readonly { id: string; name: string }[]>;
  /**
   * Best-effort fill when the socket opens. Never rejects.
   * A later call on this binding waits for the same attempt.
   */
  warm(): Promise<void>;
  /** Revision captured for the IQ in flight. Undefined when none is running. */
  fetchBaseline(): number | undefined;
}

/**
 * One participating-groups fetch per socket.
 * `warm` and `listGroups` share it. Each group is stored with `remember`
 * unless this socket is no longer current, the warm-up wait already elapsed,
 * or that id was written after the IQ started. An empty or failed fetch is
 * not kept, so a later directory retry can try again. `listGroups` still
 * returns this binding's own list.
 */
export function bindGroupCache<T extends CachedGroup>(
  source: ParticipatingGroups<T>,
  cache: GroupMetadataCache<T>,
  options?: { timeoutMs?: number; log?: GroupCacheLog; stillCurrent?: () => boolean },
): BoundGroupCache<T> {
  const timeoutMs = options?.timeoutMs ?? GROUP_CACHE_WARM_TIMEOUT_MS;
  let current: Promise<Readonly<Record<string, T>>> | undefined;
  let warming: Promise<void> | undefined;
  let fetchBaseline: number | undefined;
  let attempt = 0;
  /** Attempt whose warm-up wait elapsed. A later result from it is not stored. */
  let abandoned = 0;

  const loadParticipating = (): Promise<Readonly<Record<string, T>>> => {
    if (current) return current;
    const attemptId = ++attempt;
    const started = cache.revision();
    fetchBaseline = started;
    const run = new Promise<Readonly<Record<string, T>>>((resolve, reject) => {
      try {
        resolve(source.groupFetchAllParticipating());
      } catch (error) {
        reject(error);
      }
    })
      .then(
        (groups) => {
          try {
            const list = Object.values(groups);
            if (attemptId !== abandoned && options?.stillCurrent?.() !== false) {
              for (const group of list) {
                if (!cache.writtenAfter(group.id, started)) cache.remember(group);
              }
            }
            if (list.length === 0 && current === run) current = undefined;
            return groups;
          } catch (error) {
            if (current === run) current = undefined;
            throw error;
          }
        },
        (error: unknown) => {
          if (current === run) current = undefined;
          throw error;
        },
      )
      .finally(() => {
        if (fetchBaseline === started) fetchBaseline = undefined;
      });
    current = run;
    return run;
  };

  return {
    cachedGroupMetadata(jid) {
      return resolveGroupMetadata(jid, cache, (id) => source.groupMetadata(id));
    },
    async listGroups() {
      const groups = await loadParticipating();
      return Object.values(groups).map((group) => ({
        id: group.id,
        name: group.subject ?? "",
      }));
    },
    fetchBaseline() {
      return fetchBaseline;
    },
    warm() {
      if (warming) return warming;
      let finished = false;
      let reported = false;
      const report = (reason: string): void => {
        if (reported) return;
        reported = true;
        const log = options?.log;
        if (!log) return;
        const entry = { event: "group_cache_warm_failed", reason };
        if (log.warn) log.warn(entry);
        else log.info(entry);
      };
      const run = loadParticipating().then(
        () => {
          finished = true;
        },
        (error: unknown) => {
          finished = true;
          report(failureReason(error, "group cache warm-up failed", []));
        },
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          if (!finished) {
            abandoned = attempt;
            report("timeout");
          }
          resolve();
        }, timeoutMs);
      });
      warming = Promise.race([run, timeout]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      return warming;
    },
  };
}
