import { after } from 'next/server';
import { INBOUND_TURN_QUEUES } from '~/lib/channel/config';
import { enqueueLinqIntakeTurn } from '~/lib/channel/inbound-deps';
import { linqInboundDeps } from '~/lib/channel/linq/deps';
import { handleProdProbeInbound } from '~/lib/channel/prod-probe';
import { prodProbeDoorEnabled } from '~/lib/channel/prod-probe-capture';
import { inboundDrainOrigin, kickDrain } from '~/lib/cron/kick-drain';

export const runtime = 'nodejs';

/**
 * POST /api/channels/probe/inbound. A fictional number on production. The
 * request stores the same inbound event a Linq webhook stores and acks. The
 * turn runs on the inbound drain, kicked once the job is queued. 404 while
 * the door is dark. The gates live in lib/channel/prod-probe.ts so vitest
 * covers them. This function does not run the turn.
 */
export async function POST(req: Request): Promise<Response> {
  if (!prodProbeDoorEnabled()) return new Response(null, { status: 404 });
  const deps = linqInboundDeps();
  const origin = inboundDrainOrigin(req);
  return handleProdProbeInbound(req, {
    ...deps,
    countOutcome: async () => {},
    enqueueIntake: async (job) => {
      await enqueueLinqIntakeTurn(job);
      after(() => kickDrain(origin, INBOUND_TURN_QUEUES));
    },
  });
}
