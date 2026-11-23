# whatsapp-bridge

Local WhatsApp bridge. One linked session, SQLite, config-driven webhooks, a Shabbat and Yom Tov hold, and a localhost HTTP API with the `wab` CLI.

The service stores messages and wakes the webhook named in config. Sends wait out the quiet window, then go out on their own. The HTTP API and `wab` listen on `127.0.0.1` only.

Tests use an in-memory client and a fixed Hebcal feed. CI does not connect to WhatsApp.

`WAB_DATA_DIR` is required. The example account is `main`, the example phone is `+972500000000`, and the example webhook key is `assistant`. `wab qr` and `wab pair` link a device. `wab relink --confirm` starts pairing over.

Deployment-specific notes live in a separate private repo.

## Verify

Node 24 is required.

```bash
npm ci
npm test
npm run lint
npm run typecheck
npm run build
```

Approved spec and plan: [docs/SPEC.md](docs/SPEC.md), [docs/PLAN.md](docs/PLAN.md).
