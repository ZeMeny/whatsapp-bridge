# PLAN: Deaf socket recovery

Issues: [#29](https://github.com/ZeMeny/whatsapp-bridge/issues/29), [#30](https://github.com/ZeMeny/whatsapp-bridge/issues/30). Status: **awaiting approval. No production fix in this change.**

The contract is `test/bridge/deaf-socket.test.ts`. Those tests fail on purpose. Do not implement this plan until it is approved.

## What happened

Process on `0c71367` (Baileys 7.0.0-rc14), up since 2026-12-01 11:30 Israel time. From about 12:38 that day the socket stayed `state=connected` for about 46 hours. No inbound was stored. Two group sends on 2026-12-03 hung inside `groupMetadata` until the 30s outbox timeout, then failed with no retry. Baileys later logged `timed out waiting for message` and `missing <group> node`. Routine 408 closes and the automatic in-process reconnect, about every 30 minutes, reached `connected` again and did not restore send or receive. `/health` stayed 200 the whole time. A new process at 2026-12-03 10:47 Israel time restored both immediately.

`last_inbound_at` was not a stuck counter. It is `MAX(timestamp)` of inbound rows, and it matched the last stored message.

## Root cause

A reconnect is not a new process. `run.sh` starts a new process only when the child exits. Nothing on this path exits.

`BaileysWhatsAppClient.handleClose` runs only after Baileys emits `connection.update` close. It schedules `openSocket`. `openSocket` calls `prepareAuth` → `loadFileAuth` → `useMultiFileAuthState`, then `makeWASocket` with that fresh auth object. The previous in-memory auth object is not reused. The auth files are. The Node process is the same one: the module-level `fileLocks` map in Baileys `use-multi-file-auth-state.js`, the loaded `libsignal` and `whatsapp-rust-bridge` modules, the long-lived client (listeners, media cache, the `credsSaved` chain), and any socket or timer `end()` did not clear.

That matches the incident. The 408 path did build a new socket, reloaded auth, and logged `connected` within about two seconds. Send and receive stayed dead until the process was replaced. The same split is reported upstream in [Baileys #2491](https://github.com/WhiskeySockets/Baileys/issues/2491): a socket stays open, `messages.upsert` stops, and a new `makeWASocket` in the same process comes back deaf. Process exit is what recovers.

Baileys' own keepalive does not catch this. The ping IQ's failure is logged (`error in sending keep alive`) and swallowed. `connectionLost` (408) fires only when no frame has been decoded for `keepAliveIntervalMs + 5s` (35s with the default 30s interval). A ping reply refreshes `lastDateRecv`. This process logged four keepalive send errors in 46 hours, and the 408 cycle stayed at about 30 minutes, so the socket was still decoding some frames. `/health` only checks `needs_relink` and a webhook that has been failing for more than an hour (`src/api/health.ts`). `connected` is 200.

The group send is the same deaf socket, plus a classification bug. For a group JID, Baileys `sendMessage` calls live `groupMetadata` before `sendNode` (`node_modules/baileys/lib/Socket/messages-send.js`). The bridge does not pass `cachedGroupMetadata`. The IQ uses `defaultQueryTimeoutMs` (60s) and runs inside `keys.transaction`. The outbox wraps the whole `send()` in `outbox.send_timeout_ms` (30s when unset). On timeout the row is `failed`, `attempts` stays 0, and it is not retried. `failedBeforeSend` is only `TransportError("not_connected")` (`src/sessions/failure-reason.ts`). A hang before `sendNode` is treated like a post-send failure. The in-flight query is not aborted. `end()` removes the websocket `close` listeners before it closes, so `waitForMessage` is not rejected on disconnect. It returns at 60s, `extractGroupMetadata` throws `missing <group> node`, and the transaction log says it rolled back. That rollback discards uncommitted mutations. It does not rewrite the key files.

This is not "the auth object was stale, so reload it." Reload already happens. The missing piece is a liveness check that, on failure, leaves the process so `run.sh` can start a clean one.

## Acceptance

Given the fake in `test/bridge/deaf-socket.test.ts`:

1. A group send held in `groupMetadata` never reaches sendNode (`sent` stays empty). After `outbox.send_timeout_ms` the row is deferred, not finished. A later metadata rejection does not send and does not clear the deferral. After `connected`, exactly one more attempt runs. A second hang stays `failed` with `attempts === 1`, two metadata queries, and `sent.length === 0`. The 30s outbox cap stays. `/health` stays 200 while probes succeed, and `last_iq_failure_at` is an ISO timestamp.
2. A hang that already reached sendNode (`holdSends`, message already on `sent`) stays `failed` with `attempts === 0` and is not retried. This is the existing issue 21 rule.
3. While `connected`, the bridge calls `client.probe()` every 60s, the first call one interval after connect. The injected `Clock` arms both the interval and the 15s budget. One probe that does not settle within 15s sets `liveness` to `"deaf"`, returns HTTP 503 with `state` still `"connected"`, and calls `process.exit(1)`. It does not open another socket in this process.
4. A probe that resolves keeps HTTP 200, `liveness` `"ok"`, and does not exit. Three intervals with a live probe produce three calls. Inbound silence alone does not exit and does not change the status code. `last_inbound_at` stays the database value it already is.

## Steps

- [x] Failing tests and this plan. No production change.
- [ ] Add optional `probe()` on `WhatsAppClient`. The fake already has it. The Baileys adapter sends one cheap IQ (own-number `onWhatsApp`, or the `w:p` ping) and resolves only when a reply is matched. Bound it with the 15s clock timer, not an unbounded `promiseTimeout`.
- [ ] Run the probe from the bridge on the injected clock. On one miss, set liveness and `process.exit(1)`. `run.sh` already restarts the child. Do not call `scheduleReconnect` as the cure.
- [ ] Extend `HealthReport` with `liveness` (`"ok"` | `"deaf"`) and `last_iq_failure_at` (ISO string or null). `healthStatus` returns 503 when liveness is `"deaf"`. A recorded IQ failure alone stays 200.
- [ ] Count a pre-sendNode timeout as an IQ failure (`last_iq_failure_at`) and as `failedBeforeSend`, so the outbox defers once. The client must say sendNode was not called. Do not infer it from the error text. A timeout or rejection after sendNode stays a final failure.
- [ ] Pass `cachedGroupMetadata` into `makeWASocket`. Fill it from `groups.update` and group participant events, and from a successful `groupMetadata`. A warm cache must not issue a live metadata IQ. A miss still does the live IQ, and that IQ is covered by the pre-sendNode retry and the probe.

## Files

- `test/bridge/deaf-socket.test.ts` — contract. Already added.
- `src/sessions/fake.ts` — test double only (`holdGroupMetadata`, `probe`). Already added.
- `src/sessions/client.ts` — optional `probe()`.
- `src/sessions/baileys.ts` — `probe()`, `cachedGroupMetadata`, a sendNode-not-called signal.
- `src/sessions/failure-reason.ts` — pre-sendNode counts as `failedBeforeSend`.
- `src/outbox/outbox.ts` — record the IQ failure; keep the 30s cap; do not retry after sendNode.
- `src/api/health.ts`, `src/bridge.ts` — liveness fields, probe loop, `process.exit(1)`.
- `docs/SPEC.md` health paragraph — `liveness` and `last_iq_failure_at`, and 503 when deaf. Update it in the fix PR so the spec matches the code.

No new dependency. CI must not open a WhatsApp socket.

## Risks

- One 15s miss will restart a process that is only slow. The incident was a 46 hour outage with no signal, so a false restart is the smaller failure. If production flaps, the follow-up is two consecutive misses. Do not make that change inside this plan without a new test.
- Inbound age is a poor alarm. This account can be quiet, and `last_inbound_at` was already correct during the outage. The probe is what separates quiet from deaf.
- `process.exit(1)` drops an in-flight send. `run.sh` waits `WAB_RESTART_DELAY` (5s, backing off to 30s if the child dies before 30s). A row left in `sending` already fails on resume with `interrupted by restart` and is not sent again. A pre-sendNode row that was only deferred must be queued, not `sending`, before exit, or resume will not retry it.
- Retrying without a sendNode signal can double-send. The signal has to be false only when the stanza was not written.
- A warm group cache can be stale after a membership change. Refresh it from group events. A miss falls back to the live IQ. Do not skip the probe because the cache was warm.
- `shouldSyncHistoryMessage: () => false` makes Baileys warn that initial LID mappings are skipped. That setting is the same on a cold start, so it does not explain why only a new process recovered. Leave it alone here.
- Do not relink, and do not delete the auth directory, as part of this recovery.

## Test strategy

`npm test` covers the contract with the fake client and `ManualClock`. The four cases in `test/bridge/deaf-socket.test.ts` are the acceptance criteria above. The sendNode hang case already passes and must still pass. Existing `test/outbox/send-timeout.test.ts` must still pass. Lint and typecheck stay clean. No test dials WhatsApp.

The fix PR turns the three red cases green without weakening the assertions.

## Rollback

Revert the fix commit. The process goes back to in-process reconnect and HTTP 200 while `connected`. No schema change and no auth migration.
