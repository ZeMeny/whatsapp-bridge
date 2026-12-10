# PLAN: Safe automatic retry of a timed-out send

Spec: [SPEC-safe-send-retry.md](SPEC-safe-send-retry.md) (Gate A approved 2026-12-10, 21:38 Israel time). Gate B go-ahead 2026-12-10, 21:53 Israel time. Status: **implemented.**

One implementation PR after the go-ahead. No new dependency. CI must not open a WhatsApp socket.

## Decisions

- 2026-12-10 — Gate A. One same-id retry when delivery is unproven, including when the stanza may have been written. One retry. Three minutes outside the quiet window. Status `retrying`. Freshness window 15 seconds, including the first attempt. A duplicate, if one appears, is a later change. The `outbox_retry` log is how it is noticed.
- 2026-12-10 — A stale socket probes immediately with a ping. The answer is a fresh frame. A rejection or a timeout still waits. One in-flight probe covers every waiting send. A reconnect clears an abandoned probe so the next wait can start another. `outbox_stanza` records `ms` from send start to the stanza and `queued_ms` from enqueue to send start.
- The 30s timer still fires. It does not fail the row while a retry is allowed and the first `send()` has not been given up. A second `send()` waits until that promise settles.
- 2026-12-10 21:57 Israel time. Do not change the issue-21 rule. A success of the in-flight send marks the row `sent` when it is already `failed`, and the same when it is `sending` or `retrying`. It does not start another send. A late rejection leaves a failed row failed. A `sending` row whose promise is still pending 3 minutes after the 30s timer is `failed` with `retry wait expired` until that success arrives. No second send is started.
- 2026-12-10 review. An error ack, including one that arrives after `send()` resolves, and a `messages.update` status `ERROR`, fail the row and do not retry. A hook that emits no trace for that attempt is `unproven_delivery`, and the 30s timer does not store `clear`, so a restart is `interrupted by restart`. `prepareForExit` still leaves `retrying`.
- `createBaileysLogger` stays at `warn`. The stanza hook is a separate logger passed to `makeWASocket`: level `trace`, `trace` records only a `message` tag and our id, and the xml is not forwarded. `warn` and `error` still go through `createBaileysLogger`.
- Columns, added the same way as `attempts` (`ensureColumn` in `src/storage/db.ts`): `wa_message_id` TEXT, `stanza_state` TEXT (`clear` or `handed`, null until the attempt is classified), `retry_count` INTEGER NOT NULL DEFAULT 0, `retry_deadline` TEXT. `retry_count` is not `attempts`.

## What the code does today

`Outbox.tick` (`src/outbox/outbox.ts`) sets `sending` and arms `outbox.send_timeout_ms` (default 30s, `DEFAULT_SEND_TIMEOUT_MS`). On timeout the row is `failed` with `send timed out` and is not retried. `chooseRow` only reads `queued`. `resume` and `prepareForExit` fail every `sending` row. `POST /v1/send` returns 202. `GET /v1/outbox` lists stored rows. `/health` `outbox_pending` is `queued` plus `sending` (`src/bridge.ts`).

`FakeWhatsAppClient` (`src/sessions/fake.ts`) can hold `send`, hold `groupMetadata`, and hold `probe`. It does not report a stanza, an ack, or a frame. The Baileys adapter (`src/sessions/baileys.ts` `sendMessage`) does not pass `messageId`. `createBaileysLogger` drops `trace`. `relayMessage` writes the message stanza in `sendNode` after the usync, prekey, and group-metadata IQs. The spec cites those functions.

## Tests that prove the spec

All of these use the in-memory client and `ManualClock`, except the stanza-hook test, which feeds a logger a string and does not open a socket.

| Spec criterion | Test |
|---|---|
| Pre-stanza timeout becomes `retrying`, then one same-id send | `test/outbox/safe-send-retry.test.ts` — "retries a pre-stanza timeout once with the same id" |
| No second send while the first promise is pending; a late resolve is `sent` | same file — "does not send again while the first call is pending" |
| Stanza handed, or hook absent, retries once with the stored id; ack, receipt, or server echo is `sent` | same file — "retries an unproven stanza once" and "marks the row sent when delivery is proven" |
| Error ack, including 463 and 479, is `failed` with `outbox.failed` | same file — "fails an error ack without a retry" |
| The retry itself fails with `retry exhausted` | same file — "fails the second attempt with retry exhausted" |
| 3 minutes, deadline survives restart, quiet window does not consume it | same file — "expires the retry wait" and "pauses the retry wait during Shabbat" |
| Per-chat head, other chats move | same file — "keeps chat order and lets another chat send" |
| Shabbat holds `retrying`; `--no-hold` still refuses a new row; one send after the window | same file — "sends the retry once after the quiet window" |
| Restart and `prepareForExit` | same file — "reloads a retry and fails an unclassified send" |
| 15s freshness, probe rejection, probe timeout | same file — "waits for a fresh frame" |
| `GET /v1/outbox`, `/health` | same file — "reports retrying on the outbox and on health" |
| `outbox_retry` with id, server, `wa_id`, and `reason` | same file — "logs the retry without a body" |
| Group-metadata hang is class (a), not an immediate `failed` | `test/bridge/deaf-socket.test.ts` — "fails a groupMetadata hang on timeout, records it on /health, and does not retry" rewritten to the new contract. Deaf exit of a row still `sending` stays `failed`. |
| Issue-21 timeout cases follow the amended rule | `test/outbox/send-timeout.test.ts` |
| Trace hook sees a message id, ignores an iq, drops the xml; a silent hook is class (b) | `test/sessions/stanza-hook.test.ts` |

`npm test`, `npm run lint`, and `npm run typecheck` are the last check. No test dials WhatsApp.

## Steps

- [x] 1. Failing tests. Add `test/outbox/safe-send-retry.test.ts` and `test/sessions/stanza-hook.test.ts` with the cases above. Update `test/outbox/send-timeout.test.ts` and the group-metadata case in `test/bridge/deaf-socket.test.ts` so they expect this spec: at the 30s timer a still-pending send stays `sending`, one `send` has run, and `outbox.failed` has not fired. Run the new file and confirm it fails.
- [x] 2. Store the row. Extend `OutboxStatus` with `retrying` and add the four columns. `GET /v1/outbox` returns `wa_message_id`. `outbox_pending` counts `retrying`. A round-trip in the new test keeps status, id, `stanza_state`, `retry_count`, and `retry_deadline` across `resume`.
- [x] 3. Fake signals. `FakeWhatsAppClient` accepts `messageId` on the outbound payload and records it on `sent`. `holdBeforeStanza` hangs with no stanza. `markStanza(id)` records a handed stanza. `emitFrame()`, `ack(id)`, `ackError(id, code)`, `emitReceipt(id)`, and `emitServerEcho(id)` are the delivery and freshness inputs. `disableStanzaHook()` is the "hook never ran" case and classifies as handed.
- [x] 4. Mint the id. Before `client.send`, store a `generateMessageIDV2` id (`baileys` `lib/Utils/generics.js`, `3EB0` form) on the row and pass it through. The retry passes that same string. The new test's two `send` calls share it. `attempts` stays 0.
- [x] 5. Freshness gate. Constant `FRESH_SOCKET_MS = 15_000` beside the liveness constants in `src/bridge.ts`. A frame event, and an answered probe, set `last_frame_at` from the injected clock. The first send stays `queued` until a frame is within 15 seconds. A `retrying` row also needs a frame newer than the failed attempt. When the frame is older than that, one ping probe runs immediately and its answer releases the send. One probe at a time, shared with the 60s liveness probe and with every chat waiting on that socket. A rejection logs `liveness_probe_rejected` and does not change the streak. A 15s probe timeout is a miss. A socket close drops the in-flight probe so the next wait can start another. The send timer is not armed while the row is only waiting. `socket_fresh` is on `/health`. `outbox_stanza` logs `ms` and `queued_ms`. The "waits for a fresh frame" test passes.
- [x] 6. Classify when the promise settles. Hook active and no message stanza: `stanza_state = clear`, status `retrying`, log `outbox_retry` with `reason: pre_stanza`. Stanza handed, or hook inactive: `stanza_state = handed`. With no ack, receipt, or server echo, `retrying` and `reason: unproven_delivery`. With any of those, `sent` and no second send. An ack with `error` (463 and 479 covered) is `failed`, `outbox.failed` fires, no retry. The log test asserts the id, the server (`g.us` or `s.whatsapp.net`), `wa_id`, and `reason`, and asserts the body and the full JID are absent.
- [x] 7. One retry. After the first promise settles, a fresh socket sends once. Success is `sent`. Failure or a second timeout is `failed` with `retry exhausted` and `outbox.failed`. No third `send`. A resolve of the in-flight call while `sending`, `retrying`, or already `failed` is `sent` and does not send again. A late rejection leaves a failed row failed.
- [x] 8. Cap, order, Shabbat. Entering `retrying` stores `retry_deadline` at now plus 3 minutes. Quiet-window time is added to that deadline. Past the deadline the row is `failed` with `retry wait expired`. A still-pending `sending` row hits the same failure 3 minutes after the 30s timer, with no second send. `chooseRow` treats `retrying` as the head of its chat, ahead of newer `queued` rows. Other chats send. `--no-hold` during Shabbat still returns the Shabbat rejection and stores nothing. After the window the retry sends once.
- [x] 9. Restart and exit. `resume` leaves `retrying` as `retrying` with the same id and deadline. A `sending` row with `stanza_state = clear` and a stored id becomes `retrying`. A `sending` row with null `stanza_state` is `failed` with `interrupted by restart`. `prepareForExit` fails `sending` and leaves `retrying`.
- [x] 10. Baileys hook, still no live socket. The wrapper in `src/sessions/baileys.ts` is what `makeWASocket` receives. `stanza-hook.test.ts` passes `<message id='3EB0...'>` and an `<iq` trace. `openBaileysSocket` listens on `sock.ws` for `CB:ack,class:message` and for an inbound `message` (a frame). A clean ack and a receipt or server fromMe upsert feed the same evidence path as the fake. `createBaileysLogger` stays level `warn`; `test/sessions/baileys-logger.test.ts` still passes.
- [x] 11. Product spec. In the implementation PR, update the outbox and `/health` paragraphs in `docs/SPEC.md` so `retrying`, the same-id retry, `last_frame_at`, and `socket_fresh` match the code.
- [x] 12. `npm test`, `npm run lint`, and `npm run typecheck` are clean.

## Files

- `test/outbox/safe-send-retry.test.ts` — new contract.
- `test/sessions/stanza-hook.test.ts` — logger hook only.
- `test/outbox/send-timeout.test.ts`, `test/bridge/deaf-socket.test.ts` — amended assertions.
- `src/storage/db.ts` — status and columns.
- `src/outbox/outbox.ts` — gate, classify, one retry, cap, order, Shabbat, resume.
- `src/sessions/client.ts`, `src/sessions/fake.ts` — message id, stanza, frame, ack, receipt, echo.
- `src/sessions/baileys.ts` — pass `messageId`, trace wrapper, ack and frame listeners.
- `src/bridge.ts`, `src/api/health.ts` — freshness clock, probe sharing, health fields, `outbox_pending`.
- `docs/SPEC.md` — outbox and health paragraphs, in the implementation PR.

## Risks

- Same-id dedupe is unproven here. Gate A accepted the resend. A duplicate shows up as `outbox_retry` with `wa_id` and `reason: unproven_delivery`. This plan does not add a detector or a merge.
- The trace text `xml send` and `logger.level === 'trace'` are the hook. If they disappear on a Baileys bump, the hook goes silent and every timeout is `unproven_delivery`. The id is still the stored one. `stanza-hook.test.ts` fails on a format change.
- The trace xml has ciphertext and addressing. The wrapper drops it before the bridge logger. The log test covers the outbox line; the hook test covers the xml.
- `retrying` is a new status. A client that rejects unknown statuses will show an error until it accepts it.
- A chat waits out the in-flight promise, which can be the 60s IQ timeout, before the retry starts. The next row in that chat waits with it.
- A late write after `retry wait expired` can still deliver one stanza. The row becomes `sent` and no second send is started. A late rejection leaves the row `failed`.
- Rollback leaves `retrying` rows in the database. The old process only sends `queued`.

## Rollback

Revert the implementation commit. No auth change and no new dependency. The extra columns are ignored by the old code. Before reverting a process that already has `retrying` rows, mark those rows `failed` (a human resends) or they sit unsent. A `queued` or `sending` row behaves as it did before this change.

## Notes

- Gate B was the go-ahead to implement, given 2026-12-10 at 21:53 Israel time. The 21:57 note keeps the issue-21 late-success rule.
- Duplicates are out of scope unless the log shows one.
