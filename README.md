# whatsapp-bridge

Local WhatsApp bridge that receives messages for Eliezer's bots and wakes the right routine.

The service links one WhatsApp account, stores messages in SQLite, and wakes Eliezer or Dama through a webhook. Sends wait out Shabbat and Yom Tov, then go out on their own. The HTTP API and the `wab` command listen on `127.0.0.1` only.

Tests use an in-memory client and a fixed Hebcal feed. CI does not connect to WhatsApp.

## Pairing

After deployment, Meny links the bot phone (+972 55-259-7578):

1. `wab qr` prints the PNG path. On the box that is `/home/box/.whatsapp-bridge/accounts/eliezer/qr.png`. The file refreshes about every 20 seconds and is removed when the session connects.
2. On the phone: WhatsApp, Settings, Linked devices, Link a device. Scan the PNG.
3. If a QR is awkward, run `wab pair` and enter the 8-character code on the phone: Link a device, then link with a phone number.
4. A code that is not scanned within 5 minutes stops until `wab relink --confirm`.

Do not run a live link from CI. A real scan happens after this work is merged and the service is on the box. See [docs/DEPLOY.md](docs/DEPLOY.md) and [docs/WATCHDOG.md](docs/WATCHDOG.md).

## Verify

Node 24 is required (the box runs 24.22.1).

```bash
npm ci
npm test
npm run lint
npm run typecheck
npm run build
```

Approved spec and plan: [docs/SPEC.md](docs/SPEC.md), [docs/PLAN.md](docs/PLAN.md).
