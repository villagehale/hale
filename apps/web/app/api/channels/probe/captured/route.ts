import { handleProdProbeCapturedRead } from '~/lib/channel/prod-probe';
import { prodProbeDoorEnabled } from '~/lib/channel/prod-probe-capture';
import { db } from '~/lib/db';

export const runtime = 'nodejs';

/** GET /api/channels/probe/captured?to=… Captured replies for one fictional number. */
export async function GET(req: Request): Promise<Response> {
  if (!prodProbeDoorEnabled()) return new Response(null, { status: 404 });
  return handleProdProbeCapturedRead(req, { database: db() });
}
