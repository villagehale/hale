#!/usr/bin/env npx tsx
/**
 * Create in PostHog, at 100% rollout, the missing Hale launch flags that are already on
 * in this environment. A flag that is off, or that PostHog already has, is left alone.
 *
 *   pnpm --filter @hale/flags sync -- --dry
 *   pnpm --filter @hale/flags sync
 *
 * Needs POSTHOG_PERSONAL_API_KEY and POSTHOG_PROJECT_ID. Never creates
 * BROWSER_USE_SIGNUP_PAYMENT_ENABLED or LINQ_APP_CLIP_PAY_ENABLED.
 */
import { PAYMENT_ENV_ONLY, syncFlags } from '../packages/flags/src/index.ts';

const dry = process.argv.includes('--dry');

const result = await syncFlags({ dry });

console.warn(
  JSON.stringify(
    {
      dry: result.dry,
      familyGroupIndex: result.familyGroupIndex,
      skippedPayments: [...PAYMENT_ENV_ONLY.map((row) => row.env)],
      counts: {
        create: result.flags.filter((row) => row.action === 'create').length,
        leftOff: result.flags.filter((row) => row.action === 'left-off').length,
        unchanged: result.flags.filter((row) => row.action === 'unchanged').length,
        wouldCreate: result.flags.filter((row) => row.action === 'would-create').length,
      },
      flags: result.flags,
    },
    null,
    2,
  ),
);
