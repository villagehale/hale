import { schema } from '@hale/db';
import { gateDeploymentIdFor, gateDeploymentUnset } from '~/lib/channel/canary/probe';
import type { InboundRouteDeps } from '~/lib/channel/inbound-route';
import { normalizePhoneE164 } from '~/lib/channels/phone';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { handleLinqInboundRequest, openLinqInbound } from './inbound';
import {
  linqProviderMessageId,
  linqSenderHandle,
  markLinqIntakeEnqueued,
  readLinqInboundEvent,
} from './intake-event';
import { type LinqIntakeEnqueue, linqIntakeSingletonKey } from './intake-job';
import { type LinqParsedWebhook, parseLinqWebhook } from './payload';

/**
 * VIL-945 — the production Linq door.
 *
 * Verify, persist, enqueue, ack. The turn runs later, on the existing
 * `channel.message.received` drain. Nothing here calls a model, and nothing
 * here sends a parent a holding line, a placeholder, or any other fixed copy.
 * A failure to enqueue is a 500 so Linq retries the same event id.
 */

type GateDeps = Pick<InboundRouteDeps, 'log' | 'countOutcome' | 'now' | 'database'>;

export type AcknowledgeLinqDeps = Parameters<typeof handleLinqInboundRequest>[1] & {
  enqueueIntake: (job: LinqIntakeEnqueue) => Promise<void>;
};

const DEFERRED: ReadonlySet<LinqParsedWebhook['kind']> = new Set([
  'message',
  'group',
  'location',
  'signal',
]);

function json(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status });
}

function eventIdOf(payload: unknown, webhookId: string | null): string | null {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const id = (payload as { event_id?: unknown }).event_id;
    if (typeof id === 'string' && id.trim().length > 0) return id.trim();
  }
  const header = webhookId?.trim();
  return header ? header : null;
}

function senderHash(parsed: LinqParsedWebhook): string | null {
  const handle = linqSenderHandle(parsed);
  if (!handle) return null;
  const phone = normalizePhoneE164(handle);
  if (!phone) return null;
  return phoneBlindIndex(phone);
}

export async function acknowledgeLinqInbound(
  req: Request,
  deps: AcknowledgeLinqDeps,
): Promise<Response> {
  const opened = await openLinqInbound(req, deps);
  if (opened instanceof Response) return opened;

  const now = deps.now?.() ?? new Date();
  const parsed = parseLinqWebhook(opened.payload, now);
  if (!DEFERRED.has(parsed.kind)) {
    return handleLinqInboundRequest(req, deps, {
      rawBody: opened.rawBody,
      answerBy: opened.answerBy,
    });
  }

  const eventId = eventIdOf(opened.payload, opened.webhookId);
  if (!eventId) {
    deps.log.error({ outcome: 'malformed' }, 'linq inbound: deferred event has no event id');
    await deps.countOutcome('malformed');
    return json({ outcome: 'malformed' });
  }

  return persistAndEnqueue(deps, opened.rawBody, parsed, eventId, now);
}

/**
 * Store one Linq delivery and enqueue its turn. The production webhook and the
 * production probe both call this, so both write the same `linq_inbound_events`
 * row the burst fold and the stale-yes read use. The turn runs later, on the
 * drain. This does not call `routeInboundText`.
 */
export async function enqueuePersistedLinqInbound(
  deps: AcknowledgeLinqDeps,
  rawBody: string,
  now: Date,
): Promise<Response> {
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    deps.log.error({ outcome: 'malformed' }, 'linq inbound: deferred event is not JSON');
    await deps.countOutcome('malformed');
    return json({ outcome: 'malformed' }, 400);
  }
  const parsed = parseLinqWebhook(payload, now);
  if (!DEFERRED.has(parsed.kind)) {
    deps.log.error({ outcome: 'not_a_message' }, 'linq inbound: deferred event is not a message');
    await deps.countOutcome('malformed');
    return json({ outcome: 'malformed' }, 400);
  }
  const eventId = eventIdOf(payload, null);
  if (!eventId) {
    deps.log.error({ outcome: 'malformed' }, 'linq inbound: deferred event has no event id');
    await deps.countOutcome('malformed');
    return json({ outcome: 'malformed' }, 400);
  }
  return persistAndEnqueue(deps, rawBody, parsed, eventId, now);
}

async function persistAndEnqueue(
  deps: AcknowledgeLinqDeps & GateDeps,
  rawBody: string,
  parsed: LinqParsedWebhook,
  eventId: string,
  now: Date,
): Promise<Response> {
  const inserted = await deps.database
    .insert(schema.linqInboundEvents)
    .values({
      eventId,
      providerMessageId: linqProviderMessageId(parsed),
      senderPhoneHash: senderHash(parsed),
      bodyEncrypted: encryptString(rawBody),
    })
    .onConflictDoNothing({ target: schema.linqInboundEvents.eventId })
    .returning({
      id: schema.linqInboundEvents.id,
      enqueuedAt: schema.linqInboundEvents.enqueuedAt,
    });

  const won = inserted[0];
  const existing = won ?? (await readLinqInboundEvent(deps.database, eventId));
  if (!existing) {
    deps.log.error({ outcome: 'enqueue_failed' }, 'linq inbound: event row missing after insert');
    await deps.countOutcome('enqueue_failed');
    return json({ outcome: 'enqueue_failed' }, 500);
  }
  if (existing.enqueuedAt) {
    deps.log.info({ outcome: 'duplicate' }, 'linq inbound: delivery already queued');
    await deps.countOutcome('duplicate');
    return json({ outcome: 'duplicate' });
  }

  const providerMessageId = linqProviderMessageId(parsed);
  const gateDeploymentId = gateDeploymentIdFor(providerMessageId);
  if (gateDeploymentUnset(providerMessageId)) {
    deps.log.error(
      { outcome: 'gate_deployment_unset' },
      'linq inbound: prod gate canary has no deployment id',
    );
  }
  const job: LinqIntakeEnqueue = {
    id: existing.id,
    eventId,
    receivedAt: now.toISOString(),
    singletonKey: linqIntakeSingletonKey(senderHash(parsed), eventId),
    ...(gateDeploymentId ? { gateDeploymentId } : {}),
  };
  try {
    await deps.enqueueIntake(job);
  } catch (err) {
    deps.log.error(
      { outcome: 'enqueue_failed', err: err instanceof Error ? err.name : 'unknown' },
      'linq inbound: intake turn was not enqueued',
    );
    await deps.countOutcome('enqueue_failed');
    return json({ outcome: 'enqueue_failed' }, 500);
  }

  await markLinqIntakeEnqueued(deps.database, eventId, now);
  deps.log.info({ outcome: 'queued' }, 'linq inbound: turn queued');
  return json({ outcome: 'queued' });
}
