# SPEC: WhatsApp bridge

> Status: **Product behavior.** Stages 0–7 are shipped. Separating a personal deployment from this repo is specified in [SPEC-separation.md](SPEC-separation.md).

## Goal

A local Node service links one WhatsApp account, stores messages in SQLite, and wakes the webhook named in config. One API token can send. The HTTP API and the `wab` command listen on a loopback address. Sends wait out Shabbat and Yom Tov, then go out on their own.

Account name, phone, session directory, webhook names, the API token key, the data directory, and the Shabbat location all come from config or from `WAB_DATA_DIR`. The committed examples use placeholders: account `main`, phone `+972500000000`, session `accounts/main/auth`, webhook and token key `assistant`, URL `https://example.invalid/webhook/assistant`, geoname id `0`, timezone `UTC`, and empty chat and alias lists.

## Constraints

- One Baileys session behind `WhatsAppClient`. Tests and CI use an in-memory client and do not open a WhatsApp socket.
- Secrets (webhook URLs, sender keys, API tokens) live in `secrets.json`, mode `600`, outside git. Logs do not contain message text or secrets.
- The API host must be a loopback address.
- `WAB_DATA_DIR` is required. The process, `scripts/run.sh`, and `wab` exit with `WAB_DATA_DIR is required` when it is unset. They do not choose a data directory themselves. The process that runs `wab`, including a shell wrapper, exports the same variable the service uses.
- Shabbat and Yom Tov: when enabled, no sending from the configured start time (default 12:00) on Friday or the eve of a holiday until havdalah. Times come from Hebcal for `shabbat.source.geonameid`. Inbound messages are stored. Wakes are held and go out as one digest after the window. With no cache, the fallback window is Friday 12:00 until Saturday 21:00 in the configured timezone.
- Message text in the webhook payload is untrusted user content.

## HTTP API and CLI

Canonical routes have no account segment: `/health`, `/v1/accounts`, `/v1/chats`, `/v1/messages`, `/v1/send`, `/v1/outbox`, `/v1/outbox/:id`, `/v1/read`, `/v1/media/download`, `/v1/qr`, `/v1/pair`, `/v1/relink`. `wab` calls those paths.

For this release the server also serves the same handlers at `/v1/<account.name>/...`. Any other account segment is 404.

`api_tokens` is a map of names to strings. The process uses `api.token_key` when that field is set. When it is absent and the map has exactly one entry, it uses that entry. An empty map, a missing selected key, or more than one key without `api.token_key` refuses to start.

The socket, the QR file, and `relink` use `account.session_dir`. The QR file is `qr.png` beside that directory.

## Webhook payload

`reply_hint` defaults to `wab send --chat {chat} --reply-to {id} --text "..."`. An optional `webhook.reply_hint` replaces it. The placeholders are `{chat}` and `{id}`. `{reply_to}` is replaced with the same id.

`account` and `routed_to` are the config account name and the destination webhook key.

## Acceptance criteria

- [ ] The example config and example secrets parse as account `main`, phone `+972500000000`, webhook key `assistant`, and geoname id `0`.
- [ ] Given `account.session_dir` pointing at a directory that already contains a marker file, startup opens that directory and does not create another account auth directory. `/v1/send` and `/v1/<account.name>/send` reach the same handler.
- [ ] Given `WAB_DATA_DIR` unset, `run.sh`, `wab`, and `main` exit non-zero and do not open a socket.
- [ ] A built `reply_hint` uses the default command, and a configured hint replaces `{chat}`, `{id}`, and `{reply_to}`.
- [ ] One `api_tokens` entry with no `api.token_key` authenticates. Two entries without `api.token_key` refuse to start.
- [ ] Personal deployment notes are not in this repo. They live in the private deploy repo named by [SPEC-separation.md](SPEC-separation.md).
- [ ] The denylist check fails the build when a forbidden identifier reappears outside its list file.
