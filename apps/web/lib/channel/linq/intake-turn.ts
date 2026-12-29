import { type Database, schema } from '@hale/db';
import { and, eq, gt } from 'drizzle-orm';
import { loadOpenSession, transcriptAnsweredInbound } from '~/lib/channel/intake/session';
import {
  ownedTurnState,
  releaseIntakeTurn,
  releaseStaleUnfinishedClaim,
} from '~/lib/channel/intake/turn-claim';
import { normalizePhoneE164 } from '~/lib/channels/phone';
import { decryptString } from '~/lib/crypto/string-cipher';
import { handleLinqInboundRequest } from './inbound';
import {
  finishLinqIntakeEvent,
  linqProviderMessageId,
  linqSenderHandle,
  markLinqIntakeAttempted,
  readLinqInboundEvent,
} from './intake-event';
import type { LinqIntakeTurnJob } from './intake-job';
import { parseLinqWebhook } from './payload';

/**
 * VIL-945 — one persisted Linq delivery, run from the drain.
 *
 * A throw is the retry. pg-boss redelivers the same job id, and this function
 * releases an unanswered claim so the next attempt can take it. Nothing in
 * that path sends fixed copy: a turn that could not be written throws, and a
 * turn that already sent is finished without a second reply.
 */

export class LinqIntakeTurnDeferred extends Error {
  readonly reason: string;

  constructor(reason: string, options?: { cause?: unknown }) {
    super(
      `linq intake deferred: ${reason}`,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = 'LinqIntakeTurnDeferred';
    this.reason = reason;
  }
}

type LinqTurnDeps = Parameters<typeof handleLinqInboundRequest>[1];

const RETRY_OUTCOMES = new Set([
  'intake_unsent',
  'email_handle_unsent',
  'group_reminder_retry',
  'intake_running',
  'opt_out_reread',
]);

function identityOf(
  rawBody: string,
  now: Date,
): { phone: string | null; messageId: string | null } {
  try {
    const parsed = parseLinqWebhook(JSON.parse(rawBody), now);
    const handle = linqSenderHandle(parsed);
    const phone = handle ? normalizePhoneE164(handle) : null;
    return { phone, messageId: linqProviderMessageId(parsed) };
  } catch {
    return { phone: null, messageId: null };
  }
}

async function inboundWasAnswered(
  database: Database,
  session: NonNullable<Awaited<ReturnType<typeof loadOpenSession>>>,
  messageId: string,
): Promise<boolean> {
  if (transcriptAnsweredInbound(session.transcript, messageId)) return true;
  if (!session.familyId) return false;
  const rows = await database
    .select({
      familyId: schema.channelMessages.familyId,
      direction: schema.channelMessages.direction,
      providerMessageId: schema.channelMessages.providerMessageId,
      createdAt: schema.channelMessages.createdAt,
      signupConsumedAt: schema.channelMessages.signupConsumedAt,
    })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, session.familyId),
        eq(schema.channelMessages.direction, 'in'),
        eq(schema.channelMessages.providerMessageId, messageId),
      ),
    );
  const inbound = rows.find(
    (row) =>
      row.familyId === session.familyId &&
      row.direction === 'in' &&
      row.providerMessageId === messageId,
  );
  if (!inbound) return false;
  if (inbound.signupConsumedAt) return true;
  const [later] = await database
    .select({ id: schema.channelMessages.id })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, session.familyId),
        eq(schema.channelMessages.direction, 'out'),
        gt(schema.channelMessages.createdAt, inbound.createdAt),
      ),
    )
    .limit(1);
  return later != null;
}

async function replyAlreadyWent(
  database: Database,
  phone: string,
  messageId: string,
): Promise<boolean> {
  const session = await loadOpenSession(database, phone);
  return (
    session !== null &&
    session.lastProviderId === messageId &&
    (await inboundWasAnswered(database, session, messageId))
  );
}

/** A crash after the claim, before a reply, leaves completed_at NULL. The next
 * attempt has to be able to claim the same provider id again. Only a row past
 * its life: a takeover that just refreshed claimedAt keeps its row. */
async function releaseUnfinishedClaim(
  database: Database,
  messageId: string,
  now: Date,
): Promise<void> {
  await releaseStaleUnfinishedClaim(database, messageId, now);
}

/**
 * An unsent turn saves lastProviderId and completes its claim, which makes the
 * next delivery look like a duplicate and send nothing. Clear both when no
 * reply went out, so the retry writes the reply the model owes.
 */
async function reopenUnsentTurn(
  database: Database,
  phone: string,
  messageId: string,
  now: Date,
): Promise<void> {
  const session = await loadOpenSession(database, phone);
  if (!session || session.lastProviderId !== messageId) return;
  if (await inboundWasAnswered(database, session, messageId)) return;
  await database
    .update(schema.smsIntakeSessions)
    .set({ lastProviderId: null, updatedAt: now })
    .where(eq(schema.smsIntakeSessions.id, session.id));
  await releaseIntakeTurn(database, messageId);
}

async function outcomeOf(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { outcome?: unknown };
    return typeof body.outcome === 'string' ? body.outcome : '';
  } catch {
    return '';
  }
}

export async function runPersistedLinqIntake(
  database: Database,
  job: LinqIntakeTurnJob,
  deps: LinqTurnDeps,
): Promise<void> {
  const row = await readLinqInboundEvent(database, job.event_id);
  if (!row) throw new LinqIntakeTurnDeferred('event_missing');
  if (row.finishedAt) return;
  if (!row.bodyEncrypted) throw new LinqIntakeTurnDeferred('body_missing');

  const now = deps.now?.() ?? new Date();
  await markLinqIntakeAttempted(database, row.eventId, now);

  let rawBody: string;
  try {
    rawBody = decryptString(row.bodyEncrypted);
  } catch (err) {
    throw new LinqIntakeTurnDeferred('body_unreadable', { cause: err });
  }

  const identity = identityOf(rawBody, now);
  const messageId = identity.messageId ?? row.providerMessageId;
  const phone = identity.phone;
  if (phone && messageId && (await replyAlreadyWent(database, phone, messageId))) {
    await finishLinqIntakeEvent(database, row.eventId, now);
    return;
  }
  // A young lease is a turn that may still be running. Deleting it would let this
  // drain start a second one. A stale or missing claim is released so the door can
  // take the text. A finished claim stays: the door answers it as a duplicate.
  if (messageId && (await ownedTurnState(database, messageId, now)) !== 'running') {
    await releaseUnfinishedClaim(database, messageId, now);
  }
  if (phone && messageId) await reopenUnsentTurn(database, phone, messageId, now);

  let response: Response;
  try {
    // No answerBy. Linq is not waiting, so the bubble gap is the off-turn one.
    // The request is not read: the body was verified when the webhook acked.
    response = await handleLinqInboundRequest(new Request('https://inbound.invalid/linq'), deps, {
      rawBody,
    });
  } catch (err) {
    if (phone && messageId && (await replyAlreadyWent(database, phone, messageId))) {
      deps.log.error(
        { outcome: 'turn_threw_after_reply', err: err instanceof Error ? err.name : 'unknown' },
        'linq intake: the reply went out and a later step threw',
      );
      await finishLinqIntakeEvent(database, row.eventId, now);
      return;
    }
    if (messageId) await releaseUnfinishedClaim(database, messageId, now);
    throw new LinqIntakeTurnDeferred('turn_threw', { cause: err });
  }

  const outcome = await outcomeOf(response);
  if (response.status >= 500 || RETRY_OUTCOMES.has(outcome)) {
    if (messageId && outcome === 'intake_unsent') await releaseIntakeTurn(database, messageId);
    throw new LinqIntakeTurnDeferred(outcome || `http_${response.status}`);
  }
  if (
    outcome === 'duplicate' &&
    phone &&
    messageId &&
    !(await replyAlreadyWent(database, phone, messageId))
  ) {
    const session = await loadOpenSession(database, phone);
    if (session && !(await inboundWasAnswered(database, session, messageId))) {
      throw new LinqIntakeTurnDeferred('duplicate_unsent');
    }
  }
  await finishLinqIntakeEvent(database, row.eventId, now);
}
