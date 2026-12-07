import { NextResponse } from 'next/server';
import { cronRoute } from '~/lib/cron/auth';
import { db } from '~/lib/db';
import { runProductionSignupApprovalClock } from '~/lib/signup/approval-clock';
import { authorizedSignupSwitchOn, signupRunRecordEnabled } from '~/lib/signup/flag';
import { registrationPlanRunEnabled } from '~/lib/signup/plan/flag';
import { signupPlanDepsFromEnv, signupPlanPrepDepsFromEnv } from '~/lib/signup/plan/notice';
import { runDueSignupPlanPrep } from '~/lib/signup/plan/prep';
import { runDueSignupPlans } from '~/lib/signup/plan/run';
import { captureSignupRun, recordSignupRuns } from '~/lib/signup/run-record';

// Node runtime: the sweep opens Postgres and drives Browser Use runs.
export const runtime = 'nodejs';
export const maxDuration = 800;

/**
 * GET /api/cron/signup-plans — every minute (vercel.json). Carries out each day-before
 * registration plan whose open is now (VIL-558). Off unless REGISTRATION_PLAN_RUN_ENABLED
 * is exactly `true`: with it off the route builds nothing, claims nothing and says
 * `skipped: 'flag_off'` (cronRoute still stamps its heartbeat). Without BROWSER_USE_API_KEY
 * the sweep names `not_configured` and claims no plan.
 *
 * VIL-871 · after the plans, while SIGNUP_RUN_RECORD_ENABLED is exactly `true`, each signup
 * run of either lane that has ended is sent to PostHog once (`signup_run_finished`). A record
 * that fails does not fail the plans: it is named in the response and the next minute retries.
 */
export const GET = cronRoute(
  'signup-plans',
  async () => {
    const approval = await approvalClockIfOn();
    if (!registrationPlanRunEnabled(undefined)) {
      return NextResponse.json(
        {
          ok: true,
          skipped: 'flag_off',
          ...(approval ? { approval } : {}),
          ...(await signupRuns()),
        },
        { status: 200 },
      );
    }
    const database = db();
    const now = new Date();
    const prep = await runDueSignupPlanPrep(database, { now }, signupPlanPrepDepsFromEnv(database));
    const result = await runDueSignupPlans(database, { now }, signupPlanDepsFromEnv(database));
    return NextResponse.json(
      { ok: true, ...result, prep, ...(approval ? { approval } : {}), ...(await signupRuns()) },
      { status: 200 },
    );
  },
  { proactive: true },
);

/** The approval clock runs only while authorized signup is exactly `on`. Off: no key, no read. */
async function approvalClockIfOn() {
  if (!authorizedSignupSwitchOn()) return null;
  return runProductionSignupApprovalClock(db(), new Date());
}

async function signupRuns() {
  if (!signupRunRecordEnabled()) return {};
  try {
    return {
      runs: await recordSignupRuns(db(), { now: new Date() }, { capture: captureSignupRun }),
    };
  } catch (err) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'signup runs: the records could not be read',
    );
    return { runs: 'failed' as const };
  }
}
