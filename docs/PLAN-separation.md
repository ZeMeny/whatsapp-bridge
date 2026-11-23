# PLAN: Separate the generic bridge from the personal deployment

Spec: [SPEC-separation.md](SPEC-separation.md) (Gate A approved 2026-11-23, PR #10) | Branch: `cursor/generic-steps-1-5-84bc` | Status: **Gate B approved 2026-11-23.** Steps 1–5 are implemented. Steps 6–9 wait for Meny.

No production code in the PR that adds this plan. After Gate B, implement the steps in order. Steps 1–5, 7, and 8 are one commit each on that implementation PR, so each step can be reviewed on its own. Step 6 is the first commit of `ZeMeny/whatsapp-bridge-deploy` and is reviewed there before step 7 deletes anything here. Step 9 is the owner's restart on the box after this repo's PR is merged. Do not merge this plan PR as if it were the implementation.

New dependencies: none.

## Steps

### [x] Step 1 — API token map

**Scope.** `api_tokens` becomes a map of names to strings. Add optional `api.token_key`. Resolve the token in one function used by the server and by `wab`: the named key when `api.token_key` is set, otherwise the only entry. Refuse to start when the map is empty, the named key is missing, or more than one key exists and `api.token_key` is absent. Existing fixtures that still use one historical key keep parsing, so this step does not rename tests.

**Files.** `src/config/load.ts`, `src/bridge.ts` (`token()`), `src/cli/wab.ts`, `test/config/token.test.ts` (new).

**Tests.** `test/config/token.test.ts`: one entry resolves; `api.token_key` selects among two; empty map, missing key, and two keys without `api.token_key` each throw. `npm test` stays green.

**Owner verifies.** The new test names those three failures. No box change.

**Acceptance.** Spec: a single `api_tokens` entry with no `api.token_key` authenticates; two entries without `api.token_key` refuse to start.

### [x] Step 2 — Auth path and required data directory

**Scope.** Load `config.yaml` before opening the socket. The socket, the QR file, and `relink` use `account.session_dir`. The QR file is `qr.png` beside that auth directory. Delete the personal default paths in `src/sessions/baileys.ts`. `src/main.ts`, `scripts/run.sh`, and `wab` exit non-zero when `WAB_DATA_DIR` is unset, and they do not create a data directory or an account auth directory. `run.sh` still takes the lock, writes the pid file, and restarts the child.

**Files.** `src/main.ts`, `src/bridge.ts`, `src/sessions/baileys.ts`, `src/cli/wab.ts`, `scripts/run.sh`, `test/config/paths.test.ts` (new), `test/supervisor/run.test.ts`, `test/bridge/bridge.test.ts` (the `wab` cases that omit the variable).

**Tests.** `test/config/paths.test.ts`: a marker file already inside `session_dir` is the directory the runtime opens, the marker is unchanged, and no second `accounts/*/auth` directory appears. `test/supervisor/run.test.ts`: unset `WAB_DATA_DIR` exits non-zero and leaves the working tree without a new data directory; a set `WAB_DATA_DIR` still restarts one child and does not delete a pre-created auth file. A `wab` call with the variable unset returns a non-zero exit code.

**Owner verifies.** Those tests. Do not restart the box.

**Acceptance.** Spec: startup follows `session_dir` and preserves the marker; unset `WAB_DATA_DIR` exits without creating a directory.

### [x] Step 3 — Canonical HTTP paths

**Scope.** The server handles `/health`, `/v1/accounts`, `/v1/chats`, `/v1/messages`, `/v1/send`, `/v1/outbox`, `/v1/outbox/:id`, `/v1/read`, `/v1/media/download`, `/v1/qr`, `/v1/pair`, and `/v1/relink`. `wab` calls those paths. A prefixed path returns 404 until step 4 adds the alias. This step's tests call only the unscoped paths.

**Files.** `src/api/server.ts`, `src/cli/wab.ts`, `test/bridge/bridge.test.ts`, `test/bridge/review.test.ts`.

**Tests.** Replace `/v1/eliezer/...` calls in those two test files with `/v1/...`. `wab status`, `wab send`, and `wab qr` hit the unscoped paths. `npm test` green.

**Owner verifies.** A grep of `src/cli/wab.ts` shows no account segment. Tests still use the old fixture names until step 7; that is expected.

**Acceptance.** Spec: the CLI and the example process use the unscoped paths (example files themselves change in step 7).

### [x] Step 4 — Compatibility alias

**Scope.** The same handlers also answer `/v1/<config.account.name>/...`. The segment is read from config. Any other account segment is 404. This alias stays for this release. Removing it is out of scope.

**Files.** `src/api/server.ts`, `test/bridge/alias.test.ts` (new).

**Tests.** `test/bridge/alias.test.ts`: `/v1/send` and `/v1/<account.name>/send` both enqueue one outbox row; `/v1/other/send` returns 404. Same check for `GET /v1/chats` and the prefixed form.

**Owner verifies.** The test uses a placeholder account name, not a hardcoded personal path in `src/`.

**Acceptance.** Spec: both the canonical path and `/v1/<account.name>/...` reach the same handler.

### [x] Step 5 — Reply hint, ingest account, Hebcal user-agent

**Scope.** Default `reply_hint` is `wab send --chat {chat} --reply-to {id} --text "..."`. Optional `webhook.reply_hint` replaces it, with those two placeholders only. `ingestMessage` requires the account argument; callers pass `config.account.name`. `HEBCAL_USER_AGENT` is `whatsapp-bridge/0.1` with no GitHub login.

**Files.** `src/config/load.ts`, `src/webhook/payload.ts`, `src/ingest/ingest.ts`, `src/pipeline.ts` (already passes the account; confirm the call), `src/shabbat/hebcal.ts`, `test/bridge/bridge.test.ts`, `test/ingest/ingest.test.ts`, `test/shabbat/window.test.ts`.

**Tests.** A messages payload's `reply_hint` equals the default command for that chat and id. A config `webhook.reply_hint` of `send {chat} reply {id} also {reply_to}` is copied through with both id names substituted. `ingestMessage` stores the account it is given. `HEBCAL_USER_AGENT` is `whatsapp-bridge/0.1`. The existing window test still expects that constant on the outbound request.

**Owner verifies.** The payload assertion in `test/bridge/bridge.test.ts`. No box change.

**Acceptance.** Spec: default hint, configured hint, and a user-agent that does not name the GitHub login.

### Step 6 — Private deploy repo

**Scope.** The owner creates the empty private repository `ZeMeny/whatsapp-bridge-deploy` and grants the implementer push access. The implementer pushes one initial commit. Do not delete `docs/DEPLOY.md`, `docs/WATCHDOG.md`, or the personal product spec from this repo until the owner has said that commit is present. This repo's implementation PR links the deploy-repo commit URL.

**Files there.**

- `config.yaml`, secrets removed. Start from this repo's current `config.example.yaml`, then set routing to the live rule: `routing.default: shaliach`, `routing.chats: []`, no `eliezer` or `dama` webhook. Keep the account name, phone, `session_dir`, timezone, and geoname id from that example so they still match SQLite and the linked session. Copy `chat_aliases` only when the owner confirms the on-box file still has them. Do not set `api.token_key` or `webhook.reply_hint` unless the owner supplies them.
- `docs/DEPLOY.md`, from this repo's deploy note, with the step 9 restart written in. It tells the operator not to copy the generic examples over the box files and not to run `wab relink`.
- `docs/WATCHDOG.md`, from this repo's watchdog note. Notifications go to the owner through shaliach, who is the bot that runs `wab`.
- `docs/DECISIONS.md`: the 2026-11-21 product decisions copied from `docs/SPEC.md` and `docs/PLAN.md`, the 2026-11-23 routing change (every inbound chat to the `shaliach` webhook; shaliach is the live `wab` caller), and the 2026-11-23 choice to leave git history as it is. The Hebrew files named in the old spec are not in this tree; the log says so.
- `README.md`: this repo is the box deployment of `ZeMeny/whatsapp-bridge`. It names the code repo and points at the three docs.
- `.gitignore`: the same ignore rules as the code repo.

**Never committed, in either repo.** `secrets.json`, API tokens, webhook URLs, sender-key headers, Baileys auth and `creds.json`, QR images, `bridge.db`, media, logs, and the Hebcal cache.

**Tests.** None in this code repo. On the deploy repo, `git ls-files` contains the files above and no `secrets.json`, `creds.json`, `*.db`, or `accounts/`.

**Owner verifies.** Opens the private repo, checks that file list, and confirms the phone and `session_dir` match the box before anyone restarts the process. Replies on the implementation PR with the commit URL. Step 7 waits for that reply.

**Acceptance.** Spec: personal config, routing, runbook, watchdog note, and decisions log live in the private repo, and secrets never do.

### Step 7 — Scrub this repo

**Scope.** After the step 6 confirmation, remove personal identifiers from the current tree. Placeholders, from the spec: account `main`, phone `+972500000000`, `session_dir: accounts/main/auth`, webhook and token key `assistant`, URL `https://example.invalid/webhook/assistant`, geoname id `0` with a comment to set a city, timezone `UTC`, empty chats and empty aliases. Tests that need a second webhook use `notes`. Hebcal fixtures use `Example City` and a made-up geoname id; candle and havdalah timestamps stay so the window tests still assert the same instants. `Asia/Jerusalem` may remain only inside a test that passes that zone in on purpose.

Rewrite `docs/SPEC.md` and `docs/PLAN.md` as the generic product (one session, config routing, Shabbat hold, localhost API, one token, stages 0–7 shipped) using those placeholders. Delete `docs/DEPLOY.md` and `docs/WATCHDOG.md`. Leave `docs/SPEC-separation.md` and this plan untouched in this step: they still hold the approved denylist and the live restart notes, and step 8 moves that text into the denylist file. The check is not installed yet, so this commit stays green while those two documents still contain the strings.

`README.md` and `AGENTS.md` describe the generic program. `AGENTS.md` says the owner merges. `package.json` description names no bot. `ZeMeny` and `meny-ai-skills` may stay as the GitHub user and the skills repo.

**Files.** `config.example.yaml`, `secrets.example.json`, `package.json`, `README.md`, `AGENTS.md`, `docs/SPEC.md`, `docs/PLAN.md`, delete `docs/DEPLOY.md` and `docs/WATCHDOG.md`, `test/helpers.ts`, `test/bridge/*.ts`, `test/ingest/ingest.test.ts`, `test/sessions/*.ts`, `test/shabbat/window.test.ts`, `test/supervisor/run.test.ts`, `test/fixtures/hebcal/november-2026.json`, `test/fixtures/hebcal/pesach-5787.json`, `test/fixtures/hebcal/rosh-hashana-5788.json`.

**Tests.** `test/config/examples.test.ts` (new): parsing `config.example.yaml` and `secrets.example.json` yields account `main`, phone `+972500000000`, webhook key `assistant`, and geoname id `0`. Full `npm test`, `npm run lint`, and `npm run typecheck` are green. Window tests still pass on the synthetic feed.

**Owner verifies.** `git grep` for a denylist word in this commit finds hits only in `docs/SPEC-separation.md` and `docs/PLAN-separation.md`. The deploy-repo commit from step 6 is the copy that keeps the live bot key and the restart steps.

**Acceptance.** Spec: example config and secrets use the placeholders; `docs/DEPLOY.md` and `docs/WATCHDOG.md` are absent; the generic spec, plan, README, and `AGENTS.md` describe the product without a denylist hit.

### Step 8 — Denylist check

**Scope.** Add the check from the spec. It runs inside the existing `npm test` CI job. Patterns are the approved list in `docs/SPEC-separation.md` before redaction (`eliezer`, `dama`, `shaliach`, `hamehandes`, `meny`, `netina`, `hagadol`, `family-visit-rotation`, `אליעזר`, `דמא`, `דלוין`, `המהנדס`, `חיה`, `יוסי`, `552597578`, `293788`, `281184`, `Ramat Gan`, `/home/box`). Latin entries are case-insensitive whole words. A `meny` hit inside `ZeMeny` or `meny-ai-skills` is ignored. The phone matches those digits with only spaces, hyphens, or one leading `+` between them. The other entries are substrings. The scan is `git ls-files` except `test/personal-identifiers.denylist.txt`. A tracked `secrets.json`, `creds.json`, or path under `accounts/` fails the test. A hit reports path, line, and pattern id.

Step 7 has already cleared code, examples, tests, and the product docs. This step copies the approved list into the denylist file and removes every denylist string from `docs/SPEC-separation.md` and from this plan, including the live bot key in steps 6 and 9. Both documents then point at the denylist file for the patterns and at the deploy repo for the restart. One commit contains the file, the test, and that redaction, so the scan is green in the same commit that installs it.

**Files.** `test/personal-identifiers.denylist.txt`, `test/no-personal-identifiers.test.ts`, `docs/SPEC-separation.md`, `docs/PLAN-separation.md`.

**Tests.** The tree scan is green. A second case builds the scanner against an in-memory string that contains one pattern and expects a failure, so the matcher is proven without committing a bad file. `npm test` on CI is the build failure the spec requires.

**Owner verifies.** CI on the implementation PR is green, and the in-memory failure case is in the test file.

**Acceptance.** Spec: the automated check fails the build when a denylist pattern reappears, and after this step the strings remain only in the denylist file.

### Step 9 — On-box restart

**Scope.** After the implementation PR is merged and the deploy repo has step 6. The live caller is shaliach, via `wab`. One restart. The linked session stays where it is.

1. On the box, leave `config.yaml` and `secrets.json` in place. Do not copy `config.example.yaml` or `secrets.example.json` over them.
2. Confirm `account.session_dir` is the auth directory the process already has open, and confirm the tmux command and the watchdog command export `WAB_DATA_DIR` to that same data directory. Confirm `/home/box/.local/bin/wab` exports that same `WAB_DATA_DIR` before it runs the CLI. shaliach uses that wrapper. `run.sh` does not pass the variable to a separate `wab` process. If the variable is unset, `wab` exits 1 with `WAB_DATA_DIR is required` and does not open a socket.
3. Count keys in `secrets.json` `api_tokens`. One key: leave it, and leave `api.token_key` unset. More than one key: stop, and set `api.token_key` in the on-box config to the key shaliach's `wab` should present. Do not print the token values into the deploy repo or into chat logs.
4. In the code checkout: `git pull`, `npm ci`, `npm run build`. Restart with the same command that sets `WAB_DATA_DIR`. Do not run `wab relink`, `wab qr`, or `wab pair`.
5. shaliach runs `wab status` and `curl -sS --max-time 10 http://127.0.0.1:8787/health`. Status is connected and health is HTTP 200. The auth directory is the same path and its credential files are still there.

A start that forgot `WAB_DATA_DIR` exits before opening a socket. Fix the command and start again. That exit is not a new link.

**Tests.** None on the box. The rehearsal is steps 2 and 4's tests (marker file, unset data dir, unscoped `wab`, alias).

**Owner verifies.** Health 200, `wab status` connected, auth directory unchanged, no QR file left behind. shaliach is the one who runs `wab`.

**Acceptance.** Spec live migration: one restart, no re-link, existing auth directory still used.

## Acceptance map

| Spec criterion | Step | Test or check |
|---|---|---|
| Example account `main`, webhook `assistant`, phone `+972500000000`, unscoped paths | 3, 7 | `test/config/examples.test.ts`, `wab` cases in `test/bridge/bridge.test.ts` |
| `session_dir` marker preserved; both URL shapes hit one handler | 2, 4 | `test/config/paths.test.ts`, `test/bridge/alias.test.ts` |
| Unset `WAB_DATA_DIR` exits and creates nothing | 2 | `test/supervisor/run.test.ts`, `wab` unset-env case |
| Default and configured `reply_hint` | 5 | `test/bridge/bridge.test.ts` |
| One token works; two tokens without `api.token_key` refuse to start | 1 | `test/config/token.test.ts` |
| Personal deploy docs gone here; generic spec, plan, README, `AGENTS.md` | 6, 7 | Owner confirms the deploy commit; `examples.test.ts`; denylist scan |
| Denylist fails the build on a reappearance | 8 | `test/no-personal-identifiers.test.ts` |
| Live restart without a re-link; shaliach uses `wab` | 9 | Owner: `/health` 200 and `wab status` connected |

## Risks

- A mixed install breaks sends. The new `wab` calls `/v1/send`. The current server only accepts `/v1/<account>/...`. Upgrade and roll back as one build so the CLI and the server match. The alias means an old `wab` still works against the new server while the account name is unchanged.
- Copying the new example config over the box file would point `session_dir` at `accounts/main/auth`, an empty directory, and the account would look logged out. Step 9 forbids that copy. The code opens whatever `session_dir` the on-box file already has.
- `run.sh` today defaults `WAB_DATA_DIR` to the box path and creates the personal auth directory. After step 2 a start that omits the variable exits and does not open a second tree. The documented tmux command and the watchdog command already export the variable. A hand-typed `./scripts/run.sh` without it will exit until the variable is set.
- More than one `api_tokens` key on the box makes the new process refuse to start. Step 9 counts the keys before the restart.
- Step 7 deletes the only in-repo copy of the runbook. It runs only after the owner confirms step 6.
- The denylist scan does not read git history. Old commits still contain the personal details. That is the Gate A decision.
- The deploy repo's initial commit contains the phone number and the city. It is private. It must not contain tokens or the auth session.
- Creating `ZeMeny/whatsapp-bridge-deploy` needs the owner's GitHub rights. The implementer does not create the GitHub project, only the first commit after access is granted.

## Rollback

Before the box pull: revert is dropping the implementation PR. After the box is on the new build: check out the previous release, build, and restart with the same `WAB_DATA_DIR`. Do not delete the auth directory and do not run `wab relink`. The previous server and the previous `wab` agree on `/v1/<account>/...`. The alias is what keeps an old caller working if only the server has moved; do not ship the new `wab` alone.

## Decisions

- 2026-11-23 — Meny approved the separation spec (Gate A, PR #10).
- 2026-11-23 — Git history stays as it is. No rewrite and no fresh code repository.
- 2026-11-23 — One implementation PR in this repo, one commit per step, matching the earlier decision that a multi-stage change lands on one branch. The deploy repo is a separate review because it is a separate repository.
- 2026-11-23 — The live `wab` caller is shaliach. The upgrade does not rename the on-box account id or the single API token key.

## Notes / next session

- Stop here for Gate B. The next session implements only after Meny approves this plan.
- First action after approval: steps 1–5 on one branch. Open the implementation PR when those tests are green, and wait for the owner to create `ZeMeny/whatsapp-bridge-deploy` before step 7.
- Do not deploy, do not restart the box, and do not link WhatsApp from CI.
