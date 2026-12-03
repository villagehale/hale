import { NextResponse } from 'next/server';
import { cronRoute } from '~/lib/cron/auth';
import { db } from '~/lib/db';
import { browserUseReapApiFromEnv, reapOrphanBrowsers } from '~/lib/signup/browser-use/reap';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * GET /api/cron/browser-use-reap — every five minutes, production only.
 * Preview and local test scripts share the Browser Use key and not this
 * database, and v4 runs cannot be tagged, so anywhere but production this
 * answers and does not call Browser Use. Off, and no Browser Use call, when
 * BROWSER_USE_API_KEY is unset (cronRoute still stamps its heartbeat). No
 * feature flag: a browser left billing is not a launch.
 */
export const GET = cronRoute('browser-use-reap', async () => {
  if (process.env.VERCEL_ENV !== 'production') {
    console.info({ skipped: 'not_production', stopped: 0 }, 'browser use reap');
    return NextResponse.json({ ok: true, skipped: 'not_production', stopped: 0 });
  }
  const api = browserUseReapApiFromEnv();
  if (!api) {
    console.info({ skipped: 'not_configured', stopped: 0 }, 'browser use reap');
    return NextResponse.json({ ok: true, skipped: 'not_configured', stopped: 0 });
  }
  const result = await reapOrphanBrowsers(db(), api);
  return NextResponse.json({ ok: true, ...result }, { status: 200 });
});
