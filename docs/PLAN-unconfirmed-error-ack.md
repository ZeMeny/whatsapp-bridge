# PLAN: Late 479 ack stays unconfirmed

Spec: [SPEC-unconfirmed-error-ack.md](SPEC-unconfirmed-error-ack.md). Approved by the owner on 2026-12-17. This is the bug flow: failing tests, then the fix, on one branch. The owner merges the PR. It touches sending.

- [x] 1. Failing tests in `test/outbox/unconfirmed-error-ack.test.ts`. A resolved group send, then a Baileys `ERROR` update and a `CB:ack` 479 in either order, ends `unconfirmed` with code 479, and a later receipt makes it `sent`. The same file covers a 479 before resolve, a 463 after resolve, a late success after `failed`, receipt logs, and `GET /v1/outbox?status=unconfirmed` plus `wab outbox --status`. Run the file and confirm the new cases fail. The 463-after-resolve case in `test/outbox/safe-send-retry.test.ts` stays, and 479 moves to this file.
- [x] 2. Prefer the server code. `ERROR` does not become the stored reason when a numeric `CB:ack` code arrives for the same id, in either order. A lone `ERROR` is still an error ack.
- [x] 3. `unconfirmed`. Status on the row, the log `outbox_unconfirmed`, and the `outbox.unconfirmed` webhook on the default route. No retry and no `outbox.failed` for that 479. Other codes after resolve still fail.
- [x] 4. A delivery, read, participant receipt, or server echo marks `unconfirmed` as `sent` and logs `outbox_confirmed`. `errorAck` does not block it. Time passing does not.
- [x] 5. Log the first `outbox_receipt` of each kind per row, with no message body.
- [x] 6. API and CLI return `unconfirmed`. README documents the status and the webhook. No migration: `status` is unconstrained text.
- [x] 7. `npm test`, `npm run lint`, and `npm run typecheck` pass.
