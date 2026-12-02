import { NextResponse } from 'next/server';
import { cronRoute } from '~/lib/cron/auth';
import { db } from '~/lib/db';
import { browserUseReapApiFromEnv, reapOrphanBrowsers } from '~/lib/signup/browser-use/reap';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * GET /api/cron/browser-use-reap — every five minutes. Lists active Browser Use
 * Cloud browsers and stops each one Hale does not still own. Off, and no
 * Browser Use call, when BROWSER_USE_API_KEY is unset (cronRoute still stamps
 * its heartbeat). No feature flag: a browser left billing is not a launch.
 */
export const GET = cronRoute('browser-use-reap', async () => {
  const api = browserUseReapApiFromEnv();
  if (!api) {
    console.info({ skipped: 'not_configured', stopped: 0 }, 'browser use reap');
    return NextResponse.json({ ok: true, skipped: 'not_configured', stopped: 0 });
  }
  const result = await reapOrphanBrowsers(db(), api);
  return NextResponse.json({ ok: true, ...result }, { status: 200 });
});
