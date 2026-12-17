# SPEC: Safe automatic retry of a timed-out send

> Status: **Approved at Gate A on 2026-12-10, 21:38 Israel time.** Plan: [PLAN-safe-send-retry.md](PLAN-safe-send-retry.md). No code until Gate B.
> Written: 2026-12-10.
> Updated: 2026-12-10 — Gate A accepted same-id resend when delivery is unproven, one retry, a 3-minute wait, status `retrying`, and a 15-second freshness window. If a same-id resend produces a duplicate, that is a separate change. The retry log is how that duplicate is noticed.
> Updated: 2026-12-17 — A 479 ack after the send has already resolved is `unconfirmed`, not `failed`. See [SPEC-unconfirmed-error-ack.md](SPEC-unconfirmed-error-ack.md).
> Updated: 2026-12-10 — A send on a socket that is not fresh probes immediately with a ping. The answer is a fresh frame, so the send does not wait for the next keepalive. A rejection or a timeout still waits. Waiting sends share one probe. A reconnect clears an abandoned probe.
> Product behavior: [SPEC.md](SPEC.md). The timeout rule this amends: [PLAN-deaf-socket.md](PLAN-deaf-socket.md). There is no `SPEC-deaf-socket`.
> Library cited below: `baileys@7.0.0-rc14`, as locked in this repo.

## Goal

A send that fails before WhatsApp has the message is sent again by the bridge, on the next fresh socket, with the same message id. A person should not have to resend it by hand. A send that may already have been written is resent only with that same id, and only when the bridge has no evidence the server or a device already has it.

The fresh-socket check is support for that retry. It keeps the first attempt, and the retry, off a socket that has gone quiet.

## What happened

The live socket closes about every half hour and a new one is up within seconds. From 2026-12-06 through 2026-12-10 the process logged 209 connects. The closes are 408 (no decoded frame for 35s: Baileys' 30s keepalive plus 5s) or 428.

A send that starts in the last 30–50s of that socket sits inside the 30s outbox timeout (`outbox.send_timeout_ms`, default 30s). The timeout fails the row with `send timed out`. The deaf-socket plan made that failure final: `attempts` stays 0, and a later result does not send again. The replacement socket is up a few seconds later, and the row is still `failed`.

Two group sends hit this: 2026-12-06 07:15 Israel time, and 2026-12-10 21:15 Israel time. The later one:

| Israel time | Event |
|---|---|
| 21:15:25 | `outbox_send_start` |
| 21:15:44 | `liveness_probe_rejected` |
| 21:15:55 | `outbox_failed` (`send timed out`) |
| 21:16:13 | `connection_close` 408 |
| 21:16:16 | reconnected |

The group metadata cache was warm ([PR #34](https://github.com/ZeMeny/whatsapp-bridge/pull/34)). The call was still pending when the 30s timer fired. In this Baileys version a message-stanza write rejects after `connectTimeoutMs` (default 20s, `sendRawMessage` in `lib/Socket/socket.js`). An IQ reply wait is `defaultQueryTimeoutMs` (60s), and `waitForMessage` returns undefined on that timeout instead of rejecting. A call still pending at 30s fits a pre-stanza IQ wait. It does not, by itself, prove the stanza was never written. The classification below is how a retry knows.

## Constraints

- One Baileys session behind `WhatsAppClient`. Tests use the in-memory client and the injected clock. CI does not open a WhatsApp socket.
- Logs stay free of message text, phone numbers, JIDs, stanza bodies, and secrets. A retry log carries the outbox id, the JID server (`g.us`, `lid`, `s.whatsapp.net`), the WhatsApp message id, and the class. The stanza xml the hook sees is not written to the bridge log.
- `POST /v1/send` stays 202 with the outbox id. The caller learns the outcome from `GET /v1/outbox` and from the existing `outbox.failed` webhook.
- Shabbat and Yom Tov still block sending. `--no-hold` still refuses a new row during the quiet window.
- The rate limit still spaces sends and does not drop them.
- One send in flight per chat. The oldest row of a chat is the only one that can start. A row waiting to retry stays that head.
- The existing `attempts` counter stays the pre-send budget for a not-connected rejection and a transient composing failure: at most two, stored, and a restart does not start that pair over. The automatic retry count is separate.
- A probe rejection still does not count as a liveness miss. Two probe timeouts, or two closes before any answered probe, still exit. `prepareForExit` still fails a row left in `sending`.
- No new dependency. No change to auth files, relink, history sync, or the restart loop.

## Where the stanza is written

`openBaileysSocket` in `src/sessions/baileys.ts` calls `makeWASocket`. The adapter's `sendMessage` calls `sock.sendMessage(jid, content, options)` and today does not pass `messageId`. The returned id is `sent.key.id`, and only after `sendMessage` resolves.

`sendMessage` in `lib/Socket/messages-send.js` builds the payload with `generateWAMessage`. The id is `options.messageId` when the caller passes one, because `options` is spread after the default `generateMessageIDV2(...)`. Otherwise Baileys mints the id. `generateWAMessage` in `lib/Utils/messages.js` stores it on `key.id` before the relay. Media upload, when there is any, is HTTP inside that build, still before the relay.

`sendMessage` then calls `relayMessage(jid, fullMsg.message, { messageId: fullMsg.key.id, ... })`.

`relayMessage` (same file) does the pre-stanza work and then writes one stanza:

1. For a group, `cachedGroupMetadata(jid)` or, on a miss, `groupMetadata(jid)`. `groupMetadata` in `lib/Socket/groups.js` is `query` of an `iq` (`xmlns: w:g2`). A warm cache returns without that IQ. The bridge passes `cachedGroupMetadata` from `src/sessions/group-metadata.ts`.
2. `getUSyncDevices` (same file). On a cache miss it calls `sock.executeUSyncQuery` (`lib/Socket/socket.js`), an `iq` with `xmlns: usync`. A new LID mapping inside that result also calls `assertSessions`.
3. `assertSessions` (same file). JIDs without a session call `query` of an `iq` with `xmlns: encrypt`. That is the prekey fetch.
4. Encryption and the participant list are built in memory. Sender-key material for a group is carried inside the same message stanza, not as an earlier message.
5. The stanza is `{ tag: 'message', attrs: { id: msgId, to, type, ... }, content }`. The write is `await sendNode(stanza)` at the end of that path. `messageRetryManager.addRecentMessage` runs only after that `await` returns.

`sendNode` is created in `makeSocket` (`lib/Socket/socket.js`). It encodes the frame and calls `sendRawMessage`, which writes noise-encrypted bytes through `WebSocketClient.send` (`lib/Socket/Client/websocket.js`). `query` uses the same `sendNode` for every IQ, then waits for the reply.

`relayMessage` and `query` close over `sendNode` when the socket is built. Assigning `sock.sendNode` after `makeWASocket` returns does not intercept them. `WebSocketClient.send` sees ciphertext, so a wrap there cannot tell an `iq` from a `message`.

The observation that does see the tag is inside `sendNode` itself: when `logger.level === 'trace'` it calls `logger.trace({ xml: binaryNodeToString(frame), msg: 'xml send' })` before the write. `binaryNodeToString` (`lib/WABinary/generic-utils.js`) renders `<message id='...' ...>`. The bridge logger from `createBaileysLogger` (`src/sessions/baileys.ts`) is level `warn`, and its `trace` is a no-op, so this line does not run today. Raising that socket logger to `trace` and handling `msg === 'xml send'` in memory, without forwarding the xml to the bridge log, is the hook this repo can install without forking Baileys. `encodeBinaryNode` is the other call on every frame; it is an ESM export, and patching it from outside the package is not a hook this spec relies on.

A message stanza for our id has been handed to `sendNode` once that trace has seen tag `message` and that id. IQ stanzas (`usync`, `encrypt`, `w:g2`) and presence are not that event.

After `relayMessage` resolves, and only then, `sendMessage` schedules a local `upsertMessage(fullMsg, 'append')` when `emitOwnEvents` is true. The default in `lib/Defaults/index.js` is true, and `openBaileysSocket` does not turn it off. That append means the write call returned. It is not a server ack.

The server ack arrives later on `ws` as `CB:ack,class:message`. `messages-recv.js` listens and calls `handleBadAck`. That function acts when `attrs.error` is set (it emits `messages.update` with status `ERROR`, and it warns on 463 and 479). An ack without `error` is delivered to the same event and is otherwise ignored. A second listener on `sock.ws` for `CB:ack,class:message` sees the clean ack. `attrs.id` is the message id.

Receipts are `CB:receipt` → `handleReceipt`. `getStatusFromReceiptType` (`lib/Utils/generics.js`) maps type `sender` to `SERVER_ACK`, an absent type to `DELIVERY_ACK`, and `read` / `played` to read. Those emit `messages.update` or `message-receipt.update`. Baileys' own recipient retry, `sendMessagesAgain` in `messages-recv.js`, calls `relayMessage` again with `messageId: ids[i]`. That is a resend of one message, not a new id.

History sync is off (`syncFullHistory: false`, `shouldSyncHistoryMessage: () => false` in `openBaileysSocket`). App-state patches are chat state. Neither is a lookup this spec uses.

## Classifying a failed or timed-out attempt

The bridge mints the WhatsApp message id before `sendMessage` and stores it on the row. The id matches `generateMessageIDV2` (`lib/Utils/generics.js`): the `3EB0` prefix and the hash form that function returns. The in-memory client accepts an id the test supplies. The adapter passes it as `options.messageId`.

The hook is active for the whole attempt. It records whether `sendNode` was entered with a `message` stanza for this id.

**(a) Nothing was written.** The attempt times out or rejects, and the hook never saw a `message` stanza for this id. The hang or the error was in composing, the local media read, the HTTP media upload, `groupMetadata`, `getUSyncDevices` / `executeUSyncQuery`, `assertSessions`, or any other wait before `sendNode(stanza)`. This is safe to send again on the next fresh socket, with the same id.

**(b) The stanza may have been written.** The hook saw the `message` stanza, or the hook was not active for the whole attempt. A timeout, a thrown 408 or 428, or a dropped socket after that point stays in this class. The bridge looks for delivery evidence before it sends again. It sends again only with the same id, and only when that evidence is absent.

An ack with `attrs.error` is a final failure in either class while the send has not resolved. The server saw a stanza and rejected it. 463 (account restricted / missing tctoken) stays failed, and so does 479 before the send resolves. The row is not retried. A 479 that arrives after the send has already resolved, with the stanza handed, is `unconfirmed` instead. See [SPEC-unconfirmed-error-ack.md](SPEC-unconfirmed-error-ack.md).

Absence of the hook is class (b). A missing observation is never treated as "safe, the stanza was not written."

## Delivery evidence

Any one of these, for the stored id, means the message was delivered. The row becomes `sent`. There is no further send.

1. A `CB:ack,class:message` for that id with no `error`. This is the server ack of the stanza. It is the evidence the retry waits on first.
2. A receipt or `messages.update` for that id at `SERVER_ACK` or above (`sender`, delivered, read, played).
3. A fromMe `messages.upsert` of that id, type `notify` or `append`, whose status is the server's. The local `emitOwnEvents` append is status `PENDING` and is scheduled by `sendMessage` itself after `relayMessage` returns. That local append proves the write call returned. It puts the attempt in class (b). It does not, by itself, mark the row delivered.

No evidence is not proof the server missed the stanza. The ack can be in flight when the socket closes. That case stays class (b) and uses the same id.

History sync and an app-state fetch are the wrong check here. Both are extra IQs, history sync is deliberately off, and a miss would look like "not delivered" on a socket that is already failing IQs.

### Same message id

The retry always uses the id stored before the first `sendMessage`. The bridge does not mint a second id for the same row.

Baileys' recipient-retry path resends that same id (`sendMessagesAgain` → `relayMessage` with `messageId` set to the original). The protocol names one message by `(chat, fromMe, id)`. This repository does not contain a server test that a second stanza with that id is dropped. Gate A chose the same id anyway: a new id is a second message whenever the first stanza did arrive. If a same-id resend shows the message twice, that is a separate change. The `outbox_retry` log is the record that change starts from.

## Proposed behavior

These rules are the Gate A decisions in [Decisions](#decisions).

**While the attempt is in flight.** The row is `sending`. The 30s budget still fires. Firing it does not mark the row `failed` when a retry is still allowed. The in-flight `send()` is not aborted. A second `send()` is not called until that promise settles, because a late `sendNode` on the first call can still write the stanza. The deaf-socket plan's note stands: `end()` does not reject a `waitForMessage` that is already waiting.

**When the promise settles.**

- It resolves, or delivery evidence is already recorded: the row is `sent`, the fromMe echo is stored once, and nothing is sent again.
- It rejects or was abandoned by the 30s timer, the class is (a), and the retry budget remains: status becomes `retrying`. The WhatsApp id stays. `attempts` is unchanged.
- The same, class (b), and no delivery evidence: status becomes `retrying`. The retry will use the same id.
- The same, class (b), with delivery evidence: `sent`.
- An error ack, or the retry budget is already used: `failed`. `outbox.failed` fires then.

**The retry.** A `retrying` row waits for a fresh socket (below). It then sends once, same id, same chat, under the rate limit. That send is the one automatic retry. If that send resolves, the row is `sent`. If it times out or fails, the classification runs again and the budget is spent: the row is `failed`, the reason is `retry exhausted`, and `outbox.failed` fires. A later resolve of an abandoned call does not start a third send. If that late call is a success and the row is still `retrying` or `sending`, the row becomes `sent` and the pending retry is dropped.

**Cap.** From the moment the row enters `retrying`, it has 3 minutes outside the quiet window to reach a fresh socket and finish the retry. The deadline is stored on the row, so a restart does not start the 3 minutes over. Quiet-window time is added to the deadline when the window is known. If the deadline passes while the row is still `retrying`, the row is `failed` with `retry wait expired`, and `outbox.failed` fires. A row still `sending` because the first promise has not settled is not failed by this cap; it is still the in-flight attempt. If that promise is still pending when the process has been up past the deadline plus the 30s budget, the row is `failed` and no second send is started. A late success of that send marks the row `sent` when it is already `failed`, and the same when it is still `sending` or `retrying`. It does not start another send. A late rejection leaves a failed row failed. This keeps the issue-21 rule: the late result is recorded, and it is not sent again.

**Ordering.** `retrying` is the head of its chat. Newer rows in that chat wait. Other chats send. Cancel of a `queued` or `retrying` row still cancels it. Cancel of `sending` still does not.

**Shabbat.** The quiet window wins over a retry. A `retrying` row is not sent during the window. It is not failed for waiting out the window. `--no-hold` applies at enqueue, not to a retry that was already accepted. After havdalah the fresh-socket check applies, then the one retry.

**Restart and the deaf exit.** A `retrying` row is still `retrying` after restart. The new process does not mint a new id. It applies the delivery check once the new socket is fresh, then sends if evidence is still absent and the budget remains. `prepareForExit` does not fail `retrying`. A `sending` row whose stanza flag was not stored is `failed` with `interrupted by restart`, as today: the process cannot know the class, and a new id would be a second message. A `sending` row that already stored class (a) and the id becomes `retrying` on resume, so the next process can finish it.

**What the caller sees.** `GET /v1/outbox` includes status `retrying` and the WhatsApp message id. `outbox_pending` on `/health` includes `retrying` as well as `queued` and `sending`. One info log `outbox_retry` when the row enters `retrying`, with the outbox id, the JID server, the WhatsApp message id, and `reason` `pre_stanza` (class (a)) or `unproven_delivery` (class (b) with no ack, receipt, or server echo). The line has no body, no full JID, and no stanza xml. That line is how a duplicate is noticed: the same WhatsApp id was sent again because delivery was unproven, or because the first attempt never wrote a stanza. This change does not detect or merge the duplicate. One `outbox_sent` or `outbox_failed` at the end. The webhook fires only for `failed`.

**Fresh socket, in support.** A decoded frame is any socket frame this process has decoded, including a keepalive reply and an IQ result. The socket is fresh when that frame is within 15 seconds. Until the first frame, it is not fresh. `connected`, a warm group cache, and `last_inbound_at` are not that evidence.

The first attempt waits, as `queued`, until the socket is fresh. The retry waits, as `retrying`, for the same evidence, and it waits for a frame that arrives after the failed attempt. A `connected` event alone does not release either wait. When the newest frame is older than 15 seconds, one `probe()` runs immediately. It is a ping IQ (`xmlns: w:p`), the same lightweight query as the keepalive. The reply is a fresh frame, and the send goes out then instead of waiting for the next keepalive. A rejection logs `liveness_probe_rejected`, leaves the streak unchanged, and keeps the row waiting. A timeout at 15s is a liveness miss, as today. The send timeout is not armed while the row is only waiting. At most one probe is in flight; the 60s liveness probe and this check share it, so several queued sends start one probe. A socket close abandons that probe, and the next wait may start another. One info log `outbox_stanza` carries the outbox id, the JID server, the WhatsApp message id, `ms` from send start to the stanza, and `queued_ms` from enqueue to send start. The line has no body and no full JID.

`GET /health` gains `last_frame_at` (ISO, or null) and `socket_fresh`. HTTP status is unchanged.

The outbox and health paragraphs in [SPEC.md](SPEC.md) are updated in the implementation PR, after Gate B.

## Options

### Class (b) with no delivery evidence

1. **One resend with the same id.** Chosen at Gate A. This is the case the manual resend is covering today, and it is the id Baileys already resends on a retry receipt. A duplicate, if one appears, is a separate change. The `outbox_retry` line is what makes it visible.
2. **Fail the row and leave the resend to a person.** Not chosen. The 2026-12-10 send would stay a manual resend whenever the hook saw `sendNode`.

### How the wait is shown

1. **Status `retrying`.** Chosen at Gate A. `GET /v1/outbox?status=retrying` is the caller's signal that a manual resend is not needed yet. Cancel still works.
2. **Stay `queued` and put the class in the error text.** Not chosen. The caller would not be able to tell a first wait from a retry without reading the error.

### The cap

1. **3 minutes outside the quiet window, stored on the row.** Chosen at Gate A. The half-hour cycle reconnects in seconds. Three minutes covers a deaf exit and the new process's connect. Shabbat does not eat the budget.
2. **No cap.** Not chosen. A long outage would leave `retrying` overnight.
3. **Fail at the 30s timeout, as today.** Not chosen. A person would still resend.

## Acceptance criteria

The fake client records "stanza handed" when the test says so, emits an ack, a fromMe upsert, or a receipt, and uses the injected clock. The limits below are the Gate A decisions: one retry, 3 minutes, status `retrying`, 15 seconds.

- [ ] Given a send that times out before the fake reports a message stanza: the row becomes `retrying`, the WhatsApp id is unchanged, `attempts` is unchanged, `outbox.failed` is not emitted, and `send` has been called once. After that promise settles and the socket is fresh, `send` is called once more with the same id, and the row ends `sent`.
- [ ] Given the same timeout while the first promise is still pending: a second `send` is not called. Given the promise then resolves: the row is `sent` and the retry is not sent.
- [ ] Given the hook never ran, or the fake reports the message stanza was handed over: the timeout does not mint a new id. With no ack, no receipt, and no server fromMe upsert, the one retry uses the stored id. With a clean ack for that id, or a receipt at `SERVER_ACK` or above, or a fromMe upsert that the test marks as the server's, the row is `sent` and `send` is not called again.
- [ ] Given an ack with `error` before the send resolves, or any code other than 479 after it resolves (including 463): the row is `failed`, it is not retried, and `outbox.failed` is emitted. A 479 after a resolved send whose stanza was handed is `unconfirmed`, not `failed`. See [SPEC-unconfirmed-error-ack.md](SPEC-unconfirmed-error-ack.md).
- [ ] Given the retry itself times out or fails: the row is `failed` with `retry exhausted`. A further `send` is not called.
- [ ] Given `retrying` and no fresh frame for 3 minutes outside the quiet window: the row is `failed` with `retry wait expired`. A restart in the middle of that wait keeps the same deadline and the same id. Time inside the quiet window does not consume the 3 minutes.
- [ ] Given two rows in one chat: the newer row is not sent while the older is `sending` or `retrying`. Another chat's fresh send still goes out.
- [ ] Given the quiet window while `retrying`: the row is not sent and is not failed. `--no-hold` still refuses a new enqueue during the window. After the window, a fresh socket sends the retry once.
- [ ] Given a restart: a `retrying` row is still `retrying` and can send with the stored id. A `sending` row with class (a) stored becomes `retrying`. A `sending` row with no stored class is `failed` with `interrupted by restart`. `prepareForExit` fails `sending` and leaves `retrying`.
- [ ] Given a stale socket: a `queued` row does not become `sending`, and a `retrying` row does not call `send`, until a frame newer than the failed attempt is within 15 seconds. A probe that answers is that frame, and the send goes out then, including after a reconnect abandoned the previous probe. Several waiting sends share one probe. A probe rejection keeps the wait and leaves the liveness streak unchanged. A probe timeout counts as a miss. The 30s send timeout is not armed during the wait.
- [ ] `GET /v1/outbox` returns `retrying` and the WhatsApp message id. `/health` counts a `retrying` row in `outbox_pending` and includes `last_frame_at` and `socket_fresh`. A stale connected socket stays HTTP 200 while `liveness` is `ok` or `degraded`.
- [ ] When the row enters `retrying`, one info log `outbox_retry` carries the outbox id, the JID server, the WhatsApp message id, and `reason` `pre_stanza` or `unproven_delivery`. The line has no body, no full JID, and no stanza xml. A later duplicate of that WhatsApp id is noticed from this line. This change does not suppress or merge that duplicate.
- [ ] The vitest suite covers the criteria with the in-memory client. No test dials WhatsApp. Existing deaf-socket and send-timeout tests are updated where this spec amends the "timeout is final" rule, and they pass.

## Out of scope

- A second WhatsApp message id for the same outbox row.
- Retrying an error ack, including 463 and 479.
- More than one automatic retry, or a retry that starts while the previous `send()` is still pending.
- Aborting Baileys' in-flight IQ or `waitForMessage`.
- Treating the local `emitOwnEvents` append as proof the server has the message.
- A history sync or an app-state fetch to look for the id. Both stay off.
- Baileys' recipient retry (`sendMessagesAgain`). It keeps resending the same id on a retry receipt.
- Changing the half-hour 408 cycle, the two-miss deaf exit, or the two-attempt budget for a not-connected send.
- A new dependency, a fork of Baileys, or a patch of `encodeBinaryNode`.
- Relink, auth files, deploy notes, and editing [SPEC.md](SPEC.md) in this PR.

## Risks

- Same-id dedupe is inferred from the protocol's retry, not from a server test in this repo. Gate A accepted that. If the server delivers a second copy of the same id, a class (b) retry can show the message twice. The `outbox_retry` line with `reason: unproven_delivery` and that id is how it is noticed. Fixing the duplicate is out of scope. A new id would duplicate whenever the first stanza had arrived.
- The trace hook is coupled to `logger.level === 'trace'` and to the text `xml send`. If a Baileys upgrade stops emitting it, the hook goes silent and every timeout becomes class (b). Class (a) is then withheld, which delays a safe retry. It does not mint a new id.
- The trace xml contains addressing and ciphertext. A mistake that writes it to pino leaks into the 14-day log. The hook has to drop the xml after reading the tag and the id.
- The first promise can write the stanza after the 30s timer and before it settles. The retry waits for settlement so the two writes are not started together. If the promise never settles, the cap fails the row. A late success after that still marks the row `sent` and does not start a second send. A late rejection leaves it `failed`.
- Waiting for settlement can hold the chat until the 60s IQ timeout even though the new socket has been up for seconds. The message is late. It is not dropped, and the next row in that chat stays behind it.
- A class (a) retry with the same id is harmless when nothing was written. A wrong class (a) — the hook missed a stanza — falls back on same-id dedupe.
- `retrying` and the two health fields are new on the localhost API. A client that rejects unknown outbox statuses will surface the retry as an error until it accepts `retrying`.
- The fresh-socket wait does not cover an attempt that was fresh at the start and died after `sendNode`. That attempt is class (b), which is the retry this spec adds.

## Decisions

Approved at Gate A on 2026-12-10, 21:38 Israel time. Nothing below is still open.

1. **Class (b) with no ack, no receipt, and no server echo is resent once with the same id.** If that resend produces a duplicate, it is handled separately. The `outbox_retry` log with `reason: unproven_delivery` is the observation.
2. **One automatic retry.** A second failure is `retry exhausted`. A `retrying` row waits **3 minutes** outside the quiet window. The deadline is stored on the row. A wait that runs out is `retry wait expired`.
3. **The caller-visible state is `retrying`.** `GET /v1/outbox` returns it, `outbox_pending` counts it, and the row carries the WhatsApp message id.
4. **The freshness window is 15 seconds**, a constant beside the liveness intervals. The first attempt waits for it. The retry waits for a frame newer than the failed attempt and inside that window. When the socket is not fresh, a ping probe runs immediately and its answer is the frame. The send does not wait out a 30–60s keepalive gap. A rejected or timed-out probe still waits for a frame or a reconnect, within the limits above.
