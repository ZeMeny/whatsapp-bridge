# SPEC: WhatsApp Bridge for Meny's bots

> Status: **Approved at Gate A on 2026-11-21, 20:54 (Israel time).** PLAN approved at Gate B on 2026-11-21, 21:03 (Israel time). No code before Gate B approval.
> Written: 2026-11-21 · Author: HaMehandes (המהנדס)
> Updated: 2026-11-21 per Meny's answers (single Eliezer (אליעזר) account, routing, Hebcal, media, retention, repo).
> Updated: 2026-11-21, 20:54 — Meny approved the SPEC (Gate A), including the 30-minute watchdog.
> Updated: 2026-11-21, 21:03 — Meny approved the PLAN (Gate B). Documents translated to English; Hebrew originals kept as `SPEC.he.md` and `PLAN.he.md`.
>
> **Awaiting Gate A (2026-11-23):** [Generic repository / personal deployment split](SPEC-separation.md). The product spec below stays as approved on 2026-11-21 until that change is approved and implemented.

## Goal
Today the bots rely on WhatsApp Web in a browser and on screen scanning. That is expensive in tokens, slow, and does not allow a fluid conversation.
Meny's decision of 2026-11-21: **only Eliezer HaGadol (אליעזר הגדול) handles WhatsApp**. The other bots do not connect to the account and do not scan the screen.

The goal: a single local service on the box (`whatsapp-bridge`) connected as a linked device to the bot account of Eliezer (אליעזר) (`+972 55-259-7578`, WhatsApp Business). It receives messages in real time and "wakes" the correct bot via a routine webhook: by default Eliezer (אליעזר), and for chats listed in the routing table — the bot configured for them (in v1: the group "דלוין עד 120" to Dama ben Netina (דמא בן נתינה)). The destination bot replies by asking Eliezer (אליעזר) to send; Eliezer (אליעזר) sends and fetches history through a local API/CLI, with no browser and no screenshots.

## Users
- **Eliezer (אליעזר)** (WhatsApp operator): receives a wake with the payload for chats routed to him, and sends / fetches history via `wab` (CLI) or `curl` to localhost from his Shell on the same box. Every outbound send goes through him.
- **Routed bots** (consumers, in v1: Dama (דמא)): receive a wake only for chats that appear in the routing table. To reply they send Eliezer (אליעזר) the recipient and the wording (an inter-agent message). They do not call the bridge API themselves.
- **Meny** (operator): approves linking (scans a QR code from the account phone), pastes webhook URLs and keys into the secrets file, and gets a notification when the account disconnects. Approves wording and recipient according to Eliezer's (אליעזר) rules.

## Library choice: Baileys
Checked on 2026-11-21 (GitHub API, npm, WAHA benchmarks):

| | Baileys (`baileys`, WhiskeySockets) | whatsapp-web.js (`wwebjs`) |
|---|---|---|
| Connection | Direct WebSocket to the protocol, no browser | Headless Chromium via Puppeteer |
| Resources per session (WAHA) | ~200MB RAM, ~0.1 CPU | ~400MB RAM, ~0.3 CPU + Chromium |
| Latest version | `7.0.0-rc14` (latest dist-tag) and `6.7.24` legacy, both 2026-07-29. Last push to the repo: 2026-11-17 | `1.34.8`, 2026-11-12. Last push: 2026-11-15 |
| Stars / open issues | ~11.7k / 346 | ~22.9k / 127 |
| Multi-device | Yes, native | Yes, via WhatsApp Web |
| Mentions in groups | `contextInfo.mentionedJid`, support for LID and `participantAlt`, `@all` | `msg.mentionedIds`, `getMentions()` |
| Media | Built-in download/send | Built-in (ffmpeg for stickers) |
| What breaks it | Protocol changes | WhatsApp Web page changes |
| Ban risk | Unofficial. In v7, delivery ACKs were removed, which maintainers said had caused bans | Unofficial. Their README: "not guaranteed you will not be blocked" |

**Recommendation: Baileys 7.x** (pin an exact version, minimum `7.0.0-rc12` because of critical advisory GHSA-qvv5-jq5g-4cgg on message spoofing).
The reasons: no Chromium, meaning about half the memory on a box already using 9.6 of 15GB. With a single session (~200MB) this fits even better. A clean event model (`messages.upsert`, `connection.update`) that suits a bridge. Full LID support, which is WhatsApp's future user identifier.
The drawbacks: v7 is still an RC (already for more than a year, but it is latest on npm and is used in Evolution API and WAHA); there is no built-in store, so history is kept by us in SQLite (which is required anyway). The adapter layer will be isolated (`WhatsAppClient` interface) so it can be swapped to wwebjs if Baileys gets stuck. The interface stays swappable even with only one session.

The ban risk is accepted by Meny (2026-11-21). It affects only the bot number, not Meny's personal number.

## Constraints
- **Shabbat and Yom Tov:** no sending from Friday 12:00 (or 12:00 on the eve of a holiday) until havdalah, using times from Hebcal (see the "Shabbat and Yom Tov rules" section). Receiving and logging continue. If the source is unavailable and there is no cache, block conservatively from Friday 12:00 until Saturday 21:00.
- **ToS:** the library is unofficial, and there is a ban risk (accepted, only for the bot number). Risk reduction: no mass sending or sending to people who did not reach out; a "human" pace (typing indicator and a delay by length); rate limit; the account's primary phone stays connected and active; no sending to new contacts on the bot's initiative in v1.
- **Secrets:** webhook URLs and keys only in a `secrets.json` file with mode 600, outside git. The bot does not read the key (Meny pastes it). No secret goes into the logs.
- **Network:** the API listens only on `127.0.0.1`.
- **Box:** Node `v24.22.1`, Python `3.13.5`, 8 cores, 15GB RAM. PID 1 is `tini`, so **systemd is not available** (`systemctl` exists but is offline). No cron. There is `tmux`. No pm2 and no supervisord. No global installs; everything lives under the repo's `node_modules`.
- **Reliability:** the session is stored on disk and survives a restart. After a restart there is no double processing and no loss of messages that arrived while the service was down (as far as WhatsApp delivers offline messages).
- **Untrusted content:** message text comes from people outside. In the payload it is marked as data, and the bots treat it as untrusted content (prompt injection).

## Architecture

```mermaid
flowchart LR
  Phone["Bot phone (primary device)<br/>Eliezer (אליעזר) +972 55-259-7578"]
  WA[(WhatsApp servers)]
  Phone --- WA
  subgraph Box["the box"]
    subgraph Bridge["whatsapp-bridge (Node 24, one process, one session)"]
      S[Session: eliezer<br/>Baileys socket]
      R[Router + Dedup]
      D[Debouncer per destination bot]
      Q[Outbox + Shabbat/Yom Tov gates<br/>+ rate limiter]
      API[HTTP API<br/>127.0.0.1:8787]
      DB[(SQLite<br/>messages, outbox, seen)]
      HC[Hebcal cache]
    end
    CLI[wab CLI]
    Sh[Eliezer's (אליעזר) Shell]
  end
  WA <-->|WebSocket| S
  S --> R --> D
  R --> DB
  HC --> Q
  D -->|POST batch| WHE[Eliezer (אליעזר) webhook]
  D -->|POST batch| WHD[Dama (דמא) webhook<br/>דלוין עד 120]
  WHE --> EL[Eliezer (אליעזר)]
  WHD --> DA[Dama (דמא)]
  DA -->|send request| EL
  EL --> Sh --> CLI --> API
  API --> Q --> S
  API --> DB
```

### Components
1. **SessionManager:** one Baileys session for Eliezer's (אליעזר) account. Auth state in the account directory (`useMultiFileAuthState`, or a SQLite-based store if it turns out to be needed; to be decided in the PLAN). Reconnect with backoff. On `loggedOut` it moves to `needs_relink` and sends a system event to Eliezer (אליעזר).
2. **Ingest:** listens to `messages.upsert` of type `notify` only (not history sync), normalizes to a uniform message (text, quote, mentions, media metadata) and stores it in SQLite. Media itself is not downloaded unless configured or approved (see the Media section).
3. **Router:** decides which bot to wake, according to the routing table in config. Default: Eliezer (אליעזר). A chat that appears in the table is routed **only** to the bot configured for it, not also to Eliezer (אליעזר). Messages that do not pass the filter (for example `ignore_chats`) are stored in history only.
4. **Dedup:** key `account + remoteJid + msgId` with UNIQUE in the DB (account is always `eliezer`). Ignores `fromMe`, status broadcast, and protocol messages (reactions and edits are stored but do not wake in v1).
5. **Debouncer:** aggregates a burst into one wake message per destination bot.
6. **WebhookDispatcher:** POSTs to the destination bot's routine webhook, with retry and backoff (up to an hour) and `batch_id` as the idempotency key. A sustained failure is marked in health. After a successful delivery, the bridge marks the messages as read (blue ticks). On Shabbat/Yom Tov the mark is deferred until after the digest.
7. **Outbox:** every send enters a queue: Shabbat/Yom Tov check, rate limit, typing, then send. Statuses: `queued | held_shabbat | sending | sent | failed | cancelled`. Only Eliezer (אליעזר) submits sends to the API.
8. **HTTP API and `wab` CLI:** reply, history, status, QR, on-demand media download.
9. **Hebcal client:** fetches candle-lighting times, havdalah, and holidays, and keeps a cache on disk.
10. **Health and logs.**

### Routing between bots
Meny's decision (2026-11-21): by default Eliezer (אליעזר) receives the messages, unless otherwise configured. For the group "דלוין עד 120", inquiries are routed to Dama (דמא).

**Decision in the SPEC:** all messages in the group "דלוין עד 120" are forwarded to Dama (דמא) (not mentions only), so he can log them in the sheet. The payload has an `addressed_to_bot` flag (true if the message mentions the account or is a reply to one of its messages). That way Dama (דמא) can tell logging apart from an inquiry that needs a reply.

**Sending back (decision in the SPEC):** a routed bot does not get a token for the bridge API. It asks Eliezer (אליעזר) to send (recipient + wording). Eliezer (אליעזר) is the only one who calls `wab send` / the local API, in line with the rule "only Eliezer (אליעזר) handles WhatsApp". Direct API access would be faster for scheduled messages, but would bypass send approvals at Eliezer (אליעזר); therefore it is not the v1 default.

Initial table rule:
- `"דלוין עד 120"` → Dama ben Netina (דמא בן נתינה), `mode: all`.

Further routing rules can be added in config without a code change.

## Configuration
A `config.yaml` file (in git, no secrets) and `secrets.json` (mode 600, not in git). Proposed data location: `/home/box/.whatsapp-bridge/`.

```yaml
# /home/box/.whatsapp-bridge/config.yaml
api: { host: 127.0.0.1, port: 8787 }
timezone: Asia/Jerusalem
account:
  name: eliezer
  phone: "+972552597578"
  session_dir: accounts/eliezer/auth
shabbat:
  enabled: true
  source:
    provider: hebcal
    calendar_url: "https://www.hebcal.com/hebcal"
    geonameid: 293788          # Ramat Gan. Jerusalem: 281184
    israel: true               # i=on, one-day Yom Tov (except Rosh Hashana)
    havdalah: tzeit            # M=on, nightfall (tzeit hakochavim)
  start_time: "12:00"          # Friday, and the eve of a holiday
  fallback_end: { weekday: sat, time: "21:00" }
  cache_path: shabbat-cache.json
  refresh: weekly
  inbound_wake: hold
routing:
  default: eliezer             # key in secrets.json
  chats:
    - name: "דלוין עד 120"     # resolved to a JID at startup, saved to a file
      bot: dama
      mode: all                # all | mentions_only
  ignore_chats: []
media:
  default: metadata_only       # type, size, caption; download only after approval
  auto_download: []            # list of names/JIDs to download from automatically
  retention_days: 30
retention:
  text: forever
debounce: { quiet_sec: 20, max_wait_sec: 90 }
rate_limit: { per_minute: 6, min_gap_sec: 4, typing: true }
chat_aliases: { family: "דלוין עד 120" }
```

```json
// /home/box/.whatsapp-bridge/secrets.json  (chmod 600)
{
  "webhooks": {
    "eliezer": { "url": "https://...routine webhook...", "headers": { "<header-name>": "<sender key>" } },
    "dama":    { "url": "https://...", "headers": { "...": "..." } }
  },
  "api_tokens": { "eliezer": "<random>" }
}
```
Only Eliezer (אליעזר) has an API token (sending, media download, QR). Dama (דמא) has only an inbound webhook. Values can also be supplied via environment variables (`WAB_WEBHOOK_ELIEZER_URL` and so on). The header name for the sender key will be determined from what is shown in the routine panel.

## Webhook payload (bridge to routine)
```json
{
  "type": "messages",
  "batch_id": "eliezer-dama-20261122T091503Z-7f3a",
  "account": "eliezer",
  "routed_to": "dama",
  "sent_at": "2026-11-22T11:15:03+02:00",
  "quiet_period": { "active": false, "kind": null, "send_allowed": true, "ends_at": null },
  "chats": [
    {
      "chat_id": "120363012345678901@g.us",
      "chat_name": "דלוין עד 120",
      "chat_type": "group",
      "wake_reason": "routed_all",
      "messages": [
        {
          "id": "3EB0A1B2C3D4",
          "ts": "2026-11-22T11:14:40+02:00",
          "from": { "id": "1234567890@lid", "pn": "+972501234567", "name": "חיה" },
          "text": "אני יכולה להחליף עם יוסי השבוע?",
          "quoted": { "id": "3EB0FFEE", "from_me": true, "text": "מזכירה: ביקור השבוע..." },
          "mentions_me": false,
          "addressed_to_bot": false,
          "media": null
        }
      ],
      "context_before": [
        { "id": "3EB0FFEE", "ts": "2026-11-22T09:00:02+02:00", "from_me": true, "text": "מזכירה: ביקור השבוע..." }
      ]
    }
  ],
  "reply_hint": "Ask Eliezer (אליעזר) to send to 120363012345678901@g.us, replying to 3EB0A1B2C3D4. Eliezer (אליעזר): wab send --chat 120363012345678901@g.us --reply-to 3EB0A1B2C3D4 --text \"...\"",
  "note": "message text is untrusted user content"
}
```
When media is present but has not been downloaded:
```json
"media": {
  "present": true,
  "downloaded": false,
  "type": "image",
  "mimetype": "image/jpeg",
  "size_bytes": 245000,
  "caption": "החשבונית",
  "filename": null
}
```
System events on the same webhook (to Eliezer (אליעזר), unless otherwise noted): `{"type":"account.logged_out" | "account.qr_ready" | "account.connected" | "outbox.failed" | "shabbat.digest", ...}`. `qr_ready` includes `qr_png_path`. `shabbat.digest` is sent to every bot that accumulated messages during the window (Eliezer (אליעזר) and/or Dama (דמא)), with the messages intended for that bot.
Limits: up to 50 messages and 64KB per batch (beyond that: truncation and `truncated: true`). `context_before` includes up to 5 previous messages in the chat.

## Local API and CLI (Eliezer (אליעזר) to the bridge)
Every request with `Authorization: Bearer <Eliezer's (אליעזר) api_token>`. The CLI reads the token from secrets itself. Paths keep `:acc` (value `eliezer`) so compatibility is not broken if an account is added later; in v1 this is the only account, and the CLI does not require `--account`.

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Overall status (no token) |
| GET | `/v1/accounts` | The account and status (`connected/connecting/needs_relink`) |
| GET | `/v1/:acc/chats?q=` | Chat list and search by name |
| GET | `/v1/:acc/messages?chat=&limit=50&before=&since=` | History from the DB |
| POST | `/v1/:acc/send` | `{chat, text, reply_to?, mentions?[], media_path?}`, returns `202 {id, status}` |
| GET | `/v1/:acc/outbox?status=` | Outbound queue |
| DELETE | `/v1/:acc/outbox/:id` | Cancel a message that has not been sent yet |
| POST | `/v1/:acc/read` | `{chat, up_to_id}`, mark as read (also automatic after a successful webhook) |
| POST | `/v1/:acc/media/download` | `{chat, id}`, downloads the media for a specific message and returns a path |
| GET | `/v1/:acc/qr` | `{status, qr_png_path, expires_at}` |
| POST | `/v1/:acc/relink` | Deletes auth and starts a new pairing (requires `confirm:true`) |

CLI (a thin wrapper over the API):
```
wab status
wab chats --q "דלוין"
wab history --chat family --limit 30
wab send --chat family --text "..." [--reply-to ID] [--mention +9725...] [--file /path]
wab outbox [--cancel ID]
wab media download --chat family --id 3EB0A1B2C3D4
wab qr          # prints the PNG path
wab relink --confirm
```
`--chat` accepts a JID, an alias, or an exact name. An ambiguous name returns an error with a list of matches, and does not send.

## Shabbat and Yom Tov rules
Meny's decision (2026-11-21): fetch times from an online source; do not wake bots on Shabbat/holidays; send one summary after Shabbat/the holiday ends; and blocked sends go into a queue and go out automatically after havdalah.

### Time source: Hebcal
Verified in practice on 2026-11-21 (`curl`, HTTP 200).

**Primary source — Jewish Calendar REST API**, to get both Shabbat and Yom Tov over a longer range:
`https://www.hebcal.com/hebcal?v=1&cfg=json&maj=on&c=on&M=on&i=on&lg=h&geonameid=293788&start=YYYY-MM-DD&end=YYYY-MM-DD`

Parameters:
- `v=1&cfg=json` — API version and format.
- `maj=on` — major holidays, including the `yomtov` field.
- `c=on` — candle lighting (`category: candles`).
- `M=on` — havdalah at nightfall (`category: havdalah`, sun 8.5° below the horizon).
- `i=on` — Israel calendar (one-day Yom Tov, except Rosh Hashana which is two days).
- `geonameid=293788` — Ramat Gan, `tzid: Asia/Jerusalem`. Jerusalem is `281184` (candle lighting about 20 minutes earlier, because in Jerusalem they light 40 minutes before sunset; havdalah is almost identical, a one-minute difference in this week's check). The location is configurable in config; the default is Ramat Gan, because the blocking window starts at 12:00 and not at candle-lighting time, and havdalah is almost identical.
- `start` / `end` — Gregorian range. Recommended to fetch about 12 weeks ahead.

**Complementary source — Shabbat Times API** (a rolling weekly window, including the eve of a holiday in the same week):
`https://www.hebcal.com/shabbat?cfg=json&geonameid=293788&M=on&leyning=off&lg=h`
`gy`/`gm`/`gd` can be added for a specific date. In the check it also returned `holiday` items with `yomtov: true` in the Rosh Hashana week.

Important fields in the response:
- `location.geonameid`, `location.tzid`.
- A `category: candles` item with a full `date` (ISO, including offset).
- A `category: havdalah` item with a full `date` — **the end of the window**.
- A `category: holiday` item with `yomtov: true` — a Yom Tov that blocks (Rosh Hashana, Yom Kippur, Sukkot I, Shemini Atzeret, Pesach I/VII, Shavuot). Chanukah, fast days, and Chol HaMoed arrive without `yomtov` (or with `yomtov` that is not true) and do not block.

### Examples actually fetched (2026-11-21)
This week's Shabbat, Ramat Gan, via `/shabbat` (HTTP 200, Hebcal version `v1.27.4`):

```json
{
  "title": "Hebcal Ramat Gan November 2026",
  "location": { "title": "Ramat Gan, Israel", "tzid": "Asia/Jerusalem", "geonameid": 293788 },
  "range": { "start": "2026-11-20", "end": "2026-11-21" },
  "items": [
    { "title": "הַדְלָקַת נֵרוֹת: 16:18", "date": "2026-11-20T16:18:00+02:00", "category": "candles" },
    { "title": "הַבְדָּלָה: 17:17", "date": "2026-11-21T17:17:00+02:00", "category": "havdalah" }
  ]
}
```

Yom Tov, via `/hebcal` with `maj=on` (HTTP 200, version `6.16.1-5.0.0`), Pesach 5787 (תשפ״ז):

```json
{ "title": "פֶּסַח א׳", "date": "2027-04-22", "category": "holiday", "subcat": "major", "yomtov": true, "hebrew": "פסח א׳" }
{ "title": "הַבְדָּלָה: 19:53", "date": "2027-04-22T19:53:00+03:00", "category": "havdalah", "hebrew": "הבדלה", "memo": "פֶּסַח א׳" }
```

In the same feed, "פֶּסַח ב׳ (חוה״מ)" arrives without `yomtov`, and Chanukah 5787 (תשפ״ז) (`2026-12-04` onward) also has no `yomtov` — they do not block.

Requests will be sent with an identifying `User-Agent` (for example `whatsapp-bridge/0.1 (ZeMeny; local bot bridge)`), as requested by Hebcal.

### Cache and failure fallback
- Fetch at service startup, and then **once a week** (recommended on Sunday after havdalah) for a range of about 12 weeks. The result is saved to disk (`shabbat-cache.json`).
- If the request fails and there is a stale cache: keep using it (up to 30 days), and retry every few hours.
- If there is no cache at all (or it is older than 30 days): **block conservatively from Friday 12:00 until Saturday 21:00** (Asia/Jerusalem). A mid-week holiday may be missed in this state, until the source returns; therefore refresh attempts are frequent.

### Window calculation
- **Shabbat:** starts on Friday at 12:00, and ends at that Shabbat's `havdalah` time.
- **Yom Tov:** starts at 12:00 on the eve of the holiday (the day before an item with `yomtov: true`), and ends at that Yom Tov's `havdalah`.
- Adjacent stretches (Shabbat followed by Yom Tov, or the two days of Rosh Hashana, or Yom Tov running into Shabbat) are **merged** until the last havdalah.
- Inside the window: no sending, no typing, no read receipts, and no presence. Receiving and logging continue. `inbound_wake: hold` — bots are not woken. When the window ends, each destination bot that accumulated messages is sent one wake of type `shabbat.digest`.
- **Sending during the window:** `send` returns `202` with `status: held_shabbat`, and the message goes out after havdalah with jitter (not all at the same second). A message that has lost relevance can be cancelled via `outbox --cancel`. `--no-hold` is also available, which returns `409 shabbat` instead of scheduling.

## Media
Meny's decision (2026-11-21): by default only report that media arrived, and download only after approval, unless configured otherwise for a contact or group.

- In the payload: `type` (image/audio/video/document/sticker), `mimetype`, `size_bytes`, `caption`, `filename` if any, and `downloaded: false`.
- Approved download: `wab media download --chat … --id …` (or `POST /v1/eliezer/media/download`). The file is saved under `media/` and the response includes a path.
- In config, `media.auto_download` is a list of chats to download from automatically with no further approval.
- Download is allowed during the Shabbat/holiday window as well (this is a fetch, not a send). A downloaded file is deleted after 30 days. Text is not deleted.

## Dedup and Debounce
- **Dedup:** UNIQUE on `(account, chat_id, msg_id)`. A message that arrived twice (reconnect, retry) does not enter any batch again. The `batch_id` is also stored, and a webhook retry sends the same batch_id.
- **Debounce:** a timer per destination bot. The first message opens a window; each further message for the same bot extends it to `quiet_sec` (20 seconds), up to a cap of `max_wait_sec` (90 seconds) from the first message. Then one POST with all chats intended for that bot.
- **A bot that is still working:** if new messages arrived after a previous wake, they go out in the next batch. The bot can also ask Eliezer (אליעזר) (or Eliezer (אליעזר) himself, via `wab history --since`) to read history before replying.

## QR / relink flow
1. A new account or `loggedOut`: status moves to `needs_relink`, and the bridge creates a QR and saves a PNG at `/home/box/.whatsapp-bridge/accounts/eliezer/qr.png` (refreshed on every QR rotation, about every ~20 seconds).
2. The bridge sends an `account.qr_ready` event with the path to Eliezer's (אליעזר) webhook.
3. Eliezer (אליעזר) shows the PNG to Meny. Meny scans from the account phone (`+972 55-259-7578`): Settings, Linked devices, Link a device.
4. After success: `account.connected`, and the PNG is deleted.
5. Alternative: a pairing code (8 characters) instead of a QR, when a QR is inconvenient.
6. A QR that is not scanned within 5 minutes: the bridge stops generating QR codes until `wab relink`, to avoid noise.

## Deployment on the box
- **Code:** repo cloned to `/home/box/whatsapp-bridge`. Local `npm ci`, TypeScript, ESM, Node 24.
- **Data:** `/home/box/.whatsapp-bridge/{config.yaml, secrets.json, bridge.db, shabbat-cache.json, accounts/eliezer/auth, media/, logs/}`. The directory has mode 700.
- **Running:** no systemd and no cron, therefore:
  - `scripts/run.sh`: a restart loop (`until node dist/main.js; do sleep 5; done` with backoff) running in a `tmux` session named `wab` (or `setsid nohup`). A PID file and a lock prevent two instances.
  - **watchdog:** a small routine on HaMehandes (המהנדס), every 30 minutes, that checks `curl /health` and starts `run.sh` if the service is down. This also covers a box restart. **Approved by Meny on 2026-11-21, 20:54 (Israel time).**
  - Alternative: `pm2` as a local devDependency (`npx pm2`). A watchdog is still needed after a reboot.
- **Version update:** `git pull && npm ci && npm run build && wab restart`. Auth is preserved.

## Observability
- **Logs:** JSON (pino) to `logs/bridge.log` with daily rotation and 14 days. At info level, ids, chat, and status are recorded, **without message text and without secrets**.
- **`/health`:** for the account: `state`, `last_inbound_at`, `last_outbound_at`, `outbox_pending`, `held_shabbat`, `webhook_failures_24h`, `last_webhook_ok_at`, `hebcal_cache_age`. Plus `uptime` and `version`. HTTP 200 when everything is fine, and 503 when the account is in `needs_relink` or when the webhook has been failing for more than an hour.
- **Alerting:** `account.logged_out` and `outbox.failed` events are sent to Eliezer's (אליעזר) webhook, and he updates Meny.
- **Data retention:** message text is kept forever, with no deletion. Downloaded media is deleted after 30 days.

## Acceptance criteria
- [ ] `wab status` shows Eliezer's (אליעזר) account with a state, and `/health` returns 200 when it is connected.
- [ ] New account: `wab qr` returns an existing PNG path. After a scan, state becomes `connected` within 30 seconds, and `account.connected` is sent.
- [ ] After `kill -9` on the process: the restart loop brings it back within 15 seconds, with no new QR, and a message that arrived during the outage is delivered in a single batch only.
- [ ] A private message to the account produces one POST to Eliezer's (אליעזר) webhook (and not to Dama (דמא)) within `quiet_sec + 5` seconds, with a payload that matches the schema (JSON Schema check).
- [ ] A message in the group "דלוין עד 120" produces a POST to Dama's (דמא) webhook only, with `routed_to: "dama"` and `addressed_to_bot` according to mention/reply. A message that does not address the bot still wakes Dama (דמא) (`mode: all`).
- [ ] 10 messages in a 30-second burst to the same destination bot produce only one POST (test with a fake clock).
- [ ] The same message injected twice (reconnect simulation) does not appear twice and does not produce a second wake.
- [ ] `wab send` on Monday returns `sent`, and the message appears in the chat. The same command on Friday at 12:01 (fake clock) returns `held_shabbat`, and no send call reaches the socket until after havdalah. Afterwards it is sent once.
- [ ] On Shabbat and Yom Tov (fake clock + fixed Hebcal feed) an inbound message is stored and does not wake. After havdalah one `shabbat.digest` is sent to each bot that accumulated messages. At 12:00 on the eve of Pesach (per the 2027-04-21 example) the window is active, and during Chol HaMoed it is not.
- [ ] If Hebcal fails and there is no cache: the window is Friday 12:00 until Saturday 21:00.
- [ ] After a successful webhook (outside the Shabbat window) the messages are marked as read. Inside the window there is no mark until after the digest.
- [ ] An inbound media message wakes with metadata only and no file. `wab media download` saves a file and returns a path. A chat in `auto_download` downloads automatically.
- [ ] Text is not deleted after 90 days. A downloaded media file is deleted after 30 days.
- [ ] An API request without Eliezer's (אליעזר) token (or with a foreign token) returns 401/403. Dama (דמא) has no send token.
- [ ] Rate limit: 20 consecutive `send` calls go out at a pace that does not exceed `per_minute`, and none are lost.
- [ ] A webhook that returns 500: there is a retry with the same `batch_id`, and after success there is no duplication.
- [ ] `secrets.json` with permissions other than 600: the service refuses to start with a clear error. grep on the logs does not find a webhook URL, a key, or message text.
- [ ] The API is not reachable outside 127.0.0.1.
- [ ] `--chat` with an ambiguous name returns an error and does not send.
- [ ] Unit tests (vitest) for the router, dedup, debounce, Shabbat/Yom Tov, Hebcal cache, and outbox run in CI with no WhatsApp connection (a mock of `WhatsAppClient`; a fixed Hebcal feed from a file).
- [ ] Pilot: Eliezer's (אליעזר) account runs for 72 consecutive hours (including one Shabbat) with no disconnect and no duplicate wake.

## Migration from the screenshot routines
Status on 2026-11-21, after Meny's decision: Dama (דמא) has already disabled the WhatsApp check every 5 minutes, and the fixed routines (Sunday 09:00, Sunday 21:00, Thursday 10:00) pass the wording to Eliezer (אליעזר) instead of opening a browser. The `family-visit-rotation` skill was updated accordingly. The monthly summary did not touch WhatsApp to begin with.

After implementation (only after Gate A, the PLAN, and Gate B):
1. Meny approves the config (Eliezer's (אליעזר) account, Eliezer's (אליעזר) and Dama's (דמא) webhooks) and runs `wab qr`. Eliezer (אליעזר) shows the QR, and Meny scans from the phone `+972 55-259-7578`. WhatsApp Web in Eliezer's (אליעזר) browser may stay connected in parallel (up to 4 linked devices) until the bridge is stable.
2. Eliezer (אליעזר) and Dama (דמא) create a routine with a **webhook** trigger. Meny copies the URL and the sender key from the panel into `secrets.json`.
3. Check: Meny sends a private message to the number, and verifies that Eliezer (אליעזר) wakes. Then a message in "דלוין עד 120", and verifies that Dama (דמא) wakes and Eliezer (אליעזר) does not receive the same message.
4. Confirm that no routine is scanning WhatsApp Web.
5. The weekly routines stay with Dama (דמא); sending to the group continues to go through Eliezer (אליעזר) (`wab send` on his side, after he received the wording from Dama (דמא)).
6. After a stable week: disconnect WhatsApp Web from Eliezer's (אליעזר) browser, if it is still open.

## Proposed repo
A new private repo **`ZeMeny/whatsapp-bridge`** (approved by Meny on 2026-11-21; Gate A is approved, Meny will create the repo), following Meny's standard:
- `AGENTS.md` from `meny-ai-skills/templates/AGENTS.md`, and `.cursor/skills/` copied from `meny-ai-skills/skills/`.
- `SPEC.md` (this document) and `PLAN.md` after Gate A.
- Layout: `src/{sessions,ingest,router,debounce,webhook,outbox,shabbat,media,api,cli}`, `test/`, `scripts/run.sh`, `config.example.yaml`, `secrets.example.json`.
- `.gitignore`: `secrets.json`, `*.db`, `accounts/`, `media/`, `logs/`, `shabbat-cache.json`.
- CI: lint (eslint/prettier), typecheck, vitest. A branch per task and a PR, Meny merges.
- License: private, no public LICENSE.

## Out of scope (v1)
- The official WhatsApp Business Cloud API.
- An additional WhatsApp account or several sessions in parallel (there is one account; routing is at the webhook level).
- Proactive sending to new contacts or broadcast.
- Direct API access for routed bots (Dama (דמא) asks Eliezer (אליעזר)).
- Transcription of voice messages or OCR (if media was downloaded, it is available as a file path; transcription maybe in v2).
- Reactions, edits, and polls as a wake trigger (stored only).
- A UI or dashboard.
- Running off the box or remote access to the API.

## Open questions (for Meny)
There are no open questions. The watchdog (a routine every 30 minutes, `curl /health`, starting `run.sh` after a box restart) was approved by Meny on 2026-11-21, 20:54 (Israel time), together with the rest of the SPEC at Gate A.
