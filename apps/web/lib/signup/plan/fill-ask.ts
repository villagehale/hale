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
  FIELD_DECISION_SWEEP_ATTEMPTS,
  claimFieldDecision,
  clearFieldDecisionHold,
  fieldDecisionAttempts,
  fieldDecisionBackoffMs,
  fieldDecisionPaged,
  fieldDecisionStillHeld,
  releaseFieldDecisionClaim,
  savePersistedAuto,
} from '../auto-registration/persist';
import { readParentAddress } from '../auto-registration/profile';
import { browserUseSignupPaymentEnabled } from '../browser-use/flag';
import { deliverSignupBubbles } from '../deliver-bubbles';
import type { SignupRunInput, SignupRunResult } from '../run';
import { markOffer } from '../store';
import { writerTerms } from '../terms/ask';
import { loadSignupTerms } from '../terms/store';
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
    await pageFieldDecisionOnce(database, {
      offerId: plan.offerId,
      familyId: input.familyId,
      now: input.now,
      reason: 'field_unwritten',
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
      autoRegistration: offers.autoRegistration,
    })
    .from(offers)
    .where(
      and(
        eq(offers.status, 'planned'),
        sql`${offers.autoRegistration}->>'phase' = ${FIELD_DECISION_PHASE}`,
        sql`(
          coalesce((${offers.autoRegistration}->>'fieldDecisionAttempts')::int, 0)
            >= ${FIELD_DECISION_SWEEP_ATTEMPTS}
          or (
            (
              ${offers.autoRegistration}->>'fieldDecisionRetryAt' is null
              or ${offers.autoRegistration}->>'fieldDecisionRetryAt' <= ${input.now.toISOString()}
            )
            and (
              (
                ${offers.autoRegistration}->>'fieldDecisionClaimedAt' is null
                and ${offers.planApprovedAt} <= ${fallbackBefore.toISOString()}::timestamptz
              )
              or ${offers.autoRegistration}->>'fieldDecisionClaimedAt' < ${staleClaimBefore}
            )
          )
        )`,
      ),
    );
  let finished = 0;
  for (const row of rows) {
    const attempts = fieldDecisionAttempts(row.autoRegistration);
    try {
      if (attempts >= FIELD_DECISION_SWEEP_ATTEMPTS) {
        await handBackFieldDecision(database, {
          offerId: row.id,
          familyId: row.familyId,
          parentUserId: row.parentUserId,
          now: input.now,
          attempts,
        });
        continue;
      }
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
      if (
        decided === 'no_field' &&
        !(await fieldDecisionStillHeld(database, { offerId: row.id, familyId: row.familyId }))
      ) {
        continue;
      }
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
          await noteFieldDecisionSweepFailure(database, {
            offerId: row.id,
            familyId: row.familyId,
            parentUserId: row.parentUserId,
            now: input.now,
            attempts,
            reason: reply.unsent ? 'field_unwritten' : 'send_failed',
          });
        }
        continue;
      }
      if (
        decided === 'no_field' &&
        !(await fieldDecisionStillHeld(database, { offerId: row.id, familyId: row.familyId }))
      ) {
        continue;
      }
      if (!deps.transport) {
        console.warn(
          { absent: 'transport', offerId: row.id },
          'signup plans: field decision finished with no door to tell the parent',
        );
        await noteFieldDecisionSweepFailure(database, {
          offerId: row.id,
          familyId: row.familyId,
          parentUserId: row.parentUserId,
          now: input.now,
          attempts,
          reason: 'transport_absent',
        });
        continue;
      }
      const sent = await deliverSignupBubbles(database, deps.transport, {
        familyId: row.familyId,
        parentUserId: row.parentUserId,
        bubbles: [reply.reply],
        dedupeKey: `field-decision:${row.id}`,
        now: input.now,
        ...(decided === 'no_field' && reply.outcome === 'plan_approved' && reply.offerId
          ? { approvedStartOfferId: reply.offerId }
          : {}),
      });
      if (sent !== 'sent') {
        await noteFieldDecisionSweepFailure(database, {
          offerId: row.id,
          familyId: row.familyId,
          parentUserId: row.parentUserId,
          now: input.now,
          attempts,
          reason: 'send_failed',
        });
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
    } catch (err) {
      // One hold must not stop the minute sweep. The throw is a failed attempt
      // under the same cap, so a hold that keeps throwing is handed back.
      console.warn(
        { offerId: row.id, reason: err instanceof Error ? err.name : 'unknown' },
        'signup plans: field decision sweep failed for one hold',
      );
      try {
        await noteFieldDecisionSweepFailure(database, {
          offerId: row.id,
          familyId: row.familyId,
          parentUserId: row.parentUserId,
          now: input.now,
          attempts,
          reason: 'field_unwritten',
        });
      } catch (noteErr) {
        console.warn(
          {
            offerId: row.id,
            reason: noteErr instanceof Error ? noteErr.name : 'unknown',
          },
          'signup plans: field decision sweep could not record the failed attempt',
        );
      }
    }
  }
  return finished;
}

/** Pages ops once for this hold. Later retries do not page again. */
async function pageFieldDecisionOnce(
  database: Database,
  input: {
    offerId: string;
    familyId: string;
    now: Date;
    reason: 'field_unwritten' | 'send_failed' | 'transport_absent';
  },
): Promise<void> {
  const offers = schema.authorizedSignupOffers;
  const [row] = await database
    .select({ autoRegistration: offers.autoRegistration })
    .from(offers)
    .where(and(eq(offers.id, input.offerId), eq(offers.familyId, input.familyId)))
    .limit(1);
  if (fieldDecisionPaged(row?.autoRegistration)) return;
  await pageOps(database, {
    site: 'registration_walkthrough_unwritten',
    facts: { reason: input.reason },
    ref: input.offerId,
  });
  await database
    .update(offers)
    .set({
      autoRegistration: sql`jsonb_set(coalesce(${offers.autoRegistration}, '{}'::jsonb), '{fieldDecisionPaged}', 'true'::jsonb, true)`,
      updatedAt: input.now,
    })
    .where(and(eq(offers.id, input.offerId), eq(offers.familyId, input.familyId)));
}

/**
 * Records a failed sweep attempt. Under the cap the hold waits out the backoff.
 * At the cap the plan is handed back and no run starts.
 */
async function noteFieldDecisionSweepFailure(
  database: Database,
  input: {
    offerId: string;
    familyId: string;
    parentUserId: string;
    now: Date;
    attempts: number;
    reason: 'field_unwritten' | 'send_failed' | 'transport_absent';
  },
): Promise<void> {
  const next = input.attempts + 1;
  await pageFieldDecisionOnce(database, {
    offerId: input.offerId,
    familyId: input.familyId,
    now: input.now,
    reason: input.reason,
  });
  if (next >= FIELD_DECISION_SWEEP_ATTEMPTS) {
    await handBackFieldDecision(database, {
      offerId: input.offerId,
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      now: input.now,
      attempts: next,
    });
    return;
  }
  await reopenFieldDecisionHold(database, {
    offerId: input.offerId,
    familyId: input.familyId,
    now: input.now,
    attempts: next,
  });
}

/**
 * The sweep could not finish the field decision. Hand the planned offer back
 * so ops sees it, and leave the browser closed.
 */
async function handBackFieldDecision(
  database: Database,
  input: {
    offerId: string;
    familyId: string;
    parentUserId: string;
    now: Date;
    attempts: number;
  },
): Promise<void> {
  const handed = await markOffer(database, {
    offerId: input.offerId,
    familyId: input.familyId,
    from: 'planned',
    status: 'handed_back',
    now: input.now,
  });
  if (!handed) return;
  await writePlanAudit(database, {
    familyId: input.familyId,
    actor: input.parentUserId,
    offerId: input.offerId,
    after: {
      step: 'field_decision_exhausted',
      outcome: 'needs_human',
      attempts: input.attempts,
    },
  });
  await pageFieldDecisionOnce(database, {
    offerId: input.offerId,
    familyId: input.familyId,
    now: input.now,
    reason: 'field_unwritten',
  });
}

/** Puts a decision back on hold when the parent was not told, and waits out the backoff. */
async function reopenFieldDecisionHold(
  database: Database,
  input: { offerId: string; familyId: string; now: Date; attempts: number },
): Promise<void> {
  const offers = schema.authorizedSignupOffers;
  const retryAt = new Date(
    input.now.getTime() + fieldDecisionBackoffMs(input.attempts),
  ).toISOString();
  await database
    .update(offers)
    .set({
      autoRegistration: sql`jsonb_set(
        jsonb_set(
          (jsonb_set(coalesce(${offers.autoRegistration}, '{}'::jsonb), '{phase}', ${JSON.stringify(FIELD_DECISION_PHASE)}::jsonb, true)) - 'fieldDecisionClaimedAt',
          '{fieldDecisionAttempts}',
          to_jsonb(${input.attempts}::int),
          true
        ),
        '{fieldDecisionRetryAt}',
        to_jsonb(${retryAt}::text),
        true
      )`,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(offers.id, input.offerId),
        eq(offers.familyId, input.familyId),
        eq(offers.status, 'planned'),
      ),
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
      planAlreadyOpen: schema.authorizedSignupOffers.planAlreadyOpen,
    })
    .from(schema.authorizedSignupOffers)
    .where(eq(schema.authorizedSignupOffers.id, parked.offerId))
    .limit(1);
  const choices = offer?.planChoiceIds
    ? parked.sessions.filter((session) => offer.planChoiceIds?.includes(session.id))
    : parked.sessions;
  const opensAt = offer?.planOpensAt ?? parked.planOpensAt ?? input.now;
  const runsNow = offer?.planAlreadyOpen === true || opensAt.getTime() <= input.now.getTime();
  // Future-open confirmations stay on the request they already sent. An already-open
  // confirmation needs the terms ack: Hale is starting now, and gives no opening time.
  const termsRead = runsNow
    ? await loadSignupTerms(database, {
        offerId: parked.offerId,
        familyId: input.familyId,
      })
    : null;
  const facts = withActivityLabel(
    {
      moment: 'approved' as const,
      mode: planReplyMode(parked.registrationUrl),
      paymentEnabled: browserUseSignupPaymentEnabled(input.familyId),
      childFirstName: await childName(database, input.familyId, parked.childId),
      opensAt: runsNow
        ? null
        : noticeOpensAt(
            opensAt,
            await parentZone(database, input.parentUserId),
            parked.registrationUrl,
            parked.providerHost,
          ),
      ...(runsNow ? { runsNow: true } : {}),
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
      ...(termsRead?.status === 'read'
        ? {
            terms: writerTerms(termsRead.row.shown, {
              runsNow: true,
              hold: termsRead.row.approved?.hold ?? null,
            }),
            labelsFromPage: true,
          }
        : {}),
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
    offerId: parked.offerId,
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
