import { type Database, schema } from '@hale/db';
import { and, desc, eq, gte, isNotNull, like, lte } from 'drizzle-orm';
import { linqInboundConfigured, linqWebhookSecret } from '~/lib/channel/linq/config';
import { LINQ_WEBHOOK_VERSION, signLinqWebhook } from '~/lib/channel/linq/signature';
import { appBaseUrl } from '~/lib/cron/email-compliance';
import type { OpsPager } from '~/lib/monitoring/failure-page';
import { coachPathCanaryEnabled, coachPathReplyProblem } from './coach-path';
import {
  CANARY_ANSWERED_ACTION,
  CANARY_BODY,
  CANARY_CHAT_ID_PREFIX,
  CANARY_PHONE_E164,
  canaryChannel,
} from './config';
import { seedCanaryHousehold } from './seed';

/**
 * THE WRITE SIDE — one synthetic turn every ten minutes, and a verdict on the
 * previous one.
 *
 * The read-side lane (deadman.ts) watches REAL turns, and the night the drain
 * handler threw for six hours had ninety-eight minutes with nobody texting. So
 * this posts a Linq-signed inbound to the REAL webhook — the route shell,
 * its failure boundary, the signature contract, the ledger insert, the
 * enqueue, the after() drain kick, the whole router graph — and then asserts
 * the FAR-SIDE ARTIFACT of the previous tick. Never this tick's HTTP status:
 * the door answers 200 for every authentic request by design, so its response
 * proves only that the door is up.
 *
 * Nothing here is swallowed. A failed tick pages #ops at once through the pager
 * (VIL-602: a thrown error is a log line, and a log line pages nobody), one page per
 * hour, naming the stage it failed at. Then it throws on: `cronRoute` stamps the dead-man
 * ledger only when the handler RETURNS, so `inbound-canary` still reads stale at
 * 2×600+900 = 2100s and the off-Vercel check pages too.
 */

export interface InboundCanaryDeps {
  database: Database;
  /** The injector. Non-nullable (rule #11): a canary that could be built
   * without a way to post is a monitor that silently monitors nothing. */
  fetch: typeof globalThis.fetch;
  now: () => Date;
  /** Non-nullable (rule #11): a canary that fails with no way to page is a log line. */
  pager: OpsPager;
}

/** Where a tick failed. The same closed list the `inbound_canary_failed` page carries. */
export type InboundCanaryStage =
  | 'not_configured'
  | 'household'
  | 'injection'
  | 'not_landed'
  | 'never_answered';

/** A tick that failed at a known stage. Anything else that throws pages as `unexpected`. */
export class InboundCanaryFailure extends Error {
  override name = 'InboundCanaryFailure';
  constructor(
    readonly stage: InboundCanaryStage,
    message: string,
  ) {
    super(message);
  }
}

/** Marks a `channel_messages` row as this cron's own, for the verify read. */
export const CANARY_SID_PREFIX = 'hale-canary-';

/** Bounded well inside the route's maxDuration, so a hung door still throws. */
const INJECTION_TIMEOUT_MS = 10_000;

/**
 * The window the PREVIOUS tick's row must fall in, by TIME rather than by slot
 * arithmetic: a `9-59/10` fire sits sixty seconds from its slot boundary and
 * Vercel lag skips slots, so a floor(now/period) key is the "a cron is a SLOT"
 * landmine wearing a different hat. Two minutes covers the async kick;
 * twenty-two covers two ticks plus lag.
 */
const VERIFY_NOT_AFTER_MS = 2 * 60_000;
export const VERIFY_NOT_BEFORE_MS = 22 * 60_000;

/**
 * Minute-truncated, so two invocations inside one minute collide on
 * `channel_messages_inbound_provider_msg_uniq` and the second is answered
 * 'duplicate' rather than becoming a second turn.
 */
function canarySid(now: Date): string {
  const minute = new Date(now);
  minute.setSeconds(0, 0);
  return `${CANARY_SID_PREFIX}${minute.toISOString()}`;
}

async function inject(deps: InboundCanaryDeps, now: Date): Promise<void> {
  const secret = linqWebhookSecret();
  if (!secret) throw new InboundCanaryFailure('not_configured', 'inbound canary: not configured');
  const url = `${appBaseUrl()}/api/channels/linq/inbound?version=${LINQ_WEBHOOK_VERSION}`;
  const messageId = canarySid(now);
  const rawBody = JSON.stringify({
    webhook_version: LINQ_WEBHOOK_VERSION,
    event_type: 'message.received',
    data: {
      id: messageId,
      direction: 'inbound',
      sent_at: now.toISOString(),
      sender_handle: { handle: CANARY_PHONE_E164, is_me: false },
      chat: { id: `${CANARY_CHAT_ID_PREFIX}${messageId}`, is_group: false },
      parts: [{ type: 'text', value: CANARY_BODY }],
    },
  });
  const webhookId = `evt_${messageId}`;
  const timestamp = String(Math.floor(now.getTime() / 1000));

  const response = await deps.fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'webhook-id': webhookId,
      'webhook-timestamp': timestamp,
      'webhook-signature': signLinqWebhook({
        secret,
        webhookId,
        timestamp,
        rawBody,
      }),
    },
    body: rawBody,
    signal: AbortSignal.timeout(INJECTION_TIMEOUT_MS),
  });

  if (!response.ok) {
    // 503 is linq_not_configured, 403 is a signature the door will not accept —
    // either way the webhook is the thing to look at, and the status says which.
    throw new InboundCanaryFailure(
      'injection',
      `inbound canary: the door refused the injection (${response.status})`,
    );
  }
}

async function verifyPreviousTick(database: Database, familyId: string, now: Date): Promise<void> {
  const [prior] = await database
    .select({ id: schema.channelMessages.id, sentAt: schema.channelMessages.sentAt })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, familyId),
        eq(schema.channelMessages.direction, 'in'),
        like(schema.channelMessages.providerMessageId, `${CANARY_SID_PREFIX}%`),
        isNotNull(schema.channelMessages.sentAt),
        gte(schema.channelMessages.sentAt, new Date(now.getTime() - VERIFY_NOT_BEFORE_MS)),
        lte(schema.channelMessages.sentAt, new Date(now.getTime() - VERIFY_NOT_AFTER_MS)),
      ),
    )
    .orderBy(desc(schema.channelMessages.sentAt))
    .limit(1);

  if (!prior?.sentAt) {
    throw new InboundCanaryFailure(
      'not_landed',
      'inbound canary: no injection in the last 22 minutes landed as an inbound row — the door, the signature, or the canary channel is broken',
    );
  }

  if (coachPathCanaryEnabled()) {
    const [reply] = await database
      .select({ body: schema.channelMessages.body })
      .from(schema.channelMessages)
      .where(
        and(
          eq(schema.channelMessages.familyId, familyId),
          eq(schema.channelMessages.direction, 'out'),
          gte(schema.channelMessages.createdAt, prior.sentAt),
        ),
      )
      .orderBy(desc(schema.channelMessages.createdAt))
      .limit(1);
    const problem = coachPathReplyProblem(reply?.body);
    if (problem === 'apology') {
      throw new InboundCanaryFailure(
        'never_answered',
        'inbound canary: the coach path sent the failure apology',
      );
    }
    if (problem === 'empty') {
      throw new InboundCanaryFailure(
        'never_answered',
        'inbound canary: the coach path produced no model reply',
      );
    }
    return;
  }

  const [answered] = await database
    .select({ id: schema.auditLog.id })
    .from(schema.auditLog)
    .where(
      and(
        // family_id + occurred_at leads audit_log's only index.
        eq(schema.auditLog.familyId, familyId),
        gte(schema.auditLog.occurredAt, prior.sentAt),
        eq(schema.auditLog.actionTaken, CANARY_ANSWERED_ACTION),
        eq(schema.auditLog.targetTable, 'channel_messages'),
        eq(schema.auditLog.targetId, prior.id),
      ),
    )
    .limit(1);

  if (!answered) {
    throw new InboundCanaryFailure(
      'never_answered',
      `inbound canary: the turn recorded at ${prior.sentAt.toISOString()} was never answered — the drain handler or the router is failing`,
    );
  }
}

/**
 * Order matters, and every step of it is a fail-closed decision:
 *
 *   1. Linq inbound config, or the signature cannot be computed at all.
 *   2. THE HOUSEHOLD, before anything is posted. Missing → seed (idempotent).
 *      Inactive/revoked → throw (never auto-reactivate). An unknown `From`
 *      reaches intake and would text +1 437-555-0100 every tick; refusing
 *      here is the difference between a monitor that pages and one that spams.
 *   3. INJECT, then
 *   4. VERIFY THE PREVIOUS TICK — in that order, so a broken lane keeps being
 *      probed and the alarm clears itself on the tick after a fix lands.
 *
 * Whatever throws pages #ops with its stage, then throws on.
 */
export async function runInboundCanary(deps: InboundCanaryDeps): Promise<void> {
  try {
    await runTick(deps);
  } catch (err) {
    const stage = err instanceof InboundCanaryFailure ? err.stage : 'unexpected';
    await deps.pager.page({ site: 'inbound_canary_failed', facts: { stage } });
    throw err;
  }
}

async function runTick(deps: InboundCanaryDeps): Promise<void> {
  if (!linqInboundConfigured()) {
    throw new InboundCanaryFailure('not_configured', 'inbound canary: not configured');
  }

  // Self-heal after a roster wipe: the canary household is data, not schema, and
  // a hard-delete of test families can take it with them. Seed is idempotent and
  // refuse-closed on inactive — we never re-activate a revoked channel here.
  let household = await canaryChannel(deps.database);
  if (!household) {
    const seeded = await seedCanaryHousehold(deps.database);
    if (seeded.status === 'inactive') {
      throw new InboundCanaryFailure(
        'household',
        `inbound canary: household inactive on family ${seeded.familyId} — re-activate deliberately`,
      );
    }
    household = await canaryChannel(deps.database);
    if (!household) {
      throw new InboundCanaryFailure('household', 'inbound canary: household not seeded');
    }
  }

  const now = deps.now();
  await inject(deps, now);
  await verifyPreviousTick(deps.database, household.familyId, now);
}
