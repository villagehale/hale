import { type Database, schema } from '@hale/db';
import { and, eq, sql } from 'drizzle-orm';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { readParentLanguage } from '~/lib/channel/parent-language';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { pageOps } from '~/lib/monitoring/failure-page';
import type { RegistrationPageFetch } from '~/lib/registration/page';
import { createRegistrationPageBytesFetch } from '~/lib/registration/page';
import { classifyAddressControls } from '../auto-registration/address-read';
import { prepareAutoFill } from '../auto-registration/fill';
import { autoRegistrationEnabled } from '../auto-registration/flag';
import { FIELD_DECISION_PHASE, fieldDecisionHoldState } from '../auto-registration/flow';
import { decideRegistrationLane } from '../auto-registration/lane';
import { defaultAskClient, writeFieldAsk } from '../auto-registration/parent-ask';
import type { ParkedOffer } from '../auto-registration/persist';
import {
  FIELD_DECISION_FALLBACK_MS,
  FIELD_DECISION_LEASE_MS,
  claimFieldDecision,
  clearFieldDecisionHold,
  fieldDecisionStillHeld,
  releaseFieldDecisionClaim,
  savePersistedAuto,
} from '../auto-registration/persist';
import { readParentAddress } from '../auto-registration/profile';
import { browserUseSignupPaymentEnabled } from '../browser-use/flag';
import { deliverSignupBubbles } from '../deliver-bubbles';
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
  if (
    !(await fieldDecisionStillHeld(database, { offerId: plan.offerId, familyId: input.familyId }))
  ) {
    return planTakenBackDuringDecision();
  }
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
  if (
    !(await fieldDecisionStillHeld(database, { offerId: plan.offerId, familyId: input.familyId }))
  ) {
    return planTakenBackDuringDecision();
  }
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
  if (
    !(await fieldDecisionStillHeld(database, { offerId: plan.offerId, familyId: input.familyId }))
  ) {
    return planTakenBackDuringDecision();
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

function planTakenBackDuringDecision(): SignupRunResult {
  return {
    claimed: true,
    outcome: 'plan_cancelled',
    reply: null,
    deliverOnThread: false,
  };
}

/**
 * Claim the open field decision, then ask or leave the approved confirmation
 * for the caller. A second turn that loses the claim sends nothing.
 */
export async function decideFieldsAfterClaim(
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
): Promise<SignupRunResult | 'no_field' | 'busy'> {
  if (
    !(await claimFieldDecision(database, {
      offerId: plan.offerId,
      familyId: input.familyId,
      now: input.now,
    }))
  ) {
    return 'busy';
  }
  try {
    const asked = await fieldAskAfterPlanYes(database, input, plan, deps);
    if (asked?.unsent) {
      await releaseFieldDecisionClaim(database, {
        offerId: plan.offerId,
        familyId: input.familyId,
        now: input.now,
      });
    }
    return asked ?? 'no_field';
  } catch (err) {
    await releaseFieldDecisionClaim(database, {
      offerId: plan.offerId,
      familyId: input.familyId,
      now: input.now,
    });
    throw err;
  }
}

/**
 * A yes that died after approval leaves the hold. The sweep finishes it once
 * the claim is free and the hold is old enough that the yes turn is not still
 * deciding.
 */
export async function finishStaleFieldDecisions(
  database: Database,
  input: { now: Date },
  deps: {
    fetchRegistrationPage?: (url: string) => Promise<RegistrationPageFetch>;
    fieldAskWrite?: typeof writeFieldAsk;
    planWriter?: PlanReplyWriter;
    transport?: ChannelTransport | null;
  },
): Promise<number> {
  if (!autoRegistrationEnabled()) return 0;
  const offers = schema.authorizedSignupOffers;
  const fallbackBefore = new Date(input.now.getTime() - FIELD_DECISION_FALLBACK_MS);
  const staleClaimBefore = new Date(input.now.getTime() - FIELD_DECISION_LEASE_MS).toISOString();
  const rows = await database
    .select({
      id: offers.id,
      familyId: offers.familyId,
      childId: offers.childId,
      parentUserId: offers.parentUserId,
      registrationUrl: offers.registrationUrl,
      providerHost: offers.providerHost,
      activityKey: offers.activityKey,
      activityLabel: offers.activityLabel,
      planOpensAt: offers.planOpensAt,
      approvedPriceCents: offers.approvedPriceCents,
      sessions: offers.sessions,
      authorizingMessageId: offers.authorizingMessageId,
    })
    .from(offers)
    .where(
      and(
        eq(offers.status, 'planned'),
        sql`${offers.autoRegistration}->>'phase' = ${FIELD_DECISION_PHASE}`,
        sql`(
          (
            ${offers.autoRegistration}->>'fieldDecisionClaimedAt' is null
            and ${offers.planApprovedAt} <= ${fallbackBefore.toISOString()}::timestamptz
          )
          or ${offers.autoRegistration}->>'fieldDecisionClaimedAt' < ${staleClaimBefore}
        )`,
      ),
    );
  let finished = 0;
  for (const row of rows) {
    const turn: SignupRunInput = {
      familyId: row.familyId,
      parentUserId: row.parentUserId,
      body: '',
      inboundChannelMessageId: row.authorizingMessageId,
      existingThread: true,
      now: input.now,
    };
    const decided = await decideFieldsAfterClaim(
      database,
      turn,
      {
        offerId: row.id,
        childId: row.childId,
        activityKey: row.activityKey,
        providerHost: row.providerHost,
        registrationUrl: row.registrationUrl,
      },
      deps,
    );
    if (decided === 'busy') continue;
    if (decided !== 'no_field' && decided.outcome === 'plan_cancelled') continue;
    const reply =
      decided === 'no_field'
        ? await sendApprovedAfterLastField(
            database,
            {
              familyId: row.familyId,
              parentUserId: row.parentUserId,
              now: input.now,
              ...(deps.planWriter ? { planWriter: deps.planWriter } : {}),
            },
            {
              offerId: row.id,
              childId: row.childId,
              parentUserId: row.parentUserId,
              registrationUrl: row.registrationUrl,
              providerHost: row.providerHost,
              activityKey: row.activityKey,
              activityLabel: row.activityLabel,
              authorizingMessageId: row.authorizingMessageId,
              authorizedSessionId: null,
              planOpensAt: row.planOpensAt,
              approvedPriceCents: row.approvedPriceCents,
              sessions: row.sessions,
              persisted: { state: fieldDecisionHoldState(), required: [] },
            },
          )
        : decided;
    if (reply.unsent || !reply.reply) {
      if (decided === 'no_field' && !reply.unsent) {
        await clearFieldDecisionHold(database, {
          offerId: row.id,
          familyId: row.familyId,
          now: input.now,
        });
      } else {
        await reopenFieldDecisionHold(database, row.id, row.familyId, input.now);
      }
      continue;
    }
    if (!deps.transport) {
      console.warn(
        { absent: 'transport', offerId: row.id },
        'signup plans: field decision finished with no door to tell the parent',
      );
      await reopenFieldDecisionHold(database, row.id, row.familyId, input.now);
      continue;
    }
    const sent = await deliverSignupBubbles(database, deps.transport, {
      familyId: row.familyId,
      parentUserId: row.parentUserId,
      bubbles: [reply.reply],
      dedupeKey: `field-decision:${row.id}`,
      now: input.now,
    });
    if (sent !== 'sent') {
      await reopenFieldDecisionHold(database, row.id, row.familyId, input.now);
      continue;
    }
    if (decided === 'no_field') {
      await clearFieldDecisionHold(database, {
        offerId: row.id,
        familyId: row.familyId,
        now: input.now,
      });
    }
    finished += 1;
  }
  return finished;
}

/** Puts a decision back on hold when the parent was not told. */
async function reopenFieldDecisionHold(
  database: Database,
  offerId: string,
  familyId: string,
  now: Date,
): Promise<void> {
  const offers = schema.authorizedSignupOffers;
  await database
    .update(offers)
    .set({
      autoRegistration: sql`(jsonb_set(coalesce(${offers.autoRegistration}, '{}'::jsonb), '{phase}', ${JSON.stringify(FIELD_DECISION_PHASE)}::jsonb, true)) - 'fieldDecisionClaimedAt'`,
      updatedAt: now,
    })
    .where(
      and(eq(offers.id, offerId), eq(offers.familyId, familyId), eq(offers.status, 'planned')),
    );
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
