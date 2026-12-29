import type { SavedContactRow } from "../storage/db.js";

const USER_ID = /^(\d+)(?::\d+)?@(s\.whatsapp\.net|c\.us|lid)$/;

/**
 * Normalize a WhatsApp user identifier.
 * Device suffixes are removed. `c.us` becomes `s.whatsapp.net`.
 * Phone and LID namespaces stay distinct.
 */
export function normalizeUserId(value: string): string | undefined {
  const trimmed = value.trim();
  const match = USER_ID.exec(trimmed);
  if (!match) return undefined;
  const user = match[1];
  const domain = match[2] === "lid" ? "lid" : "s.whatsapp.net";
  if (!user) return undefined;
  return `${user}@${domain}`;
}

export function normalizeUserIds(values: readonly string[]): string[] {
  const ids = new Set<string>();
  for (const value of values) {
    const normalized = normalizeUserId(value);
    if (normalized) ids.add(normalized);
  }
  return [...ids];
}

/**
 * In-memory view of one process's saved-contact rows.
 * Persistence stays in {@link BridgeDb}. Lookup errors fail closed.
 */
export class ContactStore {
  private readonly byAccount = new Map<string, SavedContactRow[]>();
  private readFailed = false;

  replace(account: string, rows: readonly SavedContactRow[]): void {
    this.byAccount.set(
      account,
      rows.map((row) => ({
        recordType: row.recordType,
        recordKey: row.recordKey,
        identifiers: [...row.identifiers],
        saved: row.saved,
      })),
    );
    this.readFailed = false;
  }

  markUnknown(account: string, identifiers: readonly string[]): void {
    const wanted = new Set(identifiers);
    const rows = this.byAccount.get(account);
    if (!rows) return;
    for (const row of rows) {
      if (row.recordType !== "contact") continue;
      if (row.identifiers.some((id) => wanted.has(id)) || wanted.has(row.recordKey)) {
        row.saved = false;
      }
    }
  }

  clear(account: string): void {
    this.byAccount.delete(account);
  }

  failReads(): void {
    this.readFailed = true;
  }

  list(account: string): SavedContactRow[] {
    if (this.readFailed) throw new Error("contact store read failed");
    return (this.byAccount.get(account) ?? []).map((row) => ({
      recordType: row.recordType,
      recordKey: row.recordKey,
      identifiers: [...row.identifiers],
      saved: row.saved,
    }));
  }

  /** True only when a saved contact row shares one of the given identifiers. */
  isKnown(account: string, identifiers: readonly string[]): boolean {
    try {
      if (this.readFailed) return false;
      const wanted = new Set(identifiers);
      if (wanted.size === 0) return false;
      for (const row of this.byAccount.get(account) ?? []) {
        if (row.recordType !== "contact" || !row.saved) continue;
        if (row.identifiers.some((id) => wanted.has(id)) || wanted.has(row.recordKey)) return true;
      }
      return false;
    } catch {
      return false;
    }
  }
}
