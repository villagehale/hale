import type Anthropic from '@anthropic-ai/sdk';
import type { AgentClient } from '@hale/agent';
import { type Database, schema } from '@hale/db';
import { isEnabled } from '@hale/flags';
import type { ChannelMessageReceivedPayload } from '@hale/tools-contracts';
import { and, asc, desc, eq, gte, inArray, isNull, lt } from 'drizzle-orm';
import { approveDraftedAction } from '~/lib/actions/approve';
import { declineDraftedAction } from '~/lib/actions/decline';
import { UNDO_WINDOW_HOURS, reverseExecutedCalendarAction } from '~/lib/actions/reverse-calendar';
import { recordSchoolBreak } from '~/lib/care/school-break/facts';
import { createSchoolBreakReplyReader } from '~/lib/care/school-break/reply';
import { recordWeekdayCare } from '~/lib/care/weekday';
import {
  defaultActivityPromisePorts,
  loadOpenActivityPromise,
  recordActivityPromise,
} from '~/lib/channel/activity/commitment';
import { type DeepResearchQueue, dispatchDeepResearch } from '~/lib/channel/activity/deep-queue';
import { createActivityFinder } from '~/lib/channel/activity/lane';
import { inboundCanaryHandler } from '~/lib/channel/canary/handler';
import { recordCapabilityNotes } from '~/lib/channel/capabilities/ledger';
import {
  type AddThemYourselfVoice,
  createAddThemYourselfVoice,
} from '~/lib/channel/caregiver/add-them-yourself';
import { loadPendingAssent } from '~/lib/channel/caregiver/invites';
import { answeredOnTheSameChannel, eveningCheckInQuestion } from '~/lib/channel/checkin/reply';
import { createEveningRequestReader } from '~/lib/channel/checkin/request';
import type { EveningRequestReader } from '~/lib/channel/checkin/request';
import { productionChannelCoach } from '~/lib/channel/coach/runtime';
import { createConsentAskWriter } from '~/lib/channel/consent-ask';
import type { ConsentAskWriter } from '~/lib/channel/consent-ask';
import { createConsentReader } from '~/lib/channel/consent-reply';
import type { ConsentReader } from '~/lib/channel/consent-reply';
import { activityFollowupAskOpen } from '~/lib/channel/followup/ask-open';
import { daycareFollowupQuestion } from '~/lib/channel/followup/question';
import { defaultFounderReplyDeps } from '~/lib/channel/founder/reply';
import { groupDraftedActionIds, groupPlanActionIds } from '~/lib/channel/group-plan/stamp';
import {
  defaultCallNameComposer,
  parentCallNameVoice,
} from '~/lib/channel/identity/call-name-voice';
import { defaultNameCaptureDeps } from '~/lib/channel/identity/name-reply';
import { inboundMediaFromStored } from '~/lib/channel/inbound-media';
import type { ChannelMessageReceivedJob } from '~/lib/channel/inbound-route';
import { sharedOptOutReader } from '~/lib/channel/intake/opt-out-reader';
import { deliveredAsk, sendRecordedAt } from '~/lib/channel/ledger';
import { linqGroupOnboardingV2Enabled } from '~/lib/channel/linq/config';
import { resolveGroupMention } from '~/lib/channel/linq/group-mention-reader';
import { reactToParentMessage } from '~/lib/channel/linq/tapback';
import { emptySaturdayQuestion } from '~/lib/channel/nudge/empty-saturday-question';
import { productionOffDomainLane } from '~/lib/channel/off-domain/lane';
import { inboundScreenRouteEnv } from '~/lib/channel/off-domain/screen-route';
import { createOutboundTransport, sendResolvingNewChat } from '~/lib/channel/outbound-transport';
import { defaultPlanOfferPorts, recordPlanOffer } from '~/lib/channel/plan/offer';
import { defaultPlanReplyDeps } from '~/lib/channel/plan/reply';
import { defaultClaimEnforcer } from '~/lib/channel/reconcile/claim-enforce';
import { defaultClaimShadow } from '~/lib/channel/reconcile/claim-shadow';
import { loadReconcileView } from '~/lib/channel/reconcile/view';
import type { FamilyRole } from '~/lib/channel/role-scope';
import { armWatchedSpot } from '~/lib/channel/spots/store';
import { recordStatedState } from '~/lib/channel/stated-state';
import { type SaidLineWriter, createSaidLineWriter } from '~/lib/channel/voice/said-line';
import { weekdayCareQuestion } from '~/lib/channel/weekday-care/question';
import { createWeekdayCareReader } from '~/lib/channel/weekday-care/reply';
import { searchWeekdaysForFamily } from '~/lib/channel/weekday-care/search';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import { loadOpenCommitment } from '~/lib/commitments/ledger';
import { childBelongsToFamily } from '~/lib/companion/log-write';
import { loadOpenCheckupOffer } from '~/lib/health/offer';
import { defaultHealthReplyDeps } from '~/lib/health/reply';
import { createCalendarOfferReader } from '~/lib/integrations/calendar-offer-read';
import {
  PHOTO_DATE_INTEGRATION_ID,
  emailAlertOfferSubject,
  emailAlertOfferSummary,
  emailAlertOffersStillAsked,
  loadOpenEmailAlertOffers,
} from '~/lib/integrations/email-alert-offer';
import { createOfferReceiptWriter } from '~/lib/integrations/offer-receipt';
import { familyMemoryKindsHandler } from '~/lib/memory/handler';
import { rememberWorkstreamTurn, workstreamExtractClient } from '~/lib/memory/workstream-extract';
import { HOT_SMS_CLIENT_OPTIONS, activityClient, budgetedAnthropic } from '~/lib/pipeline/client';
import { getQueue } from '~/lib/queue';
import { PostgresRateLimiter } from '~/lib/rate-limit/postgres';
import {
  defaultPrepareReplyDeps,
  readinessQuestion,
} from '~/lib/registration/sequence/prepare-reply';
import { defaultSequenceReplyDeps } from '~/lib/registration/sequence/reply';
import { recordRegistrationWatch } from '~/lib/registration/watch';
import { createSignupApprovalAskWriter } from '~/lib/signup/approval-ask';
import { withoutLiveViewLinks } from '~/lib/signup/browser-use/live-view';
import { enrollLinkHandler } from '~/lib/signup/enroll-link';
import { authorizedSignupHandler } from '~/lib/signup/handler';
import { discoverabilityAsked } from '~/lib/village/intros/consent';
import { defaultVillageIntroReplyDeps } from '~/lib/village/intros/reply';
import { introAskDedupeKey, introCardDedupeKey } from '~/lib/village/intros/run';
import { createTurnApology } from './apology';
import type { ApprovalSpine, PendingAction, SpineOutcome, SpineRefusal } from './approval';
import { createInboundBurst } from './burst';
import { createBurstReader } from './burst-reader';
import { createDisambiguationStore } from './disambiguation';
import { createFloodLine } from './flood-line';
import {
  approvalHandler,
  coParentAssentHandler,
  coParentNumberHandler,
  connectorDisconnectHandler,
  connectorLinkHandler,
  daycareFollowupHandler,
  emailAlertAddHandler,
  emptySaturdayHandler,
  eveningCheckInHandler,
  founderWelcomeHandler,
  healthReplyHandler,
  nameCaptureHandler,
  parentCallNameHandler,
  planReplyHandler,
  recMorningHandler,
  registrationAlreadyInHandler,
  registrationRemindHandler,
  sequenceReplyHandler,
  villageIntroHandler,
  weekdayCareHandler,
} from './handlers';
import {
  type OpenQuestionReader,
  type OpenQuestionReaderOptions,
  createOpenQuestionReader,
} from './open-questions';
import type { ReplyRoute } from './reply-route';
import { createReplyTransport } from './reply-transport';
import { createReplyResolver } from './resolve';
import {
  type ChannelRouterDeps,
  type DeterministicHandler,
  type InboundContext,
  routeChannelMessage,
} from './route';
import { SIDE_TURN_CLAIM_LEASE_MS, productionSideTurnFamily } from './side-turn';
import { createSideTurnReader } from './side-turn-reader';
import type { SmokeAlarmClaim } from './smoke-alarm';
import {
  type InboundTurnLedger,
  TURN_ANSWERED_ACTION,
  TURN_CLAIMED_AHEAD_ACTION,
  TURN_DEFERRED_ACTION,
  TURN_FAILED_ACTION,
  TURN_FOLDED_ACTION,
  TURN_LEDGER_LOOKBACK_MS,
  TURN_LEDGER_TARGET,
  TURN_NOTHING_SENT,
} from './turn-ledger';

/**
 * VIL-220 · C1 — the production wiring. The one place the router meets real tables, a
 * real provider, and the real approvals spine; every module beside it takes its
 * collaborators as arguments so the tests never do.
 */

/**
 * Everything the router needs about one inbound, in a single load.
 *
 * The BODY is read from the ledger row rather than the job, which is why the queue
 * payload can stay pointers-only: a parent's words live in exactly one place and never
 * pass through pg-boss (rule #1).
 *
 * THE CHANNEL IS READ FROM THAT SAME ROW, and it is what decides where the answer goes.
 * The row is already the source of truth for what the parent said; making it the source
 * of truth for which door they said it through means the two can never disagree — no job
 * field to keep in step, and no way for a re-drive to answer a different channel than
 * the original attempt. The row's `provider_message_id` rides along for the same reason:
 * on the email leg it is the inbound Message-ID, which is what puts Hale's reply inside
 * the parent's own mail thread.
 */
export async function loadInboundContext(
  database: Database,
  job: ChannelMessageReceivedPayload,
): Promise<InboundContext | null> {
  const [message] = await database
    .select({
      body: schema.channelMessages.body,
      familyId: schema.channelMessages.familyId,
      channel: schema.channelMessages.channel,
      providerMessageId: schema.channelMessages.providerMessageId,
      providerChatId: schema.channelMessages.providerChatId,
      providerService: schema.channelMessages.providerService,
      inboundMedia: schema.channelMessages.inboundMedia,
    })
    .from(schema.channelMessages)
    .where(eq(schema.channelMessages.id, job.channel_message_id))
    .limit(1);

  // A row that is missing, empty, or belongs to another family is not routable. The
  // family re-check is the rule #1 backstop: the job is the only thing asserting whose
  // message this is, and a mismatch must fail closed rather than answer the wrong
  // household.
  const media = inboundMediaFromStored(message?.inboundMedia);
  // A photo-only turn has an empty body and still routes. A row with neither
  // words nor a part does not.
  if (!message || message.familyId !== job.family_id) return null;
  if (!message.body && media.length === 0) return null;

  const [role, primaryParentName, reply, inGroup] = await Promise.all([
    memberRole(database, job.family_id, job.parent_user_id),
    primaryParentDisplayName(database, job.family_id),
    resolveReplyRoute(
      database,
      job.parent_user_id,
      message.channel,
      message.providerMessageId,
      message.providerChatId,
      message.providerService,
    ),
    arrivedInFamilyGroup(database, job.family_id, message.channel, message.providerChatId),
  ]);

  return {
    body: withoutLiveViewLinks(message.body ?? ''),
    role,
    primaryParentName,
    reply,
    inGroup,
    ...(media.length > 0 ? { media } : {}),
  };
}

/**
 * Group onboarding v2 — the row's chat IS this family's claimed group. Read off the same
 * ledger row as the route, so the audience and the destination cannot disagree. Dark
 * flag: false, and the turn routes as it always has.
 */
async function arrivedInFamilyGroup(
  database: Database,
  familyId: string,
  channel: typeof schema.channelMessages.$inferSelect.channel,
  providerChatId: string | null,
): Promise<boolean> {
  if (channel !== 'imessage' || providerChatId === null || !linqGroupOnboardingV2Enabled()) {
    return false;
  }
  const [family] = await database
    .select({ chatId: schema.families.linqGroupChatId })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .limit(1);
  return family?.chatId === providerChatId;
}

/**
 * Where an answer to THIS message may go — one resolver per channel, each of which is
 * also that channel's live consent check.
 *
 * `push` is not a door a parent can arrive through: nothing writes an inbound push row
 * and there is no way to answer one, so it resolves to no route and the router says
 * `unreachable` rather than guessing at a channel the message did not come from. A
 * `voice` row is a historical spoken turn; the call door is gone, so it resolves to
 * no route. A `whatsapp` row is the same: the pipe is retired, and the answer is
 * not moved onto SMS.
 */
async function resolveReplyRoute(
  database: Database,
  parentUserId: string,
  channel: typeof schema.channelMessages.$inferSelect.channel,
  providerMessageId: string | null,
  providerChatId: string | null,
  providerService: schema.LinqServiceValue | null,
): Promise<ReplyRoute | null> {
  switch (channel) {
    case 'sms': {
      const phoneE164 = await resolveSendablePhone(database, parentUserId);
      return phoneE164 ? { channel: 'sms', to: phoneE164 } : null;
    }
    // Retired pipe. A leftover row is unreachable: answering it on SMS would be a
    // replacement, and there isn't one.
    case 'whatsapp':
      return null;
    // iMessage is the same person (the handle is the enrolled E.164) and a different
    // pipe. No chat id means there is nowhere to send the blue bubble, so the route
    // is null and the router says unreachable rather than answering on SMS.
    case 'imessage': {
      const phoneE164 = await resolveSendablePhone(database, parentUserId);
      return phoneE164 && providerChatId
        ? {
            channel: 'imessage',
            to: phoneE164,
            chatId: providerChatId,
            replyToMessageId: providerMessageId,
            service: providerService,
          }
        : null;
    }
    // Retired pipe: Hale no longer sends email, so a leftover email row is unreachable.
    case 'email':
      return null;
    default:
      return null;
  }
}

async function memberRole(
  database: Database,
  familyId: string,
  userId: string,
): Promise<FamilyRole | null> {
  const [row] = await database
    .select({ role: schema.familyMembers.role })
    .from(schema.familyMembers)
    .where(
      and(eq(schema.familyMembers.familyId, familyId), eq(schema.familyMembers.userId, userId)),
    )
    .limit(1);
  return row ? (row.role as FamilyRole) : null;
}

/** Who a caregiver is pointed at, mirroring M6's own resolution. */
async function primaryParentDisplayName(
  database: Database,
  familyId: string,
): Promise<string | null> {
  const [row] = await database
    .select({ name: schema.users.name })
    .from(schema.familyMembers)
    .innerJoin(schema.users, eq(schema.familyMembers.userId, schema.users.id))
    .where(
      and(
        eq(schema.familyMembers.familyId, familyId),
        eq(schema.familyMembers.role, 'primary_parent'),
      ),
    )
    .limit(1);
  return row?.name ?? null;
}

/** Title and start off a calendar payload, or nothing. Used to see that a coach offer
 * and a draft are one occasion (VIL-513). Not a sentence a parent reads. */
function calendarOccasion(
  actionType: string,
  payload: unknown,
): { title: string; startsAt: string } | undefined {
  if (actionType !== 'calendar_add') return undefined;
  if (!payload || typeof payload !== 'object') return undefined;
  const title = 'title' in payload && typeof payload.title === 'string' ? payload.title : '';
  const startsAt =
    'startsAt' in payload && typeof payload.startsAt === 'string' ? payload.startsAt : '';
  if (title.trim() === '' || startsAt.trim() === '') return undefined;
  return { title, startsAt };
}

/**
 * The approvals spine, bound to the SAME functions the app's buttons call.
 *
 * Nothing here re-implements a precondition. `approveDraftedAction` still enforces the
 * reviewer verdict (rule #3) and still enqueues rather than executing;
 * `reverseExecutedCalendarAction` still owns the 24h window. A text and a tap therefore
 * cannot diverge on what is allowed — which matters most for the audit trail, since
 * both paths write the same rows (rule #6).
 */
export function defaultApprovalSpine(): ApprovalSpine {
  return {
    /**
     * OLDEST FIRST — deliberately the reverse of the app's approvals queue, which shows
     * newest-drafted first. A text conversation is append-only: the numbered list Hale
     * sent is still on the parent's screen when they answer it, so the order must be
     * one a NEW draft cannot renumber. Ascending draftedAt is that order; descending
     * would shift every ordinal the moment another draft landed.
     */
    listPending: async (database, familyId): Promise<PendingAction[]> => {
      const rows = await database
        .select({
          id: schema.actions.id,
          actionType: schema.actions.actionType,
          reviewerVerdict: schema.actions.reviewerVerdict,
          payload: schema.actions.payload,
        })
        .from(schema.actions)
        .where(
          and(
            eq(schema.actions.familyId, familyId),
            eq(schema.actions.userVisibleState, 'drafted_for_approval'),
          ),
        )
        .orderBy(asc(schema.actions.draftedAt))
        .limit(50);
      // The reviewer verdict rides along rather than filtering the list, and the
      // difference is the whole point: a flagged draft is still something the parent can
      // decline, so removing it would take away an answer they have. What it cannot be is
      // approved — `approveDraftedAction` refuses it (rule #3) — so it is listed as
      // no-only, and the resolver stops binding a yes to a row it knows will refuse one.
      const groupIds = await groupDraftedActionIds(
        database,
        familyId,
        rows.map((row) => row.id),
      );
      return rows.map((row) => {
        const occasion = calendarOccasion(row.actionType, row.payload);
        return {
          actionId: row.id,
          actionType: row.actionType,
          reviewerApproved: row.reviewerVerdict === 'approved',
          ...(occasion ? { occasion } : {}),
          ...(groupIds.has(row.id) ? { groupPlan: true as const } : {}),
        };
      });
    },

    /**
     * The most recent action still inside the undo window. Only the state and the
     * window are filtered here; whether the action is of a reversible TYPE is left to
     * `reverseExecutedCalendarAction`, so its list stays the only one.
     */
    latestUndoable: async (database, familyId, now): Promise<PendingAction | null> => {
      const cutoff = new Date(now.getTime() - UNDO_WINDOW_HOURS * 60 * 60 * 1000);
      const [row] = await database
        .select({ id: schema.actions.id, actionType: schema.actions.actionType })
        .from(schema.actions)
        .where(
          and(
            eq(schema.actions.familyId, familyId),
            eq(schema.actions.userVisibleState, 'autonomous'),
            gte(schema.actions.executedAt, cutoff),
            isNull(schema.actions.revertedAt),
          ),
        )
        .orderBy(desc(schema.actions.executedAt))
        .limit(1);
      // Already executed, so the reviewer gate is behind it — `reviewerApproved` is what
      // an UNDO would be blocked by, and nothing blocks one on this state.
      return row ? { actionId: row.id, actionType: row.actionType, reviewerApproved: true } : null;
    },

    approve: async (database, args) => {
      const queue = await getQueue();
      const result = await approveDraftedAction(database, queue, args);
      return result.status === 202 ? { ok: true } : refused(result.error);
    },
    decline: async (database, args) => {
      const result = await declineDraftedAction(database, args);
      return result.status === 200 ? { ok: true } : refused(result.error);
    },
    undo: async (database, args) => {
      const result = await reverseExecutedCalendarAction(database, args);
      return result.status === 200 ? { ok: true } : refused(result.error);
    },
  };
}

/**
 * The route's own error keys, translated into the states a parent can be told about.
 *
 * Only the four that describe a REAL state a parent can act on (or stop acting on) are
 * named; a 404/403, or any key not listed, is a row that vanished or was never ours —
 * genuinely a breakage, and the one case the failure template still answers honestly.
 * Unmapped-by-default rather than unmapped-by-omission: a new error key gets the safe
 * "something went wrong" line until someone writes it a sentence.
 */
const SPINE_REFUSALS: Record<string, SpineRefusal> = {
  action_not_awaiting_approval: 'already_resolved',
  action_not_reviewer_approved: 'not_reviewer_approved',
  undo_window_expired: 'undo_window_expired',
  action_not_reversible: 'not_reversible',
  no_reversal_handle: 'not_reversible',
};

function refused(error: string): SpineOutcome {
  return { ok: false, reason: SPINE_REFUSALS[error] ?? 'unavailable' };
}

/**
 * The handler chain, in the order it runs — narrow claimers before broad ones. See
 * handlers.ts for why "yes" resolves the way it does, why registration is late, and why
 * the name capture is the one thing behind it.
 */
export interface DefaultHandlerPorts {
  /** Reads an evening reply. Production uses the screen. Tests inject a reading. */
  eveningRequest?: EveningRequestReader;
  /** Reads a consent reply. Production uses the screen. Tests inject a reading. */
  consent?: ConsentReader;
  /** Writes a consent ask. Production uses the screen. Tests inject the text. */
  ask?: ConsentAskWriter;
  /** Writes the model's lines (an intro yes acknowledgement). Tests inject one. */
  saidLine?: SaidLineWriter;
  /** Writes the add-them-yourself reply. Production uses the screen. Tests inject one. */
  addThemYourself?: AddThemYourselfVoice;
}

export function defaultHandlers(ports: DefaultHandlerPorts = {}): DeterministicHandler[] {
  const evening = ports.eveningRequest ?? createEveningRequestReader(screenClient);
  const consent = ports.consent ?? createConsentReader(screenClient);
  const ask = ports.ask ?? createConsentAskWriter(screenClient);
  return [
    villageIntroHandler({
      ...defaultVillageIntroReplyDeps(consent),
      saidLine: ports.saidLine ?? createSaidLineWriter(screenClient),
    }),
    approvalHandler(defaultApprovalSpine()),
    connectorLinkHandler(),
    // Beside the connect half, and the position is free rather than load-bearing: the
    // two matchers are disjoint by construction (connect/detect.ts), so neither can
    // shadow the other wherever they sit. It is here so the pair reads as a pair.
    connectorDisconnectHandler(),
    // Beside the connector pair, and free for their reason: all three matchers require a
    // noun no other handler's vocabulary contains, and detect.test.ts / the forwarding
    // matcher's own table assert the three are disjoint over the whole phrase list.
    founderWelcomeHandler({ ...defaultFounderReplyDeps(), consent, ask }),
    // Owns the co-parent scope question and declines every reading of it — see the
    // handler's own note. Listed so the router never resolves a kind nobody owns.
    coParentAssentHandler(),
    // The number that answers intake:coparent_ask. Ahead of the name capture so a
    // phone is not stored as a name, and ahead of the coach so the coach cannot
    // acknowledge an invite it did not send. Linq replies with group instructions.
    coParentNumberHandler({
      sendSms: async (sms) => {
        const sent = await sendResolvingNewChat(createOutboundTransport(), sms);
        return { providerMessageId: sent.providerMessageId };
      },
      ask,
      addThemYourself: ports.addThemYourself ?? createAddThemYourselfVoice(screenClient),
    }),
    // Beside it, and for the same reason: it claims nothing, so its POSITION in this
    // chain is free rather than load-bearing. Said out loud so a reader does not have to
    // work out what it is shadowing (nothing).
    weekdayCareHandler(),
    // Beside it. Claims nothing, so a bare YES is not a Saturday booking. The coach
    // hears the reply; the held candidate is not delivered from this handler.
    emptySaturdayHandler(),
    // And its sibling, for the same reason and with the same freedom of position: it
    // owns the daycare check-in's kind and claims nothing.
    daycareFollowupHandler(),
    healthReplyHandler({ ...defaultHealthReplyDeps(), ask }),
    emailAlertAddHandler({ writeReceipt: createOfferReceiptWriter(screenClient) }),
    planReplyHandler(defaultPlanReplyDeps()),
    // A reply to a pending sign-up offer, read by the consent model (no word list). Placed before the
    // registration reader, which also claims messages it cannot read.
    enrollLinkHandler({
      approvalAsk: createSignupApprovalAskWriter(screenClient),
    }),
    authorizedSignupHandler({
      approvalAsk: createSignupApprovalAskWriter(screenClient),
    }),
    // Exact "what do you know" / "forget …" / "correct …" only, and only when
    // FAMILY_MEMORY_KINDS_ENABLED is exactly true. Flag off claims nothing.
    familyMemoryKindsHandler(),
    sequenceReplyHandler(defaultSequenceReplyDeps(), defaultPrepareReplyDeps()),
    // Any wording that they are already in. After the exact check-in words, and
    // before "remind me", so a stop is not re-armed as a new watch.
    registrationAlreadyInHandler(),
    registrationRemindHandler(),
    recMorningHandler(),
    parentCallNameHandler(parentCallNameVoice(defaultCallNameComposer())),
    nameCaptureHandler(defaultNameCaptureDeps()),
    // BEHIND EVERY SHAPE MATCHER, because it is the only handler that claims a whole
    // sentence — see its own note. It still runs ahead of the canary, so every decline
    // path above it is exercised before the probe turn.
    eveningCheckInHandler(evening),
    // LAST, and that placement is the mechanism rather than a tidy tail: the
    // probe turn is only evidence if it runs every handler's decline path
    // first — including the registration reader, which is where every turn
    // crashed on the night the inbound lane died in silence (#617/#622).
    inboundCanaryHandler(),
  ];
}

let screenAnthropic: Anthropic | undefined;
let inboundScreenReadAnthropic: Anthropic | undefined;

/**
 * The lane's composers, resolved LAZILY — a function, not a value, for the reason the
 * coach runtime states: these deps are built for EVERY inbound text, including the ones
 * a deterministic handler answers with no model at all, so a missing key must never be
 * what stops a parent approving something. Deferring it also buys the honest
 * `client_unavailable` reading instead of a thrown route. A crisis moment is written
 * on this client, not on the screen read's.
 */
function screenClient(): AgentClient {
  screenAnthropic ??= budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, { stage: 'inbound_screen' });
  return screenAnthropic;
}

/**
 * The screen read only. Hydrogen, thinkingLevel low, thought summaries off
 * (screen-route.ts). The composers stay on {@link screenClient}.
 */
function inboundScreenReadClient(): AgentClient {
  inboundScreenReadAnthropic ??= budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, {
    stage: 'inbound_screen',
    env: inboundScreenRouteEnv(),
  });
  return inboundScreenReadAnthropic;
}

/** VIL-273 / boundary v3 — the off-domain lane: the cheap screen, and the composer that
 * answers whatever it puts in `off_domain_general`. The read has its own client. The
 * answer, including a crisis moment, stays on the composer client. */
function defaultOffDomainLane(database: Database) {
  return productionOffDomainLane(database, screenClient, inboundScreenReadClient);
}

/**
 * The audit action the smoke alarm writes. A DATA value: it is what a PIPEDA access
 * request renders and what the dedupe reads back, so it is never renamed with the code.
 */
export const SMOKE_ALARM_ACTION = 'smoke_alarm_fired';

/**
 * The smoke alarm's memory, in audit_log — no new table and no migration.
 *
 * Rule #6 already requires an immutable row for the act, so the row that RECORDS the
 * alarm is the same row that stops a queue re-drive from ringing it again. `familyId` is
 * in the read as well as the message id: it is the leading column of the only index this
 * table has, and the router's own rule-#1 habit of scoping every lookup to the family
 * the job claims.
 *
 * The write is the alarm's second audit row, not its only one — `sendReply` has already
 * written `sms_reply_sent` for the text itself. This one records the DECISION, which is
 * the reviewable thing: Hale answered a parent without composing anything.
 */
export function auditSmokeAlarmClaim(database: Database): SmokeAlarmClaim {
  return {
    alreadyFired: async ({ familyId, channelMessageId }) => {
      const [row] = await database
        .select({ id: schema.auditLog.id })
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.familyId, familyId),
            eq(schema.auditLog.actionTaken, SMOKE_ALARM_ACTION),
            eq(schema.auditLog.targetTable, 'channel_messages'),
            eq(schema.auditLog.targetId, channelMessageId),
          ),
        )
        .limit(1);
      return row !== undefined;
    },
    recordFired: async ({ familyId, parentUserId, channelMessageId }) => {
      await database.insert(schema.auditLog).values({
        familyId,
        actor: parentUserId,
        actionTaken: SMOKE_ALARM_ACTION,
        targetTable: 'channel_messages',
        targetId: channelMessageId,
      });
    },
  };
}

export { TURN_ANSWERED_ACTION, TURN_DEFERRED_ACTION, TURN_FAILED_ACTION, TURN_FOLDED_ACTION };

/**
 * The router's memory of its own attempts, in audit_log — no new table and no migration,
 * for the reason the alarm's claim gives: rule #6 already requires an immutable row for
 * what Hale did, so the row that RECORDS the decision is the row that stops it being
 * taken twice.
 *
 * ONE read answers the whole question. `answered` wins over `deferred` whatever order
 * the rows landed in, because a turn that was deferred nine times and then answered is
 * answered — there is no path back.
 *
 * `familyId` leads the WHERE because it leads the only index this table has, and because
 * scoping every lookup to the family the job claims is the router's rule-#1 habit.
 */
export function auditTurnLedger(database: Database): InboundTurnLedger {
  return {
    // THE INSERT IS THE CLAIM (relay-claim.ts's rule, applied here by audit P1-4). The
    // arbiter is channel_turn_answer_claims (migration 0106), NOT an index over the
    // audit rows themselves: audit_log is append-only, so duplicates the race already
    // wrote could never be deleted to let a unique index build there. Claim row and
    // audit row commit in ONE transaction — the ledger's answered row can never exist
    // without the lock that made it the only one (rule #6's pairing, relay-claim's
    // atomicity). The loser writes nothing anywhere and the caller logs the named
    // outcome. Retention rides the claim (the relay idiom): rows past the ledger's own
    // lookback arbitrate nothing — stageOf's read has long since gated any re-drive.
    recordAnswered: async (input) =>
      database.transaction(async (tx) => {
        await tx
          .delete(schema.channelTurnAnswerClaims)
          .where(
            lt(
              schema.channelTurnAnswerClaims.claimedAt,
              new Date(Date.now() - TURN_LEDGER_LOOKBACK_MS),
            ),
          );
        const claimed = await tx
          .insert(schema.channelTurnAnswerClaims)
          .values({ channelMessageId: input.channelMessageId })
          .onConflictDoNothing({ target: schema.channelTurnAnswerClaims.channelMessageId })
          .returning({ id: schema.channelTurnAnswerClaims.id });
        if (claimed.length === 0) return 'already_answered';

        await tx.insert(schema.auditLog).values([
          {
            familyId: input.familyId,
            actor: input.parentUserId,
            actionTaken: TURN_ANSWERED_ACTION,
            targetTable: TURN_LEDGER_TARGET,
            targetId: input.channelMessageId,
            ...(input.nothingSent ? { after: TURN_NOTHING_SENT } : {}),
          },
          // A folded text is answered by this same reply. Its claim is the fold's, so
          // only the anchor's claim above arbitrates; `into` names the turn that answered.
          ...input.folded.map((memberId) => ({
            familyId: input.familyId,
            actor: input.parentUserId,
            actionTaken: TURN_ANSWERED_ACTION,
            targetTable: TURN_LEDGER_TARGET,
            targetId: memberId,
            after: {
              into: input.channelMessageId,
              ...(input.nothingSent ? TURN_NOTHING_SENT : {}),
            },
          })),
        ]);
        return 'claimed';
      }),
    recordRouted: async ({ channelMessageId }) => {
      await database
        .insert(schema.channelTurnAnswerClaims)
        .values({ channelMessageId })
        .onConflictDoNothing({ target: schema.channelTurnAnswerClaims.channelMessageId });
    },
    claimAhead: async (input, alongside) =>
      database.transaction(async (tx) => {
        const claimed = await tx
          .insert(schema.channelTurnAnswerClaims)
          .values({ channelMessageId: input.channelMessageId })
          .onConflictDoNothing({ target: schema.channelTurnAnswerClaims.channelMessageId })
          .returning({ id: schema.channelTurnAnswerClaims.id });
        if (claimed.length === 0) return 'already_answered';
        await tx.insert(schema.auditLog).values({
          familyId: input.familyId,
          actor: input.parentUserId,
          actionTaken: TURN_CLAIMED_AHEAD_ACTION,
          targetTable: TURN_LEDGER_TARGET,
          targetId: input.channelMessageId,
        });
        await alongside(tx as unknown as Database);
        return 'claimed';
      }),
    recordAnsweredAhead: async (input) => {
      await database.insert(schema.auditLog).values({
        familyId: input.familyId,
        actor: input.parentUserId,
        actionTaken: TURN_ANSWERED_ACTION,
        targetTable: TURN_LEDGER_TARGET,
        targetId: input.channelMessageId,
      });
    },
    releaseAhead: async (input) =>
      database.transaction(async (tx) => {
        await tx
          .delete(schema.channelTurnAnswerClaims)
          .where(eq(schema.channelTurnAnswerClaims.channelMessageId, input.channelMessageId));
        await tx.insert(schema.auditLog).values({
          familyId: input.familyId,
          actor: input.parentUserId,
          actionTaken: TURN_DEFERRED_ACTION,
          targetTable: TURN_LEDGER_TARGET,
          targetId: input.channelMessageId,
          after: { reason: input.reason },
        });
      }),
    // A side reply's claim row is read beside the others (claimAhead): taken before its
    // reply is sent, with no answered row yet, it is held until its lease lapses. Given
    // back, it has a deferred row at or after it. Only the NEWEST claim is read, and only a
    // deferred row from its time on gives it back: an older one released an earlier claim
    // or deferred the text's own turn, and reading it as this claim's would let that turn
    // answer while the side turn holding the claim is still sending.
    stageOf: async ({ familyId, channelMessageId }) => {
      const rows = await database
        .select({
          actionTaken: schema.auditLog.actionTaken,
          occurredAt: schema.auditLog.occurredAt,
        })
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.familyId, familyId),
            gte(schema.auditLog.occurredAt, new Date(Date.now() - TURN_LEDGER_LOOKBACK_MS)),
            eq(schema.auditLog.targetTable, TURN_LEDGER_TARGET),
            eq(schema.auditLog.targetId, channelMessageId),
            inArray(schema.auditLog.actionTaken, [
              TURN_ANSWERED_ACTION,
              TURN_DEFERRED_ACTION,
              TURN_FOLDED_ACTION,
              TURN_CLAIMED_AHEAD_ACTION,
            ]),
          ),
        );
      if (rows.some((row) => row.actionTaken === TURN_FOLDED_ACTION)) return 'folded';
      if (rows.some((row) => row.actionTaken === TURN_ANSWERED_ACTION)) return 'answered';
      const ahead = rows
        .filter((row) => row.actionTaken === TURN_CLAIMED_AHEAD_ACTION)
        .reduce<(typeof rows)[number] | undefined>(
          (newest, row) => (newest && newest.occurredAt >= row.occurredAt ? newest : row),
          undefined,
        );
      if (
        ahead &&
        !rows.some(
          (row) => row.actionTaken === TURN_DEFERRED_ACTION && row.occurredAt >= ahead.occurredAt,
        )
      ) {
        return Date.now() - ahead.occurredAt.getTime() < SIDE_TURN_CLAIM_LEASE_MS
          ? 'held'
          : 'lapsed';
      }
      return rows.length > 0 ? 'deferred' : 'fresh';
    },
    recordDeferred: async (input) => {
      const after =
        input.reason || input.providerFailure
          ? {
              ...(input.reason ? { reason: input.reason } : {}),
              ...(input.providerFailure ? { providerFailure: input.providerFailure } : {}),
            }
          : null;
      await database.insert(schema.auditLog).values({
        familyId: input.familyId,
        actor: input.parentUserId,
        actionTaken: TURN_DEFERRED_ACTION,
        targetTable: TURN_LEDGER_TARGET,
        targetId: input.channelMessageId,
        after,
      });
    },
    recordUnanswered: async (input) => {
      await database.insert(schema.auditLog).values({
        familyId: input.familyId,
        actor: input.parentUserId,
        actionTaken: 'sms_turn_unanswered',
        targetTable: TURN_LEDGER_TARGET,
        targetId: input.channelMessageId,
        after: { reason: input.reason },
      });
    },
    recordFailed: async (input) => {
      await database.insert(schema.auditLog).values({
        familyId: input.familyId,
        actor: input.parentUserId,
        actionTaken: TURN_FAILED_ACTION,
        targetTable: TURN_LEDGER_TARGET,
        targetId: input.channelMessageId,
        // The lane and the failure class, and nothing else: this row is rendered by a
        // right-to-access export, so it names what broke and never what was asked
        // (rule #1). Both are closed vocabularies (turn-ledger.ts).
        after: { lane: 'coach', reason: input.reason },
      });
    },
  };
}

export function channelRouterDeps(database: Database): ChannelRouterDeps {
  return {
    database,
    loadContext: loadInboundContext,
    transport: createReplyTransport({
      // SMS-shaped answers leave through the shared phone door (Linq by default).
      phone: createOutboundTransport(),
      mentionFor: ({ chatId, body }) => resolveGroupMention({ database, chatId, text: body }),
    }),
    handlers: defaultHandlers(),
    // What Hale is still waiting to hear back about, and the stage that reads a parent's
    // own words against it. On the same lazy client as the screen and the apology: one
    // key, one failure story, and a missing key never stops an approval.
    questions: defaultOpenQuestionReader({
      onReaderTimeout: async ({ reader, familyId, parentUserId, channelMessageId }) => {
        await database.insert(schema.auditLog).values({
          familyId,
          actor: parentUserId,
          actionTaken: 'sms_reader_timeout',
          targetTable: TURN_LEDGER_TARGET,
          targetId: channelMessageId ?? null,
          after: { reader },
        });
      },
    }),
    groupPlanActionIds,
    replyResolver: createReplyResolver(screenClient),
    calendarOffers: createCalendarOfferReader(screenClient),
    saidLine: createSaidLineWriter(screenClient),
    turnReader: sharedOptOutReader(),
    weekdayCareReader: createWeekdayCareReader(screenClient),
    schoolBreakReplyReader: createSchoolBreakReplyReader(screenClient),
    recordSchoolBreak,
    consent: createConsentReader(screenClient),
    consentAsk: createConsentAskWriter(screenClient),
    // VIL-304. The menu Hale last put in front of this parent — a row per asked question,
    // spent by the next inbound. No model and no client: picking one of a handful of
    // options Hale itself printed is a string comparison.
    disambiguation: createDisambiguationStore(),
    offDomain: defaultOffDomainLane(database),
    smokeAlarm: auditSmokeAlarmClaim(database),
    turns: auditTurnLedger(database),
    // Back-to-back texts read as one turn, on the same lazy client as the screen. On
    // unless INBOUND_BURST_ENABLED is `false`.
    burst: createInboundBurst(database, {
      enabled: (familyId) => isEnabled('inbound-burst', familyId),
      reader: createBurstReader(screenClient),
      now: () => new Date(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: console,
    }),
    // A text that lands while this parent's turn runs, read beside it, on the same lazy
    // client. On unless INBOUND_MIDTURN_ENABLED=false.
    sideTurn: {
      enabled: (familyId) => isEnabled('inbound-midturn', familyId),
      reader: createSideTurnReader(screenClient),
      family: productionSideTurnFamily(database),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
    // The words a broken turn gets, on the same lazy client the screen and the general
    // answer use — one key, one failure story, resolved only by the turn that needs one.
    apology: createTurnApology(screenClient),
    sendParentReaction: reactToParentMessage,
    floodLine: createFloodLine(screenClient),
    // The C2 seam (VIL-221), now the real runtime. The stub it replaces is kept as the
    // documented fallback shape rather than deleted — see coach-runtime.ts.
    coach: productionChannelCoach(database),
    // The offer half of the full-plan arc. Bound here rather than inside the coach
    // runtime because the row is minted against the SENT message, and the router is the
    // only thing that knows which row that was.
    recordPlanOffer: (db, input) => recordPlanOffer(db, input, defaultPlanOfferPorts()),
    recordActivityPromise: (db, input) =>
      recordActivityPromise(db, input, defaultActivityPromisePorts()),
    recordCapabilityNotes,
    // The question-time deep pass. The producer only ENQUEUES — the drain's every-minute
    // tick is the consumer — so the reply is never waiting on research.
    dispatchDeepResearch: (payload, askedBy) =>
      dispatchDeepResearch(
        {
          resolve: async () => (await getQueue()) as unknown as DeepResearchQueue,
          audit: async (row) => {
            await database.insert(schema.auditLog).values(row);
          },
        },
        payload,
        askedBy,
      ),
    // VIL-294 · the inbound half. Bound to the ONE writer that files a checkpoint as
    // handled (health/reply.ts), so a natural statement and the word "done" land on the
    // same row through the same audited transaction.
    recordStatedState: (db, input) => recordStatedState(db, input, defaultHealthReplyDeps()),
    // VIL-360 · the ask's own last-word reader, plus the same-door rule the evening
    // check-in keeps. Composed HERE rather than in the router because both halves are
    // ledger reads and the router's question is the single one they answer together.
    weekdayCareAnswerTarget: async (db, input) => {
      const ask = await weekdayCareQuestion(db, input);
      if (!ask) return { status: 'no_open_ask' as const };
      const sameDoor = await answeredOnTheSameChannel(db, ask.id, input.inboundChannelMessageId);
      if (!sameDoor) return { status: 'wrong_channel' as const };
      // AND THE CHILD IS STILL HERE. The ask names one by id and nothing about the
      // ledger row it rides on is bound to the roster, so a child removed from the
      // account during the 48h window leaves the question standing and pointing at a
      // row that no longer exists. Reading it HERE is what keeps the fact's foreign key
      // from being the thing that says so: a constraint violation is thrown from inside
      // the write, out through the gate, and retried into the same wall until the
      // question closes.
      if (ask.scope === 'break_dates') {
        return {
          status: 'open' as const,
          scope: 'break_dates' as const,
          schoolYear: ask.schoolYear,
          question: ask.question,
        };
      }
      if (ask.scope === 'search') {
        return {
          status: 'open' as const,
          scope: 'search' as const,
          prompt: ask.prompt,
          eventKey: ask.eventKey,
        };
      }
      return (await childBelongsToFamily(db, input.familyId, ask.childId))
        ? { status: 'open' as const, childId: ask.childId }
        : { status: 'child_gone' as const };
    },
    recordWeekdayCare,
    searchWeekdays: (input) =>
      searchWeekdaysForFamily(database, createActivityFinder(activityClient), input),
    // VIL-293. The view is read beside the model call, and the mint is bound here for
    // the same reason the two writers above it are: the row is minted against the SENT
    // message, and the router is the only thing that knows which row that was.
    reconcileView: loadReconcileView,
    // VIL-581 · the claim reader in shadow; a no-op while CLAIM_READER_MODE is unset.
    claimShadow: defaultClaimShadow(),
    claimEnforcer: defaultClaimEnforcer(),
    recordRegistrationWatch,
    armWatchedSpot,
    limiter: new PostgresRateLimiter(database),
    now: () => new Date(),
    log: console,
    rememberWorkstream: async (input) => {
      await rememberWorkstreamTurn({
        database,
        ...input,
        client: workstreamExtractClient(),
      });
    },
  };
}

/** The drain's handler: route one inbound text. */
export async function routeInboundChannelMessage(
  database: Database,
  job: ChannelMessageReceivedJob,
): Promise<void> {
  await routeChannelMessage(channelRouterDeps(database), job);
}

/**
 * The open-question reader, bound to the function each OWNING module already exports.
 *
 * Every source here is the same reader the handler for that question uses when a keyword
 * arrives — the spine's own pending list, the intro lane's own `openProposal`, the
 * commitments ledger's own `loadOpenCommitment`. That is the invariant: one reader per
 * question, so "is this open" cannot get two answers on the same turn.
 */
export function defaultOpenQuestionReader(options?: OpenQuestionReaderOptions): OpenQuestionReader {
  const spine = defaultApprovalSpine();
  const intros = defaultVillageIntroReplyDeps();
  return createOpenQuestionReader(
    {
      pendingApprovals: (database, familyId) => spine.listPending(database, familyId),
      introOptInOpen: async (database, { familyId, parentUserId }) => {
        // ASKED AND UNANSWERED, read from two different places because they are two
        // different facts: the ask is a DELIVERED outbound ledger row (so a card that was
        // composed, queued or failed is not a question), and the answer is a consent row of EITHER
        // polarity (a decline is an answer, and re-asking a family that said no would be
        // the worst version of this feature).
        //
        // ASKED THIS PARENT, not this family. The dedupe key is family-scoped because the
        // question is asked once per household, but only the parent it was TEXTED to has it
        // open — otherwise a co-parent who never saw it could answer it, and Hale would
        // write a consent row in their name for a question it never put to them.
        const [ask, answered] = await Promise.all([
          deliveredAsk(database, introAskDedupeKey(familyId)),
          discoverabilityAsked(database, parentUserId),
        ]);
        return ask?.parentUserId === parentUserId && !answered ? { askedAt: ask.askedAt } : null;
      },
      introProposal: async (database, familyId, parentUserId, now) => {
        // ONLY AN UNANSWERED CARD IS AN OPEN QUESTION. The lane's reader deliberately also
        // returns cards this family has already answered (so a repeat can be told from a
        // card that never existed), and offering one of those to the resolver would invite
        // it to resolve a question that is already closed.
        const proposal = await intros.answerableProposal(database, familyId, now);
        if (proposal?.standing !== 'unanswered') return null;
        // Open only once the card reached this side, and dated by its row. The proposal's
        // own per-side stamp is written when the provider accepts the send, and a receipt
        // can still say it never arrived.
        //
        // ASKED THIS PARENT, for the same reason as the opt-in above: the card is keyed
        // per side, but texted to one parent, and a co-parent who never saw it must not
        // agree to an introduction with another family on the household's behalf.
        const side = proposal.familyAId === familyId ? 'a' : 'b';
        const card = await deliveredAsk(database, introCardDedupeKey(proposal.id, side));
        return card?.parentUserId === parentUserId
          ? { id: proposal.id, askedAt: card.askedAt }
          : null;
      },
      planOffer: async (database, familyId, now) => {
        const offer = await loadOpenCommitment(database, familyId, 'plan_offer');
        // The TTL lives at the caller in plan/reply.ts too, and for the same reason: an
        // expired offer is still an open ledger row, it has simply stopped being
        // answerable. Reporting one as a question would let a parent accept a plan the
        // handler behind it is about to decline.
        if (!offer || offer.dueAt.getTime() < now.getTime()) return null;
        return {
          id: offer.id,
          summary: offer.summary,
          askedAt: await askSent(database, familyId, offer.createdFrom),
        };
      },
      // The health nudge's booking offer. Its TTL is applied inside the reader, so an
      // offer past its week can never be listed, named in a clarifying sentence, or
      // resolved — the same discipline the plan offer keeps one line above.
      checkupOffer: async (database, familyId, now) => {
        const offer = await loadOpenCheckupOffer(database, familyId, now);
        if (!offer) return null;
        return {
          id: offer.id,
          summary: offer.summary,
          askedAt: await askSent(database, familyId, offer.askedVia),
        };
      },
      // The founder's welcome offer. Its TTL is applied HERE, the same discipline the two
      // offers above keep: an expired offer is still an open ledger row, it has simply
      // stopped being answerable — and listing one would let a YES two days later text a
      // family the welcome note about a week they have already had.
      founderWelcomeOffer: async (database, familyId, now) => {
        const offer = await loadOpenCommitment(database, familyId, 'founder_welcome_offer');
        if (!offer || offer.dueAt.getTime() < now.getTime()) return null;
        return {
          id: offer.id,
          summary: offer.summary,
          askedAt: await askSent(database, familyId, offer.createdFrom),
        };
      },
      // The coach's "I'll come back to you". NO TTL, unlike the two offers above: a promise
      // does not stop being owed by getting late (commitment.ts), so it is listed until the
      // sweep keeps it or a cancellation voids it.
      activityPromise: async (database, familyId) => {
        const promise = await loadOpenActivityPromise(database, familyId);
        if (!promise) return null;
        return {
          id: promise.id,
          summary: promise.summary,
          askedAt: await askSent(database, familyId, promise.askedVia),
        };
      },
      // The registration ladder's readiness checklist. Its whole TTL is the last-word rule
      // inside the reader — the question closes the moment anything else goes out to this
      // parent — so, unlike the offers above, there is no window to apply here.
      registrationReadiness: async (database, familyId, parentUserId, now) => {
        const readiness = await readinessQuestion(database, familyId, parentUserId, now);
        if (!readiness) return null;
        return {
          id: readiness.id,
          summary: readiness.summary,
          askedAt: await askSent(database, familyId, readiness.askedVia),
        };
      },
      // The co-parent scope question (VIL-355), read through the invite module's own
      // `loadPendingAssent` — which also applies the 72h expiry on read, so a lapsed ask
      // is never listed. Filtered to the co-parent role here rather than in the reader: a
      // caregiver invite awaiting the same parent's yes is answered by the caregiver lane
      // before a router turn exists, and listing it would make every bare affirmative in
      // the household ambiguous for a question nothing on this list can resolve.
      // The evening check-in, read through the lane's own last-word reader — the same
      // discipline the readiness question keeps, and for the same reason: openness is
      // already implied by the message ledger, so a stored flag would be a second answer
      // every other sender in the product would have to remember to clear.
      eveningCheckIn: async (database, input) =>
        datedByItsRow(database, input.familyId, await eveningCheckInQuestion(database, input)),
      // The activity follow-up ask, read through the followup lane's own last-word reader
      // — the same discipline the readiness question and the evening check-in keep, and
      // the line that stops a bare "yes" meant for "how did swim go?" approving a drafted
      // calendar write.
      activityFollowupAsk: async (database, input) =>
        datedByItsRow(database, input.familyId, await activityFollowupAskOpen(database, input)),
      // VIL-360 · the weekday-care ask, through the same kind of last-word reader. It has
      // a 48h clock of its own rather than the evening's 08:00 lapse, because a household
      // arrangement does not go stale by breakfast.
      weekdayCare: async (database, input) =>
        datedByItsRow(database, input.familyId, await weekdayCareQuestion(database, input)),
      emptySaturday: async (database, input) =>
        datedByItsRow(database, input.familyId, await emptySaturdayQuestion(database, input)),
      // VIL-360 · the daycare check-in. The follow-up lane registers nothing when it
      // sends, so this reader is the only thing that makes its ask a question the router
      // can see - and a bare "yes" near it safe.
      daycareFollowup: async (database, input) =>
        datedByItsRow(database, input.familyId, await daycareFollowupQuestion(database, input)),
      coParentAssent: async (database, { parentUserId, familyId, now }) => {
        const pending = await loadPendingAssent(database, parentUserId, now);
        if (!pending || pending.role !== 'co_parent' || pending.familyId !== familyId) return null;
        // The ask went out in the reply to the turn that started the invite, and no row
        // names that message, so when it went is not known: a bare yes beside another ask
        // makes Hale ask which (VIL-302).
        return { id: pending.id, askedAt: null };
      },
      // The Gmail alerts this parent has not answered. Its TTL is applied inside the reader,
      // the same discipline the three offers above keep, and each is dated by the alert
      // that carried it.
      emailAlertOffers: async (database, input) => {
        const offers = await emailAlertOffersStillAsked(
          database,
          input,
          await loadOpenEmailAlertOffers(database, input),
        );
        return Promise.all(
          offers.map(async (offer) => ({
            id: offer.id,
            summary: emailAlertOfferSummary(offer),
            subject: emailAlertOfferSubject(offer),
            askedAt: await askSent(database, input.familyId, offer.askedVia),
            title: offer.title,
            startsAt: offer.startsAt.toISOString(),
            ...(offer.integrationId === PHOTO_DATE_INTEGRATION_ID
              ? { readFromPage: true as const }
              : {}),
          })),
        );
      },
      // The email forwarding door is retired with the email channel, so no revoke
      // confirm can be standing any more.
      forwardAddressRevoke: async () => null,
    },
    options,
  );
}

/** When the row that carried an ask recorded its send: the one clock every ask is ranked
 * by (VIL-302, channel/ledger.ts `sendRecordedAt`). Null when not known. */
function askSent(
  database: Database,
  familyId: string,
  channelMessageId: string,
): Promise<Date | null> {
  return sendRecordedAt(database, { familyId, channelMessageId });
}

/** A ledger-read question whose id is the row that carried it, dated by that row. The
 * rest of what its reader said (the weekday ask's `scope`) is kept. */
async function datedByItsRow<Q extends { id: string }>(
  database: Database,
  familyId: string,
  question: Q | null,
): Promise<(Omit<Q, 'askedAt'> & { askedAt: Date | null }) | null> {
  if (!question) return null;
  return { ...question, askedAt: await askSent(database, familyId, question.id) };
}
