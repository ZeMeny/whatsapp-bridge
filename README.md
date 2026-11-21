# whatsapp-bridge

Local WhatsApp bridge that receives messages for Eliezer's bots and wakes the right routine.

Stage 1 adds the `WhatsAppClient` transport interface and an in-memory fake for tests. The service does not connect to WhatsApp.

## Verify

Node 24 is required (the box runs 24.22.1).

```bash
npm ci
npm test
npm run lint
npm run typecheck
```

Approved spec and plan: [docs/SPEC.md](docs/SPEC.md), [docs/PLAN.md](docs/PLAN.md).
