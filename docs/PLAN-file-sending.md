# PLAN: Outbound file sending

Spec: [SPEC-file-sending.md](SPEC-file-sending.md) | Branch: `cursor/outbound-file-sending-b89d` | Status: implemented, awaiting review

Gate A approved by the repository owner on 2026-12-29. Gate B go-ahead recorded on 2026-12-29. Baseline: `be20500` (Baileys 7.0.0-rc14). The implementation branch uses the cloud-agent naming required for this session; the plan originally named `feat/outbound-file-sending`.

## Scope and delivery

One PR. The feature is moderately large, but the upload API, the closure of `media_path`, the outbox, and the CLI must change together: shipping the API alone leaves file sending broken for `wab`, and closing `media_path` alone removes the existing file path without a replacement. Use small, ordered commits so the independent reviewer can read each part separately.

The implementer opens exactly one PR and does not merge it. An independent reviewer reviews it in a separate session after CI runs. The change touches message sending and security, so only the repository owner merges it.

Where the SPEC leaves an implementation detail open, this plan states a proposed default. Proposed defaults are also listed under "Issues found in SPEC". The approved SPEC is not changed by this document.

## Design notes from the current code

- `src/api/server.ts` authenticates before routing. Add `send-file` to `ROUTE_HEADS` so an account with that name follows the existing rule.
- `Outbox.enqueue` mints its own id with `nextId()`. Uploads need the id before the row exists, so add a reservation method that also avoids ids reserved by in-flight uploads.
- `Outbox` is constructed without `dataDir`. Pass it from `Bridge.start`. If it is absent, media rows fail closed; text rows are unaffected.
- Current media reads happen in `readOutboundMedia` (`src/outbox/outbox.ts`). `sendRow` lets a thrown read error reach `classifyFailure`, which would retry it. File-validation errors must call `fail()` directly and mark those errors terminal.
- Terminal transitions occur in `markSent`, `confirm`, `fail`, `failAck`, and `cancel`. `Outbox.cancel` refuses `sending` and `sent` rows and allows the other non-final ones; keep that behavior.
- `unconfirmed` only occurs after a row was already `sent` (a later 479 ack), and unconfirmed rows are never resent. See issue 1.
- `Bridge.start` begins listening before it returns, and `src/main.ts` runs the first `sweepMedia()` only after `Bridge.start`. The startup orphan sweep therefore belongs in `Bridge.start`, before listening.
- `ingestMessage` ignores a duplicate message id and adds `downloaded: false` to media. See issue 5.
- `toBaileysContent` is private. Export it, as `baileysQuotedMessage` already is, so tests can inspect the generated content.

## Steps

For every behavior step, write the named tests first, run them, and confirm they fail for the expected reason before writing the implementation. Existing regression tests are the characterization tests for text sending. All tests are offline and use temporary directories and the in-memory client.

- [x] 1. **Baseline and module scaffolding.** After Gate B, branch from current `main` and copy the approved SPEC and this PLAN to `docs/SPEC-file-sending.md` and `docs/PLAN-file-sending.md`, updating the SPEC status line to record approval and the Gate B resolutions. Run `npm ci`, `npm test`, `npm run lint`, and `npm run typecheck` to confirm a clean baseline. If `main` has moved past `be20500`, check the touched files for conflicts and update the plan.

- [x] 2. **Configuration and migration.** Write AC23 tests and a migration test. Add `file-type` 21.3.4 to `package.json` as a direct dependency and update only the needed entries in `package-lock.json`. Add optional positive safe integers `media.max_outbound_bytes` and `outbox.media_send_timeout_ms` in `src/config/load.ts`, with defaults applied where they are read. Allow an `outbox` block containing only `media_send_timeout_ms` by defaulting `send_timeout_ms` to 30000 (issue 8). In `src/storage/db.ts`, add `ensureColumn("outbox", "media_json", "TEXT")` and map the column through `insertOutbox` and `mapOutbox`. Verify: AC23 tests pass; reopening a database created with the old schema adds the column, preserves rows, and leaves old rows with null metadata; existing config and text tests pass.

- [x] 3. **Detection and filename sanitization.** Write AC9–AC11 and AC13 unit tests. Create `src/media/outbound.ts` with detection order, kind mapping, and filename sanitization from the SPEC. Use `fileTypeFromFile` for magic bytes. Keep extension fallback as a static, case-insensitive map in the same module (no MIME-database dependency): common text, CSV, JSON, XML, YAML, Markdown, SVG, HTML, PDF, Office, ZIP and other archives, images, video, and audio. Unknown extensions fall back to `application/octet-stream`. For kind mapping only, ignore MIME parameters and letter case; preserve a valid detected or explicit MIME when sending. Sanitize the filename for display only; disk names come solely from server-generated ids. Verify: `npx vitest run test/media/outbound-detect.test.ts` passes.

- [x] 4. **Streaming staging storage.** Write unit tests for streaming, permissions, size limits, and cleanup. Add to `src/media/outbound.ts`: create `<data_dir>/media/outbound/` with `ensurePrivateDir` and reject it if it is a symlink; open `<id>.part` with exclusive creation and `O_NOFOLLOW`, mode 0600, and force 0600 on the handle; write chunks with backpressure while counting bytes; rename atomically to the absolute path `<data_dir>/media/outbound/<id>`. Use `statfs` to return 507 before writing if the declared size (or one byte when unknown) exceeds available space; map ENOSPC, EDQUOT, and other staging write or rename errors to 507. On failure, remove the partial or final file of that upload. Register each reserved id in an in-memory set from minting until enqueue finishes or the upload fails. Verify: `npx vitest run test/media/outbound-storage.test.ts` passes with injected ENOSPC, abort, and limit cases.

- [x] 5. **Upload endpoint, validation, and closing `media_path`.** Write AC1–AC7, AC12, and AC16 API tests. Add `src/api/send-file.ts` and route both URL forms to it from `src/api/server.ts`. Authenticate first, then validate metadata and size before reading the body. Expose narrow bridge methods in `src/bridge.ts` for the upload limit, id reservation, and enqueueing a staged file. Extend `Outbox.enqueue` with optional reserved id and media metadata; unreserve the id synchronously after the insert. Shabbat is evaluated at enqueue time, as for text. On 409 or any insert failure, delete the staged file; an insert failure returns 500 `request failed`. Reject any `/v1/send` request that contains `media_path`, including a null or non-string value, before enqueueing, and never forward that field. Reject a `media_path` query parameter on `/v1/send-file` as well. On early rejection, respond with `Connection: close` and close only after the response is flushed, so the client receives the 413 or 400. Verify: `npx vitest run test/api/send-file.test.ts` passes, including AC2 and the existing alias tests.

- [x] 6. **Path-based transport.** Write AC14 and AC15 tests. Change `OutboundMedia` in `src/sessions/client.ts` and the media field of `AdapterSendInput` in `src/sessions/baileys.ts` to a union of the existing byte form and a new `{ path, size }` form. The outbox uses only the path form. Keep the byte form for existing transport-level tests; it is not reachable from the HTTP API. Update `assertOutboundMessage`, the adapter's copy, and `toBaileysContent`: pass `{ url: path }` using the stored absolute path, and never copy the bytes. Add mentions to documents. Baileys' document type does not declare `mentions`; pass document mentions as `{ mentions }` through a narrowly typed conversion, or use `contextInfo.mentionedJid`, and assert the resulting `contextInfo.mentionedJid` offline. Omit the caption for path-based audio. Update `src/sessions/fake.ts` so the fake checks that a path-based file exists when it receives it. Verify: AC14 and AC15 tests pass, and existing adapter and fake-client tests pass.

- [x] 7. **Outbox sending, timeouts, and history.** Write AC8, AC21, AC22 tests and missing-file tests. In `sendRow`, replace the full read with validation: use `lstat` and `realpath`, require a regular file directly inside the real `media/outbound/` directory, reject `.part` names and symlinks, require the file name to match the row id, and check readability. Pass the path and stored metadata to the transport. For a disallowed path, fail directly with `media path not allowed` without reading it. For a missing, unreadable, or empty file, or missing metadata on an otherwise allowed file, fail directly with `media file missing`. Treat an empty-string `media_path` as a media row, not as text. Extend `markSent`/`storeOutbound` to write history metadata before deletion, and backfill metadata if an earlier echo stored the same message without it. Apply `outbox.media_send_timeout_ms` in `armSendTimeout` when the row is a media row. Verify: the AC8, AC14, AC15, AC21, and AC22 tests pass, together with `test/outbox`.

- [x] 8. **Lifecycle cleanup.** Write AC17 and AC18 tests. Add one cleanup helper in `Outbox` and call it after each persisted transition to `sent`, `failed`, or `cancelled`. Delete only the server-derived file `<data_dir>/media/outbound/<id>`, never the stored `media_path` of a legacy row. Deletion errors are logged by id and reason and do not change the row status. Persist the terminal status before deleting, including in `prepareForExit`. Verify: AC16–AC18 tests pass.

- [x] 9. **Orphan sweeps and retention.** Write AC19 and AC20 tests. Run the startup sweep as described below. Add the same orphan sweep to `Bridge.sweepMedia()` for the daily run, while excluding only the top-level `media/outbound/` directory from `deleteExpiredMedia`. Retain files whose names match a non-terminal outbox row (`queued`, `held_shabbat`, `sending`, `retrying`) and files of registered in-flight uploads. Gate B: `unconfirmed` is terminal for the staged file, because the file was already deleted on `sent`. Delete all other files, including every `.part` that is not an in-flight upload. Remove stray symlinks themselves without following them. Serialize sweeps and catch sweep errors so startup and later daily runs continue. Verify: AC19 and AC20 tests pass and `test/ingest/ingest.test.ts` still passes.

  Startup ordering for this step: before `bridge.server.listen`, run only the outbound orphan sweep. `Outbox.resume()` currently runs later, after connecting; interrupted `sending` rows remain non-terminal until then, so their files survive this early sweep. Run another outbound sweep immediately after `outbox.resume()` to remove files of rows that recovery failed. Neither sweep needs the old retention pass to move.

- [x] 10. **CLI.** Write AC24–AC27 tests. Branch `wab send` when `--file` is present, leaving the existing text request unchanged. Validate local inputs before any request, then stream with `createReadStream` and `Readable.toWeb`, `duplex: "half"`, a `Content-Length` from the checked size, and `Content-Type: application/octet-stream`. Build query parameters with `URLSearchParams`, appending each mention. Cover the whole upload and response with one timer and `AbortController`; always clear the timer and destroy the stream. Do not retry automatically after a timeout or network error. Print only control-safe errors. Update usage text. Verify: `npx vitest run test/cli/send-file.test.ts` passes.

- [x] 11. **Privacy and log checks.** Write a test that uploads and sends a file with a distinctive caption, filename, and content, including failure paths, and asserts that the new feature's logs contain none of them and no full chat id. Sanitize filesystem errors to fixed messages before storing or logging them. Verify: that test and `test/no-personal-identifiers.test.ts` pass.

- [x] 12. **Documentation.** Document the endpoint, both URL forms, parameters, responses, detection, limits, cleanup, and the removal of `media_path` in `README.md`. Update the API and CLI sections of `docs/SPEC.md` to point to the new behavior. Add the new config keys to `config.example.yaml`. Verify: AC28 checks pass.

- [x] 13. **Full verification and PR.** Run `npm ci`, `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build`. Mark completed steps in the plan. Open exactly one PR to `main`, noting why `file-type` became a direct dependency and that `media_path` is a breaking change. CI (`.github/workflows/ci.yml`) runs lint, typecheck, and tests on pull requests; no workflow change is needed.

- [ ] 14. **Independent review and merge.** An independent reviewer in a separate session reviews the PR against the SPEC and this plan after CI runs. Address findings with new commits and rerun checks. After review and green CI, write the short summary for the owner. Only the repository owner merges this PR.

## Acceptance criteria and tests

Test files below are new unless marked existing. Parameterized tests cover each listed case under the same test name.

| AC | Test that proves it |
|---|---|
| AC1 | `test/api/send-file.test.ts` — "AC1 stages an authenticated PDF and enqueues one row" (checks 202 body, bytes, 0600 file, 0700 directory, and the outbox row) |
| AC2 | `test/api/send-file.test.ts` — "AC2 stages a file through the account alias"; also checks that a different account is 404 |
| AC3 | `test/api/send-file.test.ts` — "AC3 rejects missing and wrong tokens without writing a file" |
| AC4 | `test/api/send-file.test.ts` — "AC4 rejects oversized uploads by content length and while streaming" (raw HTTP request in both forms, with a small configured limit, plus a file exactly at the limit) |
| AC5 | `test/api/send-file.test.ts` — "AC5 rejects an empty file" |
| AC6 | `test/api/send-file.test.ts` — "AC6 deletes the partial file when the client disconnects" (waits until a partial file exists, destroys the socket, then polls until cleaned) |
| AC7 | `test/api/send-file.test.ts` — "AC7 rejects media_path on text send and keeps text sending" |
| AC8 | `test/outbox/outbound-media.test.ts` — "AC8 fails media rows outside the staging directory without reading them" (outside file, traversal, nested file, symlink, `.part`; cleanup leaves the outside file untouched) |
| AC9 | `test/media/outbound-detect.test.ts` — "AC9 detects kind and MIME from magic bytes despite a misleading filename" (valid JPEG, PNG, MP4, MP3, Ogg Opus/Vorbis, and PDF samples, also through the API as a table); `test/api/send-file.test.ts` — "AC9 stores detected media for an uploaded JPEG" |
| AC10 | `test/media/outbound-detect.test.ts` — "AC10 sends WebP GIF and unknown files as documents and honors MIME fallbacks" |
| AC11 | `test/api/send-file.test.ts` — "AC11 honors as=document for a JPEG and rejects an invalid as" |
| AC12 | `test/api/send-file.test.ts` — "AC12 preserves Hebrew and other Unicode query metadata" (includes repeated mentions, `+`, `&`, and emoji) |
| AC13 | `test/media/outbound-detect.test.ts` — "AC13 sanitizes display filenames"; `test/outbox/outbound-media.test.ts` — "AC13 stores and sends the sanitized filename" |
| AC14 | `test/outbox/outbound-media.test.ts` — "AC14 passes the staged path to the transport"; `test/sessions/baileys-outbound-media.test.ts` — "AC14 builds streamed Baileys content for every kind" (image, video, document, audio, caption, quote, and document mentions) |
| AC15 | `test/outbox/outbound-media.test.ts` — "AC15 stores an audio caption without sending it"; `test/sessions/baileys-outbound-media.test.ts` — "AC15 builds audio content without caption or voice note" |
| AC16 | `test/api/send-file.test.ts` — "AC16 holds a file during the quiet window and refuses no_hold" |
| AC17 | `test/outbox/outbound-media.test.ts` — "AC17 keeps staged files across rate limits retries and restarts"; same file — "AC17 deletes the staged file on sent and does not keep it for unconfirmed" (Gate B resolution of issue 1) |
| AC18 | `test/outbox/outbound-media.test.ts` — "AC18 deletes staged files on sent failed and cancelled" (cancel through `DELETE /v1/outbox/<id>`, failed ack, exit, and restart recovery) |
| AC19 | `test/media/outbound-storage.test.ts` — "AC19 startup and daily sweeps remove orphans and partial files"; same file — "AC19 daily sweep keeps concurrent in-flight uploads" |
| AC20 | `test/media/outbound-storage.test.ts` — "AC20 retention deletes expired inbound media and keeps staged outbound files" |
| AC21 | `test/outbox/outbound-media.test.ts` — "AC21 uses separate send timeouts for media and text" (defaults and custom values) |
| AC22 | `test/outbox/outbound-media.test.ts` — "AC22 returns sent file metadata from message history" (includes an earlier duplicate echo) |
| AC23 | `test/config/outbound-media.test.ts` — "AC23 loads default and configured outbound media settings" |
| AC24 | `test/cli/send-file.test.ts` — "AC24 streams a local file and prints the JSON response" (checks streaming request and default basename) |
| AC25 | `test/cli/send-file.test.ts` — "AC25 rejects invalid local files and flags without a request" (includes a directory and conflicting captions) |
| AC26 | `test/cli/send-file.test.ts` — "AC26 sends every file option as a query parameter" (separate `--text` and `--caption` cases) |
| AC27 | `test/cli/send-file.test.ts` — "AC27 aborts an upload that exceeds the timeout" (local server that never responds, small `WAB_UPLOAD_TIMEOUT_MS`) |
| AC28 | `test/config/examples.test.ts` (existing) — new test "AC28 documents file sending in README and example config"; plus `npm run lint`, `npm run typecheck`, and `npm test`, locally and in CI |

Additional coverage: `test/media/outbound-storage.test.ts` — "returns 507 and removes partial files when staging fails"; `test/api/send-file.test.ts` — "rejects invalid metadata before reading the body and cleans up after an insert failure"; `test/outbox/outbound-media.test.ts` — "fails a row whose staged file is missing or unreadable without retrying"; `test/api/send-file.test.ts` — "does not log captions filenames contents or chat ids".

## Files

Created:
- `src/media/outbound.ts` — detection, filename sanitization, staging, path checks, cleanup, orphan sweep.
- `src/api/send-file.ts` — query validation and upload request handling.
- `test/media/outbound-detect.test.ts`, `test/media/outbound-storage.test.ts`, `test/api/send-file.test.ts`, `test/outbox/outbound-media.test.ts`, `test/sessions/baileys-outbound-media.test.ts`, `test/config/outbound-media.test.ts`, `test/cli/send-file.test.ts`.
- `docs/SPEC-file-sending.md`, `docs/PLAN-file-sending.md`.

Changed:
- `src/api/server.ts`, `src/bridge.ts`, `src/outbox/outbox.ts`, `src/storage/db.ts`, `src/storage/retention.ts`, `src/config/load.ts`.
- `src/sessions/client.ts`, `src/sessions/baileys.ts`, `src/sessions/fake.ts`.
- `src/cli/wab.ts`.
- `package.json`, `package-lock.json`.
- `test/helpers.ts` (optional helper overrides), `test/config/examples.test.ts`, and any existing test that must adapt to the transport union.
- `README.md`, `config.example.yaml`, `docs/SPEC.md`.

Unchanged: `src/media/files.ts` inbound download behavior, `.github/workflows/ci.yml`, and normally `src/main.ts`, because its daily call to `Bridge.sweepMedia()` can run the new sweep.

## New dependencies

- `file-type` pinned to `21.3.4`, promoted from a transitive dependency of Baileys to a direct dependency. ESM-compatible and requires Node >= 20. No other new package. Explain this in the PR.

## Risks and unknowns

- **Security boundary.** Legacy rows and symlinks must never cause a read or deletion outside the staging directory. Validate at send time, use server-generated names, and reject every client-supplied `media_path`.
- **Sweep races.** The daily sweep can run during an upload. In-memory reservations protect uploads; tests must hold an upload open while sweeping.
- **Cleanup during an in-flight send.** A row can fail after a timeout or error ack while Baileys still uses the file. Follow the SPEC and delete on the terminal transition; an already open Linux file descriptor remains readable. Late success or a late ack must not resend.
- **Outbox regressions.** Cleanup touches several existing state transitions. Run the full outbox suite after steps 7 and 8.
- **Memory use in Baileys.** The bridge streams to disk and Baileys encrypts media as a stream, but Baileys still loads images to generate thumbnails and writes its own temporary files under the system temporary directory, up to roughly two additional copies during an image, video, or audio send. The worker itself will not buffer the whole file.
- **Disk use.** Gate B: there is no total quota in v1. Files held over a quiet window, stalled uploads, or many concurrent uploads can fill the disk. Node's existing 300-second request timeout ends stalled requests. Rely on per-file limits and 507 responses for v1. This is a known limitation.
- **Ambiguous client timeouts.** If the CLI times out after the server enqueued the file, retrying could send a duplicate. The error tells the caller to check `wab outbox` before retrying.
- **Version skew.** An old CLI sends `media_path` and gets 400 from the new server; a new CLI gets 404 from an old server. Update the server and the CLI together.
- **Legacy pending rows.** Pending rows that still use the old file-path mechanism will fail after upgrade instead of sending the wrong content.
- **Realistic test media.** Minimal headers are enough for some types but not all. Build fixtures in code and verify them with `file-type`; do not commit private media.
- **Optional media tooling.** Baileys generates thumbnails with optional image libraries or `ffmpeg`. A missing optional library or unsupported forced format can reduce previews or fail a send. No conversion is added.

## Issues found in SPEC

1. **`unconfirmed` conflicts with deleting on `sent`.** The SPEC said to keep the file while `unconfirmed` and to delete it when `sent`. In the current code, `unconfirmed` is reached only from a row already marked `sent`, after a 479 ack. That row is never resent. **Gate B resolution:** delete the staged file immediately when the row reaches `sent`. Do not keep it for `unconfirmed`. Sweeps do not retain files for `unconfirmed` rows.
2. **Missing, unreadable, and disallowed boundaries overlap.** If a file is missing, `realpath` cannot resolve it. Proposed default: first reject paths that are lexically outside the staging directory, then report a missing allowed file as `media file missing`. Prioritize disallowed paths for traversal and symlinks. The SPEC also does not cover a row with no `media_json`; fail it closed.
3. **Legacy rows on upgrade.** Existing pending `media_path` rows will fail after this change. This is consistent with closing the exposure, but the SPEC does not describe the upgrade.
4. **Sweep versus active uploads.** Read literally, the daily sweep deletes every `.part` and every file without an outbox row, which would delete uploads still in progress. Proposed default: protect active uploads, as planned in step 9.
5. **History shape and duplicate echoes.** `ingestMessage` stores `downloaded: false` for every media item. Proposed default: write that same extra field through the existing ingest path so inbound and outbound metadata match. If an echo is stored first, the duplicate is ignored; backfill the metadata onto that existing message so AC22 holds.
6. **MIME fallback details.** The SPEC does not list supported filename extensions. Some containers are detected with a generic or different MIME: generic Ogg is `application/ogg`, and a ZIP-based Office file may be detected as `application/zip` if its internal entries are incomplete. Magic bytes win as specified. Generic Ogg would therefore be sent as a document; actual Opus and Vorbis files are detected as audio. Proposed default: follow the specified precedence and use the built-in extension map in step 3.
7. **Unspecified request validation.** The SPEC does not define invalid MIME syntax, duplicate singular parameters, invalid `no_hold`, or a different `Content-Type`. `URLSearchParams` silently accepts malformed percent-encoding and invalid UTF-8, so malformed encoding needs an explicit strict check. Proposed default: accept `type/subtype` with optional parameters and reject control characters; reject duplicate singular parameters and any `no_hold` value other than `true` or `false` with 400; require `application/octet-stream` and reject other content types with 400; reject empty mentions with 400.
8. **Configuration optionality.** `outbox.send_timeout_ms` is currently required whenever the `outbox` block exists. Setting only `outbox.media_send_timeout_ms` would fail validation, although the SPEC says both new keys are optional. Proposed default: make `send_timeout_ms` optional with the existing 30000 default.
9. **Filename rules.** With no filename, the response and metadata omit it while Baileys sends the document as `file`; an explicitly empty filename is stored as `file`. Keep both behaviors. For sanitization, treat both forward slashes and backslashes as separators, take the last segment, remove Unicode control characters, truncate by Unicode code point, and map a resulting `.` or `..` to `file`.
10. **CLI details.** The CLI checks the size against its local config, which can differ from the server's config; the server remains authoritative. The SPEC does not define an invalid `WAB_UPLOAD_TIMEOUT_MS` or file-only flags used without `--file`. Proposed default: reject an invalid timeout before sending, and reject file-only flags without `--file` with exit 1 instead of silently ignoring them. If `--text` and `--caption` are equal, send the value once.
11. **Caption length.** The SPEC mentions a 1,024-character caption only as an example and sets no limit. Longer encoded metadata will get Node's own 431 response before the handler runs. Proposed default: add no new caption limit and document the existing HTTP header limit.
12. **SPEC status.** The SPEC header still says it is a draft awaiting approval. Update that line when copying it into the implementation PR.

## Rollback

- Revert the implementation PR with a single revert PR, reviewed independently and merged by the repository owner. Prefer a forward fix if only a small defect exists, because reverting restores the old `media_path` exposure. If the old version must run, restrict API token access until the replacement is restored.
- Before reverting in production, stop accepting file uploads and let pending file rows finish, or cancel them. The old version reads `media_path` directly and would send a staged file as a generic document named after its id, because staged files have no extension.
- Roll back the server and the CLI together.
- Leave the nullable `outbox.media_json` column in place. The old version uses explicit insert columns and ignores it. Stored history metadata needs no migration.
- The old config schema strips unknown keys, but remove the two new config keys for clarity. Keep the old retention behavior in mind: after rollback, age-based retention applies to the whole media directory again.
- After stopping the new version and with the owner's approval, remove only leftover files inside `<data_dir>/media/outbound/`. Keep a database backup from before the upgrade until the release is stable.

## Post-merge steps (not part of the PR)

1. Deployment is a separate step after merge and requires the repository owner's explicit approval. Before deploying, check for pending legacy file rows, take a database backup, and update the server and CLI together.
2. After deployment, verify that text sending and the outbox still work. Run an offline or unauthenticated check that does not send a message.
3. A live WhatsApp smoke test runs only with the owner's approval and only to recipients the owner approves, never from Friday 12:00 until Saturday night. Send a small document and an image, confirm delivery, history metadata, and deletion of the staged files.
4. If the smoke test fails, follow the rollback path above.

## Decisions

- 2026-12-29 — Gate A: support documents, images, video, and audio, with a configurable default limit of 50 MB.
- 2026-12-29 — Proposed one PR, with fine-grained commits, because the server and CLI interfaces change together.
- 2026-12-29 — Gate B: delete the staged file immediately when the outbox row reaches `sent`. Do not keep it for `unconfirmed`; unconfirmed rows are never re-sent.
- 2026-12-29 — Gate B: no total disk cap for pending staged files in v1; keep only the per-file `media.max_outbound_bytes` limit (default 50 MB). Known limitation.
- 2026-12-29 — Gate B: the other smaller SPEC gaps listed in this plan use the proposed defaults.

## Notes / next session

- Implementation started after Gate B. Progress is tracked by the step checkboxes above.
- 2026-12-29 — Review fix round 1: serialize outbound sweeps, recompute keep-state immediately before each delete, refuse a symlink `media` directory, and tighten AC4/AC14/AC15/AC17 coverage plus the insert-failure cleanup test.
