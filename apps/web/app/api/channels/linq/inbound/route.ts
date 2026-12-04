import { after } from 'next/server';
import { INBOUND_TURN_QUEUES } from '~/lib/channel/config';
import { enqueueLinqIntakeTurn } from '~/lib/channel/inbound-deps';
import { acknowledgeLinqInbound } from '~/lib/channel/linq/acknowledge';
import { linqInboundDeps } from '~/lib/channel/linq/deps';
import { withWebhookFailureAlert } from '~/lib/channel/webhook-alert';
import { inboundDrainOrigin, kickDrain } from '~/lib/cron/kick-drain';

// Node runtime: signature verification is node:crypto HMAC, and the handler
// reaches pg-boss. Neither runs on the edge runtime.
export const runtime = 'nodejs';
// LINQ_INBOUND_MAX_DURATION_SECONDS. A literal because the platform reads it from source.
export const maxDuration = 300;

/**
 * POST /api/channels/linq/inbound — an iMessage a parent sends Hale (VIL-335).
 *
 * VIL-945. The request verifies, stores the event, and acks. The intake turn
 * runs on the existing inbound drain, kicked once the job is queued, so the
 * reply still leaves as soon as a worker is free. The turn does not run in
 * this function. A shell on purpose: the gates live in lib/channel/linq so
 * vitest covers them, and the only thing that can differ on the deployed path
 * is which dependencies are injected. The whole body, dependency construction
 * included, sits inside the failure boundary (VIL-331).
 *
 * Subscribe this URL with `?version=2026-02-03` (see the module comment on
 * signature.ts). Linq retries 5xx; a healthy door answers 200 and the reply
 * leaves later, through the partner API, from the drain.
 */
export async function POST(req: Request): Promise<Response> {
  return withWebhookFailureAlert('linq_inbound', async () => {
    const deps = linqInboundDeps();
    const origin = inboundDrainOrigin(req);
    return acknowledgeLinqInbound(req, {
      ...deps,
      enqueueIntake: async (job) => {
        await enqueueLinqIntakeTurn(job);
        after(() => kickDrain(origin, INBOUND_TURN_QUEUES));
      },
    });
  });
}
