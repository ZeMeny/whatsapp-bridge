# SPEC note: polls and poll votes

> Status: proposed with the poll-votes change.

## Why

WhatsApp polls are used to collect answers in groups. The bridge stored a poll
creation only as an ordinary message with no text, and it did not store votes at
all. Poll votes arrive as `pollUpdateMessage` with an encrypted payload. Baileys
7.0.0-rc14 leaves its own vote decryption commented out, so nothing decrypted
them. Votes and own poll creations delivered while the socket was offline
(`append`) were dropped.

## Stored data

Two tables are added on open with `CREATE TABLE IF NOT EXISTS`. Existing tables
and rows are not changed.

- `polls`: `account, chat_id, poll_id, creator_jid, creator_alt, from_me, created_at, name, options_json, selectable_count, message_secret`. Primary key `(account, chat_id, poll_id)`.
- `poll_votes`: `account, chat_id, poll_id, voter_jid, voter_alt, voter_phone, voter_name, vote_msg_id, voted_at, selected_options_json, decrypted, enc_payload, enc_iv, key_participants_json`. Primary key `(account, chat_id, poll_id, voter_jid)`, so each voter has one row: the latest vote.

`message_secret` is the poll's `messageContextInfo.messageSecret`. It is needed to
decrypt votes and is never returned by the API or written to logs.

## Behaviour

- Poll creations are recognised as `pollCreationMessage`, `pollCreationMessageV2`, `pollCreationMessageV3`, `pollCreationMessageV5`, and the `pollCreationMessageV4` wrapper, including inside ephemeral and device-sent wrappers.
- Poll votes (`pollUpdateMessage`) are decrypted with Baileys `decryptPollVote`. The selected SHA-256 option hashes are mapped back to option names. An empty selection means the voter removed the vote.
- The key derivation binds the poll creator and the voter, and either can be addressed by phone JID or LID. The bridge tries the stored creator and voter ids, their alternate ids, the ids on the poll creation key, and this account's own ids.
- A vote that arrives before its poll is stored encrypted and decrypted when the poll arrives.
- An older vote never replaces a newer one from the same voter.
- Live (`notify`) poll traffic is recorded. Offline (`append`) poll traffic is recorded within the same 14-day window as other offline messages, including polls and votes sent by this account from the phone. Other own offline messages stay dropped.
- Recording polls does not change how messages, reactions, and edits are stored, does not wake webhooks, and does not send anything. The Shabbat and Yom Tov send block is unchanged.
- Polls created before this change are not backfilled, because history sync stays off.

## Read-only API and CLI

| Method | Path | Description |
|---|---|---|
| GET | `/v1/polls?chat=&since=` | Stored polls, newest first, each with its votes and tally. `chat` accepts a JID, alias, or exact name. `since` is an ISO timestamp on `created_at`. |
| GET | `/v1/polls/:id?chat=` | One poll. 404 when it is not stored. |

```
wab polls [--chat CHAT] [--id POLL_ID] [--since ISO]
```

A poll is returned as `{chat_id, chat_name?, poll_id, question?, options, selectable_count?, created_at, from_me, creator?, votes, tally}`.
A vote is `{voter, voter_alt?, phone?, name?, voted_at, decrypted, choices?}`. `choices` is absent until the vote is decrypted.
