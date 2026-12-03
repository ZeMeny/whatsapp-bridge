/**
 * Group metadata kept so a later send can skip Baileys' live `groupMetadata` IQ.
 * A hit must include participants. Baileys treats that array as fresh enough to
 * skip the query. A miss returns undefined and the caller loads it once.
 * Types stay structural so this file does not import Baileys.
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

  get(jid: string): T | undefined {
    const found = this.byId.get(jid);
    if (!found || !Array.isArray(found.participants) || found.participants.length === 0) {
      return undefined;
    }
    return found;
  }

  remember(metadata: T): void {
    if (!metadata.id || !Array.isArray(metadata.participants)) return;
    this.byId.set(metadata.id, metadata);
  }

  applyUpdate(update: Partial<T> & { id?: string }): void {
    const id = update.id;
    if (!id) return;
    const current = this.byId.get(id);
    if (!current) {
      if (Array.isArray(update.participants) && update.participants.length > 0) {
        this.byId.set(id, update as T);
      }
      return;
    }
    const participants = Array.isArray(update.participants)
      ? update.participants
      : current.participants;
    this.byId.set(id, { ...current, ...update, id, participants });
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
  }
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
