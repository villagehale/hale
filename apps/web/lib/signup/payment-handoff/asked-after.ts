import { type Database, type PaymentAttempt, schema } from '@hale/db';
import { and, desc, eq, gt, inArray, like, or } from 'drizzle-orm';

/** Plan-notice dedupe key. Same string as `PLAN_NOTICE_TEMPLATE` in plan/notice.ts. */
const PLAN_NOTICE_TEMPLATE = 'signup_plan_notice';

/**
 * A different live offer was shown after this handoff's last message to the parent.
 * Both times are `channel_messages.send_recorded_at` (offer `lastAskedAt` is that
 * clock). Unknown handoff time does not count as after: the handoff keeps the turn
 * until a later offer send is on the ledger.
 */
export async function differentOfferAskedAfterHandoff(
  database: Database,
  input: { attempt: PaymentAttempt; offerIds: readonly string[] },
): Promise<boolean> {
  const offerIds = [...new Set(input.offerIds)].filter((id) => id !== input.attempt.offerId);
  if (offerIds.length === 0) return false;
  const handoffAt = await handoffLastMessagedAt(database, input.attempt);
  if (!handoffAt) return false;
  const offers = schema.authorizedSignupOffers;
  const rows = await database
    .select({ lastAskedAt: offers.lastAskedAt })
    .from(offers)
    .where(
      and(
        eq(offers.familyId, input.attempt.familyId),
        eq(offers.parentUserId, input.attempt.parentUserId),
        inArray(offers.id, offerIds),
      ),
    );
  return rows.some(
    (row) => row.lastAskedAt !== null && row.lastAskedAt.getTime() > handoffAt.getTime(),
  );
}

/**
 * When this handoff last reached the parent, on the send-recorded clock.
 * Nudges and later payment notices use `payment-handoff:<id>:`. The plan-lane
 * pay link is the offer's plan notice, and a later text about that same offer
 * updates its `lastAskedAt`.
 */
async function handoffLastMessagedAt(
  database: Database,
  attempt: PaymentAttempt,
): Promise<Date | null> {
  const times: number[] = [];
  const messages = schema.channelMessages;
  const handoffRows = await database
    .select({ at: messages.sendRecordedAt })
    .from(messages)
    .where(
      and(
        eq(messages.familyId, attempt.familyId),
        eq(messages.parentUserId, attempt.parentUserId),
        eq(messages.direction, 'out'),
        like(messages.dedupeKey, `payment-handoff:${attempt.id}:%`),
      ),
    );
  for (const row of handoffRows) {
    if (row.at) times.push(row.at.getTime());
  }
  if (attempt.offerId) {
    const noticeRows = await database
      .select({ at: messages.sendRecordedAt })
      .from(messages)
      .where(
        and(
          eq(messages.familyId, attempt.familyId),
          eq(messages.parentUserId, attempt.parentUserId),
          or(
            eq(messages.dedupeKey, `${PLAN_NOTICE_TEMPLATE}:${attempt.offerId}`),
            like(messages.dedupeKey, `${PLAN_NOTICE_TEMPLATE}:${attempt.offerId}:%`),
          ),
        ),
      );
    for (const notice of noticeRows) {
      if (notice.at && notice.at.getTime() >= attempt.createdAt.getTime()) {
        times.push(notice.at.getTime());
      }
    }
    const [offer] = await database
      .select({ lastAskedAt: schema.authorizedSignupOffers.lastAskedAt })
      .from(schema.authorizedSignupOffers)
      .where(
        and(
          eq(schema.authorizedSignupOffers.id, attempt.offerId),
          eq(schema.authorizedSignupOffers.familyId, attempt.familyId),
        ),
      )
      .limit(1);
    if (offer?.lastAskedAt && offer.lastAskedAt.getTime() >= attempt.createdAt.getTime()) {
      times.push(offer.lastAskedAt.getTime());
    }
  }
  if (times.length === 0) return null;
  return new Date(Math.max(...times));
}

function mentionsProgram(body: string, program: string): boolean {
  const hay = body.toLowerCase();
  const label = program.trim().toLowerCase();
  if (label !== '' && hay.includes(label)) return true;
  const head = label.split(/\s+-\s+/)[0]?.trim() ?? '';
  return head.length >= 4 && hay.includes(head);
}

/**
 * The parent moved on to another class after this handoff. A later "send me the
 * registration page" is about that class, not this handoff's page. The current
 * text still belongs to the handoff when it names this program.
 */
export async function laterClassAfterHandoff(
  database: Database,
  input: { attempt: PaymentAttempt; body: string; now: Date },
): Promise<boolean> {
  const program = input.attempt.programLabel?.trim() ?? '';
  if (program === '' || mentionsProgram(input.body, program)) return false;
  const since = (await handoffLastMessagedAt(database, input.attempt)) ?? input.attempt.createdAt;
  const messages = schema.channelMessages;
  const rows = await database
    .select({
      id: messages.id,
      body: messages.body,
      sentAt: messages.sentAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.familyId, input.attempt.familyId),
        eq(messages.parentUserId, input.attempt.parentUserId),
        eq(messages.direction, 'in'),
        eq(messages.inGroup, false),
        gt(messages.sentAt, since),
      ),
    )
    .orderBy(desc(messages.sentAt));
  for (const row of rows) {
    if (row.sentAt && row.sentAt.getTime() >= input.now.getTime()) continue;
    const text = row.body ?? '';
    if (mentionsProgram(text, program)) return false;
    if (/\bclass\b/i.test(text)) return true;
  }
  return false;
}
