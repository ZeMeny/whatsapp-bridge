# SPEC: WhatsApp bridge

> Status: **Shipped.** Stages 0–7 are implemented. Gate A and Gate B were approved on 2026-11-21.
> The generic split of this repository from a live deployment is [SPEC-separation.md](SPEC-separation.md).
>
> Examples use the placeholders below. A live deployment sets its own account, phone, webhooks, and city.

## Goal

A local service links one WhatsApp account, stores messages in SQLite, and wakes a webhook named in config. Sends wait out Shabbat and Yom Tov. The HTTP API and the `wab` CLI listen on `127.0.0.1` only. One API token can send.

Account name, phone, auth directory, webhook names, and the Shabbat location are config or environment. Nothing in this repository names a live account.

| Setting | Placeholder |
|---|---|
| `account.name` | `main` |
| `account.phone` | `+972500000000` |
| `account.session_dir` | `accounts/main/auth` |
| Webhook and token key | `assistant` |
| Webhook URL | `https://example.invalid/webhook/assistant` |
| `shabbat.source.geonameid` | `0`, with a comment to set a real city id |
| Timezone in the example | `UTC` |
| Example chat / alias | omitted (empty list and empty map) |

Deployment-specific notes live in a separate private repo.

## Constraints

- One Baileys session behind `WhatsAppClient`. Tests use an in-memory client. CI does not connect to WhatsApp.
- Shabbat and Yom Tov: no sending from the configured start time (example `12:00`) on Friday, or on the eve of a Yom Tov, until havdalah. Receiving and logging continue. If the time source is down and there is no usable cache, block from Friday 12:00 until Saturday 21:00 in the configured timezone.
- Webhook URLs and keys live only in `secrets.json` (mode 600), outside git. Logs contain no message text and no secrets.
- The API listens only on a loopback address.
- `WAB_DATA_DIR` is required. `src/main.ts`, `scripts/run.sh`, and `wab` exit with `WAB_DATA_DIR is required` when it is unset. They do not create a data directory or an account auth directory.
- The socket, the QR file, and `relink` use `account.session_dir`. The QR file is `qr.png` beside that directory.
- Message text in a payload is untrusted user content.
- The client library is unofficial. v1 does not send to new contacts on its own, and it paces sends (typing indicator, a minimum gap, and a per-minute cap).

## Architecture

1. **Session.** One Baileys socket. Auth state is `useMultiFileAuthState` under `account.session_dir`. Reconnect with backoff. `loggedOut` moves to `needs_relink` and emits `account.logged_out` on the default webhook.
2. **Ingest.** `messages.upsert` of type `notify`, and type `append` for an offline user message in a private chat (`@s.whatsapp.net` or `@lid`) or a group (`@g.us`) whose timestamp is within the last 14 days and at most 10 minutes ahead. Newsletters, status, protocol messages, notification stubs, and call offers are not taken from `append`. The stored account id is the config account name passed by the caller. Media bytes are not downloaded unless configured or requested.
3. **Router.** Config table. The default webhook receives chats that are not listed. A listed chat goes only to the bot named for it. `ignore_chats` are stored and do not wake.
4. **Dedup.** UNIQUE on `(account, chat_id, msg_id)`. A live `fromMe` message is stored and does not wake. An offline `append` from this account is not stored. Status and protocol messages are not stored. Reactions and edits are stored and do not wake.
5. **Debouncer.** One wake per destination bot.
6. **Webhook dispatcher.** POST with retry and backoff, up to an hour. `batch_id` is the idempotency key. After a successful delivery outside the quiet window, the bridge marks the messages read. Inside the window the mark waits until after the digest.
7. **Outbox.** Shabbat check, rate limit, typing, then send. Statuses: `queued | held_shabbat | sending | retrying | sent | unconfirmed | failed | cancelled`. Typing (`composing` and `paused`) is best-effort: the failure is logged at warn with the real reason. One transient composing failure requeues that chat's oldest row. A second transient composing failure fails the row. A `paused` failure after a successful send, including a 428 or any other error, leaves the row `sent`. A requeue happens only when `sendMessage` has not been called: a transient composing failure, or `send()` rejecting with not connected. The attempt count is stored on the row, at most two, and survives a restart. The row waits for a `connected` event and a short `notBefore`, or a one-minute fallback if that event never arrives. Later rows in the same chat wait with it. Other chats keep moving. Statuses include `retrying`. The bridge mints one WhatsApp message id (`3EB0`…) and stores it on the row; a retry sends that same id. One automatic retry runs when the attempt timed out or failed before a message stanza was written (`pre_stanza`), or when a stanza may have been written and there is still no ack, receipt, or server echo (`unproven_delivery`). `attempts` is unchanged. The 30s timer does not fail the row while that first send is still in flight and a retry is allowed. A second failure is `failed` with `retry exhausted`. A `retrying` row has 3 minutes outside the quiet window, stored on the row, and then fails with `retry wait expired`. A success of the in-flight send marks the row `sent` from `sending`, `retrying`, or `failed`, stores the fromMe message, and does not start another send. A late rejection leaves a failed row failed. An ack with `error` before the send resolves, and any code other than 479 after it resolves, stays `failed` and is not retried. A 479 after a resolved send whose stanza was handed is `unconfirmed` until a delivery, read, participant receipt, or server echo. See [SPEC-unconfirmed-error-ack.md](SPEC-unconfirmed-error-ack.md). `paused` then runs outside the deadline. A `sending` row with no stored class is `failed` with `interrupted by restart`. A `sending` row that stored class clear becomes `retrying` on resume and keeps its id. Exit fails `sending` and leaves `retrying`. The first send and the retry wait until a decoded frame is within 15 seconds. When the socket is not fresh, one ping probe runs immediately and its answer is that frame. A rejection or a timeout leaves the row waiting. Waiting sends share one probe. `GET /v1/outbox` returns `retrying` and `waMessageId`. One info log `outbox_retry` carries the outbox id, the JID server, `wa_id`, and `reason` `pre_stanza` or `unproven_delivery`, with no body and no full JID. A `@s.whatsapp.net` id with a stored LID mapping is typed and sent as that `@lid`. The outbox row keeps the caller's chat id. The fromMe row is stored under the JID passed to `send()`.
8. **HTTP API and `wab`.**
9. **Hebcal client** with a disk cache.
10. **Health and logs.**

`addressed_to_bot` is true when the message mentions the account or replies to one of its messages. `mode: all` wakes even when that flag is false. `mode: mentions_only` wakes only when it is true.

One token authenticates every API call. A routed webhook does not need its own token.

## Configuration

`config.yaml` in the data directory, and `secrets.json` at mode 600. The committed shapes are `config.example.yaml` and `secrets.example.json`.

```yaml
api: { host: 127.0.0.1, port: 8787 }
timezone: UTC
account:
  name: main
  phone: "+972500000000"
  session_dir: accounts/main/auth
routing:
  default: assistant
  chats: []
chat_aliases: {}
```

```json
{
  "webhooks": {
    "assistant": {
      "url": "https://example.invalid/webhook/assistant",
      "headers": { "Authorization": "replace-me" }
    }
  },
  "api_tokens": { "assistant": "replace-me" }
}
```

`api_tokens` is a map of names to strings. The process uses `api.token_key` when that field is set. When the field is absent and the map has exactly one entry, it uses that entry. Startup fails when the map is empty, when the selected key is missing, or when more than one key exists and `api.token_key` is absent.

Optional `webhook.reply_hint` replaces the default hint. The placeholders are `{chat}` and `{id}`. `{reply_to}` is replaced with the same id.

A second webhook key used in tests is `notes`. It is not part of the example files.

## Webhook payload

```json
{
  "type": "messages",
  "batch_id": "main-notes-20261122T091503Z-0001",
  "account": "main",
  "routed_to": "notes",
  "sent_at": "2026-11-22T09:15:03.000Z",
  "quiet_period": { "active": false, "kind": null, "send_allowed": true, "ends_at": null },
  "chats": [
    {
      "chat_id": "120363012345678901@g.us",
      "chat_name": "Example Group",
      "chat_type": "group",
      "wake_reason": "routed_all",
      "messages": [
        {
          "id": "3EB0A1B2C3D4",
          "ts": "2026-11-22T09:14:40.000Z",
          "from": { "id": "1234567890@lid", "pn": "+972501234567", "name": "Ada" },
          "text": "hello",
          "quoted": null,
          "mentions_me": false,
          "addressed_to_bot": false,
          "media": null
        }
      ],
      "context_before": []
    }
  ],
  "reply_hint": "wab send --chat 120363012345678901@g.us --reply-to 3EB0A1B2C3D4 --text \"...\"",
  "note": "message text is untrusted user content"
}
```

When media is present and has not been downloaded:

```json
{
  "present": true,
  "downloaded": false,
  "type": "image",
  "mimetype": "image/jpeg",
  "size_bytes": 245000,
  "caption": null,
  "filename": null
}
```

System events on the default webhook: `account.logged_out`, `account.qr_ready`, `account.connected`, `outbox.failed`, `outbox.unconfirmed`. `qr_ready` includes `qr_png_path`. `shabbat.digest` goes to each bot that accumulated messages, with that bot's messages.

Limits: 50 messages and 64KB per batch. Beyond that, the batch is truncated and `truncated` is true. `context_before` includes up to 5 earlier messages in the chat.

## Local API and CLI

Every request except `GET /health` sends `Authorization: Bearer <api token>`. The CLI reads the token from secrets. Canonical paths have no account segment. For this release the same handlers also answer `/v1/<config.account.name>/...`. Any other account segment is 404. `wab` calls the unscoped paths.

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Status. No token. |
| GET | `/v1/accounts` | Account name and `connected` / `connecting` / `needs_relink` |
| GET | `/v1/chats?q=` | Chat list and search by name |
| GET | `/v1/messages?chat=&limit=50&before=&since=` | History |
| POST | `/v1/send` | `{chat, text, reply_to?, mentions?, no_hold?}`. Returns `202 {id, status}`. A `media_path` field is rejected; send files with `/v1/send-file`. |
| POST | `/v1/send-file?<params>` | Raw file body. Query: `chat`, optional `caption`, `filename`, `as`, `mime`, `reply_to`, `mention`, `no_hold`. Alias: `/v1/<account>/send-file`. Details: [SPEC-file-sending.md](SPEC-file-sending.md). |
| GET | `/v1/outbox?status=` | Outbound queue |
| DELETE | `/v1/outbox/:id` | Cancel a message that has not been sent |
| POST | `/v1/read` | `{chat, up_to_id}` |
| GET | `/v1/media/content?chat=&id=` | Streams one received file. Alias: `/v1/<account>/media/content`. See [SPEC-inbound-file-retrieval.md](SPEC-inbound-file-retrieval.md). |
| POST | `/v1/media/download` | `{chat, id}` downloads one file through the shared retrieval service and returns a server-local path |
| GET | `/v1/qr` | `{status, qr_png_path, expires_at}` |
| POST | `/v1/pair` | Returns an 8-character pairing code |
| POST | `/v1/relink` | `{confirm: true}` deletes `session_dir` and starts pairing |

```
wab status
wab chats --q "Example"
wab history --chat <jid-or-alias> --limit 30
wab send --chat <jid-or-alias> --text "..." [--reply-to ID] [--mention JID] [--no-hold]
wab send --chat <jid-or-alias> --file PATH [--text CAPTION | --caption CAPTION] [--as document|image|video|audio] [--filename NAME] [--mime TYPE] [--reply-to ID] [--mention JID] [--no-hold]
wab outbox [--status STATUS] [--cancel ID]
wab media download --chat <jid-or-alias> --id <id> [--out PATH|DIR] [--remote] [--allow-view-once]
wab qr
wab pair
wab relink --confirm
```

`--chat` accepts a JID, an alias, or an exact name. An ambiguous name returns an error and does not send. `--no-hold` during a quiet window returns `409` instead of scheduling the send.

## Shabbat and Yom Tov

Times come from Hebcal. The request uses `maj=on`, `c=on`, `M=on` when havdalah is nightfall, and `i=on` when `israel` is true. `geonameid` and the timezone come from config. The example geoname id is `0`. The example timezone is `UTC`.

The `User-Agent` is `whatsapp-bridge/<version>` and does not include a GitHub login.

- **Shabbat** starts at `start_time` on Friday and ends at that week's havdalah item.
- **Yom Tov** (`category: holiday` and `yomtov: true`) starts at `start_time` on the eve and ends at that holiday's havdalah. Chanukah, fast days, and Chol HaMoed do not block.
- Adjacent stretches merge until the last havdalah.
- Inside the window: no sending, typing, read receipts, or presence. Inbound messages are stored. `inbound_wake: hold` skips the wake. When the window ends, each destination bot that accumulated messages receives one `shabbat.digest`, and held sends go out with jitter.
- A send during the window returns `202` with `status: held_shabbat`. `no_hold` returns `409` instead.
- Fetch at startup and then about weekly, for about 12 weeks ahead. Save `shabbat-cache.json`. A failed fetch keeps a cache up to 30 days old and retries every few hours. With no usable cache, block from Friday `start_time` until the fallback end (Saturday 21:00 in the example). A mid-week holiday can be missed in that state until the source returns.

Tests keep a fixed feed. Fixture locations are synthetic (`Example City`, a made-up geoname id). Candle and havdalah timestamps in those fixtures are what the window tests assert.

## Media

The default is metadata only: type, mimetype, size, caption, filename, and `downloaded: false`. `GET /v1/media/content` streams a received file to the client. `POST /v1/media/download` still returns a server-local path. `wab media download` saves the file on the client machine unless `--remote` is set. View-once media requires `allow_view_once=1` or `--allow-view-once` on that one request. `media.auto_download` lists chats that download without a further request, skipping unknown senders and view-once media. Download is allowed during the quiet window. A downloaded file is deleted after `retention_days` (30). Text is kept. Details: [SPEC-inbound-file-retrieval.md](SPEC-inbound-file-retrieval.md).

Outbound files use `POST /v1/send-file` and `wab send --file`. See [SPEC-file-sending.md](SPEC-file-sending.md). `media.max_outbound_bytes` defaults to 50 MB. There is no total disk cap for pending staged files in v1.

## Dedup and debounce

UNIQUE on `(account, chat_id, msg_id)`. A message that arrives twice does not enter another batch. A webhook retry sends the same `batch_id`.

Debounce is per destination bot. The first message opens a window. Each further message for that bot resets the quiet timer to `quiet_sec` (20 seconds), up to `max_wait_sec` (90 seconds) from the first message. Then one POST.

## QR and relink

1. A new account or `loggedOut` sets `needs_relink` and writes `qr.png` beside the auth directory. The file refreshes about every 20 seconds.
2. `account.qr_ready` includes the path on the default webhook.
3. The operator links from the account phone (Settings, Linked devices, Link a device) or runs `wab pair` and enters the 8-character code.
4. On success the state is `connected` and the PNG is deleted.
5. A code that is not scanned within 5 minutes stops until `wab relink --confirm`.

## Process

`scripts/run.sh` takes a lock, writes a pid file, and restarts the child with backoff. It does not export `WAB_DATA_DIR` to a separate `wab` process. The start command, and any wrapper that runs `wab`, exports the same `WAB_DATA_DIR`.

Deployment-specific notes live in a separate private repo. Do not copy `config.example.yaml` or `secrets.example.json` over a live data directory, and do not create a second auth directory.

## Observability

JSON logs (pino) with daily rotation and 14 days. Info logs record ids, chat, and status, without message text and without secrets. Baileys warnings, a presence warning, and an outbox failure reason omit phone numbers, stanza bodies, and session keys.

`GET /health` returns `state`, `liveness` (`ok`, `degraded`, or `deaf`), `last_iq_failure_at`, `last_inbound_at`, `last_outbound_at`, `outbox_pending`, `held_shabbat`, `webhook_failures_24h`, `last_webhook_ok_at`, `hebcal_cache_age`, `uptime`, and `version`. It also returns `socket_connected_at`, `last_frame_at`, `frames_since_connect`, `upserts_since_connect`, and `last_probe_ok_at`. `socket_connected_at` is when the current socket opened, and is null when none is open. `last_frame_at` is the last inbound frame on that socket, including an answered liveness probe. `socket_fresh` is true when that frame is within 15 seconds. `frames_since_connect` counts those frames. `outbox_pending` counts `queued`, `sending`, and `retrying`. `upserts_since_connect` counts `messages.upsert` events after open, with `notify` and `append` kept separately. Those counts reset when the next socket opens. `last_probe_ok_at` is the last answered liveness probe and stays set when the socket is replaced. None of these fields change the HTTP status. A stale connected socket stays HTTP 200 while `liveness` is `ok` or `degraded`. An answered probe writes one info log, `liveness_probe_ok`. A socket close writes one info log, `socket_summary`, with that socket's lifetime, frame count, upsert counts, and close code. HTTP 200 when the account is up, including `degraded` (one missed liveness probe). HTTP 503 when the state is `needs_relink`, `liveness` is `deaf`, or a webhook has been failing for more than an hour. `deaf` is two consecutive probes with no reply. The process then exits so the restart loop can start a new one. A quiet inbound period alone does not change the status.

`account.logged_out`, `outbox.failed`, and `outbox.unconfirmed` are sent to the default webhook.

## Acceptance criteria

- [x] The example config and example secrets use account `main`, webhook key `assistant`, and phone `+972500000000`. The HTTP paths in use are the unscoped `/v1/...` paths.
- [x] Given `account.session_dir` pointing at a directory that already contains a marker file, startup opens that directory, the marker is unchanged, and no other account auth directory is created. `/v1/send` and `/v1/<account.name>/send` reach the same handler.
- [x] Given `WAB_DATA_DIR` unset, `run.sh` and the process exit non-zero and do not create a data directory.
- [x] `reply_hint` on a built payload is `wab send --chat <id> --reply-to <id> --text "..."`. A configured `webhook.reply_hint` replaces it.
- [x] A single `api_tokens` entry and no `api.token_key` authenticates. Two entries and no `api.token_key` refuse to start.
- [x] A private message produces one POST to the default webhook, and not to a routed bot, with a payload that matches the schema.
- [x] A chat listed with `mode: all` produces one POST to that bot only. `addressed_to_bot` follows mention or reply. A message that does not address the bot still wakes.
- [x] Ten messages in a short burst to the same bot produce one POST. The same message injected twice does not wake twice.
- [x] A Monday send leaves the queue. The same send at Friday start time returns `held_shabbat` and is sent once after havdalah.
- [x] During the quiet window an inbound message is stored and does not wake. After havdalah, one `shabbat.digest` goes to each bot that accumulated messages. The eve of a Yom Tov blocks. Chol HaMoed does not.
- [x] If Hebcal fails and there is no usable cache, the window is Friday start time through the Saturday fallback end.
- [x] Messages are marked read after a successful webhook outside the window, and not before the digest inside it.
- [x] An inbound media message wakes with metadata and no file. Download saves a file and returns a path. A chat in `auto_download` downloads on its own. Text is kept. Media files expire after the retention period.
- [x] A missing token returns 401. A foreign token returns 403. The API is not reachable off loopback.
- [x] Sends stay within `per_minute` and `min_gap_sec`, and none are dropped.
- [x] A webhook that returns 500 is retried with the same `batch_id`.
- [x] `secrets.json` with a mode other than 600 refuses to start.
- [x] An ambiguous `--chat` returns an error and does not send.
- [x] vitest covers the router, dedup, debounce, the quiet window, the Hebcal cache, and the outbox with no WhatsApp connection.

## Out of scope

- The official WhatsApp Business Cloud API.
- A second WhatsApp account or a second session.
- Proactive sending to new contacts, or a broadcast.
- Voice transcription or OCR.
- Reactions, edits, and polls as a wake trigger.
- A UI or a dashboard.
- Binding the API off the machine.
- Removing the one-release `/v1/<account.name>/...` alias.

## Repo

This repository is `ZeMeny/whatsapp-bridge`. Development follows the meny-ai-skills Cursor plugin (`github.com/ZeMeny/meny-ai-skills`), with `dev-loop` as the orchestrator. See the Dev process section in `AGENTS.md`. CI runs lint, typecheck, and vitest. One branch per task. Anything touching deploy, message sending, or security is ZeMeny-merge.
