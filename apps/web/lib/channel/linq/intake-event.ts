import { type Database, schema } from '@hale/db';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { LinqParsedWebhook } from './payload';

/**
 * How long an unfinished Linq event keeps the first-reply sweep off the text.
 * The queue's own retries (retryLimit 8, backoff from 15s) finish inside this
 * window. After it, a row whose dead-letter close never landed stops blocking
 * the sweep. The sweep still honours quiet hours and opt-out.
 */
export const LINQ_INTAKE_DRAIN_OWNS_MS = 3 * 60 * 60 * 1000;

/** The provider id the intake claim and the first-reply sweep key on.
 * The location fallback matches the door's own id for a share with no event id. */
export function linqProviderMessageId(parsed: LinqParsedWebhook): string | null {
  if (parsed.kind === 'message' || parsed.kind === 'group') return parsed.message.messageId;
  if (parsed.kind === 'location') {
    return (
      parsed.location.eventId ??
      `location:${parsed.location.chatId}:${parsed.location.beganAt ?? 'open'}`
    );
  }
  if (parsed.kind === 'signal') return parsed.signal.messageId;
  return null;
}

/** A handle the singleton key can hash. Not logged. */
export function linqSenderHandle(parsed: LinqParsedWebhook): string | null {
  if (parsed.kind === 'message' || parsed.kind === 'group') return parsed.message.senderHandle;
  if (parsed.kind === 'location') return parsed.location.sharedBy;
  if (parsed.kind === 'signal') {
    return (
      parsed.signal.senderHandle ?? parsed.signal.participantHandle ?? parsed.signal.actorHandle
    );
  }
  return null;
}

export async function readLinqInboundEvent(database: Database, eventId: string) {
  const [row] = await database
    .select()
    .from(schema.linqInboundEvents)
    .where(eq(schema.linqInboundEvents.eventId, eventId))
    .limit(1);
  return row ?? null;
}

export async function markLinqIntakeEnqueued(
  database: Database,
  eventId: string,
  at: Date,
): Promise<void> {
  await database
    .update(schema.linqInboundEvents)
    .set({ enqueuedAt: at })
    .where(
      and(
        eq(schema.linqInboundEvents.eventId, eventId),
        isNull(schema.linqInboundEvents.enqueuedAt),
      ),
    );
}

export async function markLinqIntakeAttempted(
  database: Database,
  eventId: string,
  at: Date,
): Promise<void> {
  await database
    .update(schema.linqInboundEvents)
    .set({ attemptedAt: at })
    .where(eq(schema.linqInboundEvents.eventId, eventId));
}

/** The turn is done, or its retries are. The body is cleared with it. */
export async function finishLinqIntakeEvent(
  database: Database,
  eventId: string,
  at: Date,
): Promise<void> {
  await database
    .update(schema.linqInboundEvents)
    .set({ finishedAt: at, bodyEncrypted: null })
    .where(eq(schema.linqInboundEvents.eventId, eventId));
}

/**
 * True while the drain still owns this text: the event is unfinished and was
 * stored inside {@link LINQ_INTAKE_DRAIN_OWNS_MS}. The first-reply sweep must
 * not also answer it.
 */
export async function linqDrainOwnsProviderMessage(
  database: Database,
  providerMessageId: string,
  now: Date,
): Promise<boolean> {
  const horizon = new Date(now.getTime() - LINQ_INTAKE_DRAIN_OWNS_MS);
  const [row] = await database
    .select({ id: schema.linqInboundEvents.id })
    .from(schema.linqInboundEvents)
    .where(
      and(
        eq(schema.linqInboundEvents.providerMessageId, providerMessageId),
        isNull(schema.linqInboundEvents.finishedAt),
        gt(schema.linqInboundEvents.createdAt, horizon),
      ),
    )
    .limit(1);
  return row !== undefined;
}
