import { type Database, schema } from '@hale/db';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import type { SignupApprovalAskDraft, SignupApprovalAskFacts } from './approval-ask';
import { createSignupApprovalAskWriter } from './approval-ask';
import { authorizedSignupEnabled } from './flag';
import { deliverSignupApprovalNote, signupPlanPrepDepsFromEnv } from './plan/notice';

/**
 * VIL-927 · one reminder, then the ask lapses. Never a submit.
 *
 * A reply-by that has passed hands the offer back and sends the page once.
 * A reminder that is due, and has not gone, goes once. A send that fails
 * clears the claim so the next minute can try. A withheld number stays
 * claimed so the minute does not loop.
 */

export interface SignupApprovalClockResult {
  reminded: number;
  closed: number;
  withheld: number;
}

export async function runSignupApprovalClock(
  database: Database,
  deps: {
    now: Date;
    write: (facts: SignupApprovalAskFacts) => Promise<SignupApprovalAskDraft | null>;
    send: (input: {
      familyId: string;
      parentUserId: string;
      bubbles: readonly string[];
      link?: string | null;
      dedupeKey: string;
      now: Date;
      offerIds?: readonly string[];
      ask?: boolean;
    }) => Promise<'sent' | 'failed' | 'withheld'>;
  },
): Promise<SignupApprovalClockResult> {
  const offers = schema.authorizedSignupOffers;
  const rows = await database
    .select()
    .from(offers)
    .where(and(eq(offers.status, 'pending'), isNotNull(offers.replyBy)));
  const result: SignupApprovalClockResult = { reminded: 0, closed: 0, withheld: 0 };
  for (const row of rows) {
    if (!authorizedSignupEnabled(row.familyId)) continue;
    if (row.replyBy && row.replyBy.getTime() <= deps.now.getTime()) {
      const closed = await database
        .update(offers)
        .set({ status: 'handed_back', updatedAt: deps.now })
        .where(
          and(
            eq(offers.id, row.id),
            eq(offers.familyId, row.familyId),
            eq(offers.status, 'pending'),
          ),
        )
        .returning({ id: offers.id });
      if (closed.length === 0) continue;
      const sent = await tell(database, deps, row, 'closed', `signup-approval-closed:${row.id}`);
      if (sent === 'withheld') result.withheld += 1;
      result.closed += 1;
      continue;
    }
    if (!row.reminderAt || row.reminderAt.getTime() > deps.now.getTime() || row.remindedAt)
      continue;
    const claimed = await database
      .update(offers)
      .set({ remindedAt: deps.now, updatedAt: deps.now })
      .where(
        and(
          eq(offers.id, row.id),
          eq(offers.familyId, row.familyId),
          eq(offers.status, 'pending'),
          isNotNull(offers.reminderAt),
          isNull(offers.remindedAt),
        ),
      )
      .returning({ id: offers.id });
    if (claimed.length === 0) continue;
    const sent = await tell(
      database,
      deps,
      row,
      'remind',
      `signup-approval-remind:${row.id}`,
      true,
    );
    if (sent === 'failed') {
      await database
        .update(offers)
        .set({ remindedAt: null, updatedAt: deps.now })
        .where(
          and(
            eq(offers.id, row.id),
            eq(offers.familyId, row.familyId),
            eq(offers.remindedAt, deps.now),
          ),
        );
      continue;
    }
    if (sent === 'withheld') result.withheld += 1;
    else result.reminded += 1;
  }
  return result;
}

async function tell(
  database: Database,
  deps: Parameters<typeof runSignupApprovalClock>[1],
  row: typeof schema.authorizedSignupOffers.$inferSelect,
  moment: 'remind' | 'closed',
  dedupeKey: string,
  ask = false,
): Promise<'sent' | 'failed' | 'withheld' | 'unwritten'> {
  const [child] = await database
    .select({ name: schema.children.name })
    .from(schema.children)
    .where(and(eq(schema.children.id, row.childId), eq(schema.children.familyId, row.familyId)))
    .limit(1);
  const language = await readParentLanguage(database, {
    familyId: row.familyId,
    parentUserId: row.parentUserId,
  });
  const draft = await deps.write({
    moment,
    childFirstName: child?.name ?? null,
    activityLabel: row.activityLabel,
    sessions: row.sessions.map((session) => ({
      label: session.label,
      startsAt: session.startsAt,
      endsAt: session.endsAt,
      priceCents: session.priceCents,
      full: session.full,
    })),
    shownPriceCents: row.shownPriceCents,
    registrationUrl: row.registrationUrl,
    language,
    waitlist: false,
  });
  if (!draft) {
    console.info(
      { reason: 'approval_clock_unwritten', moment },
      'signup approval: clock wrote nothing',
    );
    return 'unwritten';
  }
  return deps.send({
    familyId: row.familyId,
    parentUserId: row.parentUserId,
    bubbles: draft.bubbles,
    link: draft.attachLink ? row.registrationUrl : null,
    dedupeKey,
    now: deps.now,
    offerIds: [row.id],
    ask,
  });
}

/** The minute cron's clock. The writer is the approval model. No number is a named withhold. */
export async function runProductionSignupApprovalClock(
  database: Database,
  now: Date,
): Promise<SignupApprovalClockResult> {
  const writer = createSignupApprovalAskWriter(() => resolveReplyClient(undefined));
  const { transport } = signupPlanPrepDepsFromEnv(database);
  return runSignupApprovalClock(database, {
    now,
    write: (facts) => writer.write(facts),
    send: (input) => deliverSignupApprovalNote(database, transport, input),
  });
}
