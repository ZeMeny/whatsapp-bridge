# SPEC: A late 479 ack does not fail a send that already resolved

> Status: **Approved by the owner on 2026-12-17.**
> Written: 2026-12-17.
> Product behavior this amends: [SPEC.md](SPEC.md) and the error-ack rule in [SPEC-safe-send-retry.md](SPEC-safe-send-retry.md).
> Library cited below: `baileys@7.0.0-rc14`, as locked in this repo.

## Goal

A group send that WhatsApp already accepted must not be marked `failed` when a late 479 (`smax-invalid`) ack arrives. The row becomes `unconfirmed` until a device receipt or a server echo shows that the message arrived. The stored reason is the server ack code, never Baileys' placeholder status name `ERROR`.

## What happened

UTC, 2026-12-17. Outbox row `ob-mxr9pn6q-46b47c` was a group send that included a mention. It was handed and resolved, and its status was `sent` at 07:59:29.

At 08:02:35 Baileys logged `smax-invalid (479): stanza rejected by server` for msgId `3EB0BF3A81E7F7A5898A21`. Then `outbox_failed` was logged with reason `ack error ERROR`.

The message did arrive in the group.

## Mechanism

Baileys `handleBadAck` (`node_modules/baileys/lib/Socket/messages-recv.js`) emits `messages.update` with status `ERROR` when `attrs.error` is set. For 479 that emit is synchronous, inside Baileys' own `CB:ack,class:message` listener, and it runs before the bridge's listener on the same event.

The adapter maps that update to an ack whose `error` is the literal string `ERROR` (`src/sessions/baileys.ts`). The bridge's `CB:ack` listener then emits the server code (`479`). The outbox treats the first error ack as final, including after the row is `sent`, adds the id to `errorAck`, and ignores a later receipt or echo. It also fires `outbox.failed`. That final-ack rule came from the PR #37 review.

`ERROR` is Baileys' status name. It is not a server ack code.

## Constraints

- Tests use the in-memory client and do not open a WhatsApp socket. CI does not connect to WhatsApp.
- Logs stay free of message text, phone numbers, full JIDs, stanza bodies, and secrets. `outbox_unconfirmed` carries the outbox id, the JID server (`g.us`, `lid`, `s.whatsapp.net`), and the server code. `outbox_receipt` carries the outbox id and the kind. `outbox_confirmed` carries the outbox id and the JID server.
- No new dependency. No auth, relink, or restart-loop change.
- The `outbox.status` column is `TEXT NOT NULL` with no check constraint. No migration. Existing rows stay valid. A process that does not know `unconfirmed` still reads the column.
- Shabbat, the same-id retry, and the issue-21 late success of an in-flight send are unchanged.

## Decisions

- A numeric server code replaces `ERROR`. `ERROR` never replaces a numeric code. Either arrival order stores the numeric code.
- `unconfirmed` applies only when the code is `479`, the row status is `sent`, and `stanza_state` is `handed`. The send promise has resolved and the stanza was handed to the socket.
- A `479` while the send is still in flight stays `failed`, even if the stanza is already `handed`.
- Any other code after resolve, including `463` and a lone `ERROR`, stays `failed` with no retry.
- A delivery receipt, a read receipt (including played), a participant receipt, or a server echo marks `unconfirmed` as `sent`. One of those that arrived while the row was still `sent` confirms the later 479 in the same turn, and `outbox.unconfirmed` is not sent. A clean server ack is logged as `server_ack` and does not leave `unconfirmed`. The 479 is itself a server ack, and it is not evidence a device got the message.
- `errorAck` still records the id. It does not block that later receipt or echo.
- `unconfirmed` is not retried and does not become `sent` because time passed or because `send()` settled again.

## Acceptance criteria

- [x] The recorded error is the server ack code. When both the `CB:ack` error (for example 479) and Baileys' `messages.update` `ERROR` arrive for one id, the row stores `ack error 479`, never `ack error ERROR`. After a resolved send the stored error is `ack error 479 after send`.
- [x] A 479 error ack for a row whose send already resolved (status `sent`, `stanza_state` `handed`) sets status `unconfirmed` with error `ack error 479 after send`. It logs `outbox_unconfirmed` with id, server, and code. The server is the JID handed to the socket. No retry and no `outbox.failed` webhook. An `outbox.unconfirmed` webhook goes to the default route, with the same fields as `outbox.failed` (`type`, `account`, `id`, `chat_id`). A delivery, read, participant receipt, or echo already recorded for that row returns it to `sent` in the same turn, and that webhook is not sent. A prior server ack does not.
- [x] A delivery or read receipt, a participant receipt, or a server echo for an unconfirmed row's WhatsApp id marks it `sent` and logs `outbox_confirmed`. `errorAck` does not block this.
- [x] An error ack before the send resolved, and any other code after resolve (for example 463), still marks the row `failed` with no retry. A late success after `failed` still marks `sent` (the issue-21 rule). The same-id retry and the Shabbat hold are unchanged.
- [x] The first receipt of each kind per outbox row is logged as `outbox_receipt` with `id` and `kind` of `server_ack`, `delivery`, `read`, `participant`, or `echo`, and with no message body.
- [x] The local API and CLI accept and return `unconfirmed` as a status. `GET /v1/outbox?status=unconfirmed` and `wab outbox --status unconfirmed` return those rows. README documents the status and `outbox.unconfirmed`.
- [x] `unconfirmed` never turns into `sent` without a receipt or echo of the kinds in the third criterion. No database migration.

## Out of scope

- Suspend and resume detection
- Reconnect changes
- Probe thresholds
- Hosting

## Open questions

None. The owner approved this scope on 2026-12-17.
