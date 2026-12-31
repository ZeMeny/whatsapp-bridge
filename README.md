# whatsapp-bridge

Local WhatsApp bridge. It links one WhatsApp account, stores messages in SQLite, and wakes a configured webhook. Sends wait out Shabbat and Yom Tov, then go out on their own. The HTTP API and the `wab` command listen on `127.0.0.1` only.

Set `WAB_DATA_DIR` to the data directory before starting the process or `wab`. If it is unset, both exit and do not create a directory. Copy [config.example.yaml](config.example.yaml) and [secrets.example.json](secrets.example.json) into that directory and replace the placeholders. The real `secrets.json` stays out of git and must be mode `600`.

Tests use an in-memory client and a fixed Hebcal feed. CI does not connect to WhatsApp.

The example account is `main`, the example phone is `+972500000000`, and the example webhook key is `assistant`.

## Pairing

1. `wab qr` prints the PNG path. The file sits beside the auth directory named by `account.session_dir`, refreshes about every 20 seconds, and is removed when the session connects.
2. On the phone: WhatsApp, Settings, Linked devices, Link a device. Scan the PNG.
3. If a QR is awkward, run `wab pair` and enter the 8-character code on the phone: Link a device, then link with a phone number.
4. A code that is not scanned within 5 minutes stops until `wab relink --confirm`.

Do not run a live link from CI. Deployment-specific notes live in a separate private repo.

## WhatsApp Web revision

Every socket open, including a reconnect, looks up the current WhatsApp Web revision and passes that version to Baileys. The lookup is aborted after 5 seconds. If it does not report a current revision, the bridge uses `2.3000.1056658690` instead of the revision shipped with Baileys, which WhatsApp rejects. Set `account.wa_version` to `[major, minor, revision]` to force a version and skip the lookup. Restart the process to pick up a change. The linked session stays.

## Saved contacts

The bridge keeps a private per-account list of WhatsApp address-book identifiers. It does not store contact names. After each connection it reads a full app-state snapshot without changing Baileys sync versions or enabling history sync, then refreshes every 15 minutes and after contact events.

Webhook media objects include `sender_known`. The value is true only when the actual sender matches a contact saved with a non-empty `fullName` or `firstName`. Display names, push names, verified names, usernames, group membership, the chat directory, and chat aliases never make a sender known. Phone and LID identifiers match only through synchronized contact pairs or stored `lid-mapping` entries. Any uncertainty, a missing sync, a failed refresh, or a lookup error produces `sender_known: false`. Message delivery continues if contact sync fails.

## Inbound media

`GET /v1/media/content?chat=<chat>&id=<id>` streams one received file. The compatibility alias is `GET /v1/<account>/media/content`. The same Bearer token as the other `/v1` routes is required. `POST /v1/media/download` still returns `{path}` on the server. That `path` is server-local; remote clients should use `media.download_url` or `media.fetch_hint` from the webhook.

View-once media, and media whose view-once status is unknown, return 403 unless the new endpoint is called with `allow_view_once=1`. The flag applies to one request for one file. The client must ask the owner first and must say that downloading saves a copy. Own-sent media is refused. A message older than `media.retention_days` returns 410.

Webhook media objects include `sender_known`, `voice`, and `view_once` when known. `download_url` and `fetch_hint` are omitted for view-once, unknown, own-sent, expired, or oversized files. The assistant client fetches automatically only when the message is addressed to the bot or is private, `sender_known` is true, and `view_once` is false. Otherwise it asks the owner.

```
wab media download --chat CHAT --id ID [--out PATH|DIR] [--remote] [--allow-view-once]
```

Without `--remote`, `wab` saves the file under `<WAB_DATA_DIR>/downloads/` with mode 0600. `--remote` keeps the legacy server-path behavior. `WAB_DOWNLOAD_TIMEOUT_MS` defaults to 300000. Deploy the server before updating the CLI.

`media.max_inbound_bytes` defaults to 50 MiB. `media.inbound_download_timeout_ms` defaults to 120000 and includes one reupload.

## Health

`GET /health` needs no token. Along with the status fields, it reports `socket_connected_at`, `last_frame_at`, `socket_fresh`, `frames_since_connect`, `upserts_since_connect` (`notify` and `append`), and `last_probe_ok_at`. `socket_fresh` is true when the newest frame is within 15 seconds. A send on a stale socket runs one ping probe immediately, and the answer counts as a frame. `outbox_pending` includes a row that is waiting to retry. The counts belong to the current socket and reset when the next one opens. A quiet period does not by itself change `liveness`. An answered liveness probe logs `liveness_probe_ok`. A socket close logs `socket_summary` with that socket's lifetime, frame count, upsert counts, and close code.

## Outbox

Statuses are `queued`, `held_shabbat`, `sending`, `retrying`, `sent`, `unconfirmed`, `failed`, and `cancelled`. `GET /v1/outbox?status=` filters on one of them. `wab outbox --status STATUS` calls that filter. `wab outbox` with no status returns every row.

`unconfirmed` means the send already resolved and a 479 (`smax-invalid`) ack arrived afterwards. The bridge does not retry that row and does not send `outbox.failed`. It sends `outbox.unconfirmed` to the default webhook, with `type`, `account`, `id`, and `chat_id`. A later delivery receipt, read receipt, participant receipt, or server echo marks the row `sent`. A clean server ack does not.

## File sending

`POST /v1/send-file` and the compatibility alias `POST /v1/<account>/send-file` accept one raw file body (`Content-Type: application/octet-stream`). Metadata is in the query string: required `chat`, optional `caption`, `filename`, `as` (`document`, `image`, `video`, or `audio`), `mime`, `reply_to`, repeatable `mention`, and `no_hold=true`. The same Bearer token as the other `/v1` routes is required.

A successful upload returns `202` with `{id, status, media}`. The bridge stages the bytes under `<data_dir>/media/outbound/<id>` (directory mode 0700, file mode 0600), detects kind and MIME from an explicit `mime`, then magic bytes, then the filename extension, and enqueues the row. JPEG and PNG default to `image`, MP4 and 3GPP to `video`, `audio/*` to `audio`, and everything else, including WebP and GIF, to `document`. `as` overrides that mapping.

`POST /v1/send` with a `media_path` field returns `400` `{error: "media_path not supported; use /v1/send-file"}`. Text sends are unchanged. The per-file limit is `media.max_outbound_bytes` (default 50 MB). There is no total disk cap for pending staged files in v1. A body over the limit returns `413`. An empty body returns `400`. A staging write failure returns `507`.

The staged file stays while the row is `queued`, `held_shabbat`, `sending`, or `retrying`. It is deleted when the row reaches `sent`, `failed`, or `cancelled`. An `unconfirmed` row is never re-sent, so its staged file is already gone. Startup and the daily retention run delete orphan staging files and leftover `.part` files. Age-based retention does not delete files in `media/outbound/`. Media rows use `outbox.media_send_timeout_ms` (default 120000).

```
wab send --chat CHAT --file PATH [--text CAPTION | --caption CAPTION] [--as document|image|video|audio] [--filename NAME] [--mime TYPE] [--reply-to ID] [--mention JID] [--no-hold]
```

`wab` checks the local file before any request, streams it to `/v1/send-file`, and uses `WAB_UPLOAD_TIMEOUT_MS` (default 300000). After a timeout, check `wab outbox` before retrying.

`outbox.failed` is the other outbox webhook, also on the default route, for a send that failed.

## Polls

Poll creations and poll votes are stored in the `polls` and `poll_votes` tables. Votes are decrypted and mapped to option names. Read them with `wab polls [--chat CHAT] [--id POLL_ID] [--since ISO]` or `GET /v1/polls`. The poll secret is never returned. See [docs/SPEC-polls.md](docs/SPEC-polls.md).

## Verify

Node 24 is required.

```bash
npm ci
npm test
npm run lint
npm run typecheck
npm run build
```

Product spec and plan: [docs/SPEC.md](docs/SPEC.md), [docs/PLAN.md](docs/PLAN.md). The separation from a personal deployment is [docs/SPEC-separation.md](docs/SPEC-separation.md) and [docs/PLAN-separation.md](docs/PLAN-separation.md).
