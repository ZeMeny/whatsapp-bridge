# PLAN: WhatsApp bridge

Spec: [SPEC.md](SPEC.md) | Status: **Stages 0–7 are shipped.**

The original build (transport, Baileys adapter, SQLite, routing, Shabbat, API, CLI, and the restart loop) is in this repository. Product behavior is in the spec. Routing, the account, and the Shabbat location come from config.

0. Repo skeleton.
1. Transport interface and an in-memory fake.
2. Baileys adapter and QR pairing.
3. SQLite ingest, dedup, and media retention.
4. Config routing, debounce, and webhooks.
5. Shabbat and Yom Tov hold.
6. Localhost API and the `wab` CLI.
7. Restart loop and `/health`.

The separation of a personal deployment is [PLAN-separation.md](PLAN-separation.md) and [SPEC-separation.md](SPEC-separation.md). Steps 1–6 of that plan are done. Steps 7 and 8 scrub this tree and add the denylist check. Step 9 is the owner's restart on the deployment machine and is not part of a pull request here.

Deployment-specific notes live in a separate private repo. Do not copy `config.example.yaml` or `secrets.example.json` over a live data directory.

## Steps

- [x] Stages 0–7 of the original bridge.
- [x] Separation steps 1–6 (generic token, auth path, unscoped API, alias, reply hint, private deploy repo).
- [x] Separation step 7 — scrub examples, docs, and tests.
- [x] Separation step 8 — denylist check, with the identifier list only in the denylist file.
- [ ] Separation step 9 — owner restart. Not done in this repository.

## Decisions

- 2026-11-23 — Git history of this repo stays as it is.
- 2026-11-23 — Personal config, routing, the runbook, and the decisions log live in the private deploy repo. Secrets and the WhatsApp auth session are never committed.

## Notes

Do not connect a WhatsApp account from CI. Do not copy the example config over a live data directory.

## Verify

```bash
npm ci
npm test
npm run lint
npm run typecheck
```

CI does not connect to WhatsApp. Development follows the meny-ai-skills Cursor plugin (`github.com/ZeMeny/meny-ai-skills`), with `dev-loop` as the orchestrator. See the Dev process section in `AGENTS.md`. Anything touching deploy, message sending, or security is ZeMeny-merge.
