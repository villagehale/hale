import { NextResponse } from 'next/server';
import { cronRoute } from '~/lib/cron/auth';
import { db } from '~/lib/db';
import { checkAnthropicCredit } from '~/lib/monitoring/anthropic-credit';
import { defaultProviderHealthDeps } from '~/lib/monitoring/provider-health';
import { checkRunFailureSpike } from '~/lib/monitoring/run-failure-spike';
import { checkMonthlySpend } from '~/lib/monitoring/spend';
import { browserUseApiFromEnv } from '~/lib/signup/browser-use/client';
import { registrationMonthlySpendCapEnabled } from '~/lib/signup/browser-use/flag';
import { reconcileBrowserUseSpend } from '~/lib/signup/store';

// Node runtime: reads agent_runs via the postgres driver (not edge).
export const runtime = 'nodejs';

/** A Browser Use cost read that hangs is a cost not read, never this cron's end. */
const COST_READ_TIMEOUT_MS = 10_000;

/**
 * GET /api/cron/spend-alert — the hourly agent_runs watch. Three checks (four with the
 * Browser Use month cap lit), one cadence:
 *
 *  - SPEND: sums this month's cost_usd and pages #ops once when it reaches
 *    ANTHROPIC_SPEND_ALERT_USD (unset → `threshold_not_configured`, no page), so a runaway agent loop is caught early rather than on
 *    the bill.
 *  - FAILURES (VIL-255): the backstop the pre-flight cannot be — if most of the runs
 *    that finished in the hour just closed FAILED, the founder is paged. A bad deploy
 *    or a broken tool answers a health probe perfectly well and still fails every
 *    family, and this hourly sweep covers every LLM cron in the schedule from one
 *    place rather than a post-flight duplicated into each of them.
 *  - PREPAID CREDIT: remaining = ANTHROPIC_CREDIT_START_USD minus anthropic_spend
 *    since ANTHROPIC_CREDIT_START_AT. Pages #ops once below ANTHROPIC_CREDIT_ALERT_USD
 *    (default 40) and once below 15, and once per expiry warning day (default 7 then 3)
 *    when ANTHROPIC_CREDIT_EXPIRES_AT is set. Dark unless ANTHROPIC_CREDIT_ALERT_ENABLED is
 *    exactly `true`. Slack #ops only — never a parent text.
 *  - BROWSER USE (VIL-870): a registration run that ended with its session's cost unread
 *    has that cost read once it is final, and it replaces the run's allowance in the month's
 *    total. Dark unless REGISTRATION_MONTHLY_SPEND_CAP_ENABLED is exactly `true`.
 *
 * Cron-secret gated like every cron route: a request without the matching
 * `Authorization: Bearer <CRON_SECRET>` gets 401 and does NOTHING.
 */
export const GET = cronRoute('spend-alert', async () => {
  const database = db();
  const spend = await checkMonthlySpend(database, defaultProviderHealthDeps());
  const runs = await checkRunFailureSpike(database);
  const anthropicCredit = await checkAnthropicCredit(database);
  const browserUse = registrationMonthlySpendCapEnabled()
    ? await reconcileBrowserUseSpend(database, {
        api: browserUseApiFromEnv(process.env, (url, init) =>
          fetch(url, { ...init, signal: AbortSignal.timeout(COST_READ_TIMEOUT_MS) }),
        ).api,
        now: new Date(),
      })
    : null;
  return NextResponse.json(
    { ok: true, ...spend, runs, anthropicCredit, ...(browserUse ? { browserUse } : {}) },
    { status: 200 },
  );
});
