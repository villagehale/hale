import { readOpsFlags } from '@hale/flags';
import { NextResponse } from 'next/server';
import { requireCronSecret } from '~/lib/cron/auth';

export const dynamic = 'force-dynamic';

/**
 * Resolved env flags for ops. Bearer CRON_SECRET, same gate as
 * GET /api/ops/linq-group-flags, and no heartbeat: this is not scheduled.
 * The body is one boolean per name in the ops flag registry. No secrets.
 */
export async function GET(req: Request): Promise<NextResponse> {
  const denied = requireCronSecret(req);
  if (denied) return denied;
  return NextResponse.json(readOpsFlags(), {
    headers: { 'cache-control': 'no-store' },
  });
}
