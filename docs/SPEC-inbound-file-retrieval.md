# SPEC: Inbound file retrieval

Status: **Approved (Gate A) on 2026-12-29.** Gate B go-ahead recorded the same day. Repo: ZeMeny/whatsapp-bridge. Baseline: `8d11b23` (Baileys 7.0.0-rc14).

## Goal

Let a remote API client or the `wab` CLI retrieve the bytes of received WhatsApp media (documents, images, video, audio, voice notes, and stickers) when the client and the bridge do not share a filesystem. Today the bridge saves downloaded media on the server and returns only a server-side path. This change adds an authenticated streaming download, saves the file on the client machine, and gives the assistant client a safe fetch hint in webhooks. The same change fixes expired-media reupload, requires an explicit per-request approval flag for view-once media, and tells clients whether each media sender is a saved contact.

## Current behaviour (baseline)

- Webhooks carry media metadata: `{present, downloaded, type, mimetype, size_bytes, caption, filename, path}`. `path` is on the server. The webhook schema (`src/webhook/schema.ts`) drops unknown fields. Payloads are limited to 50 messages per chat and 64 KiB.
- Original message protos are kept in memory (up to 500) and in `<authDir>/inbound-media/<b64 chat>--<b64 id>.json` (mode 0600). The write is not awaited and its errors are uncaught. Relinking deletes `authDir`, but the in-memory entries remain. Mapped kinds are image, audio, video, document, and sticker. Voice notes are recorded as plain audio.
- `POST /v1/media/download` calls `Bridge.downloadMedia`, which buffers the whole file, re-downloads on every call, returns a server path, and maps every download error to 404. `wab media download` prints that path. The CLI request helper has no timeout.
- Configured auto-download runs in `Bridge.onMessage` before the pipeline stores the message in the database.
- Baileys rc14 requests a reupload only when `error.status` is 404 or 410, but its HTTP error stores the code in `error.output.statusCode`. The reupload request is therefore never sent. A refreshed media location would also not be persisted, and `updateMediaMessage` can wait forever.
- `src/media/files.ts` writes files non-atomically, does not sanitize message ids, and replaces non-ASCII characters in disk filenames. `resolveChat` accepts any string containing `@`.
- Retention deletes files older than 30 days by modification time, skips `media/outbound/`, leaves stale database metadata, and never deletes saved protos.
- The bridge unwraps view-once wrappers and currently allows those files to be downloaded.
- The bridge does not subscribe to Baileys contact events or store an address book. The webhook field `from.name` is the sender-chosen `pushName`. `ChatDirectory` stores chat display names for routing and resolution; it is not an address book. Baileys persists app-state sync versions in auth keys, and the bridge disables history sync.
- Baileys stores phone-to-LID mappings in the auth key type `lid-mapping`, including `<lid>_reverse` entries. The bridge currently reads this mapping only from phone JID to LID.
- Legacy database rows may contain absolute paths from a previous host.

## Constraints

- Node 24, TypeScript ESM, built-in `node:http` and filesystem APIs. No new dependencies; reuse `file-type` and existing helpers where useful.
- The bridge stays on-demand. `media.default` remains `metadata_only`, and only chats listed in `media.auto_download` are downloaded automatically by the bridge.
- Outbound file sending, text sending, Shabbat send rules, and existing webhook routing stay unchanged. Downloads remain allowed during the Shabbat quiet window, as today.
- Clients never supply a server path. The client-facing API never returns media keys, WhatsApp media URLs, or tokens.
- Logs carry message ids, kinds, sizes, and reasons only. No captions, filenames, file contents, media keys, WhatsApp URLs, tokens, contact names, or full JIDs. Baileys errors can contain media URLs; do not forward or log their raw text.
- The repo is public. Docs and tests use generic placeholders only.
- The change touches security and user-visible behaviour, so the owner merges it. Deploy the server before the CLI.
- All new behaviour is covered by offline vitest tests using fake clients and synthetic data only.

## Design

### Fetch policy

- The bridge downloads media only when a client requests it, except for chats already listed in `media.auto_download`. Building or delivering a webhook never downloads a file. Configured bridge auto-download skips unknown senders and all view-once media, and still delivers the message.
- The assistant client automatically fetches media only when all of these are true: (`addressed_to_bot` is true **or** `chat_type` is `private`) **and** `media.sender_known === true` **and** `media.view_once === false`. The existing `addressed_to_bot` flag reflects mentions and replies. This applies in both private chats and groups. A missing or non-boolean `sender_known` counts as unknown, and a missing or non-boolean `view_once` counts as requiring owner approval.
- In every other case, the assistant client asks the owner first and fetches only after the owner explicitly approves that specific file. This includes files from unknown senders in private chats, unknown senders in groups even when they mention or reply to the assistant, and view-once files. If several reasons apply, one question to the owner must state all of them. Refusal or no answer means no download. Approval from another chat participant does not count. Approval applies to one retrieval of one file and does not make the sender known.
- The assistant client must follow this policy even when the webhook says `downloaded: true` or contains a server-local `path`. It must not read a local or cached copy to bypass approval. Webhook fetch hints never authorize a download.
- The assistant client must use only the new endpoint for an approved view-once retrieval.
- For explicit API requests, the rules about addressing and saved contacts are client policy. The bridge API itself does not reject an authenticated download solely because the sender is unknown: an approved retrieval must remain possible through the same endpoint, and an authenticated bearer client is trusted to obtain approval. The bridge does enforce the rule for its own configured auto-download, which otherwise would save unknown senders' files before the owner was asked. View-once restrictions are enforced by the bridge API as well.

### Endpoint

`GET /v1/media/content?chat=<chat>&id=<id>`, with the compatibility alias `GET /v1/<account>/media/content` (same routing rule as existing routes). Same Bearer auth as every `/v1` route (401 missing, 403 wrong), checked before validation, database lookup, or file access. Tokens are accepted only in the `Authorization` header.

- `chat` (required): chat id or alias, resolved like existing routes. At most 256 UTF-8 bytes.
- `id` (required): message id, 1 to 128 characters from `[A-Za-z0-9_-]`.
- `allow_view_once` (optional): exactly `1` to permit this single request to retrieve view-once media or a file whose view-once status is unknown. `0` or absence means no permission. Any other value, including an empty or repeated value, returns 400. The flag applies only to the current chat and message of that request. It is not stored and does not change any other check. On ordinary media it has no effect.
- Reject control characters (C0, DEL, C1) and bidirectional control characters in either value before trimming. Reject missing, empty, repeated, or unknown query parameters, malformed percent-encoding, and any `path`, `media_path`, or similar client-supplied path.
- Look up the message in the database by `(account, resolved chat, id)`, using the configured account. A message with the same id in another chat or account is not found.

Success: `200` with the original file bytes, streamed from an already opened file handle.

| Header | Value |
|---|---|
| `Content-Type` | Stored MIME type if it is valid ASCII under `isValidMime`; otherwise `application/octet-stream` |
| `Content-Length` | Exact byte size of the opened file |
| `Content-Disposition` | `attachment; filename="<ASCII fallback>"; filename*=UTF-8''<RFC 5987 encoded name>` |
| `X-Media-Kind` | `image`, `audio`, `video`, `document`, or `sticker`. Added so the CLI can print `kind` |
| `X-Content-Type-Options` | `nosniff` |
| `Cache-Control` | `no-store` |

`Range` and `If-Range` are ignored: the server returns `200` with the full file.

Errors are JSON `{error, code?}` and are sent before any file bytes. Error codes are optional except where listed.

| Status | When |
|---|---|
| 400 | Invalid or missing input, unresolved or ambiguous chat, client-supplied path, unsupported derived directory name |
| 401 / 403 | Auth: 401 missing token, 403 wrong token |
| 403 `code: "view_once"` | View-once media requested without `allow_view_once=1`, or any view-once media on the legacy endpoint |
| 403 `code: "view_once_unknown"` | The bridge cannot establish whether the media was view-once and the new endpoint was called without `allow_view_once=1`, or the legacy endpoint was called |
| 403 `code: "unsafe_path"` | A media directory or file is a symlink, is not the expected type, or resolves outside the allowed directory |
| 404 | Unknown message, non-media message, unsupported media kind, or own-sent media (`code: "own_media"`) |
| 404 `code: "media_unavailable"` | No saved proto is available for an uncached file (for example after relinking), or WhatsApp withheld the media content |
| 410 | Message older than the retention period, or WhatsApp media expired and the single reupload failed or returned expired media again |
| 413 `{error: "file too large", max_bytes}` | Declared size, streamed bytes, or cached size exceeds `media.max_inbound_bytes` |
| 502 | Integrity failure: size or SHA-256 mismatch, empty content, decryption failure, or another upstream download failure |
| 503 | No valid cached file and WhatsApp is disconnected, or the connection drops during the download |
| 504 | Download or reupload timeout |
| 507 | Insufficient disk space or a local read, write, rename, or database failure while storing the file |

502 is included so that corrupted or broken upstream content is distinguishable from expired media and is not served.

### Check order

1. Authenticate.
2. Validate input and resolve the chat.
3. Look up the database row. Return 404 for unknown, non-media, unsupported, and own-sent messages, including messages sent through the bridge.
4. Check view-once. Return 403 for view-once or unknown status unless this is a request to the new endpoint with `allow_view_once=1`. A wrapper chain exceeding 16 levels always returns 403.
5. Derive and validate server paths.
6. Check message age and return 410 if expired.
7. Check declared size and return 413 if too large.
8. Serve a valid cached file, even when WhatsApp is disconnected. Otherwise download from WhatsApp.

### View-once and voice notes

- A message is view-once if any of these is true:
  - `key.isViewOnce` is true, including when WhatsApp withheld the content.
  - Its own wrapper chain contains `viewOnceMessage`, `viewOnceMessageV2`, or `viewOnceMessageV2Extension`, alone or nested inside other wrappers such as `ephemeralMessage`.
  - Its own image, video, audio, document, or other media content has `viewOnce: true`.
- Detection follows the message's own wrapper chain and media fields, not the quoted message inside a reply. A normal reply quoting a view-once message does not itself expose that media. If the own wrapper chain exceeds 16 levels, fail closed and treat the message as unavailable with 403 `view_once_unknown`, even with the approval flag, because the content cannot be inspected safely.
- At ingest, store `viewOnce` and `voice` booleans in the existing `messages.media_json`. `voice` is true only for `audioMessage.ptt === true`. No new message database column is needed.
- For a newly received view-once message containing downloadable media, save the database marker and save its proto with the same private permissions, retention, and relinking rules as other media, so an approved request can retrieve it after a restart. Saving the proto does not download the file.
- WhatsApp may withhold view-once content from linked devices. If a stored record has no downloadable content because WhatsApp withheld it, return 403 without the flag and 404 `media_unavailable` with the flag. Withheld messages that were never stored return 404. The bridge does not attempt to recover content that WhatsApp withheld.
- Configured auto-download always skips view-once media and media of unknown status, including when a cached file exists, and still delivers the message. The legacy endpoint always refuses such media. The new endpoint refuses it unless the current request has `allow_view_once=1`.
- Documented client policy: the client uses `media.view_once` or a 403 `view_once` / `view_once_unknown` response to ask the owner. It passes `allow_view_once=1` or `--allow-view-once` only after the owner explicitly approved that specific file. The client must tell the owner that downloading saves a copy of a view-once file. The bridge treats the flag as an assertion by the authenticated client; it does not itself contact the owner.
- Every retrieval checks the database flag and any in-memory or saved proto, so legacy saved protos are covered even when the database row predates the flag. Any positive marker wins.
- On startup, before retention deletes saved protos, backfill `viewOnce` and `voice` from existing saved protos into legacy database rows. Backfill never clears a true view-once flag.
- If a legacy file has no recorded `viewOnce` value and no available saved proto, treat its status as unknown. Refuse without the flag, because the bridge cannot prove the file was not view-once. With an approved flag on the new endpoint, serve it using the same uncached behavior as view-once media, and do not rewrite its status as non-view-once. This lets the owner recover otherwise inaccessible legacy files without exposing them automatically. Files for which the ingest recorded `viewOnce: false` can still be served from cache after relinking.
- Reuploaded content is checked again. If it is view-once, persist the restrictive view-once marker. If the current request does not permit view-once media, abort with 403 `view_once` and do not serve it. If permitted, serve only through the uncached view-once path.

#### View-once transfer without server caching

- An approved view-once or unknown-status retrieval stages the file in a request-specific `.wab-inbound-<random>.part`, using the same exclusive creation, mode 0600, size limit, and integrity verification as ordinary media. It never renames that file into the media cache and never sets the database `path` or `downloaded: true`.
- After verification, open the staged file for reading and unlink its directory entry before starting the HTTP response. On the supported Linux server, stream from the open descriptor and close it when the response finishes, fails, or the client disconnects. If unlinking fails, do not send file bytes, close handles, remove the temporary file, and return 507. Staging first preserves the rule that integrity errors are returned before a successful response starts.
- If a previous version left a valid cached copy of such a file, an approved request may open and verify that copy, unlink it, clear its database download metadata, and stream from the open handle. Default and legacy requests still refuse it. Corrupt cached copies are deleted as described below.
- Delete temporary files on download failure, timeout, relink, shutdown, or client disconnect. If the client disconnects during an approved restricted download, abort that request's download. Close a restricted response after at most 300 seconds of response transfer. Startup removes any leftover partial files after a crash.
- Each approved restricted request is independent and does not share file bytes or permissions with another request. All its upstream downloads count toward the global limit of 2. A default request never joins or receives data from an approved request.
- This server-storage restriction concerns decrypted file bytes. The original proto remains available for a separately approved later retrieval until normal retention or relinking.
- The CLI saves the approved file locally with mode 0600, under the normal CLI storage and retention rules.

### Age and size

- A message expires when `now - message.timestamp > media.retention_days * 24 hours` (default 30 days). Measure from the original message timestamp, not from when the bridge downloaded the file. An unreadable timestamp is treated as expired. Expired messages return 410 even if a cached file remains until the next sweep.
- `media.max_inbound_bytes`: optional positive integer, default `52428800` (50 MiB). If the declared size exceeds it, return 413 without downloading.
- Count decrypted bytes while streaming and stop as soon as the count exceeds the limit, even if the declared size is missing or smaller. A file exactly at the limit is allowed.

### Server storage and path safety

- Derive all paths from the database row. Never open, read through, or delete the absolute path stored in a database row.
- Chat directory remains `chatId.replace(/[^a-zA-Z0-9._-]/g, "_")` under `<data_dir>/media/`, preserving existing layout. Reject derived directories that are empty, `.`, `..`, `outbound`, or longer than 255 bytes, with 400. The real path must never be `media/outbound/` or inside it.
- New cached file: `<data_dir>/media/<chatDir>/v2-<sha256>.media`, where `sha256` is the hex hash of the length-delimited tuple `[account, chatId, messageId]`. This avoids collisions from lossy sanitization and keeps sender filenames out of disk paths.
- Legacy cached file: look only for the exact legacy filename computed from the database chat id, message id, and stored filename, using the old `saveMediaFile` naming rule, directly inside the derived chat directory. Prefer the new file, then the legacy file. A legacy id that is not a safe single path component is rejected.
- Directories are mode 0700 and files are mode 0600. The media root, chat directory, and file must not be symlinks. Verify with `lstat` and `realpath` that the chat directory is directly inside the media root and that the file is a regular file directly inside that chat directory.
- Open cached files with `O_RDONLY | O_NOFOLLOW`, use `fstat` to confirm a regular file, and stream from that same handle. Set the socket response to stream with backpressure.
- Saved protos are also read and written without following symlinks, and `<authDir>/inbound-media/` must be a real directory.
- Reuse generic checks and MIME helpers from `src/media/outbound.ts`, extracting shared helpers if needed, without changing outbound behaviour. Do not call `stageUpload` directly, because it writes only to `media/outbound/`.
- If a symlink or other unsafe filesystem object is found, return 403 `unsafe_path`; do not treat it as a cache miss and do not overwrite it.

### Download, verification, and concurrency

- A cached file is valid if it is a non-empty regular file, its size is within the current limit, its size equals the declared size when one is stored, and its streaming SHA-256 equals the stored plaintext `fileSha256` when available. If the file is corrupt, delete that derived file and download again. A valid cached file larger than a newly lowered limit returns 413 and is not served.
- Otherwise, request a stream from the transport using `downloadMediaMessage(message, "stream", ...)` without Baileys' own `reuploadRequest`, so retries are controlled by the bridge. Download the same supported media content that the bridge mapped.
- Write to a uniquely named `.wab-inbound-<random>.part` in the chat directory, opened with `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` and mode 0600.
- Verify that the downloaded size is greater than zero, equals the declared size when stored, and matches the stored plaintext `fileSha256` when stored. Normalize the stored hash as well as the media key. Then close the file, atomically rename it to the final path, and set the database `path` and `downloaded: true`. Only then start the HTTP response.
- On any failure, delete the partial file and leave the database without a false downloaded state. A failure for one request does not prevent a later retry.
- Concurrent requests for the same ordinary `(account, chat, id)`, across the new endpoint, the legacy endpoint, and auto-download, share one in-flight download and its success or failure. View-once and unknown-status requests follow the separate rules above. Register the in-flight entry and its reservation before the first asynchronous filesystem operation.
- At most 2 distinct downloads from WhatsApp run at once, including auto-download. Others wait in FIFO order. Cached responses do not use these slots.
- If a client disconnects before an ordinary shared download finishes, the shared download continues until completion or timeout and a successful result remains cached. Close the server-side response handle when the response ends or the client disconnects.
- Auto-download keeps its current ordering. Use an internal entry point that applies the same checks to the received inbound message before the pipeline stores it; public API requests still require an existing database row. Auto-download of own-sent media is skipped. Auto-download also skips any sender for whom `sender_known` is not true, evaluated from the received message.

### Expired WhatsApp media and reupload

- Read the upstream HTTP status from `error.output.statusCode`, `error.statusCode`, or `error.status`.
- If the first download fails with 403, 404, or 410, delete its partial file and call `updateMediaMessage` exactly once. Wait at most 30 seconds for the reupload, and never beyond the overall deadline.
- Before using or reuploading a saved proto, normalize `mediaKey`, `fileSha256`, and `fileEncSha256` to bytes. Accept `Uint8Array`, Buffer, base64 and base64url strings, and JSON-serialized Buffer objects. An invalid or missing media key returns 404 `media_unavailable`.
- Preserve the original view-once markers when preparing content for Baileys. On success, immediately persist the refreshed `url` and `directPath` in memory and atomically on disk, before retrying the download, even if the retried download later fails.
- Retry the download once from the refreshed location. If that retry returns 403, 404, or 410, or the phone refuses the reupload, return 410. If the reupload times out, return 504. If the connection is lost, return 503.
- Other errors, size-limit errors, integrity errors, and view-once errors do not trigger a reupload.
- The `messages.update` handler continues to process delivery status as today. Independently, when an update contains refreshed media for an existing received media message, persist only its media location (`url`, `directPath`) and do not replace the original proto or clear view-once markers. Ignore such updates for unknown messages.
- Ignore late reupload results after a timeout or relink; they must not recreate deleted files or publish a download.

### Proto persistence and relinking

- Save original protos with a tracked write: write a mode 0600 temporary file and atomically rename it to the final name, inside a mode 0700 directory. Serialize writes for the same message.
- Because the current emit path is synchronous, track each pending write. Catch write errors and log a safe warning; the in-memory copy remains usable in the current process. Auto-download, retrieval, retention, and graceful shutdown wait for relevant pending writes. A restart can retrieve any successfully saved proto.
- Relinking still deletes saved protos. Also clear the in-memory proto cache and abort in-flight downloads, so late writes cannot recreate the deleted auth directory. Previously cached, verified non-view-once files remain retrievable until their age limit. Relinking or logout also clears the account's saved-contact store.

### Filenames

- Use the sender's filename when present. Take only the last segment after `/` or `\`. Remove control characters, bidirectional control characters (U+061C, U+200E, U+200F, U+202A–U+202E, U+2066–U+2069), and line separators. Keep Unicode letters, including Hebrew. Trim whitespace.
- Limit the result to 255 UTF-8 bytes without splitting a character, preserving a short extension where possible.
- If the filename is missing or becomes empty, `.`, or `..`, generate `<kind>-<safe message id>.<extension>`. Choose the extension from a known MIME type, else from detected file content, else by kind: image `.jpg`, audio `.ogg`, video `.mp4`, sticker `.webp`, document `.bin`.
- The ASCII fallback replaces each non-ASCII character and each quote, backslash, or other unsafe character with `_`, while keeping the extension. The `filename*` value is UTF-8 percent-encoded for every character outside RFC 5987 `attr-char`, including single quotes, parentheses, and asterisks.

### Legacy endpoint

`POST /v1/media/download` and its account alias remain. They use the same shared service, cache, concurrency limit, and restrictions. On success they return `200 {path}` with the server-local path. On failure they return the same status codes and errors as the new endpoint, instead of mapping every failure to 404. This intentionally blocks own-sent media that the legacy endpoint could previously return. The legacy endpoint always refuses view-once media with 403 `view_once` and unknown-status media with 403 `view_once_unknown`, even if the caller adds `allow_view_once`; the parameter does not grant access there. Its successful response is a persistent server path, which would require caching restricted file bytes on the server. Keeping it closed also ensures that old clients cannot retrieve such files.

### CLI

`wab media download --chat CHAT --id ID [--out PATH|DIR] [--remote] [--allow-view-once]`

- Without `--remote`, call `GET /v1/media/content` with the Bearer token and `redirect: "error"`. Never follow a redirect and never fall back to the legacy endpoint if the server is older.
- `--allow-view-once` adds `allow_view_once=1` to that one `GET /v1/media/content` request. Without it, the CLI does not send an approval flag and does not retry automatically after a 403. Approved view-once files are saved with the same mode 0600 and no-overwrite rules. The CLI cannot know whether the owner approved; the assistant client is responsible for asking first. An environment variable or configuration key cannot enable this flag.
- Default destination: `<client WAB_DATA_DIR>/downloads/`, created or kept at mode 0700. Refuse a symlinked default downloads directory.
- `--out`: resolve a relative value against the caller's current working directory. If it is an existing directory, or ends in a path separator, save inside that directory using the server-provided filename. Otherwise use it as the exact destination file path. The parent of an explicit file must exist. A trailing-separator directory that does not exist is created with mode 0700.
- Parse `filename*` first, then the ASCII filename. Sanitize the name again with the same rules, including control and bidirectional characters, and ensure the result stays directly inside the destination directory. Use a generated fallback if needed.
- Never overwrite an existing file, directory, or symlink, and provide no overwrite flag. For an explicit file path that already exists, exit 1 before making a request if the conflict is already visible. In the default directory or a directory given by `--out`, choose the first free name: `name.ext`, `name (1).ext`, `name (2).ext`, and so on.
- Stream to a unique temporary file in the destination directory, created with exclusive creation and `O_NOFOLLOW`, mode 0600. Require a valid `Content-Length` on success. Stop if more bytes arrive than declared, and fail if fewer arrive. Publish without overwriting by hard-linking the temporary file to the final name and then removing the temporary file. If a concurrent process created the name, retry with the next suffix in directory mode or fail for an explicit path.
- Change neither the permissions nor the cleanup scope of an existing custom `--out` directory.
- `WAB_DOWNLOAD_TIMEOUT_MS`: positive integer, default 300000. The timeout covers the whole request and body transfer. Invalid values exit 1 before any request.
- On HTTP error, redirect, timeout, interruption, length mismatch, or local write failure: delete the local temporary file, print an error to stderr, and exit 1. Do not print partial JSON success.
- On success, print JSON to stdout and exit 0: `{path, mimetype, size_bytes, filename, kind}`. `path` is the absolute local path. `filename` is the final local basename.
- `--remote` calls the legacy `POST /v1/media/download`, prints the server's `{path}`, and saves nothing locally. It uses the same timeout and disables redirects. Combining `--remote` with `--out` or with `--allow-view-once` is an error, and the CLI exits 1 before any request.
- At the start of every local download, clean the default downloads directory: delete regular files whose local modification time is more than 30 days old. This also removes leftover temporary files older than 30 days. Do not recurse and do not follow or delete symlinks or subdirectories. Cleanup never touches a custom `--out` location. A cleanup error prints a warning and does not prevent the download.
- Usage text lists the new flags.

### Webhook

Add optional fields to the media object in both `messages` and `shabbat.digest` payloads. Update the Zod schema so it retains them; the published JSON schema changes with it. Old payloads without these fields remain valid.

- `media.download_url`: relative path `/v1/media/content?chat=<percent-encoded chat id>&id=<percent-encoded message id>`. It requires the normal Bearer header.
- `media.fetch_hint`: ready command `wab media download --chat '<chat id>' --id '<message id>'`, with each argument POSIX single-quoted and escaped.
- `media.voice`: boolean, true for voice notes.
- `media.view_once`: boolean, true for view-once media.
- `media.sender_known`: boolean, computed for each media message as described in **Saved contacts**. The bridge emits `sender_known`, `voice`, and `view_once` for every media object in newly built payloads. The schema makes them optional only so that older payloads remain valid.
- Keep `media.path` for compatibility and document it as server-local. Remote clients must use `download_url` or `fetch_hint`.
- Omit `download_url` and `fetch_hint` for view-once media, media of unknown view-once status, own-sent media, expired messages, and messages whose declared size exceeds the limit. After explicit owner approval, the client constructs the request from the webhook chat id and message id.
- Media from unknown senders otherwise keeps its fetch hints so the client can retrieve it after approval. No webhook hint ever includes `allow_view_once=1` or `--allow-view-once`.
- No webhook contains file bytes, a token, a signed URL, a media key, or a WhatsApp media URL.
- Compute hints when building the payload, including digest delivery after Shabbat. Include the added fields in the existing size calculation and keep the 50-message and 64 KiB limits.

### Saved contacts

- The bridge must add a per-account saved-contact store. Persist it in an additive table in the existing private `bridge.db`, created with `CREATE TABLE IF NOT EXISTS`. Store only normalized contact identifiers, LID-to-phone mappings, and the saved-contact result; do not store contact names, profile images, or statuses. Exclude this store from media retention. Never expose the contact list or additional contact details in webhooks.
- `media.sender_known` is true only when the actual sender of that received message matches a contact that the account saved in its WhatsApp address book. The authoritative record is a decoded WhatsApp app-state `contactAction` or `lidContactAction` whose `fullName` or `firstName` is a non-empty string after trimming.
- Baileys `Contact.name` represents the saved name, but Baileys falls back to `username` when the saved names are absent. Therefore use the decoded app-state action and do not count a username-only entry. `notify`, message `pushName`, `from.name`, `verifiedName`, business names, profile pictures, group membership, previous conversations, `ChatDirectory`, and `chat_aliases` never make a sender known. A display name matching a saved contact is irrelevant; only identifiers are matched.
- Existing linked sessions will not necessarily emit their old contacts again: Baileys `resyncAppState` starts from the stored sync version, and history sync is disabled. To populate and reconcile the store without relinking, use a separate read-only full sync through the existing socket `query` API and Baileys' exported app-state decoding helpers. Request snapshots from version 0 for all collections in `ALL_WA_PATCH_NAMES` and follow any subsequent patches, so both `contactAction` and `lidContactAction` are covered. Do not reset or modify Baileys' stored app-state versions, enable history sync, or require relinking. No new dependency is allowed.
- Run this full sync after each connection opens, every 15 minutes while connected, and, coalesced to at most one run every 5 seconds, when `contacts.upsert` arrives. Serialize full syncs and apply the result only if it belongs to the current socket and account. A refresh triggered by a contact event during a running sync must run once afterward.
- Full snapshots are authoritative: replace that account's contact store atomically. A contact absent from a later complete snapshot is no longer known. This handles removals because Baileys rc14 does not pass the removal operation to its decoded mutation callback and may emit no contact event for a deleted contact. Decode patches by applying removals, and verify integrity. If a record cannot be decoded or a MAC fails verification, fail the refresh rather than publishing a partial result.
- A `contacts.upsert` event with an empty or missing `name` immediately marks the matching stored contact entries as unknown, pending the next full sync. Ignore `contacts.update` as proof of a saved contact, because Baileys uses it for push names, verified names, and profile pictures. It must neither create nor erase a saved contact by itself.
- On startup and reconnect, wait only until the background sync completes for contact classification; do not block connection or message delivery. If no full sync has succeeded on the current connection, if the latest refresh failed, or if reading contact data fails, emit `sender_known: false`. Retry a failed refresh on the next connection, on the next 15-minute refresh, or after 1 minute, whichever comes first, with only one retry pending. Contact sync failures log a safe warning and do not stop message handling.
- Identity lookup uses the stored message's actual sender. In a group, this is the group participant, never the group id or another participant. In a private chat, the sender must be the chat counterpart. If the stored sender and private chat differ, both must resolve consistently to the same single phone/LID identity.
- Normalize user identifiers by accepting a numeric user part with an optional numeric device suffix (`:digits`) and removing that device suffix. Map the legacy domain `c.us` to `s.whatsapp.net`. Keep `@s.whatsapp.net` and `@lid` as distinct namespaces. Never match a LID and a phone number merely because their digits are equal.
- Resolve the sender in either direction using pairs from synchronized contact actions (`id`, `lidJid`, `pnJid`) and the existing auth `lid-mapping` entries, including reverse entries. Mirror or prepare these local values before building a webhook if the payload builder needs a synchronous lookup. Building a webhook must not perform a network lookup.
- Also accept the sender-specific alternate identifier from the WhatsApp transport message key: `participantAlt` for a group message and `remoteJidAlt` for a private message. Persist this as an optional internal field in `messages.sender_json` for new media messages, including LID alternates, without adding it to the webhook. Never use a group's `remoteJidAlt` to identify its sender. Do not turn these message-level alternates into saved contacts or global contact mappings.
- If the sender, its alternate identifier, and the lookups identify more than one phone number or more than one LID, or if a contact record matches only conflicting identities, return false. Ignore a contact record whose own identifiers conflict. Missing sender, own-sent message, unsupported identifier, unmapped LID with no direct saved-contact match, and any lookup error all return false.
- Compute the value when building each `messages` or `shabbat.digest` payload, using the current synced contacts, not a value stored at message receipt. Webhook retries continue to send the same serialized body.
- On logout or relinking, invalidate the contact store immediately and discard late sync results. Clear persisted contacts on logout and relinking so a different linked account cannot inherit them.

### Retention

- Run the existing serialized sweep on startup and daily. Extend it rather than adding a parallel sweep.
- Delete inbound cached files whose corresponding message has expired, and delete other inbound files whose modification time is older than the retention period.
- Clear stale database metadata for expired messages and for rows whose derived cached files no longer exist: remove `path` and set `downloaded: false`, preserving kind, filename, caption, view-once, and voice metadata. Keep message text.
- Delete saved protos and in-memory proto entries older than the retention period, based on the matching message timestamp. For a proto without a database row, use the proto timestamp, falling back to file modification time. Do not let an expired in-memory entry restore a deleted proto.
- Delete leftover inbound `.part` files and inactive temporary proto files that are not reserved by an active operation. On startup, all such files left by a previous process are removed.
- Never delete queued or in-progress downloads, temporary files, or files being streamed to a client, and do not clear their metadata. Recheck reservations immediately before each deletion.
- Always skip `media/outbound/`. Do not follow symlinks during the sweep.

### Timeouts and configuration

- `media.inbound_download_timeout_ms`: optional positive integer, default 120000. One deadline covers queueing, the first download, reupload, retry, and verification. On timeout, abort and destroy streams, delete partial files, release the slot, and return 504 to all waiters.
- Baileys rc14 does not pass an abort signal to its initial media fetch. The bridge still returns at the deadline; if that fetch later produces a stream, destroy it without writing anything.
- Client transfer time is separate and bounded by the CLI timeout.

```yaml
media:
  default: metadata_only
  auto_download: []
  retention_days: 30
  # max_outbound_bytes: 52428800
  # max_inbound_bytes: 52428800          # optional; default 50 MiB per inbound file
  # inbound_download_timeout_ms: 120000  # optional; includes reupload
```

Both new keys are optional; existing config files stay valid. Invalid values fail config loading.

### Rollout and rollback

- The owner merges this change because it affects security and user-visible behaviour.
- Deploy the server first, then update the CLI. An old CLI continues to work against the new server through the legacy endpoint, subject to the new restrictions. A new CLI needs the new server for local downloads.
- Live testing requires the owner's approval and is not done during the Shabbat quiet window.
- Rollback: restore the previous CLI, then the previous server if necessary. The new metadata fields are additive within `media_json` and `sender_json`, and the contact table is additive. The previous server does not enforce the new view-once restriction or skip unknown senders during configured auto-download, so prefer a forward fix.

## Acceptance criteria

All acceptance criteria are tested offline with vitest, fake WhatsApp clients, temporary directories, and synthetic data.

- [ ] AC1: Given an authenticated `GET /v1/media/content?chat=<chat>&id=<id>` for a recent received image, audio, video, document, or sticker, the bridge streams the bytes into a temporary file and returns 200 with identical bytes, valid `Content-Type`, exact `Content-Length`, `Content-Disposition: attachment`, the matching `X-Media-Kind`, `nosniff`, and `Cache-Control: no-store`; the cached file has mode 0600 in a 0700 directory, and the database marks it downloaded.
- [ ] AC2: Given the same request to `/v1/<account>/media/content`, the result is the same as AC1.
- [ ] AC3: Given a request without a token or with a wrong token, including a request with invalid parameters or a token only in the query string, the response is 401 or 403 respectively, and no message lookup, download, or file access occurs.
- [ ] AC4: Given a missing, empty, repeated, or unknown parameter, an `allow_view_once` value other than `0` or `1`, a malformed percent-encoding, an overlong chat or id, an id containing a path separator, or a control character, the response is 400 and nothing is downloaded; a `path` or `media_path` parameter is also rejected with 400.
- [ ] AC5: Given an unknown message, the same message id in another chat or account, a text message, an unsupported media kind, or a file sent by the bridge account, the new endpoint returns 404 and no file bytes.
- [ ] AC6: Given a valid cached file and a disconnected WhatsApp client, the bridge returns the cached bytes without contacting WhatsApp.
- [ ] AC7: Given several concurrent requests for the same uncached message across the new endpoint, the legacy endpoint, and auto-download, the fake transport receives one download and every eligible caller gets the same result; given three distinct uncached messages, at most two downloads run at once and the third starts when a slot is free.
- [ ] AC8: Given a legacy database row containing an absolute path from a previous host, the bridge never opens that stored path; it serves the expected legacy filename from the current media directory if present, otherwise downloads the file again.
- [ ] AC9: Given a stored chat whose derived directory is `.`, `..`, or `outbound`, the request returns 400; given a media root, chat directory, cached file, or saved proto that is a symlink or resolves outside its allowed directory, the bridge returns 403 and neither reads nor changes the target; outbound staged files are never served.
- [ ] AC10: Given a received view-once message using `viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension`, a nested wrapper, inner `viewOnce: true`, or `key.isViewOnce` on a stored record, the new endpoint without `allow_view_once=1` and the legacy endpoint return 403 `view_once`, configured auto-download saves no file bytes, and no default request downloads the media; the private proto is retained for supported view-once messages that contain downloadable media.
- [ ] AC11: Given a legacy database row without a view-once flag whose saved proto is view-once, with or without an existing cached file, retrieval without approval returns 403 `view_once`, including after startup backfill; given a legacy cached file with neither recorded flag nor saved proto, retrieval without approval returns 403 `view_once_unknown` and no bytes, and an approved new-endpoint request returns the file without leaving a cached copy.
- [ ] AC12: Given a voice note with `ptt: true` and an ordinary audio message, the database records `voice` true and false respectively, and both are retrievable as audio.
- [ ] AC13: Given a message exactly at the configured retention age, retrieval is allowed; given a message older than that by one millisecond, all retrieval paths return 410 even if a cached file still exists; a custom `media.retention_days` changes this boundary.
- [ ] AC14: Given a file whose declared size exceeds `media.max_inbound_bytes`, the response is 413 and no download starts; given a missing or understated declared size and a stream that exceeds the limit, the bridge stops streaming, returns 413, and deletes the partial file; a file exactly at the limit succeeds.
- [ ] AC15: Given a download whose final size differs from the declared size, whose SHA-256 differs from the stored hash, or that is empty, the response is 502, no partial or final file remains, and the database does not mark it downloaded.
- [ ] AC16: Given no cached file and a disconnected WhatsApp client, the response is 503; given insufficient disk space or a write failure, the response is 507 and no partial file remains.
- [ ] AC17: Given a client that disconnects during a shared download, the other waiter still receives the file, and the completed file remains cached; given a client disconnect during response streaming, the server closes its file handle.
- [ ] AC18: Given a request with a `Range` header, the response is 200 with the full file.
- [ ] AC19: Given a document named `דוח.pdf`, `Content-Disposition` contains an ASCII fallback and a `filename*` that decodes to `דוח.pdf`; given a filename with directories, quotes, CR/LF, or bidirectional controls, the header contains only the sanitized name and no injected header; given no filename, the response uses a generated name with an extension; given an invalid MIME type, `Content-Type` is `application/octet-stream`.
- [ ] AC20: Given a first WhatsApp download error in `error.output.statusCode`, `error.statusCode`, or `error.status` of 403, 404, or 410, and a saved proto whose media key is a base64 string, the bridge requests one reupload with decoded key bytes, persists the refreshed location, retries once, and returns the file; after a restart, a later download uses the refreshed location.
- [ ] AC21: Given a reupload that the phone refuses, or a second download that is still expired, the response is 410 and there is no second reupload; given a 500 error or an integrity failure, the bridge does not request a reupload.
- [ ] AC22: Given a `messages.update` event containing a refreshed media location, the bridge persists that location without clearing view-once metadata; given a status update, delivery tracking behaves as before.
- [ ] AC23: Given a download that exceeds `media.inbound_download_timeout_ms`, or a reupload that does not answer within 30 seconds, the response is 504, partial files are deleted, the concurrency slot is released, and a late stream does not recreate the file.
- [ ] AC24: Given a new received media message, its proto is saved atomically with mode 0600 and can be used after a restart; given a proto write failure, the bridge logs a safe warning without an unhandled rejection and continues.
- [ ] AC25: Given a relink, saved and in-memory protos are removed and in-flight downloads are aborted; an uncached earlier message then returns 404, while a cached message recorded as not view-once remains retrievable until it expires.
- [ ] AC26: Given `POST /v1/media/download`, success still returns `{path}` and uses the shared cache; given a forbidden, expired, oversized, or unavailable file, it returns the same error status as the new endpoint without an approval flag; given view-once or unknown-status media and `allow_view_once` in its query or body, it still returns 403 and no file.
- [ ] AC27: Given default configuration, receiving a media message does not download it on the bridge, and building a webhook does not download it; given a chat listed in `media.auto_download`, an allowed received file from a known sender is downloaded before its webhook is delivered, and a rejected file leaves the message delivered with `downloaded: false`.
- [ ] AC28: Given a startup or daily sweep, expired inbound files and saved protos are deleted, and the corresponding database rows lose `path` and have `downloaded: false` while text remains; leftover inactive partial files are deleted, and staged outbound files are untouched.
- [ ] AC29: Given a sweep that overlaps downloads being started, queued, written, or streamed, and given two concurrent sweeps, no active download or active response loses its file or metadata; the test controls ordering so that it fails if cleanup ignores reservations.
- [ ] AC30: Given a `messages` webhook and a `shabbat.digest` webhook containing received media, each allowed media object contains relative `media.download_url` and shell-quoted `media.fetch_hint`, plus `voice`, `view_once`, and `sender_known`, retains `path`, and contains no bytes, token, signed URL, or media key after schema parsing.
- [ ] AC31: Given webhook media that is view-once, of unknown view-once status, own-sent, expired, or declared too large, both fetch hints are omitted, while view-once media still contains `view_once: true`; no webhook hint contains a view-once approval flag; given an old webhook payload without the new fields, the schema still accepts it; given a batch containing many media messages, the existing 50-message and 64 KiB limits still apply, and a chat or id containing shell metacharacters produces a safely quoted command hint.
- [ ] AC32: Given `wab media download --chat C --id I`, the CLI saves the file under `<client WAB_DATA_DIR>/downloads/` with file mode 0600 and directory mode 0700, prints JSON `{path, mimetype, size_bytes, filename, kind}`, and exits 0.
- [ ] AC33: Given a relative `--out` file or directory, the CLI resolves it against the caller's current working directory; given a server filename containing traversal, control characters, or bidirectional controls, the CLI saves only a sanitized basename inside the destination directory.
- [ ] AC34: Given an existing destination file or symlink, an explicit `--out` file exits 1 without changing it, and a download into a directory saves a numbered alternative name, including when two CLI processes download the same name concurrently.
- [ ] AC35: Given a server redirect, an HTTP error, a missing `Content-Length`, a truncated or oversized body, a timeout, or an interruption, the CLI exits 1 with an error on stderr, does not follow the redirect, and leaves no final or temporary file from that download.
- [ ] AC36: Given `--remote`, the CLI calls `POST /v1/media/download` and prints the server path without saving a local file; given `--remote --out PATH`, `--remote --allow-view-once`, or an invalid `WAB_DOWNLOAD_TIMEOUT_MS`, the CLI exits 1 before any request; given no override, the CLI timeout is 300000 ms.
- [ ] AC37: Given files older and newer than 30 days in the default client downloads directory and in a custom directory, a local download deletes only the old regular files in the default directory and does not follow symlinks.
- [ ] AC38: Given a config without the new keys, it loads with the defaults; given valid new keys, their values are used; given zero, negative, or non-integer values, config loading fails.
- [ ] AC39: Given successful and failed retrievals, logs and API error bodies contain no tokens, media keys, WhatsApp media URLs, captions, or file contents.
- [ ] AC40: Given the full test suite, lint, and typecheck, all pass, existing outbound file-sending tests remain green, and README and the config example document the new endpoint, the legacy endpoint, server-local `path`, client fetch policy, view-once approval, saved-contact classification, CLI flags, and new config keys.

- [ ] AC41: Given a received view-once file and an authenticated new-endpoint request with `allow_view_once=1`, including the account alias, the bridge returns 200 with identical bytes and `Cache-Control: no-store`, including after restarting from a saved proto; a following request without the flag, with `allow_view_once=0`, or for another view-once file without its own flag returns 403.
- [ ] AC42: Given an approved view-once request, during response streaming no named cached or temporary file remains, and after completion the database has no downloaded path; given a failure, timeout, disconnect, or relink during such a request, no partial file remains; given an unlinking failure before the response, the bridge returns 507 without file bytes; given a previously cached view-once file, only an approved request serves it and removes that cached copy.
- [ ] AC43: Given concurrent approved and unapproved requests for the same view-once message, only approved requests receive bytes; given three approved restricted downloads, at most two upstream downloads run at once when combined with ordinary downloads and auto-download.
- [ ] AC44: Given an approved view-once request for expired, oversized, corrupt, own-sent, or unauthenticated media, the bridge returns the same 410, 413, 502, 404, or authentication error as for ordinary media; given an expired WhatsApp location, an approved request performs the single reupload and preserves the view-once marker; given ordinary initial media whose reupload is view-once, an unapproved request returns 403 and caches nothing.
- [ ] AC45: Given a stored view-once message whose content WhatsApp withheld, the new endpoint returns 403 without approval and 404 `media_unavailable` with approval; given a wrapper chain deeper than 16 levels, both requests return 403; given a normal reply quoting view-once media, the reply does not expose the quoted file.
- [ ] AC46: Given `wab media download --chat C --id I --allow-view-once`, the CLI sends `allow_view_once=1` and saves the file with mode 0600 without overwriting; given no such flag and a view-once file, the CLI prints an error, exits 1, saves no file, and does not retry with the flag.
- [ ] AC47: Given a fake full contact sync for an existing session whose Baileys app-state versions are already advanced, a private or group media message from a contact saved with `fullName` or `firstName` produces `media.sender_known: true` in both `messages` and `shabbat.digest`; the sync does not change Baileys' stored sync versions or enable history sync.
- [ ] AC48: Given a sender with only `notify`, `pushName`, `verifiedName`, a username-only contact action, a matching display name, group membership, a chat directory entry, or a chat alias, `media.sender_known` is false; given a saved contact and a subsequent `contacts.update` containing only a push name or picture, the saved contact remains known; given the same sender saved only under another account, the value is false.
- [ ] AC49: Given a contact saved by phone JID and a sender using its LID, or a contact saved by LID and a sender using its phone JID, matching through contact data, either direction of stored `lid-mapping`, or the sender-specific alternate identifier returns true, including device suffixes and `c.us`; given an unmapped LID whose digits equal a saved phone number, conflicting mappings, a missing sender, or a group message without a sender, the value is false; a group message never uses another participant or the group's `remoteJidAlt` as its sender.
- [ ] AC50: Given no completed contact sync, a failed or partial sync, or a contact storage error, media webhooks contain `sender_known: false` and are still delivered; given a later successful full sync that no longer contains a previously saved contact, a newly built webhook and Shabbat digest contain false; given logout or relink, contacts and late results from the old session do not make any sender known.
- [ ] AC51: Given a chat listed in `media.auto_download`, the bridge does not download a file from an unknown sender in a private chat or group, but delivers the message with `downloaded: false` and `sender_known: false`; an explicit authenticated request for ordinary media from that unknown sender succeeds without `allow_view_once`.
- [ ] AC52: Given the documented client fetch policy encoded as an offline decision-table test, automatic fetching occurs only for each combination where the message is addressed to the assistant or is private, `sender_known` is true, and `view_once` is false; unknown senders, view-once media, and missing fields require owner approval, including when the webhook already reports `downloaded: true`, and only explicit approval permits one retrieval.

AC52 requires a small offline test fixture for the documented decision table; the bridge does not need to implement the assistant client.

## Security

- Every retrieval endpoint requires normal Bearer authentication. The view-once flag does not bypass authentication, ownership, age, size, integrity, or path checks.
- View-once media is refused by default, is never downloaded by configured auto-download, and is available only through a per-request flag on the new endpoint. Restricted decrypted bytes are not kept in the server media cache.
- Saved-contact classification relies only on synchronized WhatsApp address-book records. Any uncertainty produces `sender_known: false`, and the assistant client asks the owner before fetching.
- Contact and media metadata remain private server data. Webhooks expose only the documented fields, and logs exclude contact contents and identifiers.

## Out of scope

- Range requests, partial responses, and resumable downloads.
- Retrieval of media sent by the bridge account.
- Persisting owner approvals or a global permission to retrieve view-once media.
- Retrieving view-once content that WhatsApp withheld from the linked device.
- Mapping video notes (`ptv`) and Lottie stickers. These need separate mapping and are not required for the first version; they remain unmapped.
- Transcoding, transcription, and thumbnail generation.
- Including file bytes in webhooks.
- A total disk cap for inbound media.
- Any change to outbound sending.
- Implementing the assistant client's own fetch policy inside the bridge. The bridge still applies the saved-contact rule to its own configured auto-download.
- Editing or exposing the WhatsApp address book.

## Options considered

| Topic | Option | Verdict |
|---|---|---|
| Getting bytes to the client | Copy files from the server out of band | Rejected: needs a separate transfer step. |
| | Base64 JSON or bytes in the webhook | Rejected: memory overhead and webhook size limits. |
| | **Authenticated streaming `GET /v1/media/content`** | **Recommended.** Zero dependencies, constant memory. |
| When to start the HTTP response | Stream WhatsApp bytes directly to the client | Rejected: size or integrity errors could occur after a 200 response. |
| | **Stage, verify, then stream from disk** | **Recommended.** Errors are returned before the response starts, and concurrent requests share one download. |
| Disk names | Keep `<message id>-<sanitized filename>` for all new files | Rejected: lossy sanitization can collide and long names can exceed filesystem limits. |
| | **Hashed names for new files; exact legacy names for existing cache** | **Recommended.** Safe and preserves usable cached files. |
| Legacy cache with unknown view-once status | Serve it by default | Rejected: a legacy view-once file could be exposed. |
| | Always refuse, even with approval | Rejected: the owner could never recover such a legacy file. |
| | **Refuse by default; allow an approved, uncached retrieval** | **Recommended.** Fails closed while keeping an explicit owner-approved path. |
| View-once media | Never retrieve it | Rejected: the owner wants to decide per file. |
| | Always retrieve it | Rejected: ignores the sender's view-once choice. |
| | **Refuse by default; explicit per-request approval on the new endpoint** | **Recommended.** The client asks the owner first, and restricted bytes are not cached. |
| Unknown senders | Treat any name, previous chat, or group member as known | Rejected: senders control their own display names, and groups can contain strangers. |
| | Block unknown senders in every bridge API request | Rejected: approved owner requests need a simple retrieval path; authenticated clients enforce approval. |
| | **Webhook `sender_known` from saved contacts; skip bridge auto-download for unknown senders** | **Recommended.** Nothing is downloaded automatically before approval. |
| Initial contact population | Listen only for future contact events | Rejected: an existing session may not receive previously synchronized contacts. |
| | Reset Baileys app-state versions or relink | Rejected: changes existing authentication sync state or requires reconnecting the account. |
| | **Separate read-only app-state snapshots** | **Recommended.** Populates existing sessions and detects deleted contacts without changing auth state. |
| Fetch timing | Bridge auto-downloads every received file | Rejected: unnecessary storage and transfer. |
| | **On-demand bridge with webhook hints** | **Recommended.** Keeps existing defaults; the assistant client decides when to fetch. |
| Repeated CLI downloads | Overwrite the existing local file | Rejected: can lose client data. |
| | **Fail for an explicit existing file; add a numeric suffix in directories** | **Recommended.** Never overwrites and allows repeated downloads. |

## Open questions

None. All v1 decisions are locked.
