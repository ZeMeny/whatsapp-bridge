import type { Clock } from "../clock.js";
import type {
  ConnectionReason,
  ConnectionState,
  ContactUpsert,
  SavedContactSnapshot,
  Unsubscribe,
  WhatsAppClient,
} from "../sessions/client.js";
import type { BridgeDb, SavedContactRow } from "../storage/db.js";
import { ContactStore, normalizeUserId, normalizeUserIds } from "./store.js";

const REFRESH_MS = 15 * 60 * 1000;
const COALESCE_MS = 5_000;
const RETRY_MS = 60_000;

export interface ContactSyncLog {
  warn?: (obj: Record<string, unknown>) => void;
}

/**
 * Background saved-contact refresh.
 * Classification stays unavailable until a full sync succeeds on the current connection.
 */
export class ContactSync {
  private generation = 0;
  private available = false;
  private closed = false;
  private connected = false;
  private running = false;
  private followUp = false;
  private retryPending = false;
  private lastCoalescedAt = 0;
  private cancelPeriodic: (() => void) | undefined;
  private cancelCoalesce: (() => void) | undefined;
  private cancelRetry: (() => void) | undefined;
  private unsubscribeContacts: Unsubscribe | undefined;
  private readonly invalidated = new Set<string>();
  private invalidationEpoch = 0;
  private clearFailed = false;

  constructor(
    private readonly options: {
      account: string;
      db: BridgeDb;
      store: ContactStore;
      client: WhatsAppClient;
      clock: Clock;
      log?: ContactSyncLog;
    },
  ) {}

  start(): void {
    this.available = false;
    this.unsubscribeContacts = this.options.client.onContactsUpsert?.((contacts) => {
      this.onContactsUpsert(contacts);
    });
    this.restorePersisted();
  }

  onConnection(update: { state: ConnectionState; reason?: ConnectionReason }): void {
    if (this.closed) return;
    if (update.state === "connected") {
      this.generation += 1;
      this.connected = true;
      this.available = false;
      this.invalidated.clear();
      void this.runSync();
      this.armPeriodic();
      return;
    }
    this.connected = false;
    this.available = false;
    this.clearTimers();
    if (update.state === "needs_relink" && update.reason === "logged_out") {
      this.invalidateAndClear();
    }
  }

  isAvailable(): boolean {
    return this.available && !this.clearFailed && !this.closed;
  }

  senderKnown(identifiers: readonly string[]): boolean {
    if (!this.isAvailable()) return false;
    try {
      return this.options.store.isKnown(this.options.account, identifiers);
    } catch {
      return false;
    }
  }

  listRows(account: string) {
    if (!this.isAvailable()) return [];
    return this.options.store.list(account);
  }

  /** Logout or relink. Clears persisted contacts before another account can use them. */
  invalidateAndClear(): void {
    this.generation += 1;
    this.available = false;
    this.connected = false;
    this.followUp = false;
    this.invalidated.clear();
    this.clearTimers();
    this.options.store.clear(this.options.account);
    try {
      this.options.db.clearSavedContacts(this.options.account);
      this.clearFailed = false;
    } catch {
      this.clearFailed = true;
      this.options.store.failReads();
      throw new Error("contact store clear failed");
    }
  }

  close(): void {
    this.closed = true;
    this.available = false;
    this.connected = false;
    this.clearTimers();
    this.unsubscribeContacts?.();
    this.unsubscribeContacts = undefined;
  }

  private restorePersisted(): void {
    try {
      this.options.store.replace(
        this.options.account,
        this.options.db.listSavedContacts(this.options.account),
      );
    } catch {
      this.options.store.failReads();
    }
    this.available = false;
  }

  private onContactsUpsert(contacts: readonly ContactUpsert[]): void {
    if (this.closed) return;
    for (const contact of contacts) {
      const name = contact.name?.trim() ?? "";
      if (name !== "") continue;
      const ids = normalizeUserIds(
        [contact.id, contact.lid, contact.phoneNumber].filter(
          (value): value is string => typeof value === "string",
        ),
      );
      if (ids.length === 0) continue;
      this.invalidationEpoch += 1;
      for (const id of ids) this.invalidated.add(id);
      try {
        this.options.db.markSavedContactsUnknown(this.options.account, ids);
        this.options.store.markUnknown(this.options.account, ids);
      } catch {
        this.available = false;
        this.options.log?.warn?.({ event: "contact_sync_failed", reason: "invalidate" });
      }
    }
    this.scheduleCoalesced();
  }

  private scheduleCoalesced(): void {
    if (this.closed || !this.connected) return;
    const now = this.options.clock.now();
    const wait = Math.max(0, this.lastCoalescedAt + COALESCE_MS - now);
    if (this.running) {
      this.followUp = true;
      return;
    }
    this.cancelCoalesce?.();
    if (wait === 0) {
      this.lastCoalescedAt = this.options.clock.now();
      void this.runSync();
      return;
    }
    this.cancelCoalesce = this.options.clock.setTimer(() => {
      this.cancelCoalesce = undefined;
      this.lastCoalescedAt = this.options.clock.now();
      void this.runSync();
    }, wait);
  }

  private armPeriodic(): void {
    this.cancelPeriodic?.();
    this.cancelPeriodic = this.options.clock.setTimer(() => {
      this.cancelPeriodic = undefined;
      void this.runSync();
      if (this.connected && !this.closed) this.armPeriodic();
    }, REFRESH_MS);
  }

  private async runSync(): Promise<void> {
    if (this.closed || !this.connected) return;
    if (this.running) {
      this.followUp = true;
      return;
    }
    const read = this.options.client.readContactSnapshot;
    if (!read) {
      this.fail("unavailable");
      return;
    }
    this.running = true;
    this.lastCoalescedAt = this.options.clock.now();
    const generation = this.generation;
    const startedEpoch = this.invalidationEpoch;
    try {
      const snapshot = await read.call(this.options.client);
      if (this.closed || generation !== this.generation || !this.connected) return;
      this.applySnapshot(snapshot, startedEpoch);
      this.available = !this.clearFailed;
      this.retryPending = false;
      this.cancelRetry?.();
      this.cancelRetry = undefined;
    } catch {
      if (this.closed || generation !== this.generation) return;
      this.fail("refresh");
    } finally {
      this.running = false;
      if (this.followUp && this.connected && !this.closed) {
        this.followUp = false;
        this.scheduleCoalesced();
      }
    }
  }

  private applySnapshot(snapshot: readonly SavedContactSnapshot[], startedEpoch: number): void {
    const rows: SavedContactRow[] = [];
    const stale = startedEpoch !== this.invalidationEpoch;
    for (const contact of snapshot) {
      const id = normalizeUserId(contact.id);
      if (!id) continue;
      const identifiers = normalizeUserIds([id, ...contact.identifiers]);
      const blocked = stale && identifiers.some((item) => this.invalidated.has(item));
      const row: SavedContactRow = {
        recordType: "contact",
        recordKey: id,
        identifiers,
        saved: contact.saved && !blocked,
      };
      rows.push(row);
      if (contact.lidJid && contact.pnJid) {
        const lid = normalizeUserId(contact.lidJid);
        const pn = normalizeUserId(contact.pnJid);
        if (lid && pn) {
          rows.push({
            recordType: "mapping",
            recordKey: pn,
            identifiers: [pn, lid],
            saved: false,
          });
        }
      }
    }
    this.options.db.replaceSavedContacts(this.options.account, rows);
    this.options.store.replace(this.options.account, rows);
    if (!stale) this.invalidated.clear();
  }

  private fail(reason: string): void {
    this.available = false;
    this.options.log?.warn?.({ event: "contact_sync_failed", reason });
    if (this.retryPending || this.closed || !this.connected) return;
    this.retryPending = true;
    this.cancelRetry?.();
    this.cancelRetry = this.options.clock.setTimer(() => {
      this.cancelRetry = undefined;
      this.retryPending = false;
      void this.runSync();
    }, RETRY_MS);
  }

  private clearTimers(): void {
    this.cancelPeriodic?.();
    this.cancelCoalesce?.();
    this.cancelRetry?.();
    this.cancelPeriodic = undefined;
    this.cancelCoalesce = undefined;
    this.cancelRetry = undefined;
  }
}
