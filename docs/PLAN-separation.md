# PLAN: Separate the generic bridge from the personal deployment

Spec: [SPEC-separation.md](SPEC-separation.md) (Gate A approved 2026-11-23, PR #10) | Status: **Gate B approved 2026-11-23.** Steps 1–8 are implemented. Step 9 is the owner's restart, recorded in `ZeMeny/whatsapp-bridge-deploy`, and is not done from this repo.

New dependencies: none.

## Steps

### [x] Step 1 — API token map

`api_tokens` is a map. Optional `api.token_key` selects an entry; otherwise the only entry is used. Empty, missing, and ambiguous maps refuse to start. Test: `test/config/token.test.ts`.

### [x] Step 2 — Auth path and required data directory

The socket and the QR file use `account.session_dir`. `WAB_DATA_DIR` is required. Tests: `test/config/paths.test.ts`, `test/supervisor/run.test.ts`, and the unset-variable `wab` case.

### [x] Step 3 — Canonical HTTP paths

`wab` and the server use `/v1/...` with no account segment.

### [x] Step 4 — Compatibility alias

`/v1/<account.name>/...` reaches the same handlers. Any other account segment is 404. Test: `test/bridge/alias.test.ts`.

### [x] Step 5 — Reply hint, ingest account, Hebcal user-agent

Default `reply_hint` is `wab send --chat {chat} --reply-to {id} --text "..."`. `{reply_to}` is the same id. Ingest takes the account from the caller. The Hebcal user-agent is `whatsapp-bridge/0.1`.

### [x] Step 6 — Private deploy repo

The owner created `ZeMeny/whatsapp-bridge-deploy` and merged its first pull request (`9aabe62`). That repo holds the personal config without secrets, the routing, the runbook, the watchdog note, and the decisions log. Secrets, tokens, and the auth session are not in either repo. The restart steps live there.

### [x] Step 7 — Scrub this repo

Examples, docs, and tests use the placeholders in the spec. The personal runbook and watchdog note are removed. `docs/SPEC.md` and `docs/PLAN.md` describe the generic product. Test: `test/config/examples.test.ts`.

### [x] Step 8 — Denylist check

`test/no-personal-identifiers.test.ts` reads `test/personal-identifiers.denylist.txt` and scans `git ls-files`, skipping that file. Letters-only entries are case-insensitive whole words. The phone entry is the line marked in that file. Other entries are substrings, and Latin letters in them are case-insensitive. An in-memory case proves a hit fails. The identifier strings are not repeated in this plan or in the separation spec.

### [ ] Step 9 — On-box restart

The owner follows the deploy repo. One restart, no re-link. Leave the on-box config and secrets in place. Do not copy the examples over them. The process that runs `wab` exports the same `WAB_DATA_DIR` as the service. This step is not a pull request in this repo.

## Decisions

- 2026-11-23 — The owner approved the separation spec (Gate A, PR #10) and this plan (Gate B).
- 2026-11-23 — Git history stays as it is. No rewrite and no fresh code repository.
- 2026-11-23 — The live routing and the restart checklist stay in the private deploy repo. This upgrade does not rename the on-box account id or the single API token key.

## Notes

Do not deploy, do not restart the service, and do not link WhatsApp from CI.
