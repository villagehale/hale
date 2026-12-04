import { NextResponse } from 'next/server';
import { linqGroupFlagProbe } from '~/lib/channel/linq/group-flag-probe';
import { requireCronSecret } from '~/lib/cron/auth';

export const dynamic = 'force-dynamic';

/**
 * Resolved group flags for ops. Bearer CRON_SECRET, same gate as a cron, and
 * no heartbeat: this is not scheduled. The body is two booleans. No secrets.
 */
export async function GET(req: Request): Promise<NextResponse> {
  const denied = requireCronSecret(req);
  if (denied) return denied;
  return NextResponse.json(linqGroupFlagProbe());
}
