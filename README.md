# whatsapp-bridge

Local WhatsApp bridge that receives messages for Eliezer's bots and wakes the right routine.

Stage 0 is the repository skeleton: Node 24, TypeScript, lint, tests, and CI. It does not connect to WhatsApp.

## Verify

Node 24 is required (the box runs 24.22.1).

```bash
npm ci
npm test
npm run lint
npm run typecheck
```

Approved spec and plan: [docs/SPEC.md](docs/SPEC.md), [docs/PLAN.md](docs/PLAN.md).
