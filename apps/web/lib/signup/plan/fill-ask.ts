import { type Database, schema } from '@hale/db';
import { and, eq, sql } from 'drizzle-orm';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { pageOps } from '~/lib/monitoring/failure-page';
import type { RegistrationPageFetch } from '~/lib/registration/page';
import { createRegistrationPageBytesFetch } from '~/lib/registration/page';
import { classifyAddressControls } from '../auto-registration/address-read';
import { prepareAutoFill } from '../auto-registration/fill';
import { autoRegistrationEnabled } from '../auto-registration/flag';
import { decideRegistrationLane } from '../auto-registration/lane';
import { defaultAskClient, writeFieldAsk } from '../auto-registration/parent-ask';
import type { ParkedOffer } from '../auto-registration/persist';
import { savePersistedAuto } from '../auto-registration/persist';
import { readParentAddress } from '../auto-registration/profile';
import { browserUseSignupPaymentEnabled } from '../browser-use/flag';
import type { SignupRunInput, SignupRunResult } from '../run';
import { noticeOpensAt } from './open-clock';
import type { ConversablePlan } from './store';
import { writePlanAudit } from './store';
import { planReplyMode } from './towns';
import { type PlanReplyWriter, createPlanReplyWriter, withActivityLabel } from './writer';

/**
 * After a plan yes, a missing field is the only text. The starting confirmation
 * waits until the last needed answer is in. Auto-registration off keeps today's
 * approved reply. A walkthrough is left for the sweep, which already sends it.
 */
export async function fieldAskAfterPlanYes(
  database: Database,
  input: SignupRunInput,
  plan: Pick<
    ConversablePlan,
    'offerId' | 'childId' | 'activityKey' | 'providerHost' | 'registrationUrl'
  >,
  deps: {
    fetchRegistrationPage?: (url: string) => Promise<RegistrationPageFetch>;
    fieldAskWrite?: typeof writeFieldAsk;
  },
): Promise<SignupRunResult | null> {
  if (!autoRegistrationEnabled()) return null;
  const profile = await readParentAddress(database, input.familyId);
  const lane = await decideRegistrationLane({
    env: process.env,
    url: plan.registrationUrl,
    profile,
    fetchPage: deps.fetchRegistrationPage ?? createRegistrationPageBytesFetch(),
    classify: classifyAddressControls,
  });
  await writePlanAudit(database, {
    familyId: input.familyId,
    actor: input.parentUserId,
    offerId: plan.offerId,
    after: {
      step: 'auto_registration',
      lane: lane.kind,
      platform: lane.kind === 'auto' || lane.kind === 'walkthrough' ? lane.platform : null,
    },
  });
  if (lane.kind !== 'auto') return null;
  const prepared = await prepareAutoFill(database, {
    familyId: input.familyId,
    childId: plan.childId,
    parentUserId: input.parentUserId,
    html: lane.html,
    streetRequired: lane.streetRequired,
    alreadyApproved: true,
    state: null,
    messageId: input.inboundChannelMessageId,
    activityKey: plan.activityKey,
    providerHost: plan.providerHost,
    now: input.now,
    offerId: plan.offerId,
  });
  if (prepared.action !== 'ask') return null;
  const language = await readParentLanguage(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
  });
  const bubble = await (deps.fieldAskWrite ?? writeFieldAsk)(() => defaultAskClient(), {
    field: prepared.field,
    language,
    ...(prepared.label ? { label: prepared.label } : {}),
  });
  if (!bubble) {
    await pageOps(database, {
      site: 'registration_walkthrough_unwritten',
      facts: { reason: 'field_unwritten' },
      ref: plan.offerId,
    });
    // The hold stays. Parking with no question sent would leave the plan waiting
    // on an answer the parent was never asked for.
    return {
      claimed: true,
      outcome: 'awaiting_parent',
      reply: null,
      deliverOnThread: false,
      unsent: 'reply_unwritten',
    };
  }
  await savePersistedAuto(database, {
    offerId: plan.offerId,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    state: prepared.state,
    required: prepared.required,
    now: input.now,
    releaseClaim: true,
  });
  return {
    claimed: true,
    outcome: 'awaiting_parent',
    reply: bubble,
    deliverOnThread: true,
  };
}

async function claimApprovedMoment(
  database: Database,
  familyId: string,
  offerId: string,
  now: Date,
): Promise<boolean> {
  const offers = schema.authorizedSignupOffers;
  const rows = await database
    .update(offers)
    .set({
      autoRegistration: sql`coalesce(${offers.autoRegistration}, '{}'::jsonb) || '{"approvedMomentSent": true}'::jsonb`,
      updatedAt: now,
    })
    .where(
      and(
        eq(offers.id, offerId),
        eq(offers.familyId, familyId),
        sql`coalesce(${offers.autoRegistration}->>'approvedMomentSent', '') <> 'true'`,
      ),
    )
    .returning({ id: offers.id });
  return rows.length > 0;
}

async function releaseApprovedMoment(
  database: Database,
  familyId: string,
  offerId: string,
  now: Date,
): Promise<void> {
  const offers = schema.authorizedSignupOffers;
  await database
    .update(offers)
    .set({
      autoRegistration: sql`${offers.autoRegistration} - 'approvedMomentSent'`,
      updatedAt: now,
    })
    .where(and(eq(offers.id, offerId), eq(offers.familyId, familyId)));
}

async function approvedAlreadySent(
  database: Database,
  familyId: string,
  offerId: string,
): Promise<boolean> {
  const rows = await database
    .select({ after: schema.auditLog.after })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.familyId, familyId),
        eq(schema.auditLog.targetId, offerId),
        eq(schema.auditLog.actionTaken, 'authorized_signup_step'),
      ),
    );
  return rows.some((row) => {
    const after = row.after;
    if (!after || typeof after !== 'object') return false;
    const record = after as { step?: unknown; moment?: unknown; replied?: unknown };
    return record.step === 'plan_reply' && record.moment === 'approved' && record.replied === true;
  });
}

/**
 * The starting confirmation, once the last needed field is in. A retry that
 * already wrote this moment sends nothing.
 */
export async function sendApprovedAfterLastField(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    now: Date;
    planWriter?: PlanReplyWriter;
  },
  parked: ParkedOffer,
): Promise<SignupRunResult> {
  if (await approvedAlreadySent(database, input.familyId, parked.offerId)) {
    return {
      claimed: true,
      outcome: 'awaiting_parent',
      reply: null,
      deliverOnThread: false,
    };
  }
  if (!(await claimApprovedMoment(database, input.familyId, parked.offerId, input.now))) {
    return {
      claimed: true,
      outcome: 'awaiting_parent',
      reply: null,
      deliverOnThread: false,
    };
  }
  const [offer] = await database
    .select({
      planChoiceIds: schema.authorizedSignupOffers.planChoiceIds,
      planWaiverAccepted: schema.authorizedSignupOffers.planWaiverAccepted,
      planOpensAt: schema.authorizedSignupOffers.planOpensAt,
    })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, parked.offerId))
    .limit(1);
  const choices = offer?.planChoiceIds
    ? parked.sessions.filter((session) => offer.planChoiceIds?.includes(session.id))
    : parked.sessions;
  const facts = withActivityLabel(
    {
      moment: 'approved' as const,
      mode: planReplyMode(parked.registrationUrl),
      paymentEnabled: browserUseSignupPaymentEnabled(input.familyId),
      childFirstName: await childName(database, input.familyId, parked.childId),
      opensAt: noticeOpensAt(
        offer?.planOpensAt ?? parked.planOpensAt ?? input.now,
        await parentZone(database, input.parentUserId),
        parked.registrationUrl,
        parked.providerHost,
      ),
      sessions: choices.map((session) => ({
        label: session.label,
        startsAt: session.startsAt,
        endsAt: session.endsAt,
        priceCents: session.priceCents,
      })),
      maxPriceCents:
        parked.approvedPriceCents && parked.approvedPriceCents > 0
          ? parked.approvedPriceCents
          : null,
      waiverAccepted: offer?.planWaiverAccepted ?? null,
      question: null,
      refusal: null,
      run: null,
      language: await readParentLanguage(database, {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
      }),
    },
    parked.activityLabel,
  );
  const writer = input.planWriter ?? createPlanReplyWriter(() => resolveReplyClient(undefined));
  const text = await writer.write(facts);
  await writePlanAudit(database, {
    familyId: input.familyId,
    actor: input.parentUserId,
    offerId: parked.offerId,
    after: {
      step: 'plan_reply',
      moment: 'approved',
      refusal: null,
      replied: text !== null,
      boundBy: null,
    },
  });
  if (text === null) {
    await releaseApprovedMoment(database, input.familyId, parked.offerId, input.now);
    return {
      claimed: true,
      outcome: 'awaiting_parent',
      reply: null,
      deliverOnThread: false,
      unsent: 'reply_unwritten',
    };
  }
  return {
    claimed: true,
    outcome: 'plan_approved',
    reply: text,
    deliverOnThread: true,
  };
}

async function parentZone(database: Database, parentUserId: string): Promise<string> {
  const [user] = await database
    .select({ timezone: schema.users.timezone })
    .from(schema.users)
    .where(eq(schema.users.id, parentUserId))
    .limit(1);
  if (!user) throw new Error('a plan parent has no user row');
  return user.timezone;
}

async function childName(
  database: Database,
  familyId: string,
  childId: string,
): Promise<string | null> {
  const [child] = await database
    .select({ name: schema.children.name })
    .from(schema.children)
    .where(and(eq(schema.children.id, childId), eq(schema.children.familyId, familyId)))
    .limit(1);
  return child?.name ?? null;
}
