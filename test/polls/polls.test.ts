import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { proto } from "baileys";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeDb } from "../../src/storage/db.js";
import {
  isPollTraffic,
  optionHash,
  readPollCreation,
  readPollVote,
} from "../../src/polls/polls.js";
import { PollStore } from "../../src/polls/store.js";
import { cleanupDirs, tempDir } from "../helpers.js";

afterEach(cleanupDirs);

const GROUP = "120363000000000001@g.us";
const ME = "972500000000@s.whatsapp.net";
const ME_LID = "111111111111111@lid";
const VOTER_LID = "222222222222222@lid";
const VOTER_PN = "972500000001@s.whatsapp.net";
const OPTIONS = ["Coming", "Not coming", "Not sure"];

function hmac(buffer: Uint8Array, key: Uint8Array): Buffer {
  return createHmac("sha256", key).update(buffer).digest();
}

/** Encrypt a vote the way a WhatsApp client does, mirroring Baileys decryptPollVote. */
function encryptVote(
  choices: string[],
  secret: Uint8Array,
  pollId: string,
  creator: string,
  voter: string,
): { encPayload: Uint8Array; encIv: Uint8Array } {
  const plain = proto.Message.PollVoteMessage.encode({
    selectedOptions: choices.map((choice) => Buffer.from(optionHash(choice), "hex")),
  }).finish();
  const sign = Buffer.concat([
    Buffer.from(pollId),
    Buffer.from(creator),
    Buffer.from(voter),
    Buffer.from("Poll Vote"),
    new Uint8Array([1]),
  ]);
  const key0 = hmac(secret, new Uint8Array(32));
  const decKey = hmac(sign, key0);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", decKey, iv);
  cipher.setAAD(Buffer.from(pollId + "\u0000" + voter));
  const enc = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return { encPayload: enc, encIv: iv };
}

function creation(key: string, extra: Record<string, unknown> = {}, secret?: Uint8Array) {
  const poll = {
    name: "Shabbat?",
    options: OPTIONS.map((optionName) => ({ optionName })),
    selectableOptionsCount: 1,
  };
  const message: Record<string, unknown> =
    key === "pollCreationMessageV4"
      ? { pollCreationMessageV4: { message: { pollCreationMessageV3: poll } } }
      : { [key]: poll };
  const holder =
    key === "pollCreationMessageV4"
      ? ((message.pollCreationMessageV4 as Record<string, unknown>).message as Record<
          string,
          unknown
        >)
      : message;
  if (secret) holder.messageContextInfo = { messageSecret: secret };
  return {
    key: { remoteJid: GROUP, id: "POLL1", fromMe: true, participant: ME_LID },
    messageTimestamp: 1798700000,
    message,
    ...extra,
  };
}

function voteMessage(
  enc: { encPayload: Uint8Array; encIv: Uint8Array },
  id: string,
  timestamp: number,
  fromMe = false,
) {
  return {
    key: fromMe
      ? { remoteJid: GROUP, id, fromMe: true, participant: ME_LID }
      : {
          remoteJid: GROUP,
          id,
          fromMe: false,
          participant: VOTER_LID,
          participantAlt: VOTER_PN,
        },
    messageTimestamp: timestamp,
    pushName: fromMe ? undefined : "Voter",
    message: {
      pollUpdateMessage: {
        pollCreationMessageKey: { remoteJid: GROUP, id: "POLL1", fromMe: true },
        vote: enc,
      },
    },
  };
}

describe("poll parsing", () => {
  for (const key of [
    "pollCreationMessage",
    "pollCreationMessageV2",
    "pollCreationMessageV3",
    "pollCreationMessageV4",
  ]) {
    it("reads a poll creation from " + key, () => {
      const secret = randomBytes(32);
      const raw = creation(key, {}, secret);
      expect(isPollTraffic(raw)).toBe(true);
      const poll = readPollCreation(raw);
      expect(poll?.pollId).toBe("POLL1");
      expect(poll?.name).toBe("Shabbat?");
      expect(poll?.options).toEqual(OPTIONS);
      expect(poll?.selectableCount).toBe(1);
      expect(poll?.secret).toBe(secret.toString("base64"));
      expect(poll?.fromMe).toBe(true);
    });
  }

  it("reads a poll vote inside an ephemeral wrapper", () => {
    const enc = { encPayload: randomBytes(20), encIv: randomBytes(12) };
    const inner = voteMessage(enc, "VOTE1", 1798700100);
    const raw = {
      ...inner,
      message: { ephemeralMessage: { message: inner.message } },
    };
    const vote = readPollVote(raw);
    expect(vote?.pollId).toBe("POLL1");
    expect(vote?.voterJid).toBe(VOTER_LID);
    expect(vote?.voterAlt).toBe(VOTER_PN);
    expect(vote?.voterName).toBe("Voter");
  });

  it("ignores ordinary messages", () => {
    expect(
      isPollTraffic({ key: { remoteJid: GROUP, id: "X" }, message: { conversation: "hi" } }),
    ).toBe(false);
  });
});

describe("poll store", () => {
  async function setup() {
    const dir = await tempDir();
    const db = await BridgeDb.open(dir);
    const store = new PollStore({ db, account: "main", selfIds: () => [ME, ME_LID] });
    return { db, store, dir };
  }

  it("stores a poll and decrypts votes, keeping the latest vote per voter", async () => {
    const { db, store } = await setup();
    const secret = randomBytes(32);
    expect(store.handle(creation("pollCreationMessageV3", {}, secret))).toBe("poll");
    const first = encryptVote(["Not sure"], secret, "POLL1", ME_LID, VOTER_LID);
    expect(store.handle(voteMessage(first, "VOTE1", 1798700100))).toBe("vote");
    let votes = db.listPollVotes("main", GROUP, "POLL1");
    expect(votes).toHaveLength(1);
    expect(votes[0]?.selectedOptions).toEqual(["Not sure"]);
    expect(votes[0]?.voterPhone).toBe("+972500000001");

    const changed = encryptVote(["Coming"], secret, "POLL1", ME, VOTER_PN);
    store.handle(voteMessage(changed, "VOTE2", 1798700200));
    votes = db.listPollVotes("main", GROUP, "POLL1");
    expect(votes).toHaveLength(1);
    expect(votes[0]?.selectedOptions).toEqual(["Coming"]);

    const stale = encryptVote(["Not coming"], secret, "POLL1", ME_LID, VOTER_LID);
    store.handle(voteMessage(stale, "VOTE0", 1798700050));
    expect(db.listPollVotes("main", GROUP, "POLL1")[0]?.selectedOptions).toEqual(["Coming"]);

    const removed = encryptVote([], secret, "POLL1", ME_LID, VOTER_LID);
    store.handle(voteMessage(removed, "VOTE3", 1798700300));
    expect(db.listPollVotes("main", GROUP, "POLL1")[0]?.selectedOptions).toEqual([]);
    db.close();
  });

  it("decrypts a vote cast by this account and a vote that arrived before its poll", async () => {
    const { db, store } = await setup();
    const secret = randomBytes(32);
    const early = encryptVote(["Coming"], secret, "POLL1", ME_LID, VOTER_LID);
    store.handle(voteMessage(early, "VOTE1", 1798700100));
    expect(db.listPollVotes("main", GROUP, "POLL1")[0]?.decrypted).toBe(false);
    store.handle(creation("pollCreationMessage", {}, secret));
    expect(db.listPollVotes("main", GROUP, "POLL1")[0]?.selectedOptions).toEqual(["Coming"]);

    const own = encryptVote(["Not coming"], secret, "POLL1", ME, ME);
    store.handle(voteMessage(own, "VOTE2", 1798700200, true));
    const mine = db.listPollVotes("main", GROUP, "POLL1").find((vote) => vote.voterJid === ME);
    expect(mine?.selectedOptions).toEqual(["Not coming"]);
    const poll = db.getPoll("main", GROUP, "POLL1");
    expect(poll?.options).toEqual(OPTIONS);
    expect(db.listPolls("main", GROUP, "2026-01-01T00:00:00.000Z")).toHaveLength(1);
    db.close();
  });

  it("adds the poll tables to an existing database", async () => {
    const dir = await tempDir();
    const db = await BridgeDb.open(join(dir));
    expect(db.listPolls("main")).toEqual([]);
    db.close();
  });
});
