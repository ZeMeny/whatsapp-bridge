import type { BridgeDb, PollRow, PollVoteRow } from "../storage/db.js";
import type { PollRawMessage } from "./polls.js";
import {
  decryptVote,
  mapOptionHashes,
  readPollCreation,
  readPollVote,
  uniqueJids,
  type PollVoteUpdate,
} from "./polls.js";

export interface PollStoreOptions {
  db: BridgeDb;
  account: string;
  /** JIDs and LIDs of this account, for polls and votes sent by this account. */
  selfIds: () => readonly string[];
  /** Phone JID for a LID, from the stored lid-mapping only. */
  pnForLid?: (lid: string) => string | undefined;
}

function phoneOf(jid: string | undefined): string | undefined {
  if (!jid) return undefined;
  const [user, server] = jid.split("@");
  if (!user || (server !== "s.whatsapp.net" && server !== "c.us")) return undefined;
  const digits = user.split(":")[0];
  return digits && /^\d+$/.test(digits) ? `+${digits}` : undefined;
}

function lidUser(jid: string | undefined): string | undefined {
  if (!jid || !jid.endsWith("@lid")) return undefined;
  const user = jid.slice(0, -"@lid".length).split(":")[0] ?? "";
  return /^\d+$/.test(user) ? user : undefined;
}

/** Records poll creations and decrypts poll votes into `polls` and `poll_votes`. */
export class PollStore {
  constructor(private readonly options: PollStoreOptions) {}

  /** Handle one raw message. Returns what was recorded, for logging without content. */
  handle(raw: PollRawMessage): "poll" | "vote" | undefined {
    const creation = readPollCreation(raw);
    if (creation) {
      const row: PollRow = {
        account: this.options.account,
        chatId: creation.chatId,
        pollId: creation.pollId,
        fromMe: creation.fromMe,
        createdAt: creation.createdAt,
        options: creation.options,
      };
      if (creation.creatorJid) row.creatorJid = creation.creatorJid;
      if (creation.creatorAlt) row.creatorAlt = creation.creatorAlt;
      if (creation.name !== undefined) row.name = creation.name;
      if (creation.selectableCount !== undefined) row.selectableCount = creation.selectableCount;
      if (creation.secret) row.secret = creation.secret;
      this.options.db.upsertPoll(row);
      this.retryPending(creation.chatId, creation.pollId);
      return "poll";
    }
    const vote = readPollVote(raw);
    if (vote) {
      this.recordVote(vote);
      return "vote";
    }
    return undefined;
  }

  private phoneFor(jid: string | undefined, alt: string | undefined): string | undefined {
    const direct = phoneOf(alt) ?? phoneOf(jid);
    if (direct) return direct;
    const lid = lidUser(jid) ?? lidUser(alt);
    if (!lid || !this.options.pnForLid) return undefined;
    return phoneOf(this.options.pnForLid(`${lid}@lid`));
  }

  private recordVote(vote: PollVoteUpdate): void {
    const self = this.options.selfIds();
    const voterJid = vote.fromMe
      ? (self[0] ?? "me")
      : (vote.voterJid ?? vote.voterAlt ?? "unknown");
    const row: PollVoteRow = {
      account: this.options.account,
      chatId: vote.chatId,
      pollId: vote.pollId,
      voterJid,
      voteMsgId: vote.voteMsgId,
      votedAt: vote.votedAt,
      decrypted: false,
      encPayload: vote.encPayload,
      encIv: vote.encIv,
      keyParticipants: vote.keyParticipants,
    };
    if (vote.voterAlt) row.voterAlt = vote.voterAlt;
    const phone = vote.fromMe
      ? phoneOf(self.find((id) => phoneOf(id)))
      : this.phoneFor(vote.voterJid, vote.voterAlt);
    if (phone) row.voterPhone = phone;
    if (vote.voterName) row.voterName = vote.voterName;
    this.decryptInto(row, vote.fromMe);
    this.options.db.upsertPollVote(row);
  }

  private decryptInto(row: PollVoteRow, voterIsSelf: boolean): void {
    const poll = this.options.db.getPoll(row.account, row.chatId, row.pollId);
    if (!poll?.secret || !row.encPayload || !row.encIv) return;
    const self = this.options.selfIds();
    const creators = uniqueJids([
      poll.creatorJid,
      poll.creatorAlt,
      ...(poll.fromMe ? self : []),
      ...(row.keyParticipants ?? []),
      ...self,
    ]);
    const voters = uniqueJids([
      row.voterJid,
      row.voterAlt,
      row.voterPhone ? `${row.voterPhone.slice(1)}@s.whatsapp.net` : undefined,
      ...(voterIsSelf ? self : []),
    ]);
    const selected = decryptVote(
      { encPayload: row.encPayload, encIv: row.encIv },
      row.pollId,
      poll.secret,
      creators,
      voters,
    );
    if (!selected) return;
    row.selectedOptions = mapOptionHashes(selected, poll.options);
    row.decrypted = true;
  }

  private retryPending(chatId: string, pollId: string): void {
    const self = this.options.selfIds();
    for (const pending of this.options.db.pendingPollVotes(this.options.account, chatId, pollId)) {
      const voterIsSelf = self.some(
        (id) => uniqueJids([id])[0] === uniqueJids([pending.voterJid])[0],
      );
      this.decryptInto(pending, voterIsSelf);
      if (pending.decrypted) this.options.db.upsertPollVote(pending);
    }
  }
}
