import { DatabaseSync } from "node:sqlite";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDir } from "../permissions.js";
import type {
  InboundEdit,
  InboundKind,
  InboundMedia,
  InboundReaction,
  MessageParticipant,
  QuotedMessage,
} from "../sessions/client.js";

export type SavedContactRecordType = "contact" | "mapping";

export interface SavedContactRow {
  recordType: SavedContactRecordType;
  recordKey: string;
  identifiers: string[];
  saved: boolean;
}

export interface StoredMessage {
  account: string;
  chatId: string;
  id: string;
  timestamp: string;
  fromMe: boolean;
  kind: InboundKind;
  sender?: MessageParticipant;
  text?: string;
  quoted?: QuotedMessage;
  mentions?: readonly string[];
  media?: InboundMedia & { path?: string; downloaded?: boolean };
  reaction?: InboundReaction;
  edit?: InboundEdit;
  wakes: boolean;
  held: boolean;
  delivered: boolean;
  batchId?: string;
}

export interface MessageQuery {
  account: string;
  chatId: string;
  limit: number;
  before?: string;
  since?: string;
}

interface MessageRow {
  account: string;
  chat_id: string;
  msg_id: string;
  timestamp: string;
  from_me: number;
  kind: string;
  sender_json: string | null;
  text: string | null;
  quoted_json: string | null;
  mentions_json: string | null;
  media_json: string | null;
  reaction_json: string | null;
  edit_json: string | null;
  wakes: number;
  held: number;
  delivered: number;
  batch_id: string | null;
}

/**
 * SQLite store for messages, the dedup key, and the outbox.
 * `node:sqlite` is the synchronous driver (the plan allows an equivalent of better-sqlite3).
 */
export class BridgeDb {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(private readonly filePath: string) {
    this.db = new DatabaseSync(filePath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.migrate();
    this.ensureColumn("messages", "delivered", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("outbox", "attempts", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("outbox", "wa_message_id", "TEXT");
    this.ensureColumn("outbox", "stanza_state", "TEXT");
    this.ensureColumn("outbox", "retry_count", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("outbox", "retry_deadline", "TEXT");
    this.ensureColumn("outbox", "media_json", "TEXT");
  }

  static async open(dataDir: string): Promise<BridgeDb> {
    await ensurePrivateDir(dataDir);
    const filePath = join(dataDir, "bridge.db");
    const db = new BridgeDb(filePath);
    await chmod(filePath, 0o600);
    return db;
  }

  /** Store or refresh a poll creation. A missing secret does not erase a stored one. */
  upsertPoll(poll: PollRow): void {
    this.db
      .prepare(
        `INSERT INTO polls (
            account, chat_id, poll_id, creator_jid, creator_alt, from_me, created_at,
            name, options_json, selectable_count, message_secret
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (account, chat_id, poll_id) DO UPDATE SET
            creator_jid = COALESCE(excluded.creator_jid, polls.creator_jid),
            creator_alt = COALESCE(excluded.creator_alt, polls.creator_alt),
            name = COALESCE(excluded.name, polls.name),
            options_json = excluded.options_json,
            selectable_count = COALESCE(excluded.selectable_count, polls.selectable_count),
            message_secret = COALESCE(excluded.message_secret, polls.message_secret)`,
      )
      .run(
        poll.account,
        poll.chatId,
        poll.pollId,
        poll.creatorJid ?? null,
        poll.creatorAlt ?? null,
        poll.fromMe ? 1 : 0,
        poll.createdAt,
        poll.name ?? null,
        JSON.stringify(poll.options),
        poll.selectableCount ?? null,
        poll.secret ?? null,
      );
  }

  getPoll(account: string, chatId: string, pollId: string): PollRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM polls WHERE account = ? AND chat_id = ? AND poll_id = ?")
      .get(account, chatId, pollId) as PollDbRow | undefined;
    return row ? pollFromRow(row) : undefined;
  }

  /** Polls newest first. `chatId` limits the list to one chat. */
  listPolls(account: string, chatId?: string, since?: string): PollRow[] {
    const clauses = ["account = ?"];
    const args: string[] = [account];
    if (chatId) {
      clauses.push("chat_id = ?");
      args.push(chatId);
    }
    if (since) {
      clauses.push("created_at >= ?");
      args.push(since);
    }
    const rows = this.db
      .prepare(`SELECT * FROM polls WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC`)
      .all(...args) as unknown as PollDbRow[];
    return rows.map(pollFromRow);
  }

  /**
   * Store the latest vote of one voter on one poll.
   * A vote older than the stored one is ignored. Returns true when the row changed.
   */
  upsertPollVote(vote: PollVoteRow): boolean {
    const existing = this.db
      .prepare(
        "SELECT voted_at FROM poll_votes WHERE account = ? AND chat_id = ? AND poll_id = ? AND voter_jid = ?",
      )
      .get(vote.account, vote.chatId, vote.pollId, vote.voterJid) as
      { voted_at: string } | undefined;
    if (existing && existing.voted_at > vote.votedAt) return false;
    this.db
      .prepare(
        `INSERT INTO poll_votes (
            account, chat_id, poll_id, voter_jid, voter_alt, voter_phone, voter_name,
            vote_msg_id, voted_at, selected_options_json, decrypted, enc_payload, enc_iv, key_participants_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (account, chat_id, poll_id, voter_jid) DO UPDATE SET
            voter_alt = COALESCE(excluded.voter_alt, poll_votes.voter_alt),
            voter_phone = COALESCE(excluded.voter_phone, poll_votes.voter_phone),
            voter_name = COALESCE(excluded.voter_name, poll_votes.voter_name),
            vote_msg_id = excluded.vote_msg_id,
            voted_at = excluded.voted_at,
            selected_options_json = excluded.selected_options_json,
            decrypted = excluded.decrypted,
            enc_payload = excluded.enc_payload,
            enc_iv = excluded.enc_iv,
            key_participants_json = excluded.key_participants_json`,
      )
      .run(
        vote.account,
        vote.chatId,
        vote.pollId,
        vote.voterJid,
        vote.voterAlt ?? null,
        vote.voterPhone ?? null,
        vote.voterName ?? null,
        vote.voteMsgId,
        vote.votedAt,
        vote.selectedOptions ? JSON.stringify(vote.selectedOptions) : null,
        vote.decrypted ? 1 : 0,
        vote.encPayload ?? null,
        vote.encIv ?? null,
        JSON.stringify(vote.keyParticipants ?? []),
      );
    return true;
  }

  listPollVotes(account: string, chatId: string, pollId: string): PollVoteRow[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM poll_votes WHERE account = ? AND chat_id = ? AND poll_id = ? ORDER BY voted_at, voter_jid",
      )
      .all(account, chatId, pollId) as unknown as PollVoteDbRow[];
    return rows.map(voteFromRow);
  }

  /** Votes that could not be decrypted yet, for example because the poll arrived later. */
  pendingPollVotes(account: string, chatId: string, pollId: string): PollVoteRow[] {
    return this.listPollVotes(account, chatId, pollId).filter((vote) => !vote.decrypted);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /** Insert a message and its seen row. A duplicate inserts neither. */
  insertMessage(message: StoredMessage, seenAt: string): { stored: boolean } {
    const existing = this.db
      .prepare("SELECT 1 AS present FROM messages WHERE account = ? AND chat_id = ? AND msg_id = ?")
      .get(message.account, message.chatId, message.id) as { present: number } | undefined;
    if (existing) return { stored: false };
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO messages (
            account, chat_id, msg_id, timestamp, from_me, kind, sender_json, text,
            quoted_json, mentions_json, media_json, reaction_json, edit_json, wakes, held, delivered, batch_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          message.account,
          message.chatId,
          message.id,
          message.timestamp,
          message.fromMe ? 1 : 0,
          message.kind,
          json(message.sender),
          message.text ?? null,
          json(message.quoted),
          json(message.mentions),
          json(message.media),
          json(message.reaction),
          json(message.edit),
          message.wakes ? 1 : 0,
          message.held ? 1 : 0,
          message.delivered ? 1 : 0,
          message.batchId ?? null,
        );
      this.db
        .prepare("INSERT INTO seen (account, chat_id, msg_id, seen_at) VALUES (?, ?, ?, ?)")
        .run(message.account, message.chatId, message.id, seenAt);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { stored: true };
  }

  countMessages(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM messages").get() as {
      count: number;
    };
    return row.count;
  }

  countSeen(account: string, chatId: string, id: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM seen WHERE account = ? AND chat_id = ? AND msg_id = ?",
      )
      .get(account, chatId, id) as { count: number };
    return row.count;
  }

  getMessage(account: string, chatId: string, id: string): StoredMessage | undefined {
    const row = this.db
      .prepare("SELECT * FROM messages WHERE account = ? AND chat_id = ? AND msg_id = ?")
      .get(account, chatId, id) as MessageRow | undefined;
    return row ? mapRow(row) : undefined;
  }

  listMessages(query: MessageQuery): StoredMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE account = ? AND chat_id = ?
           AND (? IS NULL OR timestamp < ?)
           AND (? IS NULL OR timestamp >= ?)
         ORDER BY timestamp DESC
         LIMIT ?`,
      )
      .all(
        query.account,
        query.chatId,
        query.before ?? null,
        query.before ?? null,
        query.since ?? null,
        query.since ?? null,
        query.limit,
      ) as unknown as MessageRow[];
    return rows.map(mapRow);
  }

  /** Up to `limit` stored messages in the chat strictly before `timestamp`, oldest first. */
  contextBefore(
    account: string,
    chatId: string,
    timestamp: string,
    limit: number,
  ): StoredMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE account = ? AND chat_id = ? AND timestamp < ?
         ORDER BY timestamp DESC
         LIMIT ?`,
      )
      .all(account, chatId, timestamp, limit) as unknown as MessageRow[];
    return rows.map(mapRow).reverse();
  }

  /** Record the batch id. Delivery is a separate flag, so a restart can resend the same id. */
  setBatch(account: string, ids: readonly { chatId: string; id: string }[], batchId: string): void {
    const statement = this.db.prepare(
      "UPDATE messages SET batch_id = ? WHERE account = ? AND chat_id = ? AND msg_id = ? AND delivered = 0",
    );
    this.db.exec("BEGIN");
    try {
      for (const item of ids) statement.run(batchId, account, item.chatId, item.id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  markDelivered(batchId: string): void {
    this.db.prepare("UPDATE messages SET delivered = 1, held = 0 WHERE batch_id = ?").run(batchId);
  }

  holdForDigest(account: string, chatId: string, id: string): void {
    this.db
      .prepare(
        "UPDATE messages SET held = 1 WHERE account = ? AND chat_id = ? AND msg_id = ? AND delivered = 0",
      )
      .run(account, chatId, id);
  }

  /** Waking messages saved during Shabbat that have not been given a batch yet. */
  heldWakes(account: string): StoredMessage[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM messages WHERE account = ? AND wakes = 1 AND held = 1 AND delivered = 0 ORDER BY timestamp ASC",
      )
      .all(account) as unknown as MessageRow[];
    return rows.map(mapRow);
  }

  /** Waking messages that were stored while the process was down and never batched. */
  pendingWakes(account: string): StoredMessage[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM messages WHERE account = ? AND wakes = 1 AND held = 0 AND delivered = 0 AND batch_id IS NULL ORDER BY timestamp ASC",
      )
      .all(account) as unknown as MessageRow[];
    return rows.map(mapRow);
  }

  /** Batches that were handed to the webhook and have not succeeded yet. */
  undelivered(account: string): StoredMessage[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM messages WHERE account = ? AND wakes = 1 AND delivered = 0 AND batch_id IS NOT NULL ORDER BY timestamp ASC",
      )
      .all(account) as unknown as MessageRow[];
    return rows.map(mapRow);
  }

  /** Newest message someone else sent. A fromMe echo does not count. */
  lastInboundAt(account: string): string | null {
    const row = this.db
      .prepare("SELECT MAX(timestamp) AS ts FROM messages WHERE account = ? AND from_me = 0")
      .get(account) as { ts: string | null };
    return row.ts;
  }

  /** Fill media metadata on a fromMe row that an earlier echo stored without it. */
  setMessageMedia(
    account: string,
    chatId: string,
    id: string,
    media: NonNullable<StoredMessage["media"]>,
  ): void {
    const current = this.getMessage(account, chatId, id);
    if (!current) return;
    this.db
      .prepare(
        "UPDATE messages SET media_json = ? WHERE account = ? AND chat_id = ? AND msg_id = ?",
      )
      .run(JSON.stringify(media), account, chatId, id);
  }

  setMediaPath(account: string, chatId: string, id: string, path: string): void {
    this.mergeMedia(account, chatId, id, { path, downloaded: true });
  }

  /** Merge media fields. A true view-once or voice flag is never cleared. */
  mergeMedia(
    account: string,
    chatId: string,
    id: string,
    patch: Partial<NonNullable<StoredMessage["media"]>>,
  ): void {
    const current = this.getMessage(account, chatId, id);
    if (!current?.media) return;
    const media = { ...current.media, ...patch };
    if (current.media.viewOnce === true) media.viewOnce = true;
    if (current.media.voice === true) media.voice = true;
    if (current.media.withheld === true) media.withheld = true;
    if (current.media.uninspectable === true) media.uninspectable = true;
    this.db
      .prepare(
        "UPDATE messages SET media_json = ? WHERE account = ? AND chat_id = ? AND msg_id = ?",
      )
      .run(JSON.stringify(media), account, chatId, id);
  }

  clearMediaDownload(account: string, chatId: string, id: string): void {
    const current = this.getMessage(account, chatId, id);
    if (!current?.media) return;
    const media = { ...current.media, downloaded: false };
    delete media.path;
    this.db
      .prepare(
        "UPDATE messages SET media_json = ? WHERE account = ? AND chat_id = ? AND msg_id = ?",
      )
      .run(JSON.stringify(media), account, chatId, id);
  }

  listMediaMessages(account: string): StoredMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE account = ? AND media_json IS NOT NULL")
      .all(account) as unknown as MessageRow[];
    return rows.map(mapRow);
  }

  upsertChat(account: string, chatId: string, name: string | undefined): void {
    this.db
      .prepare(
        `INSERT INTO chats (account, chat_id, name) VALUES (?, ?, ?)
         ON CONFLICT (account, chat_id) DO UPDATE SET name = COALESCE(excluded.name, chats.name)`,
      )
      .run(account, chatId, name ?? null);
  }

  listChats(account: string, query: string): { chatId: string; name: string | null }[] {
    const rows = this.db
      .prepare("SELECT chat_id, name FROM chats WHERE account = ? ORDER BY name, chat_id")
      .all(account) as { chat_id: string; name: string | null }[];
    const needle = query.trim().toLowerCase();
    return rows
      .filter((row) => needle === "" || (row.name ?? row.chat_id).toLowerCase().includes(needle))
      .map((row) => ({ chatId: row.chat_id, name: row.name }));
  }

  insertOutbox(row: OutboxRow): void {
    this.db
      .prepare(
        `INSERT INTO outbox (
          id, account, chat_id, text, reply_to, mentions_json, media_path, media_json, status, created_at, not_before, sent_at, error, attempts
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.account,
        row.chatId,
        row.text ?? null,
        row.replyTo ?? null,
        json(row.mentions),
        row.mediaPath ?? null,
        json(row.mediaJson),
        row.status,
        row.createdAt,
        row.notBefore ?? null,
        row.sentAt ?? null,
        row.error ?? null,
        row.attempts ?? 0,
      );
  }

  updateOutbox(
    id: string,
    patch: Partial<
      Pick<
        OutboxRow,
        | "status"
        | "notBefore"
        | "sentAt"
        | "error"
        | "attempts"
        | "waMessageId"
        | "stanzaState"
        | "retryCount"
        | "retryDeadline"
      >
    >,
  ): void {
    const current = this.getOutbox(id);
    if (!current) return;
    const next = { ...current, ...patch };
    this.db
      .prepare(
        `UPDATE outbox SET status = ?, not_before = ?, sent_at = ?, error = ?, attempts = ?,
         wa_message_id = ?, stanza_state = ?, retry_count = ?, retry_deadline = ? WHERE id = ?`,
      )
      .run(
        next.status,
        next.notBefore ?? null,
        next.sentAt ?? null,
        next.error ?? null,
        next.attempts ?? 0,
        next.waMessageId ?? null,
        next.stanzaState ?? null,
        next.retryCount ?? 0,
        next.retryDeadline ?? null,
        id,
      );
  }

  getOutbox(id: string): OutboxRow | undefined {
    const row = this.db.prepare("SELECT * FROM outbox WHERE id = ?").get(id) as
      OutboxSql | undefined;
    return row ? mapOutbox(row) : undefined;
  }

  listOutbox(status?: string): OutboxRow[] {
    const rows = (status
      ? this.db.prepare("SELECT * FROM outbox WHERE status = ? ORDER BY created_at ASC").all(status)
      : this.db
          .prepare("SELECT * FROM outbox ORDER BY created_at ASC")
          .all()) as unknown as OutboxSql[];
    return rows.map(mapOutbox);
  }

  countOutbox(status: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM outbox WHERE status = ?")
      .get(status) as {
      count: number;
    };
    return row.count;
  }

  lastOutboundAt(): string | null {
    const row = this.db
      .prepare("SELECT MAX(sent_at) AS ts FROM outbox WHERE sent_at IS NOT NULL")
      .get() as { ts: string | null };
    return row.ts;
  }

  /** Replace one account's saved-contact rows. A failure rolls the previous rows back. */
  replaceSavedContacts(account: string, rows: readonly SavedContactRow[]): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM saved_contacts WHERE account = ?").run(account);
      const insert = this.db.prepare(
        `INSERT INTO saved_contacts (account, record_type, record_key, identifiers_json, saved)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const row of rows) {
        insert.run(
          account,
          row.recordType,
          row.recordKey,
          JSON.stringify(row.identifiers),
          row.saved ? 1 : 0,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listSavedContacts(account: string): SavedContactRow[] {
    const rows = this.db
      .prepare(
        `SELECT record_type, record_key, identifiers_json, saved
         FROM saved_contacts WHERE account = ? ORDER BY record_type, record_key`,
      )
      .all(account) as {
      record_type: string;
      record_key: string;
      identifiers_json: string;
      saved: number;
    }[];
    return rows.map((row) => ({
      recordType: row.record_type as SavedContactRecordType,
      recordKey: row.record_key,
      identifiers: JSON.parse(row.identifiers_json) as string[],
      saved: row.saved === 1,
    }));
  }

  /** Mark contact rows whose identifiers overlap `identifiers` as unknown. */
  markSavedContactsUnknown(account: string, identifiers: readonly string[]): void {
    if (identifiers.length === 0) return;
    const wanted = new Set(identifiers);
    const rows = this.listSavedContacts(account);
    this.db.exec("BEGIN");
    try {
      const update = this.db.prepare(
        "UPDATE saved_contacts SET saved = 0 WHERE account = ? AND record_type = ? AND record_key = ?",
      );
      for (const row of rows) {
        if (row.recordType !== "contact") continue;
        if (!row.identifiers.some((id) => wanted.has(id)) && !wanted.has(row.recordKey)) continue;
        update.run(account, row.recordType, row.recordKey);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  clearSavedContacts(account: string): void {
    this.db.prepare("DELETE FROM saved_contacts WHERE account = ?").run(account);
  }

  listWebhookHealth(): WebhookHealthRow[] {
    const rows = this.db.prepare("SELECT * FROM webhook_health").all() as unknown as {
      bot: string;
      failure_started_at: number | null;
      last_failure_at: number | null;
      last_success_at: number | null;
      failures_json: string | null;
    }[];
    return rows.map((row) => ({
      bot: row.bot,
      failureStartedAt: row.failure_started_at ?? undefined,
      lastFailureAt: row.last_failure_at ?? undefined,
      lastSuccessAt: row.last_success_at ?? undefined,
      failures: row.failures_json ? (JSON.parse(row.failures_json) as number[]) : [],
    }));
  }

  saveWebhookHealth(row: WebhookHealthRow): void {
    if (this.closed) return;
    this.db
      .prepare(
        `INSERT INTO webhook_health (bot, failure_started_at, last_failure_at, last_success_at, failures_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (bot) DO UPDATE SET
           failure_started_at = excluded.failure_started_at,
           last_failure_at = excluded.last_failure_at,
           last_success_at = excluded.last_success_at,
           failures_json = excluded.failures_json`,
      )
      .run(
        row.bot,
        row.failureStartedAt ?? null,
        row.lastFailureAt ?? null,
        row.lastSuccessAt ?? null,
        JSON.stringify(row.failures),
      );
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as {
      name: string;
    }[];
    if (columns.some((item) => item.name === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        account TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        from_me INTEGER NOT NULL,
        kind TEXT NOT NULL,
        sender_json TEXT,
        text TEXT,
        quoted_json TEXT,
        mentions_json TEXT,
        media_json TEXT,
        reaction_json TEXT,
        edit_json TEXT,
        wakes INTEGER NOT NULL,
        held INTEGER NOT NULL DEFAULT 0,
        delivered INTEGER NOT NULL DEFAULT 0,
        batch_id TEXT,
        PRIMARY KEY (account, chat_id, msg_id)
      );
      CREATE TABLE IF NOT EXISTS seen (
        account TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        seen_at TEXT NOT NULL,
        PRIMARY KEY (account, chat_id, msg_id)
      );
      CREATE TABLE IF NOT EXISTS chats (
        account TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        name TEXT,
        PRIMARY KEY (account, chat_id)
      );
      CREATE TABLE IF NOT EXISTS webhook_health (
        bot TEXT PRIMARY KEY,
        failure_started_at INTEGER,
        last_failure_at INTEGER,
        last_success_at INTEGER,
        failures_json TEXT
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        text TEXT,
        reply_to TEXT,
        mentions_json TEXT,
        media_path TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        not_before TEXT,
        sent_at TEXT,
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        wa_message_id TEXT,
        stanza_state TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        retry_deadline TEXT
      );
      CREATE TABLE IF NOT EXISTS polls (
        account TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        poll_id TEXT NOT NULL,
        creator_jid TEXT,
        creator_alt TEXT,
        from_me INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        name TEXT,
        options_json TEXT NOT NULL,
        selectable_count INTEGER,
        message_secret TEXT,
        PRIMARY KEY (account, chat_id, poll_id)
      );
      CREATE TABLE IF NOT EXISTS poll_votes (
        account TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        poll_id TEXT NOT NULL,
        voter_jid TEXT NOT NULL,
        voter_alt TEXT,
        voter_phone TEXT,
        voter_name TEXT,
        vote_msg_id TEXT NOT NULL,
        voted_at TEXT NOT NULL,
        selected_options_json TEXT,
        decrypted INTEGER NOT NULL DEFAULT 0,
        enc_payload BLOB,
        enc_iv BLOB,
        key_participants_json TEXT,
        PRIMARY KEY (account, chat_id, poll_id, voter_jid)
      );
      CREATE TABLE IF NOT EXISTS saved_contacts (
        account TEXT NOT NULL,
        record_type TEXT NOT NULL,
        record_key TEXT NOT NULL,
        identifiers_json TEXT NOT NULL,
        saved INTEGER NOT NULL,
        PRIMARY KEY (account, record_type, record_key)
      );
    `);
  }
}

export interface WebhookHealthRow {
  bot: string;
  failureStartedAt?: number;
  lastFailureAt?: number;
  lastSuccessAt?: number;
  failures: number[];
}

export type OutboxStatus =
  | "queued"
  | "held_shabbat"
  | "sending"
  | "retrying"
  | "sent"
  | "unconfirmed"
  | "failed"
  | "cancelled";

/** `clear` means no message stanza was written. `handed` means one may have been. */
export type StanzaState = "clear" | "handed";

export interface OutboxMediaMeta {
  kind: string;
  mimetype: string;
  size: number;
  filename?: string;
}

export interface OutboxRow {
  id: string;
  account: string;
  chatId: string;
  text?: string;
  replyTo?: string;
  mentions?: readonly string[];
  mediaPath?: string;
  /** Outbound file metadata. Absent on text rows and on rows stored before this column. */
  mediaJson?: OutboxMediaMeta;
  status: OutboxStatus;
  createdAt: string;
  notBefore?: string;
  sentAt?: string;
  error?: string;
  /** Transient tries before sendMessage. Stored so a restart does not start the pair over. */
  attempts?: number;
  /** WhatsApp message id minted for this row. A retry sends this same id. */
  waMessageId?: string;
  /** Set once the attempt can be classed. Null until then. */
  stanzaState?: StanzaState;
  /** Automatic same-id retries. This is not `attempts`. */
  retryCount?: number;
  /** Absolute time when a `retrying` row expires, before quiet-window pauses. */
  retryDeadline?: string;
}

interface OutboxSql {
  id: string;
  account: string;
  chat_id: string;
  text: string | null;
  reply_to: string | null;
  mentions_json: string | null;
  media_path: string | null;
  media_json: string | null;
  status: string;
  created_at: string;
  not_before: string | null;
  sent_at: string | null;
  error: string | null;
  attempts: number | null;
  wa_message_id: string | null;
  stanza_state: string | null;
  retry_count: number | null;
  retry_deadline: string | null;
}

function json(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

function parseJson<T>(value: string | null): T | undefined {
  if (value === null) return undefined;
  return JSON.parse(value) as T;
}

function mapRow(row: MessageRow): StoredMessage {
  const message: StoredMessage = {
    account: row.account,
    chatId: row.chat_id,
    id: row.msg_id,
    timestamp: row.timestamp,
    fromMe: row.from_me === 1,
    kind: row.kind as InboundKind,
    wakes: row.wakes === 1,
    held: row.held === 1,
    delivered: row.delivered === 1,
  };
  const sender = parseJson<MessageParticipant>(row.sender_json);
  const quoted = parseJson<QuotedMessage>(row.quoted_json);
  const mentions = parseJson<string[]>(row.mentions_json);
  const media = parseJson<StoredMessage["media"]>(row.media_json);
  const reaction = parseJson<InboundReaction>(row.reaction_json);
  const edit = parseJson<InboundEdit>(row.edit_json);
  if (sender) message.sender = sender;
  if (row.text !== null) message.text = row.text;
  if (quoted) message.quoted = quoted;
  if (mentions) message.mentions = mentions;
  if (media) message.media = media;
  if (reaction) message.reaction = reaction;
  if (edit) message.edit = edit;
  if (row.batch_id) message.batchId = row.batch_id;
  return message;
}

function mapOutbox(row: OutboxSql): OutboxRow {
  const item: OutboxRow = {
    id: row.id,
    account: row.account,
    chatId: row.chat_id,
    status: row.status as OutboxStatus,
    createdAt: row.created_at,
  };
  if (row.text !== null) item.text = row.text;
  if (row.reply_to !== null) item.replyTo = row.reply_to;
  const mentions = parseJson<string[]>(row.mentions_json);
  if (mentions) item.mentions = mentions;
  if (row.media_path !== null) item.mediaPath = row.media_path;
  const mediaJson = parseJson<OutboxMediaMeta>(row.media_json);
  if (mediaJson) item.mediaJson = mediaJson;
  if (row.not_before !== null) item.notBefore = row.not_before;
  if (row.sent_at !== null) item.sentAt = row.sent_at;
  if (row.error !== null) item.error = row.error;
  if (row.attempts) item.attempts = row.attempts;
  if (row.wa_message_id) item.waMessageId = row.wa_message_id;
  if (row.stanza_state === "clear" || row.stanza_state === "handed") {
    item.stanzaState = row.stanza_state;
  }
  if (typeof row.retry_count === "number") item.retryCount = row.retry_count;
  if (row.retry_deadline) item.retryDeadline = row.retry_deadline;
  return item;
}

export interface PollRow {
  account: string;
  chatId: string;
  pollId: string;
  creatorJid?: string;
  creatorAlt?: string;
  fromMe: boolean;
  createdAt: string;
  name?: string;
  options: string[];
  selectableCount?: number;
  /** Base64 message secret. Internal: used to decrypt votes, never sent by the API. */
  secret?: string;
}

export interface PollVoteRow {
  account: string;
  chatId: string;
  pollId: string;
  voterJid: string;
  voterAlt?: string;
  voterPhone?: string;
  voterName?: string;
  voteMsgId: string;
  votedAt: string;
  /** Option names. An empty list means the voter removed the vote. Absent until decrypted. */
  selectedOptions?: string[];
  decrypted: boolean;
  encPayload?: Uint8Array;
  encIv?: Uint8Array;
  keyParticipants?: string[];
}

interface PollDbRow {
  account: string;
  chat_id: string;
  poll_id: string;
  creator_jid: string | null;
  creator_alt: string | null;
  from_me: number;
  created_at: string;
  name: string | null;
  options_json: string;
  selectable_count: number | null;
  message_secret: string | null;
}

interface PollVoteDbRow {
  account: string;
  chat_id: string;
  poll_id: string;
  voter_jid: string;
  voter_alt: string | null;
  voter_phone: string | null;
  voter_name: string | null;
  vote_msg_id: string;
  voted_at: string;
  selected_options_json: string | null;
  decrypted: number;
  enc_payload: Uint8Array | null;
  enc_iv: Uint8Array | null;
  key_participants_json: string | null;
}

function pollFromRow(row: PollDbRow): PollRow {
  const poll: PollRow = {
    account: row.account,
    chatId: row.chat_id,
    pollId: row.poll_id,
    fromMe: row.from_me === 1,
    createdAt: row.created_at,
    options: JSON.parse(row.options_json) as string[],
  };
  if (row.creator_jid) poll.creatorJid = row.creator_jid;
  if (row.creator_alt) poll.creatorAlt = row.creator_alt;
  if (row.name !== null) poll.name = row.name;
  if (row.selectable_count !== null) poll.selectableCount = row.selectable_count;
  if (row.message_secret) poll.secret = row.message_secret;
  return poll;
}

function voteFromRow(row: PollVoteDbRow): PollVoteRow {
  const vote: PollVoteRow = {
    account: row.account,
    chatId: row.chat_id,
    pollId: row.poll_id,
    voterJid: row.voter_jid,
    voteMsgId: row.vote_msg_id,
    votedAt: row.voted_at,
    decrypted: row.decrypted === 1,
  };
  if (row.voter_alt) vote.voterAlt = row.voter_alt;
  if (row.voter_phone) vote.voterPhone = row.voter_phone;
  if (row.voter_name) vote.voterName = row.voter_name;
  if (row.selected_options_json !== null)
    vote.selectedOptions = JSON.parse(row.selected_options_json) as string[];
  if (row.enc_payload) vote.encPayload = row.enc_payload;
  if (row.enc_iv) vote.encIv = row.enc_iv;
  if (row.key_participants_json)
    vote.keyParticipants = JSON.parse(row.key_participants_json) as string[];
  return vote;
}
