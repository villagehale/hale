import { after } from 'next/server';
import { INBOUND_TURN_QUEUES } from '~/lib/channel/config';
import { linqInboundDeps } from '~/lib/channel/linq/deps';
import { handleProdProbeInbound } from '~/lib/channel/prod-probe';
import { prodProbeDoorEnabled } from '~/lib/channel/prod-probe-capture';
import { inboundDrainOrigin, kickDrain } from '~/lib/cron/kick-drain';

export const runtime = 'nodejs';

/**
 * POST /api/channels/probe/inbound. A fictional number on production, run
 * through the same router as the Linq door. 404 while the door is dark. The
 * gates live in lib/channel/prod-probe.ts so vitest covers them.
 */
export async function POST(req: Request): Promise<Response> {
  if (!prodProbeDoorEnabled()) return new Response(null, { status: 404 });
  const deps = linqInboundDeps();
  const origin = inboundDrainOrigin(req);
  return handleProdProbeInbound(req, {
    ...deps,
    countOutcome: async () => {},
    enqueue: async (job) => {
      await deps.enqueue(job);
      after(() => kickDrain(origin, INBOUND_TURN_QUEUES));
    },
  });
}
