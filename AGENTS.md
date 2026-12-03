# AGENTS.md

## Project overview

whatsapp-bridge is a local Node service. It links one WhatsApp account, stores messages, and wakes the webhook named in config. One API token can send. Stages 0–7 are implemented. Tests use an in-memory WhatsApp client and a fixed Hebcal feed. CI does not connect to WhatsApp. The product spec and plan are in `docs/SPEC.md` and `docs/PLAN.md`. The separation from a personal deployment is in `docs/SPEC-separation.md` and `docs/PLAN-separation.md`. Deployment-specific notes live in a separate private repo.

## Build & test

Requires Node 24 (the box runs 24.22.1).

```bash
npm ci
npm test
npm run lint
npm run typecheck
```

## Repo layout

- `src/` - application source. `src/main.ts` starts the process. `src/sessions/` is the transport (`WhatsAppClient`, the in-memory fake, and the Baileys adapter). Ingest, storage, routing, debounce, webhooks, Shabbat, the outbox, media, the localhost API, and the `wab` CLI live beside it.
- `test/` - vitest tests. They do not open a WhatsApp socket.
- `scripts/run.sh` - restart loop used on the box. A lock stops a second copy.
- `docs/` - approved SPEC and PLAN, copied as approved.
- `config.example.yaml` - committed config shape, no secrets.
- `secrets.example.json` - shape of the local secrets file. The real `secrets.json` stays out of git.

## Code style

- TypeScript, ESM (`"type": "module"`), Node 24, strict compiler options.
- Prettier formats. ESLint lints. `npm run lint` runs both.
- Import specifiers use the `.js` extension that NodeNext emits.

## Dev process

Follow the meny-ai-skills Cursor plugin (`github.com/ZeMeny/meny-ai-skills`), with `dev-loop` as the orchestrator. If those skills are not in your skill list (API-launched cloud agents), read them from `~/.cursor/plugins/cache/zemeny-meny-ai-skills/*/*/skills/<name>/SKILL.md` before starting. If they cannot be found there either, stop and report rather than guess.

Anything touching deploy, message sending, or security is ZeMeny-merge.

## Definition of done

- [ ] Acceptance criteria for the current stage in `docs/PLAN.md` are met
- [ ] Tests added or updated and passing
- [ ] Lint clean; README updated if behavior changed

## Do not

- Commit secrets, tokens, session or auth state, the database, or media
- Add dependencies without noting why in the PR
- Connect to WhatsApp from CI, deploy from this repo, or commit a session or a live deployment runbook here
- Log message text or secrets
