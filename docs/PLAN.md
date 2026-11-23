# PLAN: WhatsApp bridge

Spec: [SPEC.md](SPEC.md) | Status: **Stages 0–7 shipped.**

The product is the generic bridge in the spec: one session, routing from config, a Shabbat and Yom Tov hold, a localhost API, and one API token. Stages 0 through 7 are implemented and merged.

0. Repo skeleton.
1. Transport interface and an in-memory fake.
2. Baileys adapter and QR pairing.
3. SQLite ingest, dedup, and media retention.
4. Config routing, debounce, and webhooks.
5. Shabbat and Yom Tov hold.
6. Localhost API and the `wab` CLI.
7. Restart loop and `/health`.

Deployment-specific notes live in a separate private repo. Do not copy `config.example.yaml` or `secrets.example.json` over a live data directory.

How this repository was separated from that deployment: [SPEC-separation.md](SPEC-separation.md), [PLAN-separation.md](PLAN-separation.md).

## Verify

```bash
npm ci
npm test
npm run lint
npm run typecheck
```

CI does not connect to WhatsApp. The owner merges.
