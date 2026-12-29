# SPEC: Outbound file sending

Status: **Approved (Gate A) on 2026-12-29.** Gate B go-ahead recorded the same day. Repo: ZeMeny/whatsapp-bridge. Baseline: `be20500` (Baileys 7.0.0-rc14).

Gate B resolutions recorded for this implementation:

1. **Staged file vs `unconfirmed`.** The lifecycle text below originally kept a staged file while a row was `unconfirmed`. In the current outbox, `unconfirmed` is reached only after a row was already `sent`, and unconfirmed rows are never re-sent. Gate B: delete the staged file immediately when the outbox row reaches `sent`. Do not keep it for `unconfirmed`.
2. **Disk cap.** v1 has no total disk cap for pending staged files. The only size limit is the per-file `media.max_outbound_bytes` (default 50 MB). This is a known limitation.
3. **Other SPEC gaps.** The implementation uses the proposed defaults in [PLAN-file-sending.md](PLAN-file-sending.md).

## Goal

Let an API client or the `wab` CLI send one file (document, image, video, or audio) to a WhatsApp chat, end to end, when the client and the bridge do not share a filesystem. Today `POST /v1/send` and `wab send --file` pass a server-side path (`media_path`), which cannot work across hosts and lets any token holder make the bridge send any file the bridge process can read. This change replaces that with an authenticated streaming upload into a server-managed staging directory, routes the file through the existing outbox (Shabbat hold, rate limit, retry), and records the sent file in history.

## Current behaviour (baseline)

- `POST /v1/send` accepts `media_path`; `wab send --file PATH` puts `PATH` into `media_path`.
- The outbox reads `row.mediaPath` fully into memory (`readFile`), picks kind and MIME from the extension only (`.webp` maps to `sticker`), and the Baileys adapter sends a `Buffer`. Documents are sent without `mentions`.
- The staged path is stored only in `outbox.media_path`. `storeOutbound` stores the fromMe row without media metadata.
- Every send uses `outbox.send_timeout_ms` (default 30000).
- The daily media retention sweep (`deleteExpiredMedia`) walks all of `<data_dir>/media/` and deletes files older than `media.retention_days`.
- `file-type` 21.3.4 is installed only as a transitive dependency of Baileys. Baileys accepts media as `{ url: path }` and reads it with `createReadStream`.

## Constraints

- Node 24, TypeScript ESM, built-in `node:http`. No multipart parser. The only new direct dependency allowed is `file-type` (already present transitively), noted in the PR.
- Existing text send behaviour, Shabbat rules, rate limit, retry, ack handling, and exit codes stay unchanged.
- Shabbat quiet window applies to file sends exactly as to text sends.
- Logs carry outbox ids, kinds, sizes, and reasons only. No captions, filenames, file contents, or full JIDs.
- The repo is public. Docs and tests use generic placeholders only.
- The change touches message sending and security, so the owner merges it.
- All new behaviour is covered by offline vitest tests using the in-memory WhatsApp client.

## Design

### Endpoint

`POST /v1/send-file?<params>`, with the compatibility alias `POST /v1/<account>/send-file` (same rule as existing routes: an account name equal to a route name is not stripped). Same Bearer auth as every `/v1` route (401 missing, 403 wrong).

- **Body:** the raw file bytes (`Content-Type: application/octet-stream`). Not multipart, not base64.
- **Metadata in URL query parameters**, percent-encoded UTF-8:
  - `chat` (required): chat id or alias, resolved like `/v1/send`.
  - `caption` (optional): sent as the caption for image, video, and document.
  - `filename` (optional): display name. Default: none, so the document is named `file` by Baileys. `wab` sends the local basename.
  - `as` (optional): `document` | `image` | `video` | `audio`. Overrides detection.
  - `mime` (optional): MIME type override.
  - `reply_to` (optional), `mention` (optional, repeatable), `no_hold` (optional, `true`).
- **Why query parameters:** HTTP header values are Latin-1, so Hebrew captions or filenames in headers would need RFC 5987 or base64 encoding on both sides. Query parameters carry UTF-8 through standard percent-encoding, which `URL` and `URLSearchParams` decode with no dependency. A 1,024-character caption is at most about 12 KB encoded, within Node's default 16 KB header limit. The API is reached over loopback or an SSH tunnel, so query strings are not exposed to third-party access logs. The bridge does not log request URLs.

Responses (JSON, same shape as `/v1/send`):

| Status | When |
|---|---|
| 202 `{id, status, media: {kind, mimetype, size, filename?}}` | Staged and enqueued (`queued` or `held_shabbat`) |
| 400 | Missing or unresolvable `chat`; invalid `as` or `mime`; empty (0-byte) file; malformed query encoding |
| 401 / 403 | Auth, as today |
| 409 `{error: "shabbat"}` | Quiet window and `no_hold=true`; staged file deleted |
| 413 `{error: "file too large", max_bytes}` | Body exceeds `media.max_outbound_bytes` (by `Content-Length` or while streaming) |
| 507 | Not enough disk space or staging write failure; partial file deleted, no outbox row |

### Staging

- Validate auth, `chat`, `as`, and `mime` before reading the body.
- Mint the outbox id first. Stream the request body to `<data_dir>/media/outbound/<outboxId>.part` (file mode 0600, directory mode 0700), counting bytes. Stop and answer 413 as soon as the count exceeds the limit.
- On client abort, stream error, or 0 bytes: delete the partial file and create no outbox row.
- After the upload completes: detect kind and MIME, rename to `<data_dir>/media/outbound/<outboxId>`, then insert the outbox row. If the insert fails, delete the file.
- The outbox worker reads a staged file only if its resolved real path is directly inside `<data_dir>/media/outbound/`. Any other `media_path` on a row (for example a legacy row from before this change) fails the row with `media path not allowed` and the file is not read.

### Closing `media_path`

`POST /v1/send` with a `media_path` field returns 400 `{error: "media_path not supported; use /v1/send-file"}` and enqueues nothing. Text sends are unaffected.

### Kind and MIME detection

1. MIME: `mime` parameter if given; else magic bytes (`file-type`) from the staged file; else extension of `filename`; else `application/octet-stream`.
2. Kind: `as` if given; else from MIME:
   - `image/jpeg`, `image/png` -> `image`
   - `video/mp4`, `video/3gpp` -> `video`
   - `audio/*` -> `audio` (sent as a regular audio file, never a voice note)
   - everything else, including `image/webp`, `image/gif`, other image or video types, PDF, Office files, archives, text -> `document`

`.webp` defaults to `document` because WhatsApp treats WebP as a sticker, and stickers are out of scope. `.gif` defaults to `document` because WhatsApp has no raw GIF message. `--as image` or `--as video` can still force them.

`filename` is sanitized: keep only the basename, drop path separators, control characters, and NUL, trim, limit to 255 UTF-8 bytes without splitting a character, keep Unicode letters. An empty result becomes `file`.

### Sending

- The transport's outbound media accepts a file path instead of bytes. The Baileys adapter passes `{ url: stagedPath }`, so Baileys streams from disk. The whole file is not loaded into memory.
- `caption` goes to image, video, and document. Audio ignores the caption (WhatsApp audio messages have no caption); the caption is still stored in the outbox row and history.
- `reply_to` quotes as for text. `mentions` are passed for image, video, and document (documents gain mentions, which they lack today).
- Existing retry, ack, and `unconfirmed` rules apply unchanged to media rows.
- If the staged file is missing or unreadable at send time, the row fails with `media file missing`.

### Timeouts

- `outbox.media_send_timeout_ms`: default 120000. Used for rows with a staged file. Text rows keep `outbox.send_timeout_ms` (default 30000).
- `wab` upload timeout: 300000 ms by default, overridable with `WAB_UPLOAD_TIMEOUT_MS`. On timeout `wab` aborts, prints an error to stderr, and exits 1.

### Lifecycle

- The staged file stays while the row is `queued`, `held_shabbat`, `sending`, or `retrying`, and across bridge restarts.
- The staged file is deleted when the row reaches `sent`, `failed`, or `cancelled`. Gate B: deletion happens immediately on `sent`. An `unconfirmed` row is never re-sent, so its staged file is not kept.
- Orphan sweep: on startup and in the daily retention run, delete files in `media/outbound/` that have no outbox row in a non-terminal state, and delete leftover `.part` files. A `.part` file is never treated as sendable.
- The inbound retention sweep skips `media/outbound/`, so a held file is never deleted by age.

### History

- New nullable outbox column `media_json` (added with the existing `ensureColumn` migration) stores `{kind, mimetype, size, filename?}`. `outbox.media_path` stores the staged path.
- `storeOutbound` writes `messages.media_json` as `{kind, mimetype, sizeBytes, filename?, caption?}`, matching inbound media metadata, so `GET /v1/messages` shows sent files. The staged path is not stored in history.

### Configuration

```yaml
media:
  max_outbound_bytes: 52428800   # optional, default 50 * 1024 * 1024
outbox:
  send_timeout_ms: 30000
  media_send_timeout_ms: 120000  # optional
```

Both keys are optional; existing config files stay valid.

### CLI

`wab send --chat CHAT --file PATH [--text CAPTION | --caption CAPTION] [--as document|image|video|audio] [--filename NAME] [--mime TYPE] [--reply-to ID] [--mention JID] [--no-hold]`

- Without `--file`, `wab send` behaves as today.
- With `--file`, `wab` checks locally, before any request: the path exists and is a regular file, size is not 0, size is at most `media.max_outbound_bytes` from the local config (default 50 MB), `--as` is valid, and `--text` and `--caption` are not both given with different values. A failed check prints an error to stderr, exits 1, and sends no request.
- `wab` streams the file to `/v1/send-file` with query metadata, `--filename` defaulting to the local basename.
- Output stays JSON on stdout; errors go to stderr. Exit 0 on 202, otherwise 1.
- Usage text lists the new flags.

## Acceptance criteria

- [ ] AC1: Given an authenticated `POST /v1/send-file?chat=<chat>` with a non-empty PDF body within the limit, the bridge returns 202 with `{id, status, media}`, the file exists at `<data_dir>/media/outbound/<id>` with mode 0600 inside a 0700 directory, and one outbox row references it.
- [ ] AC2: Given the same request to `/v1/<account>/send-file`, the result is the same as AC1.
- [ ] AC3: Given a request without a token or with a wrong token, the response is 401 or 403, and no file is written.
- [ ] AC4: Given a body larger than `media.max_outbound_bytes`, either by `Content-Length` or discovered while streaming, the response is 413, no partial file remains, and no outbox row is created.
- [ ] AC5: Given a 0-byte body, the response is 400 and no outbox row is created.
- [ ] AC6: Given the client disconnects mid-upload, the partial file is deleted and no outbox row is created.
- [ ] AC7: Given `POST /v1/send` with `media_path`, the response is 400 and nothing is enqueued; given `POST /v1/send` without `media_path`, text sending behaves as before.
- [ ] AC8: Given an outbox row whose `media_path` resolves outside `<data_dir>/media/outbound/`, the row fails with `media path not allowed` and the file is not read or sent.
- [ ] AC9: Given a JPEG, PNG, MP4, MP3/OGG, or PDF upload without `as`, the detected kind is `image`, `image`, `video`, `audio`, or `document`, and the MIME type comes from the magic bytes even when the filename extension disagrees.
- [ ] AC10: Given a WebP or GIF upload without `as`, the kind is `document`; given an unknown type, the kind is `document` with `application/octet-stream` unless the extension or `mime` says otherwise.
- [ ] AC11: Given `as=document` with a JPEG, the file is sent as a document; given an invalid `as`, the response is 400.
- [ ] AC12: Given `caption`, `filename`, `reply_to`, and `mention` with Hebrew and other non-ASCII text in the query, the values reach the outbox row unchanged.
- [ ] AC13: Given a filename containing directories, `..`, control characters, or more than 255 UTF-8 bytes, the stored and sent filename is the sanitized basename, and an empty result becomes `file`.
- [ ] AC14: Given a staged media row is sent, the transport receives the staged path (not an in-memory copy of the bytes), and the Baileys content uses `{ url: stagedPath }` with the detected kind, MIME type, caption, reply quote, and mentions; documents include mentions.
- [ ] AC15: Given an audio upload with a caption, the audio is sent without a caption, and the caption is stored on the outbox row and in history.
- [ ] AC16: Given a file send during the Shabbat quiet window, the row is `held_shabbat` and the staged file remains; after the window ends the file is sent. With `no_hold=true`, the response is 409 and the staged file is deleted.
- [ ] AC17: Given a media row that is rate-limited or `retrying`, or a bridge restart while the row is queued, held, or retrying, the staged file remains and the later send succeeds. An `unconfirmed` row is not re-sent; Gate B deletes its staged file when the row first reaches `sent`.
- [ ] AC18: Given a media row reaches `sent`, `failed`, or `cancelled` (including cancel through `DELETE /v1/outbox/<id>`), its staged file is deleted. Deletion on `sent` is immediate, including when a later 479 ack marks the row `unconfirmed`.
- [ ] AC19: Given files in `media/outbound/` with no non-terminal outbox row, or leftover `.part` files, the startup sweep and the daily sweep delete them and keep files of active rows.
- [ ] AC20: Given an inbound downloaded file and a staged outbound file, both older than `media.retention_days`, retention deletes the inbound file and keeps the staged outbound file of an active row.
- [ ] AC21: Given a media row, the send timeout is `outbox.media_send_timeout_ms` (default 120000); given a text row, it is `outbox.send_timeout_ms` (default 30000).
- [ ] AC22: Given a media row becomes `sent`, the stored fromMe message has `media_json` with kind, MIME type, size, filename, and caption, and `GET /v1/messages` returns that media metadata.
- [ ] AC23: Given a config without the new keys, it loads and the defaults apply; given the new keys, their values are used.
- [ ] AC24: Given `wab send --chat C --file P` with a valid file, `wab` streams it to `/v1/send-file`, prints the JSON response, and exits 0 on 202.
- [ ] AC25: Given `wab send --file` where the file is missing, not a regular file, empty, or larger than the limit, or `--as` is invalid, `wab` exits 1 with an error on stderr and makes no request.
- [ ] AC26: Given `wab send --file` with `--text` or `--caption`, `--as`, `--filename`, `--mime`, `--reply-to`, `--mention`, and `--no-hold`, each value is sent as the matching query parameter.
- [ ] AC27: Given the upload exceeds the `wab` upload timeout, `wab` aborts, prints an error, and exits 1.
- [ ] AC28: Given the full test suite, lint, and typecheck, all pass, and README and config example document `/v1/send-file`, the new flags, and the new config keys.

## Known limitations

- There is no total disk cap for pending staged files in v1. Concurrent uploads, files held over a quiet window, and stalled requests can fill the disk. Node's existing request timeout ends stalled requests. The per-file `media.max_outbound_bytes` limit (default 50 MB) and 507 responses are the v1 controls.

## Out of scope

- Voice notes (`ptt`), stickers, and video notes (`ptv`).
- More than one file in a single request.
- Audio or video transcoding or image recompression (no `ffmpeg`).
- Multipart or base64 JSON uploads.
- Inbound media download changes.
- Fetching a file from a URL on behalf of the client.
- Resumable or chunked-resume uploads.

## Options considered

| Topic | Option | Verdict |
|---|---|---|
| Getting bytes to the bridge | Keep `media_path` and copy files to the server out of band | Rejected: does not close the file-read exposure and needs a separate transfer step. |
| | Base64 in the JSON `/v1/send` body | Rejected: about 33% overhead and the whole file in memory. |
| | Multipart upload | Rejected: needs a parser dependency for no gain. |
| | **Raw streaming body with query metadata** | **Recommended.** Zero dependencies, constant memory, UTF-8 safe. |
| Metadata location | Headers (RFC 5987 or base64 for non-ASCII) | Rejected: extra encoding rules on both sides. |
| | **Query parameters** | **Recommended.** Native UTF-8 percent-encoding. |
| MIME detection | Extension only (today) | Rejected: wrong for renamed files; maps `.webp` to sticker. |
| | **Magic bytes via `file-type`, extension fallback** | **Recommended.** |
| Baileys input | `Buffer` (today) | Rejected: loads up to 50 MB per send into memory. |
| | **`{ url: stagedPath }`** | **Recommended.** Baileys streams the file. |

## Open questions

None. All v1 decisions are locked.
