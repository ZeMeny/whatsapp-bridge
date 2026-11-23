# SPEC: Separate the generic bridge from the personal deployment

> Status: **Approved at Gate A on 2026-11-23 (PR #10).** Plan: [PLAN-separation.md](PLAN-separation.md), awaiting Gate B. No code until that plan is approved.
> Written: 2026-11-23.
> Updated: 2026-11-23 — Meny approved this spec (Gate A) and decided git history stays as it is.
> The approved product spec remains [SPEC.md](SPEC.md) (Gate A and Gate B, 2026-11-21) until this change is implemented.

## Goal

`ZeMeny/whatsapp-bridge` becomes a generic local WhatsApp bridge: one Baileys session, SQLite, a loopback HTTP API and `wab` CLI, config-driven webhooks, and Shabbat/Yom Tov send-holding. Nothing in the code, examples, docs, or tests names the owner's accounts, bots, phone, groups, city, or agents.

The owner's live deployment moves to a new private repo, `ZeMeny/whatsapp-bridge-deploy`. That repo holds the personal config (no secrets), the routing actually in use, the box runbook, the watchdog note, and the personal decisions log. The running session stays linked. The upgrade does not ask for a new QR.

## Constraints

- Behavior already approved on 2026-11-21 stays: one session, Baileys behind `WhatsAppClient`, localhost only, one API token, routing and Shabbat location taken from config, secrets outside git, no message text or secrets in logs.
- The live auth directory must stay the directory the process opens. In this repo, `main.ts`, `scripts/run.sh`, `src/sessions/baileys.ts`, and `config.example.yaml` all use `accounts/eliezer/auth` under the data dir. `relink` already deletes `account.session_dir`. The socket must use that same config field. The box copy of the config started from the example; the operator confirms, before restart, that on-box `session_dir` is still the linked session.
- The upgrade must not copy `config.example.yaml` or `secrets.example.json` over the files on the box, and must not create a second account directory.
- Personal documents are removed from this repo only after the owner confirms the private repo has them. This change does not create that repo.
- Git history stays as it is. Meny decided that on 2026-11-23 (Gate A, PR #10): no rewrite and no fresh repository. Cleaning the current tree does not depend on rewriting old commits.
- The production routing change of 2026-11-23 (every inbound chat delivered to one webhook) is a deployment fact. It is recorded in the private repo. It is not a behavior of this codebase.

## What generic means

Account name, webhook names, the API token key, the data directory, the auth directory, and the Shabbat location are config or environment. Examples and tests use placeholders:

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

`WAB_DATA_DIR` is required. `src/main.ts`, `scripts/run.sh`, and `wab` exit with `WAB_DATA_DIR is required` when it is unset. They do not fall back to `/home/box/.whatsapp-bridge`, and `run.sh` does not `mkdir` an account auth path. The service start command exports the variable. A separate `wab` process does not inherit it from `run.sh`. The process that runs `wab`, including a shell wrapper, exports the same value. The deploy runbook names that wrapper.

A Hebcal `User-Agent` identifies the program (`whatsapp-bridge/<version>`) and does not include the GitHub login.

The forbidden strings are the denylist in the acceptance criteria. They do not appear in code, examples, docs, tests, or fixtures except in that list, and later only in the denylist file. `ZeMeny` and `meny-ai-skills` may appear as the names of this GitHub user and the skills repo.

Tests that need two webhook keys use `assistant` and `notes`. Shabbat tests keep using a fixed feed; fixture locations are synthetic (`Example City`, a made-up geoname id). `Asia/Jerusalem` may appear in a test that asserts timezone behavior. It is not a default in the example config.

## Interface changes

Verified against the tree on 2026-11-23. The HTTP server already takes the path account from `config.account.name`. The CLI, the token schema, the socket path, and `reply_hint` do not.

1. **HTTP paths.** Canonical routes have no account segment: `/health`, `/v1/accounts`, `/v1/chats`, `/v1/messages`, `/v1/send`, `/v1/outbox`, `/v1/outbox/:id`, `/v1/read`, `/v1/media/download`, `/v1/qr`, `/v1/pair`, `/v1/relink`. `wab` calls those paths. For this release the server also serves the same handlers at `/v1/<config.account.name>/...`, so a caller still using the old path keeps working while the live account name is unchanged. The alias reads the name from config. The code contains no `eliezer` path.
2. **API token.** `api_tokens` is a map of names to strings. The process uses `api.token_key` when that config field is set. When the field is absent and the map has exactly one entry, it uses that entry. The live `secrets.json` has one entry, so it does not need an edit. The example key is `assistant`. Startup fails with a clear error when the map is empty, when the selected key is missing, or when more than one key exists and `api.token_key` is absent.
3. **Auth and QR.** The socket, QR file, and `relink` all use `account.session_dir`. The QR file is `qr.png` next to the auth directory (`accounts/eliezer/qr.png` on the box for as long as `session_dir` stays `accounts/eliezer/auth`). `account.name` is a label in the database and in payloads. Changing it is not part of this upgrade.
4. **`reply_hint`.** The default text is the command only: `wab send --chat {chat} --reply-to {id} --text "..."`. An optional config string `webhook.reply_hint` may replace it. The placeholders are `{chat}` and `{id}`. `{reply_to}` is replaced with the same id. A personal sentence, if still wanted, is set in the deploy repo's config.
5. **Ingest.** The stored account id is the config account name passed by the caller. The function has no default account name.
6. **Data directory.** Required `WAB_DATA_DIR`, as above. `run.sh` still takes the lock, writes the pid file, and restarts the process.

Payload fields `account` and `routed_to` stay equal to the config values. This upgrade does not rename the live account or the live webhook keys, so stored rows and current consumers keep their ids.

## Live migration

Document this in the deploy repo and follow it on the box. One restart, no re-link.

1. The private repo already contains the personal config, runbook, watchdog note, and decisions log, including the single-webhook routing in use since 2026-11-23.
2. On the box, leave `config.yaml` and `secrets.json` in place. Confirm `account.session_dir` is the auth directory the process already uses, and confirm the start command exports `WAB_DATA_DIR` to the existing data directory.
3. Install the new build and restart with that same command. Do not run `wab relink`. Do not delete or move the auth directory.
4. `/health` reports the account connected. `wab status` works against the unscoped routes. The auth directory is still the same path.

A start that omits `WAB_DATA_DIR` exits before opening a socket. That is a failed start, not a new link.

## Private deploy repo

`ZeMeny/whatsapp-bridge-deploy` (private) receives:

- Personal `config.yaml` with secrets removed: account name, phone, `session_dir`, geoname id, timezone, routing table, chat aliases, and, if used, `webhook.reply_hint` and `api.token_key`. Webhook URLs and header values stay out.
- The routing in force, including the 2026-11-23 decision that one webhook receives every inbound chat, and the bot key for that webhook.
- The box runbook now in `docs/DEPLOY.md` (paths, tmux, update, link steps), edited so the upgrade step preserves the auth directory.
- The watchdog note now in `docs/WATCHDOG.md`.
- A decisions log: the 2026-11-21 product decisions and the later routing change. The current `docs/SPEC.md` and `docs/PLAN.md` are the source to copy from. The Hebrew originals named in those files are not in this tree.

This repo then keeps a generic `docs/SPEC.md` and a short `docs/PLAN.md`: product behavior with the placeholders above, and a note that stages 0–7 have shipped. `docs/DEPLOY.md` and `docs/WATCHDOG.md` are removed here once their contents live in the private repo. The README and `AGENTS.md` describe the generic program. `AGENTS.md` says the owner merges.

Never committed, in either repo: `secrets.json`, API tokens, webhook URLs and sender keys, Baileys auth and creds, QR images, `bridge.db`, downloaded media, logs, and the Hebcal cache. Both repos keep ignoring them.

## Git history

Commits already on `main` contain the personal names, the phone number, the group name, and the city. New commits are clean.

**Decided by Meny on 2026-11-23 (Gate A, PR #10): leave history as is.** No `git filter-repo`, no force-push, no fresh repository. Old blobs stay reachable from current history. This repo is already private.

The options that were declined:

- **Rewrite history.** Filtering `main` and force-pushing it would break existing clones, open PRs, and pinned SHAs. The objects would remain on GitHub until garbage collection, and on any fork or mirror.
- **Fresh repo.** A new repository with one clean commit would drop links to old PRs and SHAs.

## Options considered

- **Account segment in the URL.** Keeping `/v1/<account.name>/...` as the only shape would leave the live paths on the historical name until a rename, and a rename splits SQLite history. Dropping the segment, and accepting the config name as a one-release alias, gives a generic contract and keeps current callers working. Chosen.
- **Token field.** A single `api_token` string would force an edit of the live secrets file. A one-entry map needs no edit. Chosen.
- **Auth path derived from `account.name`.** The example name `main` would then open `accounts/main/auth`, an empty directory, and the account would look logged out. The socket uses `session_dir` instead. Chosen.
- **Unset data directory.** Defaulting to a relative `.wab-data` would create a new tree if a restart forgot the variable. Exiting is the safer failure. Chosen.

## Acceptance criteria

- [ ] Given the example config and example secrets, the process starts with account `main`, webhook key `assistant`, and phone `+972500000000`, and the HTTP paths in use are the unscoped `/v1/...` paths.
- [ ] Given `account.session_dir` pointing at a directory that already contains a marker file, startup opens that directory, the marker is unchanged, and no other account auth directory is created. A request to `/v1/send` and to `/v1/<account.name>/send` both reach the same handler.
- [ ] Given `WAB_DATA_DIR` unset, `run.sh` and the process exit non-zero and do not create a data directory.
- [ ] `reply_hint` on a built payload is `wab send --chat <id> --reply-to <id> --text "..."`. A configured `webhook.reply_hint` replaces it.
- [ ] `secrets.json` with a single `api_tokens` entry and no `api.token_key` authenticates. Two entries and no `api.token_key` refuse to start.
- [ ] `docs/DEPLOY.md` and `docs/WATCHDOG.md` are absent. `docs/SPEC.md`, `docs/PLAN.md`, `README.md`, and `AGENTS.md` describe the generic product and contain no denylist hit. The private-repo copy is the owner's confirmation, recorded in the implementation PR.
- [ ] An automated check fails the build when a denylist pattern reappears.

### Personal-identifier check

A vitest test, run by the existing `npm test` CI job, reads `test/personal-identifiers.denylist.txt` and scans every path from `git ls-files` except that file.

- Latin entries match case-insensitively, as whole words (`eliezer` does not match a longer token).
- A `meny` hit is ignored when the matched characters are inside `ZeMeny` or `meny-ai-skills`.
- The phone entry matches the digits `552597578` with only spaces, hyphens, or one leading `+` between them.
- Hebrew entries and `/home/box`, `Ramat Gan`, `293788`, `281184`, and `family-visit-rotation` match as substrings.
- A hit fails the test and is reported with the path, line, and pattern id.
- The same test fails if a tracked path is `secrets.json`, `creds.json`, or anything under `accounts/`.

The approved list, one pattern per line, with `#` comments allowed in the file:

```
eliezer
dama
shaliach
hamehandes
meny
netina
hagadol
family-visit-rotation
אליעזר
דמא
דלוין
המהנדס
חיה
יוסי
552597578
293788
281184
Ramat Gan
/home/box
```

When the check is added, this list is copied into the denylist file. Every denylist string is then removed from this document (the fenced list, the path examples, and the migration notes) and from the rest of the tree. This document keeps a pointer to the file. After that, a scan finds these strings only in the denylist file. Adding a pattern later means editing that file. The redaction is part of meeting the check, and it does not change the decisions above.

Places checked on 2026-11-23 that the implementation has to clean, beyond the files named in the request: `scripts/run.sh` (default data dir and `mkdir` of the personal auth path), `package.json` description, `src/shabbat/hebcal.ts` user-agent, `src/bridge.ts` (token lookup and QR path built from the account name), and the Hebcal fixtures `test/fixtures/hebcal/november-2026.json`, `pesach-5787.json`, and `rosh-hashana-5788.json`.

## Out of scope

- Code, tests, and the denylist check, until the Gate B plan is approved. The plan itself is [PLAN-separation.md](PLAN-separation.md).
- Creating the private GitHub repo, deploying to the box, or restarting the live process.
- Rewriting or filtering git history.
- A second WhatsApp account, a new auth format, or a re-link.
- Changing Shabbat rules, debounce, media, retention, or the "one token can send" rule.
- Removing the route alias. That can be a later change.
- Renaming the live account id or webhook keys.

## Open questions

None. Git history was the only open question; Meny closed it on 2026-11-23 by leaving history as it is.
