# SPEC: Separate the generic bridge from the personal deployment

> Status: **Approved at Gate A on 2026-11-23 (PR #10).** Plan: [PLAN-separation.md](PLAN-separation.md). Gate B approved the same day. Steps 1–8 are implemented. Step 9 is the owner's restart and is not done in this repo.
> Written: 2026-11-23.
> Updated: 2026-11-23 — the owner approved this spec and decided git history stays as it is.
> Product behavior is [SPEC.md](SPEC.md).

## Goal

`ZeMeny/whatsapp-bridge` is a generic local WhatsApp bridge: one Baileys session, SQLite, a loopback HTTP API and `wab` CLI, config-driven webhooks, and Shabbat and Yom Tov send-holding. Nothing in the code, examples, docs, or tests names the owner's accounts, bots, phone, groups, city, or agents.

The owner's live deployment is the private repo `ZeMeny/whatsapp-bridge-deploy`. That repo holds the personal config (no secrets), the routing in use, the runbook, the watchdog note, and the decisions log. The running session stays linked. The upgrade does not ask for a new QR.

## Constraints

- Behavior already approved on 2026-11-21 stays: one session, Baileys behind `WhatsAppClient`, localhost only, one API token, routing and Shabbat location taken from config, secrets outside git, no message text or secrets in logs.
- The live auth directory must stay the directory the process opens. The socket, the QR file, and `relink` use `account.session_dir`. The operator confirms, before restart, that the on-box value is still the linked session. The restart steps are in the deploy repo.
- The upgrade must not copy `config.example.yaml` or `secrets.example.json` over the files on the deployment, and must not create a second account directory.
- Personal documents were removed from this repo after the owner merged the deploy repo.
- Git history stays as it is. The owner decided that on 2026-11-23 (Gate A, PR #10): no rewrite and no fresh repository. Cleaning the current tree does not depend on rewriting old commits.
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

`WAB_DATA_DIR` is required. `src/main.ts`, `scripts/run.sh`, and `wab` exit with `WAB_DATA_DIR is required` when it is unset. They do not fall back to a home-directory path, and `run.sh` does not create an account auth path. The service start command exports the variable. A separate `wab` process does not inherit it from `run.sh`. The process that runs `wab`, including a shell wrapper, exports the same value. The deploy runbook names that wrapper.

A Hebcal `User-Agent` identifies the program (`whatsapp-bridge/<version>`) and does not include the GitHub login.

Forbidden strings are listed only in `test/personal-identifiers.denylist.txt`. They do not appear anywhere else in this repo. `ZeMeny` and `meny-ai-skills` may appear as the names of this GitHub user and the skills repo.

Tests that need two webhook keys use `assistant` and `notes`. Shabbat tests keep using a fixed feed; fixture locations are synthetic (`Example City`, a made-up geoname id). `Asia/Jerusalem` may appear in a test that asserts timezone behavior. It is not a default in the example config.

## Interface changes

1. **HTTP paths.** Canonical routes have no account segment: `/health`, `/v1/accounts`, `/v1/chats`, `/v1/messages`, `/v1/send`, `/v1/outbox`, `/v1/outbox/:id`, `/v1/read`, `/v1/media/download`, `/v1/qr`, `/v1/pair`, `/v1/relink`. `wab` calls those paths. For this release the server also serves the same handlers at `/v1/<config.account.name>/...`. The alias reads the name from config.
2. **API token.** `api_tokens` is a map of names to strings. The process uses `api.token_key` when that config field is set. When the field is absent and the map has exactly one entry, it uses that entry. The live secrets file has one entry, so it does not need an edit. The example key is `assistant`. Startup fails with a clear error when the map is empty, when the selected key is missing, or when more than one key exists and `api.token_key` is absent.
3. **Auth and QR.** The socket, QR file, and `relink` all use `account.session_dir`. The QR file is `qr.png` next to the auth directory. `account.name` is a label in the database and in payloads. Changing it is not part of this upgrade.
4. **`reply_hint`.** The default text is the command only: `wab send --chat {chat} --reply-to {id} --text "..."`. An optional config string `webhook.reply_hint` may replace it. The placeholders are `{chat}` and `{id}`. `{reply_to}` is replaced with the same id. A personal sentence, if still wanted, is set in the deploy repo's config.
5. **Ingest.** The stored account id is the config account name passed by the caller. The function has no default account name.
6. **Data directory.** Required `WAB_DATA_DIR`, as above. `run.sh` still takes the lock, writes the pid file, and restarts the process.

Payload fields `account` and `routed_to` stay equal to the config values. This upgrade does not rename the live account or the live webhook keys, so stored rows and current consumers keep their ids.

## Live migration

The steps are in the deploy repo. One restart, no re-link. Leave the on-box config and secrets in place. Do not copy the examples over them. Do not run `wab relink`. The process that runs `wab` exports the same `WAB_DATA_DIR` as the service. A start that omits the variable exits before opening a socket.

## Private deploy repo

`ZeMeny/whatsapp-bridge-deploy` (private) holds the personal config without secrets, the routing in force, the runbook (`docs/DEPLOY.md` there), the watchdog note (`docs/WATCHDOG.md` there), and the decisions log. Those two documents are not in this repository. Webhook URLs and header values stay out.

This repo keeps a generic [SPEC.md](SPEC.md) and a short [PLAN.md](PLAN.md). The README and `AGENTS.md` describe the generic program. Development follows the meny-ai-skills Cursor plugin (`github.com/ZeMeny/meny-ai-skills`), with `dev-loop` as the orchestrator. See the Dev process section in `AGENTS.md`. Anything touching deploy, message sending, or security is ZeMeny-merge.

Never committed, in either repo: `secrets.json`, API tokens, webhook URLs and sender keys, Baileys auth and creds, QR images, `bridge.db`, downloaded media, logs, and the Hebcal cache.

## Git history

Commits already on `main` contain the personal details. New commits are clean.

**Decided by the owner on 2026-11-23 (Gate A, PR #10): leave history as it is.** No history filter, no force-push, no fresh repository.

The options that were declined:

- **Rewrite history.** Filtering `main` and force-pushing it would break existing clones, open PRs, and pinned SHAs.
- **Fresh repo.** A new repository with one clean commit would drop links to old PRs and SHAs.

## Options considered

- **Account segment in the URL.** Keeping `/v1/<account.name>/...` as the only shape would leave the live paths on the historical name until a rename, and a rename splits SQLite history. Dropping the segment, and accepting the config name as a one-release alias, gives a generic contract and keeps current callers working. Chosen.
- **Token field.** A single `api_token` string would force an edit of the live secrets file. A one-entry map needs no edit. Chosen.
- **Auth path derived from `account.name`.** The example name `main` would then open an empty directory, and the account would look logged out. The socket uses `session_dir` instead. Chosen.
- **Unset data directory.** Defaulting to a relative data directory would create a new tree if a restart forgot the variable. Exiting is the safer failure. Chosen.

## Acceptance criteria

- [x] Given the example config and example secrets, the process starts with account `main`, webhook key `assistant`, and phone `+972500000000`, and the HTTP paths in use are the unscoped `/v1/...` paths.
- [x] Given `account.session_dir` pointing at a directory that already contains a marker file, startup opens that directory, the marker is unchanged, and no other account auth directory is created. A request to `/v1/send` and to `/v1/<account.name>/send` both reach the same handler.
- [x] Given `WAB_DATA_DIR` unset, `run.sh` and the process exit non-zero and do not create a data directory.
- [x] `reply_hint` on a built payload is `wab send --chat <id> --reply-to <id> --text "..."`. A configured `webhook.reply_hint` replaces it.
- [x] `secrets.json` with a single `api_tokens` entry and no `api.token_key` authenticates. Two entries and no `api.token_key` refuse to start.
- [x] The personal runbook and watchdog note are absent from this repo. They live in `ZeMeny/whatsapp-bridge-deploy`. `docs/SPEC.md`, `docs/PLAN.md`, `README.md`, and `AGENTS.md` describe the generic product.
- [x] An automated check fails the build when a denylist pattern reappears.

### Personal-identifier check

A vitest test, run by the existing `npm test` CI job, reads `test/personal-identifiers.denylist.txt` and scans every path from `git ls-files` except that file.

- A pattern of only letters matches case-insensitively, as a whole word.
- A hit whose pattern is the letters at the end of the GitHub login is ignored when those characters are inside `ZeMeny` or `meny-ai-skills`.
- The phone entry is the line marked in the denylist file. It matches those digits with only spaces, hyphens, or one leading `+` between them.
- Every other pattern matches as a substring. Latin letters in those patterns are case-insensitive.
- A hit fails the test and is reported with the path, line, and pattern id.
- The same test fails if a tracked path is `secrets.json`, `creds.json`, or anything under `accounts/`.

The approved strings live only in that file. Adding a pattern later means editing that file.

## Out of scope

- Creating the private GitHub repo, deploying, or restarting the live process. The owner does the restart from the deploy repo.
- Rewriting or filtering git history.
- A second WhatsApp account, a new auth format, or a re-link.
- Changing Shabbat rules, debounce, media, retention, or the one-token send rule.
- Removing the route alias. That can be a later change.
- Renaming the live account id or webhook keys.

## Open questions

None. Git history was the only open question; the owner closed it on 2026-11-23 by leaving history as it is.
