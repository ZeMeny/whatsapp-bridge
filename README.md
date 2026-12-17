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

## Health

`GET /health` needs no token. Along with the status fields, it reports `socket_connected_at`, `last_frame_at`, `socket_fresh`, `frames_since_connect`, `upserts_since_connect` (`notify` and `append`), and `last_probe_ok_at`. `socket_fresh` is true when the newest frame is within 15 seconds. A send on a stale socket runs one ping probe immediately, and the answer counts as a frame. `outbox_pending` includes a row that is waiting to retry. The counts belong to the current socket and reset when the next one opens. A quiet period does not by itself change `liveness`. An answered liveness probe logs `liveness_probe_ok`. A socket close logs `socket_summary` with that socket's lifetime, frame count, upsert counts, and close code.

## Outbox

Statuses are `queued`, `held_shabbat`, `sending`, `retrying`, `sent`, `unconfirmed`, `failed`, and `cancelled`. `GET /v1/outbox?status=` filters on one of them. `wab outbox --status STATUS` calls that filter. `wab outbox` with no status returns every row.

`unconfirmed` means the send already resolved and a 479 (`smax-invalid`) ack arrived afterwards. The bridge does not retry that row and does not send `outbox.failed`. It sends `outbox.unconfirmed` to the default webhook, with `type`, `account`, `id`, and `chat_id`. A later delivery receipt, read receipt, participant receipt, or server echo marks the row `sent`. A clean server ack does not.

`outbox.failed` is the other outbox webhook, also on the default route, for a send that failed.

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
