# PLAN: Inbound file retrieval

Spec: [SPEC-inbound-file-retrieval.md](SPEC-inbound-file-retrieval.md) | Branches: `cursor/saved-contact-sync-4ad8` (PR 1), `cursor/inbound-file-retrieval-2cd3` (PR 2) | Status: PR 2 implemented, awaiting review

Gate A approved by the repository owner on 2026-12-29. Gate B go-ahead recorded on 2026-12-29. Baseline: `8d11b23` (Baileys 7.0.0-rc14). The implementation branch uses the cloud-agent naming required for this session; the plan originally named `feat/saved-contact-sync` for PR 1.

## Scope and delivery

Two sequential PRs are planned under this one document, because 52 acceptance criteria cover two largely independent subsystems. Contact synchronization is the largest technical unknown and can be reviewed and deployed independently.

- **PR 1: saved contacts (steps 1–6).** Adds the read-only contact sync, sender resolution, and the optional webhook field `media.sender_known`. It does not change downloads. AC47–AC50 are completed here.
- **PR 2: inbound file retrieval (steps 7–23).** Adds streaming retrieval, the reupload fix, view-once enforcement, retention, webhooks, and the CLI. It consumes PR 1's classifier for auto-download. The view-once fix and the retrieval API are never shipped separately, so no new endpoint exists without its restrictions.

If the owner prefers, PR 2 can be prepared on a branch stacked on PR 1, but it targets `main` only after PR 1 is merged. Both PRs use small, ordered commits.

The implementer does not merge either PR. An independent reviewer reviews each PR in a separate session after CI runs. Both changes touch security and user-visible behaviour, so only the repository owner merges them.

Where the SPEC leaves an implementation detail open, this plan states a default, also summarized under "Issues found in SPEC". The approved SPEC is not changed by this document.

## Design notes from the current code

- `src/api/server.ts` authenticates before routing, and `media` is already in `ROUTE_HEADS`, so both URL forms reach the same handler. Parse the raw query strictly: `URLSearchParams` accepts malformed percent-encoding.
- `mapBaileysMessage` and `unwrap` in `src/sessions/baileys.ts` stop after five wrappers. Detection for retrieval must inspect up to 16 levels without entering quoted messages.
- The existing `sender.phone` can be derived from a group's `participantAlt` or `remoteJidAlt`. The new classifier must not use `sender.phone` as evidence; store a separate sender-specific alternate identifier.
- `Bridge.history` returns stored messages directly from `GET /v1/messages`. Strip the internal alternate identifier there as well as in webhooks.
- `ensurePrivateDir` calls `chmod`, which follows symlinks. Check directories with `lstat` before changing permissions. `readStoredMedia` currently swallows every error, so unsafe objects need a distinct error.
- `Bridge.relink` deletes `authDir` before calling the client's `relink`. Invalidate media and contact state synchronously at the start of `Bridge.relink`.
- `Bridge.start` starts listening before `src/main.ts` runs the first `sweepMedia()`. Backfill and crash cleanup therefore run in `Bridge.start`, before listening.
- `InboundPipeline.deliver` is synchronous. Keep it synchronous and read only local identity mappings for classification.
- Baileys `downloadMediaMessage` selects content with `getContentType`, which uses the first content key and stops after five wrappers. Pass a cloned message containing only the mapped media content.
- `updateMediaMessage` mutates the object passed to it and emits `messages.update`. Work on copies, and suppress the event produced by a timed-out reupload as well as its direct result.
- Baileys `decodeSyncdMutations` silently skips some corrupt records, and `decodeSyncdSnapshot` and `decodePatches` only log warnings for some integrity failures. The contact reader must fail closed itself. The decoded callback omits the SET/REMOVE operation.
- All listed Baileys app-state helpers (`extractSyncdPatches`, `downloadExternalPatch`, `decodeSyncdSnapshot`, `decodeSyncdPatch`, `decodeSyncdMutations`, `newLTHashState`, `ALL_WA_PATCH_NAMES`) are exported from the installed `baileys` package. Keep Baileys types inside the adapter modules.
- CLI `parseFlags` treats only `confirm` and `no-hold` as boolean flags. Add `remote` and `allow-view-once`. Do not reuse `uploadTimeout` for the new timeout variable because it accepts an empty value as the default.

## Steps

For every behavior step, write the named tests first, run them, and confirm they fail for the expected reason before writing the implementation. Write the reupload regression test against the existing behavior first. Existing text-sending and outbound-file tests are characterization tests.

All tests use offline vitest, fake clients, `ManualClock` or deferred promises, temporary directories, and synthetic data. Tests must not open a WhatsApp socket. Use only synthetic identifiers such as `111@s.whatsapp.net`, `222@lid`, and `333@g.us`, or the existing synthetic fixtures in `test/helpers.ts`.

### PR 1: saved contacts

- [x] 1. **Baseline.** After Gate B, branch `feat/saved-contact-sync` from current `main` and copy the approved SPEC and this PLAN to `docs/SPEC-inbound-file-retrieval.md` and `docs/PLAN-inbound-file-retrieval.md`, updating only the SPEC status line to record approval. Run `npm ci`, `npm test`, `npm run lint`, and `npm run typecheck`. If `main` has moved past `8d11b23`, check the touched files and update this plan.

- [x] 2. **Contact storage.** Write migration and storage tests. In `src/storage/db.ts`, create one additive table `saved_contacts` with `account`, `record_type` (`contact` or `mapping`), `record_key`, normalized identifiers, and a saved flag, with a composite primary key. Use one JSON column for the normalized identifier set if that keeps a single table simple. Do not store names. Add transactional replace, mark-unknown, clear, and read methods. Create `src/contacts/store.ts` for normalization and lookup. Verify: reopening an old database adds the table and preserves existing rows and data; two accounts remain isolated; a failed replacement rolls back; media retention leaves contacts intact.

- [x] 3. **Read-only full app-state sync (AC47, AC48, AC50).** Write AC47, AC48, and decoder tests. Create `src/sessions/baileys-contacts.ts` and expose narrow optional methods through `AdapterSocket`: read a complete contact snapshot and subscribe to `contacts.upsert`. Give the reader the existing socket `query` and a read-only getter for `app-state-sync-key`; never give it a writable key store.
  - Request all `ALL_WA_PATCH_NAMES` collections from version 0 with `return_snapshot: "true"`, using the same `w:sync:app:state` query as Baileys. Follow `has_more_patches` from the locally decoded version and fail if pagination makes no progress or exceeds a 60-second internal deadline.
  - Decode snapshots with `decodeSyncdSnapshot` and patches with `decodeSyncdPatch`, always with MAC validation enabled. Load external patch mutations into a copy first. Pass a capturing logger and fail on any integrity warning.
  - Compare the number of decoded records with the number supplied. For snapshots, if the returned map is smaller, decode the records with `decodeSyncdMutations` to count successful records; fewer successful decodes fails the sync. For patches, Baileys calls the callback in input order, so equal counts allow each callback to be paired with the original mutation's operation. Apply SET and REMOVE by collection and index. Fail on a count mismatch.
  - Fail if an expected collection is missing, a collection has an error, a key is missing, or the result is incomplete. Accept an empty collection only under the narrow rule in issue 3.
  - Keep only `contactAction` and `lidContactAction` results: identifiers, mappings, and whether `fullName` or `firstName` is non-empty after trimming.
  - Verify: `npx vitest run test/sessions/baileys-contacts.test.ts` passes using encrypted synthetic patches generated with Baileys `encodeSyncdPatch`, synthetic snapshots, and a fake query that refuses unexpected requests. Assert that stored Baileys versions are unchanged and no reset, history sync, or relink occurs.

- [x] 4. **Contact scheduling and lifecycle (AC50).** Write AC50 tests. Create `src/contacts/sync.ts`. Start a background sync when the connection opens, reschedule every 15 minutes with the injected clock, and coalesce `contacts.upsert` to at most one run every 5 seconds. Serialize runs; an event during a run schedules one follow-up run. Retry failures after 1 minute with one pending retry.
  - On an empty or missing `name` in `contacts.upsert`, immediately persist the matching entries as unknown. Do not use a named event as proof of saving. Do not let a sync that started before such an invalidation restore the invalidated entry; keep it unknown until the follow-up sync succeeds. Ignore `contacts.update` for classification.
  - Set classification to unavailable on startup, disconnect, reconnect, and failure. Tag each run with socket, account, and generation, and apply only current results.
  - On logout or relink, invalidate immediately and clear the persisted account store synchronously. If clearing fails, refuse to classify any sender as known and do not proceed with a relink into another account until the clear succeeds.
  - Clear all timers on close. Verify: AC50 tests pass with `ManualClock`, including a late result after relink and shutdown.

- [x] 5. **Sender identity and webhook field (AC47–AC49).** Write AC47–AC49 tests. Store optional internal `sender.alternateId` for new media messages: `participantAlt` in groups and `remoteJidAlt` in private chats, including LID alternates. Add a synchronous read-only adapter method that reads only the requested local `lid-mapping-<id>.json` entries for numeric identifiers and `<lid>_reverse`, distinguishing a missing entry from a read or parse error; add an injectable mapping seam for fake sockets and `FakeWhatsAppClient`. This avoids mirroring the authentication directory and keeps payload construction synchronous.
  - Resolve the closure of the sender, its alternate identifier, contact pairs, and local mappings. Fail closed on conflicts as specified. For a private chat, include the chat counterpart. Never use `sender.phone`, display names, or message-derived alternate identifiers as global mappings.
  - Add optional `media.sender_known` to `src/webhook/schema.ts` and compute it in `src/webhook/payload.ts` for messages and digests. Strip `alternateId` from `Bridge.history`. Catch lookup errors and emit false. Leave dispatcher retries unchanged.
  - Document `sender_known` and its fail-closed behavior in `README.md`. Verify: AC47–AC50 tests and existing webhook, history, and pipeline tests pass.

- [x] 6. **PR 1 verification and merge.** Run the full checks listed in step 22 and open PR 1 to `main`. Obtain an independent review and green CI, then send the owner a short summary in Hebrew. Only the owner merges. PR 1 needs no CLI update. Verification and the PR are done; independent review and the owner merge remain.

### PR 2: retrieval

- [x] 7. **Second baseline and configuration (AC38).** Branch `feat/inbound-file-retrieval` from `main` after PR 1. Write AC38 tests. Add optional positive safe integers `media.max_inbound_bytes` and `media.inbound_download_timeout_ms` to `src/config/load.ts`, following the existing outbound keys, with defaults 52428800 and 120000 applied where read. Reject timeout values above Node's maximum timer delay (2147483647). Add synthetic streaming fixtures and an extended fake transport in `test/media/inbound-fixtures.ts`. Verify: `npx vitest run test/config/inbound-media.test.ts` passes. The implementation branch uses the cloud-agent name `cursor/inbound-file-retrieval-2cd3`.

- [x] 8. **Ingest detection and proto persistence (AC10, AC11, AC12, AC24, AC45).** Write mapping, persistence, and backfill tests. Create `src/sessions/inbound-media-store.ts` to hold saved protos behind a transport-neutral interface.
  - Detect view-once from `key.isViewOnce`, the message's own wrapper chain, and its own media fields, never from quoted content. Allow media mapping through 16 wrappers; leave text unwrapping otherwise unchanged. Store `viewOnce` and `voice` in `media_json`. For a received withheld view-once message or an over-depth wrapper chain that has no mappable content, store a minimal media marker so the API can return the specified response; mark over-depth content as uninspectable and do not save it as downloadable. Preserve the existing behavior for other messages that cannot be mapped.
  - Save protos, including supported view-once media, through per-message serialized atomic writes: random temporary file, exclusive creation, mode 0600, and rename. Keep existing proto filenames. Read through a no-follow handle. Track writes, catch errors, and expose flush, list, and delete operations. Duplicate deliveries must not clear a positive view-once marker.
  - Add narrow synchronous database updates that merge media metadata, so setting or clearing a path preserves restrictive flags.
  - In `Bridge.start`, backfill legacy rows before opening the API and before any retention sweep. Never clear a true flag.
  - Verify: AC-named tests in `test/sessions/inbound-media-store.test.ts` pass, including restart, failed writes, and unsafe proto paths.

- [x] 9. **Safe file storage and filenames (AC8, AC9, AC15, AC16, AC19).** Write storage and filename tests. Create `src/media/inbound-files.ts` and `src/media/inbound-names.ts`. Extract only generic helpers from `src/media/outbound.ts` into a shared module if needed, re-exporting them for existing callers, and reuse `isValidMime`.
  - Derive the v2 path as SHA-256 of the unambiguous JSON encoding of `[account, chatId, messageId]`. Derive legacy names with the existing `saveMediaFile` rule. Reject unsafe chat directories and legacy ids that are not single path components. Keep `saveMediaFile` only if existing tests still need it; no retrieval path writes through it.
  - Implement exclusive staging, counted streaming writes with backpressure, incremental SHA-256, verification, rename, and no-follow reads. Check free space with `statfs` before writing and map local errors to fixed errors.
  - Implement filename sanitization, fallback extensions, and `Content-Disposition`. For generated filenames, use a static reverse map of the existing MIME table, then `fileTypeFromBuffer` on a small prefix, then the kind fallback.
  - Verify: `npx vitest run test/media/inbound-files.test.ts test/media/outbound-detect.test.ts test/media/outbound-storage.test.ts` passes.

- [x] 10. **Streaming transport (AC1, AC20).** Write reupload regression tests first and confirm the existing adapter does not request a reupload for `error.output.statusCode` 404 or 410. Add an optional narrow inbound-media transport object to `WhatsAppClient`, implemented by the Baileys adapter and the fake client; the bridge fails closed if it is absent. Keep existing transport-level buffered methods only for existing transport tests, or migrate those tests; the public bridge paths must stop using them.
  - The new stream method calls `downloadMediaMessage(message, "stream", ...)` without `reuploadRequest`. Build a minimal cloned message containing exactly the media kind the bridge mapped, preserving the original key. Normalize `mediaKey`, `fileSha256`, and `fileEncSha256` on the copy.
  - Expose safe metadata (view-once state, size, plaintext hash, availability) separately from bytes, and allow local metadata reads while disconnected.
  - Verify: adapter tests with a mocked Baileys download confirm the selected content for all five kinds and no automatic Baileys retry.

- [x] 11. **Shared retrieval service and cache (AC1, AC6, AC7, AC8, AC13–AC16, AC27).** Write service tests. Create `src/media/inbound.ts` with one service for the new endpoint, legacy endpoint, and auto-download. Enforce the SPEC check order and typed errors with fixed messages.
  - Register an in-flight entry and a reference-counted retention reservation synchronously, before the first filesystem await. Share ordinary downloads by `(account, chat, id)`. Use one FIFO limiter with two slots shared by ordinary, restricted, and automatic downloads.
  - Validate cached files as specified, serving valid cache while disconnected. Delete corrupt derived cache files and download again. Publish by atomic rename, then update the database, then open and return a handle. If the database update fails, remove the newly published file and clear any downloaded state where possible.
  - For auto-download, accept the received inbound message through an internal method. If no row exists yet, return the verified path while holding the reservation until the pipeline stores it. If the row already exists, update it normally.
  - At this stage deny every restricted request by default; step 14 adds approved uncached retrieval.
  - Verify: service tests pass with deferred streams, including three distinct downloads and joined callers.

- [x] 12. **HTTP endpoints and auto-download (AC1–AC5, AC7, AC13, AC14, AC17, AC18, AC26, AC27, AC51).** Write API tests. Add `src/api/media-content.ts` and route `GET media/content` after existing authentication. Require exactly the route segments `media/content`. Parse the raw query, reject malformed encodings, duplicates, empty values, unknown parameters, and forbidden characters before trimming, then resolve the chat.
  - Stream from the opened handle with `pipeline` and backpressure. Track client disconnect through the response `close` event before `writableFinished`, not through normal completion of the incoming request. Close handles and release reservations exactly once. If headers were already sent and streaming fails, destroy the response instead of appending JSON.
  - Route `POST /v1/media/download` and its account alias to the same service with approval always false. Apply the same input checks and reject client-supplied path fields. Map errors uniformly.
  - Change `Bridge.onMessage` to use the internal auto-download method and skip unknown senders, own-sent media, and restricted media while still delivering the message.
  - Update existing bridge tests whose legacy downloads relied on buffering or on missing database rows.
  - Verify: `npx vitest run test/api/media-content.test.ts test/bridge/bridge.test.ts` passes.

- [x] 13. **Reupload and media updates (AC20–AC22, AC44).** Start from the failing regression test in step 10. Read upstream status from `error.output.statusCode`, then `error.statusCode`, then `error.status`. On the first 403, 404, or 410, remove the partial file and call `updateMediaMessage` once on a normalized copy, with a timeout of 30 seconds or the remaining overall time. Inspect the result again, persist any restrictive marker, merge only refreshed `url` and `directPath` into the original proto, and persist before retrying once. Map refusals and other errors as specified.
  - Extend the existing `messages.update` handler to forward media-location updates independently of numeric delivery status. Match an existing received media message by chat and id; if the update uses the other side of a local phone/LID mapping, accept only one unambiguous match. Preserve original protos and view-once markers. Ignore updates with no existing proto, so an update cannot recreate a removed record.
  - Mark reupload attempts invalid after timeout, shutdown, or relink, and discard both their late return values and their corresponding late `messages.update` events.
  - Verify: the regression and AC20–AC22 tests pass, along with existing delivery-signal tests.

- [x] 14. **Approved restricted retrieval (AC10, AC11, AC41–AC45).** Write restricted-transfer tests. Give each approved request its own operation while sharing the global limiter. Stage and verify in a request-specific partial file, open it for reading, unlink it, and only then send headers. For a legacy restricted cached copy, verify and unlink it and clear database download metadata; remove any other derived cached duplicate of that restricted message as well. Abort restricted requests when their client disconnects, and close restricted responses after 300 seconds. Before publishing any ordinary file, recheck the current view-once state; never let a default caller join a restricted operation. Verify: restricted tests pass, including injected unlink failure and concurrent approved and unapproved requests.

- [x] 15. **Timeouts, disconnection, relinking, and shutdown (AC7, AC16, AC17, AC23, AC24, AC25).** Write lifecycle tests. Start one 120-second default deadline when a retrieval begins, including queue time. On timeout, abort, destroy streams, clean partial files before responding, release the slot, and reject all waiters. Guard every later continuation with an aborted flag so a late stream or reupload writes nothing.
  - On WhatsApp disconnect, abort upstream downloads with 503 while leaving cached serving available.
  - On relink, increment the generation and abort downloads before deleting `authDir`; wait for pending proto writes, clear memory, and delete again only if needed before reconnecting. Block proto writes during the deletion window.
  - On `Bridge.close`, stop accepting downloads, abort and clean active downloads and restricted responses, flush pending proto writes, and close response handles before closing the server and database.
  - Verify: lifecycle tests pass without unhandled rejections or recreated files.

- [x] 16. **Retention (AC11, AC28, AC29).** Write retention tests. Extend `deleteExpiredMedia` in `src/storage/retention.ts` and `Bridge.sweepMediaOnce`, keeping the existing serialized queue. Map derived v2 and legacy filenames from database rows; never use stored absolute paths. Delete by message age or file modification time, clear stale database metadata, remove expired protos and memory entries, and prevent expired entries from being restored.
  - Recheck reservations immediately before each deletion and perform the final check and unlink without an intervening asynchronous gap, for example with synchronous filesystem calls at the deletion point. Clear database metadata only if the message is still unreserved.
  - Remove only inactive inbound partial files `.wab-inbound-*.part` and inactive proto temporary files. Never traverse symlinks, and skip the media root if it is a symlink. Leave `media/outbound/` to its existing sweep. Preserve legacy orphan cleanup for other old regular inbound files.
  - At startup, after backfill and before listening, remove leftover partial and temporary files that cannot belong to the new process. The later call from `src/main.ts` is an ordinary sweep and respects reservations.
  - Verify: AC28 and AC29 tests pass with deferred operations that pause a sweep immediately before deletion, plus existing outbound retention tests.

- [x] 17. **Webhook hints and documented client policy (AC10, AC27, AC30, AC31, AC51, AC52).** Write webhook tests. Add the remaining optional media fields to `src/webhook/schema.ts`; the published JSON schema derives from it. Build fields from the current database row when available, using the current time. Compute URL encoding and POSIX quoting with code-based helpers. Include fields before size calculation. Never download while building or delivering a webhook.
  - Add a test-only decision fixture in `test/webhook/inbound-client-policy.test.ts` for AC52. Do not add an assistant client to production code.
  - Verify: webhook tests pass for both payload types, including digest delivery after the quiet window, old payloads, size limits, and unchanged retry bodies.

- [x] 18. **CLI local downloads (AC32–AC34, AC36, AC46).** Write CLI tests. Add `src/cli/media-download.ts` and route `wab media download` to it. Parse boolean `--remote` and `--allow-view-once`; reject repeated or unknown flags for this command. Validate arguments, timeout, and visible destination conflicts before any request.
  - Use `fetch` with the Bearer header and `redirect: "error"`. Send `accept-encoding: identity`. Sanitize returned filenames again with the shared helper. Create the default directory as mode 0700 after checking for symlinks.
  - Stream to an exclusive mode-0600 temporary file in the destination directory, verify length, and publish with `link`, then remove the temporary file. Use numbered names within 255 bytes. If the filesystem does not support hard links, fail safely rather than falling back to an overwriting copy.
  - Implement `--remote` and `--allow-view-once`, and update usage text. Leave the generic `api()` helper and other commands unchanged.
  - Verify: CLI tests against the local test bridge pass.

- [x] 19. **CLI failures and cleanup (AC35, AC37).** Write failure tests. Cover the whole request with one timer and abort controller, and attach temporary SIGINT and SIGTERM handlers for interruptions. Remove the local temporary file on every failure and print no success JSON. Sanitize server errors before writing them to stderr. At the start of each local download, clean only old regular files directly inside the default downloads directory, warning on cleanup errors. Verify: CLI tests with a local HTTP server and an injected response stream for oversized-body cases pass, leaving no partial files.

- [x] 20. **Privacy checks (AC39, AC48).** Add tests with distinctive synthetic captions, filenames, contents, keys, URLs, tokens, and contact names across success, upstream failure, reupload, contact failure, and filesystem failure paths. Convert all new errors to fixed messages. Change the media-specific logging in `Bridge.onMessage` so inbound media entries log neither `chatId` nor full sender identifiers, while preserving existing text-message behavior unless the same change is required for consistency. Verify: privacy tests and `test/no-personal-identifiers.test.ts` pass.

- [x] 21. **Documentation (AC40).** Update `README.md` with both endpoints and URL forms, responses and errors, the meaning of server-local `media.path`, the complete client fetch policy, view-once approval, saved-contact classification, CLI flags and retention, and configuration. State that the client must tell the owner that downloading a view-once file saves a copy, and that approval covers one file and one retrieval. Point the API and CLI sections of `docs/SPEC.md` to the new behavior. Add the commented keys to `config.example.yaml`. Verify: documentation test and `test/config/examples.test.ts` pass.

- [x] 22. **Full verification and PR 2.** Run `npm ci`, `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build`. Mark completed steps in the plan. Open PR 2 to `main`, noting the intentional legacy behavior changes: own-sent and restricted media are refused, errors are no longer all 404, and the CLI default saves locally. CI (`.github/workflows/ci.yml`) needs no change.

- [ ] 23. **Independent review and merge.** An independent reviewer in a separate session reviews PR 2 against the SPEC and this plan after CI runs. Address findings with new commits and rerun checks. After review and green CI, write the short Hebrew summary for the owner. Only the repository owner merges this PR.
  - Review round 1: timeout abort, relink reopen, reservations until stream end, age-based retention, media-location updates, restricted disconnect/300s, CLI EEXIST/interrupt, and the listed non-blocking items.
  - Review round 2: CI close/wait stability, restricted reupload and error mapping, restricted disconnect abort, disk proto load for media-location updates, corrupt restricted cache deletion, and the remaining AC34/AC44 tests.
  - Review round 3: ordinary shared downloads ignore client disconnect and keep the verified cache; restricted disconnect abort stays in place.

## Acceptance criteria and tests

Test files below are new unless marked existing. Parameterized tests cover each listed case under the same test name. AC47–AC50 belong to PR 1; the remaining tests belong to PR 2.

| AC | Test that proves it |
|---|---|
| AC1 | `test/api/media-content.test.ts` — "AC1 streams every supported media kind with safe headers" |
| AC2 | `test/api/media-content.test.ts` — "AC2 serves the same file through the account alias" |
| AC3 | `test/api/media-content.test.ts` — "AC3 authenticates before lookup or file access" |
| AC4 | `test/api/media-content.test.ts` — "AC4 rejects invalid and path-supplying query parameters" |
| AC5 | `test/api/media-content.test.ts` — "AC5 returns 404 for missing mismatched and unsupported messages" |
| AC6 | `test/api/media-content.test.ts` — "AC6 serves a valid cache while WhatsApp is disconnected" |
| AC7 | `test/media/inbound-service.test.ts` — "AC7 shares ordinary downloads and limits upstream concurrency" |
| AC8 | `test/media/inbound-files.test.ts` — "AC8 derives legacy paths without using stored absolute paths" |
| AC9 | `test/media/inbound-files.test.ts` — "AC9 refuses unsafe directories symlinks and outbound files" |
| AC10 | `test/sessions/inbound-media-store.test.ts` — "AC10 detects and stores every view-once form"; `test/api/media-content.test.ts` — "AC10 refuses view-once media without approval" |
| AC11 | `test/media/inbound-restricted.test.ts` — "AC11 protects legacy media before and after backfill" |
| AC12 | `test/sessions/inbound-media-store.test.ts` — "AC12 records voice notes separately from ordinary audio" |
| AC13 | `test/media/inbound-service.test.ts` — "AC13 enforces the message age boundary on every retrieval path" |
| AC14 | `test/media/inbound-service.test.ts` — "AC14 limits declared streamed and cached sizes" |
| AC15 | `test/media/inbound-files.test.ts` — "AC15 rejects empty and integrity-failing downloads"; cache corruption is also checked |
| AC16 | `test/media/inbound-service.test.ts` — "AC16 maps disconnection and local storage failures" |
| AC17 | `test/api/media-content.test.ts` — "AC17 preserves shared downloads and closes disconnected responses" |
| AC18 | `test/api/media-content.test.ts` — "AC18 ignores range headers and returns the full file" |
| AC19 | `test/media/inbound-files.test.ts` — "AC19 builds sanitized Unicode and fallback response filenames" |
| AC20 | `test/sessions/inbound-media-transport.test.ts` — "AC20 reuploads expired media once and persists the refreshed location" |
| AC21 | `test/sessions/inbound-media-transport.test.ts` — "AC21 does not repeat or incorrectly trigger reuploads" |
| AC22 | `test/sessions/inbound-media-transport.test.ts` — "AC22 persists media location updates independently of delivery status" |
| AC23 | `test/media/inbound-lifecycle.test.ts` — "AC23 times out downloads and reuploads and ignores late streams" |
| AC24 | `test/sessions/inbound-media-store.test.ts` — "AC24 saves protos atomically and handles write failures" |
| AC25 | `test/media/inbound-lifecycle.test.ts` — "AC25 relinking clears protos and aborts downloads but keeps allowed cache" |
| AC26 | `test/api/media-content.test.ts` — "AC26 legacy endpoint shares the cache and always refuses restricted media" |
| AC27 | `test/bridge/inbound-auto-download.test.ts` — "AC27 downloads automatically only for allowed configured messages" |
| AC28 | `test/media/inbound-retention.test.ts` — "AC28 startup and daily sweeps remove expired media protos and metadata" |
| AC29 | `test/media/inbound-retention.test.ts` — "AC29 sweeps preserve active downloads and responses" |
| AC30 | `test/webhook/inbound-media.test.ts` — "AC30 adds safe media fields to messages and digests" |
| AC31 | `test/webhook/inbound-media.test.ts` — "AC31 omits restricted hints quotes commands and preserves limits" |
| AC32 | `test/cli/media-download.test.ts` — "AC32 saves a private local file and prints JSON" |
| AC33 | `test/cli/media-download.test.ts` — "AC33 resolves output paths and sanitizes server filenames" |
| AC34 | `test/cli/media-download.test.ts` — "AC34 never overwrites files including concurrent downloads" |
| AC35 | `test/cli/media-download.test.ts` — "AC35 removes temporary files after transfer failures and redirects" |
| AC36 | `test/cli/media-download.test.ts` — "AC36 supports remote mode and rejects conflicting options" |
| AC37 | `test/cli/media-download.test.ts` — "AC37 cleans only old regular files in the default downloads directory" |
| AC38 | `test/config/inbound-media.test.ts` — "AC38 loads and validates inbound media configuration" |
| AC39 | `test/media/inbound-privacy.test.ts` — "AC39 excludes secrets and message content from logs and errors" |
| AC40 | `test/media/inbound-docs.test.ts` — "AC40 documents inbound retrieval configuration and client policy"; plus the full verification commands in step 22, including existing `test/media/outbound-*.test.ts`, `test/api/send-file.test.ts`, `test/cli/send-file.test.ts`, and `test/outbox/outbound-media.test.ts` |
| AC41 | `test/media/inbound-restricted.test.ts` — "AC41 approval permits only one request for one view-once file" |
| AC42 | `test/media/inbound-restricted.test.ts` — "AC42 leaves no server file for approved restricted media" |
| AC43 | `test/media/inbound-restricted.test.ts` — "AC43 isolates approved requests and shares the concurrency limit" |
| AC44 | `test/media/inbound-restricted.test.ts` — "AC44 approved requests retain all other checks and reupload restrictions" |
| AC45 | `test/media/inbound-restricted.test.ts` — "AC45 handles withheld media deep wrappers and quoted view-once media" |
| AC46 | `test/cli/media-download.test.ts` — "AC46 sends the view-once flag only when explicitly requested" |
| AC47 | `test/sessions/baileys-contacts.test.ts` — "AC47 reads saved contacts without changing existing sync state"; `test/contacts/sender-known.test.ts` — "AC47 marks saved contacts in messages and digests" |
| AC48 | `test/contacts/sender-known.test.ts` — "AC48 does not trust profile names or contacts from another account" |
| AC49 | `test/contacts/sender-known.test.ts` — "AC49 resolves sender identities in both directions and rejects conflicts" |
| AC50 | `test/contacts/contact-sync.test.ts` — "AC50 fails closed and clears contacts after removal logout or relink" |
| AC51 | `test/bridge/inbound-auto-download.test.ts` — "AC51 skips auto-download for unknown senders but allows explicit requests" |
| AC52 | `test/webhook/inbound-client-policy.test.ts` — "AC52 documents when automatic fetching or owner approval applies" |

## Test strategy

- Use fake WhatsApp clients and fake adapter sockets only. Build binary fixtures in code, including small distinct chunks, and use small configured limits for size tests instead of allocating 50 MiB files.
- Drive API tests through a loopback HTTP server on an ephemeral port. Use raw requests for malformed queries. Hold response streams open with backpressure or injected streams to test disconnects.
- Inject filesystem faults (ENOSPC, write, rename, unlink, and database errors) at the service's narrow filesystem seam or with spies restored after each test.
- Use `ManualClock` and deferred promises for deadlines and races. Avoid tests that depend on real sleeps.
- Generate contact protocol fixtures with synthetic encryption keys. Include snapshots, subsequent patches, external patches, removals, skipped corrupt records, bad MACs, missing collections, and pagination.
- Run contact tests after steps 3–5, retrieval and bridge tests after steps 12–16, and the full suite at the end of each PR.

## Files to create or change

Create:
- `src/contacts/store.ts`, `src/contacts/sync.ts`, `src/sessions/baileys-contacts.ts`.
- `src/sessions/inbound-media-store.ts`.
- `src/media/inbound.ts`, `src/media/inbound-files.ts`, `src/media/inbound-names.ts`.
- `src/api/media-content.ts`, `src/cli/media-download.ts`.
- `test/media/inbound-fixtures.ts` and the test files named above.
- `docs/SPEC-inbound-file-retrieval.md`, `docs/PLAN-inbound-file-retrieval.md`.

Change:
- `src/bridge.ts`, `src/pipeline.ts`, `src/ingest/ingest.ts` (only if needed to pass through metadata).
- `src/sessions/client.ts`, `src/sessions/baileys.ts`, `src/sessions/fake.ts`.
- `src/storage/db.ts`, `src/storage/retention.ts`, `src/config/load.ts`.
- `src/media/files.ts` (legacy naming helper), `src/media/outbound.ts` (shared helper extraction only).
- `src/api/server.ts`, `src/cli/wab.ts`, `src/webhook/schema.ts`, `src/webhook/payload.ts`.
- `test/helpers.ts` and existing inbound media, bridge, retention, and webhook tests affected by the new restrictions.
- `README.md`, `config.example.yaml`, `docs/SPEC.md`.

Unchanged: package manifests, `.github/workflows/ci.yml`, outbound sending, text sending, Shabbat send rules, and `src/webhook/dispatcher.ts`. `src/main.ts` can remain unchanged because it already calls `Bridge.sweepMedia()`.

## New dependencies

None. Reuse Baileys, `file-type`, Zod, and Node built-ins.

## Risks and unknowns

- **Contact sync protocol.** The separate full sync has not been run against WhatsApp. If WhatsApp omits snapshots, returns unexpected empty collections, or rate-limits full refreshes, senders become unknown and the assistant asks the owner. PR 1 isolates this risk. Verify classification after an approved deployment before relying on automatic fetching.
- **Partial decoding in Baileys.** The pinned decoder tolerates some corruption. Count checks, mandatory MAC validation, and a capturing logger make the contact sync fail closed. Keep Baileys pinned; upgrading it requires rerunning these tests.
- **Contact sync load and privacy.** A full sync reads every app-state collection, including data unrelated to contacts, every 15 minutes and after contact events. Keep unrelated decoded data only transiently in memory, persist only contact identifiers and flags, and never log decoded actions.
- **View-once exposure.** Every retrieval path, including legacy and auto-download, must use the shared service. Any positive marker wins. Legacy unknown files require approval.
- **Late asynchronous work.** Baileys cannot abort its initial fetch, and a reupload can emit a late update event. Generation checks and aborted flags must cover both return paths.
- **Filesystem races and legacy collisions.** The bridge assumes other local users cannot modify its private data directory. No-follow opens and real-path checks reduce risk. Legacy chat directories and filenames are lossy; if two database rows derive the same legacy cached filename, do not serve that ambiguous legacy file and download a new v2 copy instead.
- **Retention races.** Reservations must be registered before asynchronous work and held until responses close. Deterministic race tests cover this.
- **Compatibility.** The new CLI changes the default output of `wab media download`; `--remote` preserves server-path retrieval. Deploy the server before the CLI.
- **Automatic downloads before contact sync.** Files received immediately after connection may not be auto-downloaded. The message is still delivered, and the client can request approval or retry.
- **Disk use.** There is no total disk quota. Per-file limits, two concurrent downloads, retention, and 507 responses limit usage.
- **Platform and filesystem support.** Unlinked open files and hard links are required. The supported server platform is Linux; CLI destinations on filesystems without hard links fail safely.
- **Rollback weakens restrictions.** The previous server allows view-once retrieval and auto-downloads from unknown senders. Prefer a forward fix.

## Issues found in SPEC

1. **Extracting contact removals and detecting partial sync.** Baileys callbacks do not include removal operations, and some decoding failures are skipped or only logged. Default: verify integrity and recover operations by ordered pairing, as described in step 3.
2. **Synchronous identity lookup.** The pipeline builds payloads synchronously. Default: read only the relevant local mapping files synchronously through the adapter, with no network access.
3. **Empty or missing contact collections.** The SPEC requires full snapshots but does not describe a collection that has never contained data. Default: if a requested collection is present without an error and contains neither a snapshot nor patches, treat it as empty only when its reported version is 0, no more patches are pending, and Baileys has no nonzero stored version for it. If a collection returns only patches from version 0, apply them to a fresh state and require full verification. Otherwise fail the whole refresh.
4. **Unknown view-once status in webhooks.** The SPEC says newly built media objects include `view_once`, while legacy unknown status has no boolean value. Default: omit `view_once` and both fetch hints for unknown status. The documented client policy treats a missing value as requiring approval. Never emit false in this case.
5. **Withheld view-once messages.** The current mapper drops messages without content. The SPEC allows withheld messages that were never stored to return 404, but AC45 requires a stored withheld record. Default: store a minimal document-kind marker for a received withheld view-once message, and store an uninspectable marker for an over-depth media wrapper chain. Do not attempt to recover withheld content. A media object with a placeholder kind carries no fetch hint.
6. **Invalid stored hashes.** Default: if a plaintext hash is present but cannot be decoded, return 502 instead of skipping integrity verification. An invalid or missing media key returns 404 `media_unavailable`, as specified.
7. **Legacy endpoint validation.** Default: apply the same chat, id, control-character, and path-parameter validation to legacy requests. Ignore an approval flag there for authorization purposes, returning the required 403 for restricted media.
8. **CLI timeout validation.** Default: accept only decimal positive safe integers up to Node's maximum timer delay; an empty or invalid value exits 1. Remote mode does not run local download cleanup.
9. **Disconnect during download.** Default: if WhatsApp disconnects during an upstream download, return 503 and clean up. Cached files remain available.
10. **Internal alternate identifiers in history.** The history API returns stored rows. Default: remove the internal alternate identifier from that response too, preserving all previously exposed history fields.
11. **Contact sync deadline.** The SPEC sets no deadline for contact sync. Default: fail a sync after 60 seconds so a hung query cannot block later serialized refreshes. This is an internal constant, not a new configuration key.
12. **SPEC status.** The SPEC header still says it is a draft. Update that line to record approval when copying it into the implementation branch.

## Rollback

- Prefer a forward fix. If reverting is necessary, use a revert PR reviewed independently and merged by the repository owner.
- Roll back the CLI first, so it only uses the legacy endpoint, then roll back PR 2 on the server. PR 1 can remain deployed; it can be rolled back separately afterward.
- Before running the previous server, the owner should first clear `media.auto_download` in the deployed configuration or otherwise disable automatic downloads, because the previous version downloads unknown senders' files and permits view-once retrieval. Restrict API token access while the previous version runs.
- Leave additive metadata and the contact table in place. The previous version ignores them. Remove the two new config keys from the deployed configuration for clarity; the previous config schema strips unknown keys.
- The previous server derives legacy filenames and does not reuse most v2 cache files, so it downloads again and writes legacy names. Those downloads remain subject to the old retention sweep.
- Retention deletions are irreversible except through the pre-upgrade backup. Keep that backup until the release is stable.
- Restarting, redeploying, or rolling back requires the owner's explicit approval.

## Post-merge steps (not part of the PR)

1. Deployment is separate and requires the repository owner's explicit approval. Back up the database and note the current configuration before upgrading.
2. PR 1 may be deployed on its own, with approval, to confirm contact synchronization, or both PRs may be deployed together. PR 2's server must include PR 1.
3. Deploy the new server first. Check startup backfill, health, and an unauthenticated request that returns 401. Confirm that existing messages still arrive and that contact sync completed, using safe logs that contain no contact details.
4. Then update the CLI and update the assistant client's instructions to the documented fetch policy. Until the assistant client follows that policy, do not enable automatic client fetching.
5. A live smoke test runs only with the owner's explicit approval and never during the Shabbat quiet window. Use synthetic files supplied by the owner: one ordinary document from a saved contact, one file from an unknown sender to confirm the approval prompt, and, only if the owner agrees, a view-once file to confirm refusal and approved uncached retrieval. Do not relink.
6. If the smoke test fails, follow the rollback path above.

## Decisions

- 2026-12-29 — Gate A: the owner approved the SPEC, including approval for each view-once retrieval and for files from unknown senders.
- 2026-12-29 — Proposed two sequential PRs: saved-contact synchronization first, then inbound retrieval, because contact synchronization is independently useful and carries a separate integration risk.
- 2026-12-29 — No new dependencies.

## Notes / next session

- PR 1 review round 2: an unmapped private-chat alternate no longer clears a saved sender whose id matches the chat; a mapped alternate that conflicts with the counterpart still fails closed. Independent re-review remains.
