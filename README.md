# whatsapp-bridge

Local WhatsApp bridge that receives messages for Eliezer's bots and wakes the right routine.

Stage 2 adds a Baileys adapter behind `WhatsAppClient`, plus QR pairing (a PNG file and an 8-character pairing code). Tests use a mock socket. CI does not connect to WhatsApp.

After deployment, Meny links the bot phone (+972 55-259-7578):

1. Eliezer shows the PNG at `/home/box/.whatsapp-bridge/accounts/eliezer/qr.png`. It refreshes about every 20 seconds and is removed when the session connects.
2. On the phone: WhatsApp, Settings, Linked devices, Link a device. Scan the PNG.
3. If a QR is awkward: Link a device, then link with a phone number, and enter the 8-character pairing code.
4. A code that is not scanned within 5 minutes stops until relink.

Do not run a live link from CI. A real scan happens after stages 0–7 are merged and the service is on the box.

## Verify

Node 24 is required (the box runs 24.22.1).

```bash
npm ci
npm test
npm run lint
npm run typecheck
```

Approved spec and plan: [docs/SPEC.md](docs/SPEC.md), [docs/PLAN.md](docs/PLAN.md).
