# PLAN: WhatsApp Bridge

> **Awaiting Gate B (2026-11-23):** [Generic repository / personal deployment split](PLAN-separation.md). The product plan below stays as approved on 2026-11-21.

Spec: `SPEC.md` | Branch: the `ZeMeny/whatsapp-bridge` repo has not been created yet; after it is created, each stage on a `feat/0N-…` branch and a separate PR | Status: **Approved at Gate B on 2026-11-21, 21:03 (Israel time).**

No code before Gate B approval. After approval, code will be written by Cursor cloud agents in the private repo, one PR per stage, an independent review for each PR, and Meny merges. Do not merge without Meny's approval, and do not skip a stage.

## Steps

### Stage 0 — Repo skeleton
Branch: `feat/00-repo-skeleton`

**Scope.** Set up the project on Node 24 and TypeScript (ESM): `package.json`, `tsconfig`, eslint, prettier, vitest, and CI in GitHub Actions (lint, typecheck, vitest). `AGENTS.md` according to the template in `meny-ai-skills`, and `.cursor/skills/` copied from there. Copy `SPEC.md` and `PLAN.md` into the repo. Add `config.example.yaml`, `secrets.example.json`, `.gitignore` (secrets, `*.db`, `accounts/`, `media/`, `logs/`, `shabbat-cache.json`), and a short README. An empty (or nearly empty) directory layout per the SPEC: `src/{sessions,ingest,router,debounce,webhook,outbox,shabbat,media,api,cli}`, `test/`, `scripts/`. One smoke test so CI is green.

**Files.** `package.json`, `package-lock.json`, `tsconfig.json`, eslint/prettier files, `.github/workflows/ci.yml`, `AGENTS.md`, `.cursor/skills/**`, `SPEC.md`, `PLAN.md`, `config.example.yaml`, `secrets.example.json`, `.gitignore`, `README.md`, `src/` (a minimal entry point), `test/smoke.test.ts`.

**New dependencies (dev).** `typescript`, `vitest`, `eslint`, `prettier`, `@types/node`. No Baileys at this stage.

**Tests.** `npm test` (smoke), `npm run lint`, `npm run typecheck`. The workflow runs on every PR.

**Acceptance criteria.**
- [ ] 0.1 The private repo builds locally (`npm ci && npm test && npm run lint && npm run typecheck`) and CI is green.
- [ ] 0.2 `AGENTS.md` and `.cursor/skills/` are in place, `SPEC.md` and `PLAN.md` are in the repo, and `.gitignore` prevents committing secrets and data.

### Stage 1 — Transport interface and a fake for tests
Branch: `feat/01-transport-interface`

**Scope.** An isolated `WhatsAppClient` interface (connect/disconnect, send, typing/presence, mark as read, media download, and events: inbound message, connection update, QR). A `FakeWhatsAppClient` implementation for tests: inject inbound messages, record outbound sends, emit QR and connection states, with no network and no Baileys. This is the swap layer for wwebjs in the future, as agreed in the SPEC.

**Files.** `src/sessions/client.ts` (the interface and types), `src/sessions/fake.ts`, `test/sessions/fake-client.test.ts`.

**Tests.** The fake accepts an injected message, records `send`, moves between `connecting` / `connected` / `needs_relink`, and emits a QR. No network calls.

**Acceptance criteria.**
- [x] 1.1 The interface is documented in types, and the fake covers all v1 operations in green unit tests.
- [x] 1.2 There is no Baileys dependency at this stage.

### Stage 2 — Baileys adapter and the QR pairing flow
Branch: `feat/02-baileys-adapter`

**Scope.** A Baileys 7 adapter behind `WhatsAppClient`. Pin an exact version, minimum `7.0.0-rc12` (at implementation time, lock to the latest safe version, for example `7.0.0-rc14` if it is still the latest). `useMultiFileAuthState` under `/home/box/.whatsapp-bridge/accounts/eliezer/auth` (decision: start with the built-in multi-file auth, not a SQLite store; switch only if it turns out to be needed). Reconnect with backoff. On `loggedOut` / a new account: write a QR PNG that refreshes every ~20 seconds, stop after 5 minutes until `relink`, and emit `account.qr_ready` / `account.connected` / `account.logged_out`. Pairing-code alternative (8 characters). Tests against a mock of the Baileys socket, not against real WhatsApp. A real connection and QR scan — only after all stages have been merged, by Meny.

**Files.** `src/sessions/baileys.ts`, `src/sessions/qr.ts`, `test/sessions/baileys-adapter.test.ts`, update `package.json`.

**New dependencies.** `baileys` (pinned), and a QR-to-PNG library (for example `qrcode`).

**Tests.** Baileys mock: a PNG file is created, after 5 minutes QR generation stops, `loggedOut` moves to `needs_relink`, reconnect with backoff, after a simulated "scan" the state is `connected` and the PNG is deleted. No WhatsApp connection in CI.

**Acceptance criteria (partial; the `wab qr` CLI is completed in stage 6).**
- [x] 2.1 The adapter implements `WhatsAppClient`, and the tests against the mock are green.
- [x] 2.2 The QR flow matches the SPEC description (file, refresh, expiry, events) without a real session.

### Stage 3 — SQLite storage, dedup, and retention
Branch: `feat/03-sqlite-dedup-retention`

**Scope.** SQLite for messages, chats, and the dedup key. UNIQUE on `(account, chat_id, msg_id)` (`account` is always `eliezer`). Ingest normalizes a uniform message (text, quote, mentions, media metadata) from the fake/adapter events, and stores only `messages.upsert` of type `notify`. Ignore `fromMe`, status broadcast, and protocol messages; reactions/edits are stored and do not wake. Text is kept forever. A deletion mechanism for downloaded media files after 30 days (the download itself is in stage 6; here the retention and cleanup policy is written). Data directory mode `700` under `/home/box/.whatsapp-bridge/`.

**Files.** `src/ingest/`, `src/storage/` (schema, DB access), `test/ingest/`, `test/storage/`, maybe `scripts/migrate` if needed.

**New dependencies.** `better-sqlite3` (or an equivalent synchronous SQLite), including types.

**Tests.** The same message injected twice is not stored twice and does not create a second seen record. Text older than 90 days remains in the DB. A media file older than 30 days is deleted, and a younger file remains.

**Acceptance criteria.**
- [x] 3.1 "The same message injected twice does not appear twice and does not produce a second wake" — no wake at this stage; closed finally in stage 4; here storage and the UNIQUE constraint are covered.
- [x] 3.2 "Text is not deleted after 90 days. A downloaded media file is deleted after 30 days."

### Stage 4 — Routing table and webhook delivery to routines, with debounce
Branch: `feat/04-routing-webhooks`

**Scope.** Reading `config.yaml`: by default every message wakes Eliezer (אליעזר); `"דלוין עד 120"` to Dama (דמא) only, `mode: all`, with `addressed_to_bot` (a mention or a reply to a message from the account). `ignore_chats` are stored and do not wake. Debounce per destination bot (`quiet_sec` 20, `max_wait_sec` 90), with a fake clock in tests. WebhookDispatcher: POST to the URL in `secrets.json`, retry with backoff up to an hour, the same `batch_id` on retry. A JSON schema for the payload. The Shabbat window is not wired up yet (stage 5). Mark-as-read is not wired up yet (stage 6).

**Files.** `src/router/`, `src/debounce/`, `src/webhook/`, `src/config/`, `test/router/`, `test/debounce/`, `test/webhook/`, `test/fixtures/payload.schema.json` (or Zod).

**New dependencies.** `yaml`, `zod` (or `ajv`) for config and payload validation.

**Tests.** A private message → one POST to Eliezer (אליעזר), not to Dama (דמא), within `quiet_sec + 5`. A message in "דלוין עד 120" → POST to Dama (דמא) only, with `routed_to: "dama"`; without a mention it still wakes, and `addressed_to_bot` follows mention/reply. 10 messages in a 30-second burst → one POST. A webhook that returns 500: retry with the same `batch_id`, and after success no duplication. The payload matches the schema. CI with no external network (local HTTP server / mock).

**Acceptance criteria.**
- [x] 4.1 A private message wakes only Eliezer (אליעזר), with a valid payload according to the schema.
- [x] 4.2 A message in "דלוין עד 120" wakes only Dama (דמא), including without being addressed to the bot, with a correct `addressed_to_bot`.
- [x] 4.3 A burst → one POST (fake clock).
- [x] 4.4 Retry after 500 with the same `batch_id`, with no duplication after success.
- [x] 4.5 Closing dedup against wake: a duplicate message does not produce a second wake.

### Stage 5 — Shabbat and Yom Tov module
Branch: `feat/05-shabbat-hebcal`

**Scope.** A Hebcal client per the SPEC: `/hebcal` as the primary source (`maj=on&c=on&M=on&i=on&geonameid=293788`), disk cache, weekly refresh (and at startup), identifying `User-Agent`. Window calculation: Friday 12:00 until `havdalah`; Yom Tov from 12:00 on the eve of the holiday (`yomtov: true`) until havdalah; merge adjacent stretches. If the source fails and there is a cache up to 30 days old — keep using it and retry every few hours; with no cache — conservative blocking from Friday 12:00 until Saturday 21:00. Inside the window: no sending, no typing/presence/read; inbound messages are stored and do not wake (`inbound_wake: hold`). After havdalah: one `shabbat.digest` per bot that accumulated messages, and `held_shabbat` messages go out with jitter. Outbox in the statuses from the SPEC. `--no-hold` / `409` will be wired to the API in stage 6, but the gate policy is implemented here. Tests against a fixed feed from a file (including the examples in the SPEC: November 2026 Shabbat, Pesach 5787 (תשפ״ז)).

**Files.** `src/shabbat/`, `src/outbox/`, `test/shabbat/`, `test/fixtures/hebcal/*.json`.

**Tests.** Fake clock + fixed feed: on Friday at 12:01 `send` is blocked (`held_shabbat`) and does not reach the socket until after havdalah, and is then sent once. An inbound message on Shabbat/Yom Tov is stored and does not wake; after havdalah — one digest per bot. At 12:00 on 2027-04-21 (eve of Pesach, per the example) the window is active; during Chol HaMoed it is not. Hebcal failure with no cache → Friday 12:00 until Saturday 21:00. Chanukah without `yomtov` does not block.

**Acceptance criteria.**
- [x] 5.1 `send` outside the window passes the gate; on Friday at 12:01 it is held and goes out once after havdalah. (The full CLI is in stage 6; here via the outbox module and the fake client.)
- [x] 5.2 No wake on Shabbat/Yom Tov, and one digest after havdalah; the eve of Pesach blocks, Chol HaMoed does not.
- [x] 5.3 Hebcal outage with no cache → conservative blocking Friday 12:00–Saturday 21:00.

### Stage 6 — Localhost API and CLI, blue ticks, and media on approval
Branch: `feat/06-api-cli-media`

**Scope.** An HTTP API on `127.0.0.1:8787` only, with Eliezer's (אליעזר) `Authorization: Bearer`. The paths from the SPEC (`/health` may remain partial until stage 7, but auth and the rest are complete): chats, history, send, outbox, cancel, read, media download, qr, relink. A `wab` CLI as a wrapper, with no required `--account`. After a successful webhook outside the Shabbat window — mark as read (blue ticks); inside the window the mark is deferred until after the digest. Media: metadata only by default; `wab media download` / `POST .../media/download` save a file and return a path; `auto_download` per chat. Rate limit and typing according to config. `secrets.json` permissions other than 600: refuse to start. An ambiguous `--chat` returns an error and does not send. `--no-hold` returns `409 shabbat`. Dama (דמא) has no send token.

**Files.** `src/api/`, `src/cli/`, `src/media/`, `test/api/`, `test/cli/`, `test/media/`.

**New dependencies.** An HTTP server (for example Node's built-in one, or Fastify), and a CLI parser (for example `commander`). `pino` can be introduced here or in stage 7.

**Tests.** `wab send` on Monday → `sent` (via the fake). On Friday at 12:01 → `held_shabbat`, and after havdalah it is sent once. Inbound media wakes with no file; after `media download` there is a path; a chat in `auto_download` downloads on its own. After a successful webhook outside the window there is a mark-read; inside the window there is not. A request with no token / with a foreign token → 401/403. The API is not reachable outside `127.0.0.1`. 20 consecutive sends honor `per_minute` and are not lost. An ambiguous `--chat` fails without sending. `secrets.json` with non-600 permissions → the service does not start. grep on the logs does not find a webhook URL, a key, or message text (if logs are already active; closed finally in stage 7).

**Acceptance criteria.**
- [x] 6.1 `wab send` on Monday / Friday 12:01 per the SPEC, including going out after havdalah.
- [x] 6.2 Blue ticks only after delivery to the bot, and not inside the Shabbat window until the digest.
- [x] 6.3 Media: metadata by default, download on approval, and `auto_download`.
- [x] 6.4 401/403 auth, no token for Dama (דמא), listen on localhost only, an ambiguous `--chat` does not send, the rate limit is honored, non-600 secrets refuse to start.
- [x] 6.5 `wab qr` / `wab status` work against the adapter (with a fake in CI); the criterion "after a scan, state becomes connected within 30 seconds" is demonstrated with the fake, and on a real scan — in the pilot after deployment.

### Stage 7 — Run loop, `/health`, deployment doc, and the watchdog spec
Branch: `feat/07-run-health-deploy`

**Scope.** `scripts/run.sh`: a restart loop in `tmux` named `wab` (or `setsid nohup` as a fallback), a PID file and a lock against two instances, backoff. `GET /health` as in the SPEC: state, timestamps, outbox, webhook failures, Hebcal cache age, `uptime`, `version`; 200 when everything is fine, 503 on `needs_relink` or when a webhook has been failing for more than an hour. JSON logs (pino) with daily rotation and 14 days, with no message text and no secrets. A deployment doc for the box (`docs/DEPLOY.md`): location of code and data, 700/600 permissions, running `run.sh`, version updates, logs, relink. A watchdog spec (`docs/WATCHDOG.md`) for a routine on HaMehandes (המהנדס): every 30 minutes, `curl -sS --max-time 10 http://127.0.0.1:8787/health`; if not 200 or there is no response — start `scripts/run.sh` (the lock prevents a second instance if the service is already up). After a repeated failure, notify Meny via Eliezer (אליעזר) or HaMehandes (המהנדס). The routine itself is created by HaMehandes (המהנדס) after deployment, not in the PR.

**Files.** `scripts/run.sh`, `src/api/health.ts` (or completing the route), `docs/DEPLOY.md`, `docs/WATCHDOG.md`, `test/health/`, lock/log tests.

**Tests.** `/health` returns 200 when the account is connected (fake), and 503 on `needs_relink` or after a sustained webhook failure. After `kill` on the process, the restart loop brings it back with no new QR (auth on disk is preserved), and a message that arrived during the outage goes out in a single batch. grep on the logs does not find a webhook URL, a key, or message text.

**Acceptance criteria.**
- [x] 7.1 `wab status` shows Eliezer's (אליעזר) account, and `/health` returns 200 when it is connected (and 503 in failure states).
- [x] 7.2 The restart loop brings the process back within 15 seconds after `kill -9`, with no new QR, and with no duplicate wake.
- [x] 7.3 Non-600 `secrets.json` refuses to start; the logs are clean of secrets and message text.
- [x] 7.4 `docs/DEPLOY.md` and `docs/WATCHDOG.md` describe the deployment and the approved routine (every 30 minutes).

### After all stages have been merged (not a PR)
- [ ] Deploy on the box according to `docs/DEPLOY.md`.
- [ ] HaMehandes (המהנדס) creates the watchdog routine according to `docs/WATCHDOG.md`.
- [ ] Meny scans the QR and pastes the URL + key of the routines (Eliezer (אליעזר) and Dama (דמא)) into `secrets.json`.
- [ ] Manual acceptance checks: a private message wakes Eliezer (אליעזר); a message in "דלוין עד 120" wakes Dama (דמא).
- [ ] A 72-hour pilot, including one Shabbat, with no disconnect and no duplicate wake. Only after a stable week, disconnect WhatsApp Web from Eliezer's (אליעזר) browser.

## Mapping of SPEC acceptance criteria to tests

| Criterion in the SPEC | Stage | How it is proven |
|---|---|---|
| `wab status` and `/health` 200 when connected | 7 | Health test against a connected fake; 503 in failure states |
| `wab qr`, and after a scan `connected` within 30 seconds + event | 2 + 6, real pilot | mock/fake in CI; real scan after deployment |
| `kill -9`: back within 15 seconds, no new QR, no duplication | 7 | Run `run.sh` + kill in a test, auth on disk |
| Private message → webhook to Eliezer (אליעזר) only, per schema | 4 | vitest + local HTTP server, fake clock |
| "דלוין עד 120" → Dama (דמא), `addressed_to_bot`, even without a mention | 4 | vitest on the router |
| Burst of 10 messages → one POST | 4 | fake clock |
| A duplicate message is not stored and does not wake twice | 3 + 4 | UNIQUE in the DB, then no second wake |
| `wab send` on Monday / `held_shabbat` on Friday 12:01 and then one send | 5 + 6 | outbox + fake clock + CLI |
| No wake on Shabbat/Yom Tov; digest after havdalah; eve of Pesach yes, Chol HaMoed no | 5 | Fixed Hebcal feed + fake clock |
| Hebcal fails with no cache → Friday 12:00–Saturday 21:00 | 5 | Network-failure mock |
| Blue ticks after delivery, not inside the window | 6 | mark-read is recorded on the fake only after a successful webhook outside the window |
| Media: metadata, download on approval, `auto_download` | 6 | vitest + a temporary media directory |
| Text forever, media deleted after 30 days | 3 | DB and files with fake timestamps |
| 401/403, no token for Dama (דמא) | 6 | API tests |
| Rate limit of 20 sends | 6 | fake clock + queue |
| Webhook retry with the same `batch_id` | 4 | A server that returns 500 then 200 |
| Non-600 secrets refuse to start; logs without secrets/text | 6 + 7 | Temporary permissions + grep on logs |
| API only on 127.0.0.1 | 6 | Bind assertion + an attempt on another address fails |
| Ambiguous `--chat` does not send | 6 | CLI test |
| vitest in CI with no WhatsApp, with a fake and a fixed Hebcal feed | 1–7, starting at 0 | CI |
| 72-hour pilot including Shabbat | After the merge | Manual, not a PR |

## Dependencies (summary)
- **Runtime:** `baileys` (pinned, ≥`7.0.0-rc12`), `better-sqlite3`, `yaml`, `zod` (or `ajv`), `qrcode`, a CLI library, an HTTP server, `pino` (+ rotation).
- **Development:** `typescript`, `vitest`, `eslint`, `prettier`, `@types/node`.
- Every new dependency will be noted with a reason in the PR, per `AGENTS.md`. No global installs on the box.

## Risks
- **Number ban.** The library is unofficial. Meny accepted the risk (only for the bot number). In the first phase, send at a human pace, with no proactive outreach to new contacts, and the primary phone stays connected. If there are signs of a ban — stop sending and return to WhatsApp Web.
- **Baileys is still an RC, and protocol changes.** The adapter is isolated behind the interface; the pin is to a known version; if it breaks, it can be swapped to wwebjs without rewriting the rest.
- **LID vs phone number.** WhatsApp user identifiers are changing. We will store both LID and number when available, and will not assume a JID is stable forever.
- **The routine sender-key header name.** It will be known only when Meny copies it from the panel. Config will keep the header name flexible.
- **Identifying the group "דלוין עד 120".** Resolution to a JID is done at startup and saved; if the name changes, routing will break until the config is updated.
- **Hebcal outage.** There is a cache and a conservative fallback; a mid-week holiday may be missed if there is no cache at all.
- **Media expiry.** A late download after approval may fail if WhatsApp no longer provides the file; in that case return a clear error, without a crash.
- **The box has no systemd.** The dependence on tmux + watchdog was approved; if the watchdog itself is not running, the service may stay down after a box restart.
- **A dual session with WhatsApp Web.** Up to four linked devices; leave the browser until the bridge is stable, and disconnect only after a week. Relink may disconnect an old session.
- **Cloud agents write in the repo, not on the box.** Deployment, the live watchdog, and connecting the account come after the merge, not inside the PR.

## Rollback path
Each stage is a small PR; rollback = revert of the last PR. Until the bridge is connected to the account, there is no impact on the day-to-day work of Eliezer (אליעזר) and Dama (דמא) (rotation messages already pass between the agents, without the bridge). After connecting: do not disconnect WhatsApp Web before a stable week; if the bridge fails, return to the browser and revert the PR or stop `run.sh`. Auth files are not deleted on revert, so a new QR is not forced unnecessarily. Deleting `accounts/eliezer/auth` is done only with `wab relink --confirm`.

## What Meny does himself
1. **Approve Gate B** for this plan, before any code. **Done: approved on 2026-11-21, 21:03 (Israel time).**
2. **Create the private repo** `ZeMeny/whatsapp-bridge` and add `meny-bot` as a collaborator, so the cloud agents can open PRs.
3. **Merge every PR** after an independent review (no merge without his approval).
4. **Scan the QR** from the account phone (`+972 55-259-7578`) at link time, after deployment on the box.
5. **Copy the URL and sender key** of each routine (Eliezer (אליעזר), and Dama (דמא) for "דלוין עד 120") from the panel into `secrets.json` on the box. Eliezer (אליעזר) and Dama (דמא) create the routines themselves; Meny only pastes the values.

## Decisions
- 2026-11-21, 20:54 (Israel time) — Meny approved the SPEC (Gate A), including a watchdog every 30 minutes on HaMehandes (המהנדס).
- 2026-11-21 — auth state: `useMultiFileAuthState` on disk, not a store in SQLite, unless it turns out to be needed (in which case the SPEC and the plan are updated).
- 2026-11-21 — each stage is a separate PR in the private repo, written by a cloud agent, with an independent review, and Meny merges. No code before Gate B.
- 2026-11-21, 21:03 (Israel time) — Meny approved the PLAN (Gate B). Documents translated to English; Hebrew originals kept as `SPEC.he.md` and `PLAN.he.md`.
- 2026-11-21 — Meny: stages 2 through 7 land on one branch and one PR (dev-loop), instead of a PR per stage. Scope of each stage is unchanged.

## Notes / next session
- 2026-11-21 — stages 2–7 are implemented together on one branch, per Meny. SQLite is `node:sqlite` (synchronous, built into Node 24) rather than `better-sqlite3`. The CLI is a small argv parser rather than Commander.
- Do not connect a WhatsApp account, deploy, or create the watchdog routine until this work is merged.
- The 72-hour pilot and disconnecting WhatsApp Web come after deployment, not as part of a PR.
