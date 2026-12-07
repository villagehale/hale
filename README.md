# Hale

A planner for a child's year. Hale texts first: the AI decides when and what to send, and every parent text is AI-written. It recommends and prepares. Completing a registration is not the pitch. The web app is the receipts surface: approvals, the audit trail, and settings.

**Status:** the current design is the Linear document "Product direction 2026-09-21". `docs/superpowers/specs/` is the pre-pivot spec.

## Architecture

The web app and the worker share a Postgres database. The worker is library code the web app's cron drain imports:

- **`apps/web`** — Next.js app (receipts, API, webhooks), deployed to Vercel
- **`apps/worker`** — agent runtime and executors, imported by the Vercel `/api/cron/drain` function (yul1)
- **Postgres** — Supabase, Toronto (`ca-central-1`)

The model client is the raw `@anthropic-ai/sdk`.

## Repository layout

```
hale/
├── apps/
│   ├── web/                      Next.js app
│   ├── worker/                   Agent runtime
│   └── site/                     Marketing site
├── packages/
│   ├── agent/                    Model client and runtime skills
│   ├── db/                       Drizzle schema + migrations
│   ├── flags/                    Feature flags
│   ├── tools-contracts/          Tool I/O schemas
│   └── types/                    Shared types
├── docs/
└── infra/                        Deployment configs
```

## Development

Requires Node.js 22 LTS and pnpm 9+.

```bash
pnpm install
cp .env.example .env.local      # fill in secrets
pnpm db:migrate                 # run Drizzle migrations
pnpm db:check-migrations        # exit non-zero if the journal has unapplied hashes
pnpm dev                        # runs the web app via Turbo
```

## Compliance posture

Built for Canadian launch. PIPEDA + Quebec Law 25 + CASL compliance from day one. Data residency in `ca-central-1`. See `docs/compliance/` for full details.

## Billing (dormant, VIL-208)

Every family gets everything free (VIL-131); no plan tier gates anything. The Stripe seam stays for VIL-208: `POST /api/webhooks/stripe` verifies the signature and writes `families.plan_tier` plus the Stripe customer and subscription ids.

Sandbox first. The variables are in `.env.example` (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, price ids, and the optional Payment Link id).

```bash
pnpm --filter @hale/web test -- \
  lib/billing/stripe-client.test.ts \
  lib/webhooks/stripe-billing.test.ts \
  lib/webhooks/stripe-billing-apply.test.ts
```

No live Stripe call. The flag defaults off, so a normal inbound reply does not ask.

## License

Proprietary. © 2026 Hale Lab.
