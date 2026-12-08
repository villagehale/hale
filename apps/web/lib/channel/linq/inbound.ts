import { schema } from '@hale/db';
import { sql } from 'drizzle-orm';
import { answerParentDutyAsk } from '~/lib/channel/coparent/duty/asks';
import { coparentDutyAsksArmed } from '~/lib/channel/coparent/duty/flag';
import { settleDutyMemory } from '~/lib/channel/coparent/duty/settle';
import { shadowTapbackIfDuty, shadowWhenArmed } from '~/lib/channel/coparent/duty/shadow';
import { applyDeliveryStatus } from '~/lib/channel/delivery-status';
import {
  type CountedInbound,
  type IgnoreReason,
  countedFor,
  countedInbound,
  ignoredFor,
  inboundOutcomeName,
  linqRedelivers,
} from '~/lib/channel/inbound-outcome';
import {
  type InboundRouteDeps,
  type InboundRouteOutcome,
  type NamedInboundOutcome,
  routeInboundText,
} from '~/lib/channel/inbound-route';
import { firstTouchLadderEnabled } from '~/lib/channel/intake/first-touch-flag';
import {
  optOutIntentOf,
  readIntentOnce,
  sharedOptOutReader,
} from '~/lib/channel/intake/opt-out-reader';
import { loadOpenSession } from '~/lib/channel/intake/session';
import { markLinqChatRead, outboundLineFrom } from '~/lib/channel/outbound-transport';
import {
  lineHealthKnown,
  lineHealthLabel,
  lineHealthPauses,
  sendingLineE164,
} from '~/lib/channel/proactive/line-health';
import { normalizePhoneE164 } from '~/lib/channels/phone';
import { resolveVerifiedChannelByPhone } from '~/lib/channels/sms-consent-core';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { takeHeldReply } from '~/lib/integrations/held-reply';
import {
  type GroupReminderHandled,
  takeGroupReminderTurn,
} from '~/lib/loop/reminders/group/capture';
import { groupRemindersLive } from '~/lib/loop/reminders/group/flag';
import {
  type GroupReminderReader,
  sharedGroupReminderReader,
} from '~/lib/loop/reminders/group/read';
import {
  type GroupReminderVoice,
  sharedGroupReminderVoice,
} from '~/lib/loop/reminders/group/voice';
import { postOpsSlack } from '~/lib/monitoring/ops-slack';
import { RATE_LIMITS } from '~/lib/rate-limit/config';
import type { RateLimiter } from '~/lib/rate-limit/limiter';
import { PostgresRateLimiter } from '~/lib/rate-limit/postgres';
import { considerSignupPoll, considerSignupReaction } from '~/lib/signup/signal';
import { socialWatchlistEnabled } from '~/lib/social/flag';
import { considerSocialForward } from '~/lib/social/forward';
import { considerCarpoolTapback, considerCarpoolTurn } from './carpool';
import type { CarpoolReader } from './carpool-reading';
import type { CarpoolComposer } from './carpool-voice';
import { considerCommonTimeCalendarReply } from './common-time-calendar-ok';
import { type CommonTimePlanPorts, productionCommonTimePlanPorts } from './common-time-plan';
import {
  groupExperienceTurnEnabled,
  groupPollsEnabled,
  linqGroupCarpoolEnabled,
  linqGroupCoparentEnabled,
  linqGroupMembersEnabled,
  linqGroupOnboardingV2Enabled,
  linqGroupPlanRsvpEnabled,
  linqGroupPollsEnabled,
  linqInboundConfigured,
  linqMissingInboundEnv,
  linqMultiFamilyGroupsEnabled,
  linqWebhookSecret,
} from './config';
import { type OneToOneSend, privateAsideOneToOne, resumeConnectLink } from './connect-link-1to1';
import { recordLinqEditWebhook } from './edit';
import { familySpeechLanguage } from './family-outbound';
import {
  LINQ_GROUP_CLAIMED_TEMPLATE_KEY,
  LINQ_GROUP_CLAIM_REFUSED_TEMPLATE_KEY,
  LINQ_GROUP_TRIGGER_1TO1_TEMPLATE_KEY,
  claimHouseholdLinqGroup,
  deliverLinqGroupNotice,
  familyOwnsLinqGroupChat,
  formatLinqLineForParent,
  holdUnknownGroupSender,
  linqGroupClaimRefused,
  linqGroupLineMissing,
  linqGroupOpenLine,
  linqGroupTriggerInOneToOne,
  mapGroupHandlesToFamily,
  matchLinqGroupTrigger,
  noteGroupBackgroundChange,
} from './group';
import { type GroupLineClass, groupAudienceAllows } from './group-audience';
import {
  type GroupCoparentPorts,
  considerGroupCoparent,
  firstSeatableHandle,
  labelAppearingCoparent,
  steerNotedCoparentOneToOne,
} from './group-coparent';
import {
  considerGroupExperience,
  considerGroupExperiencePollVote,
  groupExperienceTakesTheTurn,
} from './group-experience';
import type { GroupExperienceReader } from './group-experience/reading';
import type { GroupExperienceComposer } from './group-experience/voice';
import {
  type GroupLoopGuardPorts,
  type GroupLoopGuardVerdict,
  checkGroupLoopGuard,
  checkGroupLoopGuardSignal,
  countGroupReplies,
  noteGroupLoopGuardTrip,
  noteGroupLoopGuardUnread,
} from './group-loop-guard';
import {
  holdTrueStrangerOnce,
  retryMemberWelcome,
  seatParticipantAdded,
  shouldHoldGroupStranger,
  unseatParticipantRemoved,
} from './group-members';
import { groupMentionFactsFor } from './group-mention-reader';
import type { GroupOnboardingComposer } from './group-onboarding-voice';
import type { GroupPickupClaimReader } from './group-pickup-claim';
import type { CalendarConsentReader } from './group-plan-rsvp/calendar';
import {
  considerCalendarTapback,
  considerGroupPlanRsvp,
  considerGroupPollCardVote,
  considerPrivateCalendarReply,
} from './group-plan-rsvp/inbound';
import type { GroupPollCardPort } from './group-plan-rsvp/poll-turn';
import { isGroupPollCardKind } from './group-plan-rsvp/poll-turn';
import type { GroupPlanRsvpReader } from './group-plan-rsvp/reading';
import { parseLinqTapback } from './group-plan-rsvp/reading';
import { groupPlanRsvpTakesTheTurn } from './group-plan-rsvp/turn';
import type { GroupPlanRsvpComposer } from './group-plan-rsvp/voice';
import { type PrivateAsideModel, sharedPrivateAsideModel } from './group-private-aside';
import { groupReplyTally, noteGroupReplySent } from './group-reply-tally';
import { sendGroupSafeReply } from './group-safe-reply';
import {
  type GroupTurnReader,
  groupTurnFromReading,
  groupTurnReadContext,
  linqGroupTurnAiEnabled,
  sharedGroupTurnReader,
} from './group-turn-reader';
import { captureLogisticsText, takeGroupPickupClaim } from './household-calendar';
import { readSharedLocality } from './location-share';
import { isLogisticsPollKind, recordLogisticsVote } from './logistics-poll';
import {
  forgetSharedGroupPresence,
  noticeSharedGroupAdded,
  presentHouseholds,
  takeMultiFamilyReaction,
  takeMultiFamilyTurn,
  unseatMultiFamilyMember,
} from './multi-family';
import {
  type LinqInboundText,
  type LinqLineHealthEvent,
  type LinqLocationSignal,
  type LinqSignal,
  parseLinqWebhook,
} from './payload';
import { isYearFindPollNone, lookupLinqPollOption } from './poll';
import { type ListChatHandles, ensureRoster, groupRosterTrigger, startGroupRoster } from './roster';
import { askParticipantAdded, askRoster, sayNoFamilyYet } from './roster-ask';
import type { RosterReading } from './roster-reading';
import { ejectWithGroupSeats, removeRosterParticipant, stopInGroup } from './roster-stop';
import { type RosterTurnPorts, takeRosterTurn } from './roster-turn';
import {
  type SecretSantaLineWriter,
  type SecretSantaTurnModel,
  chatHasCollectingDraw,
  secretSantaEnabled,
  secretSantaRunsInChat,
  sharedSecretSantaLineWriter,
} from './secret-santa';
import { releaseHeldDrawsForCustomer } from './secret-santa-send';
import type { SharedGroupReader } from './shared-group-reading';
import type { SharedGroupComposer } from './shared-group-voice';
import {
  LINQ_WEBHOOK_TIMEOUT_MS,
  LINQ_WEBHOOK_VERSION,
  verifyLinqWebhookSignature,
} from './signature';
import { type LinqEffectResult, type LinqTapback, listLinqParticipantHandles } from './transport';

/**
 * VIL-335 — POST /api/channels/linq/inbound.
 *
 * VIL-945 — production acks before this turn. The route verifies and stores
 * the body; the drain calls this function with that stored body and no
 * signature check, because Linq's replay window has already closed. The door
 * tests call it with the request. Signature first,
 * then the pinned payload version, then `routeInboundText`: normalize the sender
 * handle, resolve it on the phone blind index, and hand a finished intake off
 * to C1. The person is not forked. The pipe is recorded as `imessage`, with the
 * Linq chat id on the row, so the router's reply goes back into that chat.
 *
 * A missing secret or API key is `linq_not_configured` (503). Nothing is parsed
 * and nothing is written. Linq retries a 503, so a secret that lands inside the
 * retry window still delivers the text.
 *
 * A group chat is the household year only after Hale writes
 * `families.linq_group_chat_id`. The parent starts the group and sends the
 * trigger; that write is the claim. A group that is not claimed yet is not
 * handed to the coach. An unknown number is held and not enrolled.
 * With the flag off, the second person in a claimed group is seated the way
 * they are today. With `LINQ_GROUP_ONBOARDING_V2_ENABLED`, nobody is seated
 * because they appeared: Hale asks who is who and a person is seated only on
 * their own reply (roster-turn.ts), before anything else reads the message.
 * SMS does not read the flag.
 * Reactions, typing, and participant events answer 200. A poll vote for a
 * find title becomes that title and enters the same router a typed reply
 * would. "None of these" is recorded and not routed, so that turn asks nothing.
 *
 * Outbound echoes and events this door does not act on answer 200 with a
 * named outcome. A 4xx/5xx would make Linq retry work this door is declining
 * on purpose.
 *
 * A 1:1 `message.received` is marked read on Linq before the turn finishes
 * thinking. That call is best-effort: a refusal is logged and the reply still
 * goes out. Group chats are not marked — Linq delivers nothing there.
 *
 * `message.delivered`, `message.read`, and `message.failed` are the exception:
 * they update the outbound ledger row (the same monotonic write the status
 * callback uses) and answer 200 either way. `unknown_message` is
 * logged. A read is stored as delivered — the status enum has no further
 * state — and the log line keeps the event name so pacing can tell them apart.
 */

function json(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status });
}

/** A turn Linq must deliver again is a 503. A finished one stays 200. */
function redeliveryJson(outcome: InboundRouteOutcome): Response {
  const status = linqRedelivers(outcome) ? 503 : 200;
  return json({ outcome: inboundOutcomeName(outcome) }, status);
}

export interface OpenedLinqInbound {
  /** The verified raw body. The turn parses it again; the ack stores it encrypted. */
  rawBody: string;
  payload: unknown;
  /** When Linq stops waiting on this delivery. The drain omits it. */
  answerBy: Date;
  webhookId: string | null;
}

/**
 * Signature, version, and JSON. A Response is the door's answer and the turn
 * has not run. The parsed payload is only for the ack's kind decision.
 */
export async function openLinqInbound(
  req: Request,
  deps: Pick<InboundRouteDeps, 'log' | 'countOutcome' | 'now'>,
): Promise<Response | OpenedLinqInbound> {
  if (!linqInboundConfigured()) {
    deps.log.warn(
      { missing: linqMissingInboundEnv() },
      'linq inbound: not configured — the door is dark',
    );
    return json({ error: 'linq_not_configured' }, 503);
  }

  const rawBody = await req.text();
  const secret = linqWebhookSecret();
  // Configured above, so the secret is present. Read again so the verifier never
  // sees a value this function invented.
  if (!secret) {
    deps.log.warn({ missing: ['LINQ_WEBHOOK_SECRET'] }, 'linq inbound: not configured');
    return json({ error: 'linq_not_configured' }, 503);
  }

  const timestamp = req.headers.get('webhook-timestamp');
  const valid = verifyLinqWebhookSignature({
    secret,
    rawBody,
    webhookId: req.headers.get('webhook-id'),
    timestamp,
    signature: req.headers.get('webhook-signature'),
    now: deps.now?.(),
  });
  if (!valid) return json({ error: 'invalid_signature' }, 403);
  // Signed, so a number: when Linq stops waiting for this attempt.
  const answerBy = new Date(Number(timestamp) * 1000 + LINQ_WEBHOOK_TIMEOUT_MS);

  const version = new URL(req.url).searchParams.get('version');
  if (version !== LINQ_WEBHOOK_VERSION) {
    deps.log.error(
      { version },
      'linq inbound: subscription URL is not pinned to webhook version 2026-02-03',
    );
    await deps.countOutcome('malformed');
    return json({ error: 'unsupported_webhook_version' }, 400);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    deps.log.error('linq inbound: authentic POST whose body is not JSON');
    await deps.countOutcome('malformed');
    return json({ outcome: 'malformed' });
  }
  return {
    rawBody,
    payload,
    answerBy,
    webhookId: req.headers.get('webhook-id'),
  };
}

export async function handleLinqInboundRequest(
  req: Request,
  deps: InboundRouteDeps & {
    /** Test seam. Production calls Linq. A miss is logged and never fails the turn. */
    markRead?: (input: { chatId: string }) => Promise<LinqEffectResult>;
    /** Test seam for the unknown-sender hold. Production texts the group. */
    holdGroup?: (input: { chatId: string }) => Promise<'sent' | 'not_sent'>;
    /**
     * Test seam for a claim ack or a 1:1 trigger nudge. Production sends
     * through Linq inside {@link deliverLinqGroupNotice}.
     */
    sendGroupText?: (input: { chatId: string; text: string; replyTo?: string }) => Promise<{
      providerMessageId: string;
    }>;
    /** Test seam. Production reads Linq and keeps the street address inside that door. */
    readSharedLocality?: typeof readSharedLocality;
    /** Test seam for group onboarding v2's lines. Production composes with the model. */
    groupVoice?: GroupOnboardingComposer;
    /** Test seam for VIL-456 shared-group lines. Production composes with the model. */
    sharedGroupVoice?: SharedGroupComposer;
    /** Test seam for reading a roster reply. Production uses the model. */
    readGroupReply?: (text: string) => Promise<RosterReading>;
    /** Test seam for GET /chats/{id}. Production calls Linq. */
    listChatHandles?: ListChatHandles;
    /** Test seam for group onboarding v2's 1:1 lines. Production calls Linq. */
    oneToOne?: OneToOneSend;
    /** Test seam for the family group's per-chat budget. Production is Postgres. */
    groupLimiter?: RateLimiter;
    /** VIL-440 test seam. Production uses the shared model reader when the flag is on. */
    groupTurnReader?: GroupTurnReader;
    /** VIL-445 test seam. Production uses the shared carpool reader when the flag is on. */
    carpoolReader?: CarpoolReader;
    /** VIL-445 test seam. Production composes with the model. */
    carpoolVoice?: CarpoolComposer;
    /** VIL-448 test seams. Production reads and writes with the model when the flag is on. */
    groupReminderReader?: GroupReminderReader;
    groupReminderVoice?: GroupReminderVoice | null;
    /** VIL-444 test seam. Production uses the shared model reader when the clash flag is on. */
    groupPickupClaimReader?: GroupPickupClaimReader;
    /** VIL-442 test seam. Production uses the shared plan RSVP reader when the flag is on. */
    groupPlanRsvpReader?: GroupPlanRsvpReader;
    /** VIL-442 test seam. Production composes with the model when the flag is on. */
    groupPlanRsvpComposer?: GroupPlanRsvpComposer;
    /** VIL-503 test seam. Production uses the shared calendar consent reader. */
    groupPlanCalendarConsentReader?: CalendarConsentReader;
    /** VIL-457 test seam. Production uses the shared private-aside model. */
    privateAsideModel?: PrivateAsideModel;
    /** VIL-471 test seam. Production sends the native card through sendChoicePoll. */
    groupPollCard?: GroupPollCardPort;
    /** VIL-399 test seam. Production uses the shared experience reader when the flag is on. */
    groupExperienceReader?: GroupExperienceReader;
    /** VIL-399 test seam. Production composes with the model when the flag is on. */
    groupExperienceComposer?: GroupExperienceComposer;
    /** VIL-459 test seam. Production places a picked common time with the real invite sender. */
    commonTimePlan?: CommonTimePlanPorts;
    /** VIL-686 test seam. Production reads a Secret Santa turn with the model. */
    secretSantaTurn?: SecretSantaTurnModel;
    /** VIL-686 test seam. Production writes every Secret Santa line with the model. */
    secretSantaLine?: SecretSantaLineWriter;
    /** VIL-728 test seam. Production pages #ops through pageOps when the loop guard trips. */
    groupLoopGuardPage?: GroupLoopGuardPorts['page'];
    /** VIL-728 test seam. Production reads a shared-group turn with the shared model reader. */
    sharedGroupReader?: SharedGroupReader;
  },
  /**
   * VIL-945. The drain already verified this body at the webhook. Passing it
   * skips the signature check, which would fail once Linq's replay window
   * closed. Absent on the request path the door tests call.
   */
  resumed?: { rawBody: string; answerBy?: Date },
): Promise<Response> {
  let rawBody: string;
  let answerBy: Date | undefined;
  if (resumed) {
    rawBody = resumed.rawBody;
    answerBy = resumed.answerBy;
  } else {
    const opened = await openLinqInbound(req, deps);
    if (opened instanceof Response) return opened;
    rawBody = opened.rawBody;
    answerBy = opened.answerBy;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    deps.log.error('linq inbound: body is not JSON');
    await deps.countOutcome('malformed');
    return json({ outcome: 'malformed' });
  }

  const parsed = parseLinqWebhook(payload, deps.now?.() ?? new Date());
  if (parsed.kind === 'receipt') {
    const { receipt } = parsed;
    const apply = await applyDeliveryStatus(deps.database, {
      providerMessageId: receipt.messageId,
      rawStatus: receipt.rawStatus,
      errorCode: receipt.errorCode,
    });
    deps.log.info(
      { event: receipt.event, apply, providerMessageId: receipt.messageId },
      'linq receipt',
    );
    if (apply === 'unknown_message') {
      deps.log.warn(
        { event: receipt.event, providerMessageId: receipt.messageId },
        'linq receipt: no ledger row for this provider id',
      );
    }
    await deps.countOutcome('receipt');
    return json({ outcome: 'receipt', apply });
  }
  if (parsed.kind === 'edit') {
    const apply = await recordLinqEditWebhook(deps.database, parsed.edit);
    deps.log.info(
      {
        apply,
        providerMessageId: parsed.edit.messageId,
        partIndex: parsed.edit.partIndex,
        isFromMe: parsed.edit.isFromMe,
      },
      'linq edit',
    );
    await deps.countOutcome('message_edited');
    return json({ outcome: 'message_edited', apply });
  }
  if (parsed.kind === 'ignored') {
    const outcome = IGNORE_OUTCOME[parsed.reason];
    deps.log.info({ outcome }, 'linq inbound: ignored');
    await deps.countOutcome(...ignoreCount(parsed.reason));
    return json({ outcome });
  }
  if (parsed.kind === 'signal') return handleLinqSignal(deps, parsed.signal);
  if (parsed.kind === 'line_health') return handleLinqLineHealth(deps, parsed.line);
  if (parsed.kind === 'location') return handleLinqLocation(deps, parsed.location);
  if (parsed.kind === 'group') return handleLinqGroup(deps, parsed.message, answerBy);

  const message = parsed.message;
  const turnStarted = Date.now();
  // Read receipt first, overlapping the turn. Linq's mark-as-read is what puts
  // "Read" under the parent's bubble. It must not be able to fail the reply:
  // the promise is awaited below, and every result but `accepted` is a log line.
  const markRead = deps.markRead ?? markLinqChatRead;
  const readPromise = markRead({ chatId: message.chatId });
  let outcome: InboundRouteOutcome;
  let answered: Record<string, unknown> | null = null;
  try {
    // The machine takes it too. Not every text in a 1:1 gets there.
    await takeHeldReply(deps.database, {
      from: message.senderHandle,
      providerId: message.messageId,
    });
    const steered = await steerNotedCoparentOneToOne(deps.database, message, coparentPorts(deps));
    if (steered.type === 'done') {
      outcome = reasoned(steered.count, 'group_coparent_quiet');
      answered = steered.body;
    } else {
      const trigger = matchLinqGroupTrigger(message.text);
      if (trigger) {
        const mapped = await mapGroupHandlesToFamily(deps.database, {
          sender: message.senderHandle,
          others: [],
        });
        if (mapped.status === 'same_family') {
          const nudge = await answerGroupTriggerInOneToOne(deps, message, mapped);
          outcome = nudge.count;
          answered = nudge.body;
        } else {
          outcome = await routeOneToOne(deps, message, answerBy);
        }
      } else {
        if (linqGroupOnboardingV2Enabled()) {
          const ports = rosterPorts(deps);
          const resumed = await resumeConnectLink(deps.database, {
            phone: message.senderHandle,
            now: ports.now,
            voice: ports.voice,
            oneToOne: ports.oneToOne,
            groupSend: ports.send,
          });
          if (resumed.outcome !== 'nothing_owed' && resumed.outcome !== 'flag_off') {
            deps.log.info({ outcome: resumed.outcome }, 'linq inbound: connect link resumed 1:1');
          }
        }
        const calendarReply = await privateCalendarReply(deps, message);
        if (calendarReply) {
          outcome = calendarReply.count;
          answered = calendarReply.body;
        } else {
          outcome = await routeOneToOne(deps, message, answerBy);
        }
      }
    }
    // VIL-686: a customer's held Secret Santa draw goes as a reply to their own text, after
    // their turn (a STOP in it has already revoked the channel, which then resolves to
    // nobody). A miss is named and never fails the turn.
    try {
      const released = await releaseHeldDrawsForCustomer(
        deps.database,
        { phone: message.senderHandle, now: deps.now?.() ?? new Date() },
        { writer: deps.secretSantaLine ?? sharedSecretSantaLineWriter(), oneToOne: deps.oneToOne },
      );
      if (released.outcomes.length > 0) {
        deps.log.info(
          { outcome: 'secret_santa_released', delivered: released.delivered },
          'linq inbound: held secret santa draws released 1:1',
        );
      }
    } catch (err) {
      deps.log.error(
        {
          outcome: 'secret_santa_release_failed',
          err: err instanceof Error ? err.name : 'unknown',
        },
        'linq inbound: held secret santa draws not released',
      );
    }
  } finally {
    try {
      const read = await readPromise;
      if (read.status !== 'accepted') {
        deps.log.warn(
          {
            outcome: read.status,
            ...(read.status === 'refused' ? { code: read.code, httpStatus: read.httpStatus } : {}),
            ...(read.status === 'unreachable' ? { reason: read.reason } : {}),
          },
          'linq inbound: mark read did not land',
        );
      }
    } catch (err) {
      deps.log.warn(
        { outcome: 'unreachable', reason: err instanceof Error ? err.name : 'unknown' },
        'linq inbound: mark read did not land',
      );
    }
  }
  if (answered) {
    deps.log.info(
      { outcome: answered.outcome, providerMessageId: message.messageId },
      'linq inbound: group trigger in the 1:1',
    );
    await deps.countOutcome(...countedInbound(outcome));
    return json(answered);
  }
  deps.log.info(
    {
      outcome: inboundOutcomeName(outcome),
      providerMessageId: message.messageId,
      elapsedMs: Date.now() - turnStarted,
    },
    'linq inbound: routed',
  );
  await deps.countOutcome(...countedInbound(outcome));
  // Released, or held by a turn that may have died: Linq retries a 503.
  return redeliveryJson(outcome);
}

async function handleLinqLocation(
  deps: Parameters<typeof handleLinqInboundRequest>[1],
  location: LinqLocationSignal,
): Promise<Response> {
  if (location.event === 'location.sharing.stopped') {
    await deps.countOutcome('location_stopped');
    return json({ outcome: 'location_stopped' });
  }
  if (!firstTouchLadderEnabled()) {
    deps.log.info(
      { outcome: 'location_ignored' },
      'linq inbound: location share while ladder is off',
    );
    await deps.countOutcome('location_ignored');
    return json({ outcome: 'location_ignored' });
  }
  const phone = normalizePhoneE164(location.sharedBy);
  if (!phone) {
    deps.log.info(
      { outcome: 'location_handle_not_phone' },
      'linq inbound: location share is not a phone handle',
    );
    await deps.countOutcome('location_handle_not_phone');
    return json({ outcome: 'location_handle_not_phone' });
  }
  const session = await loadOpenSession(deps.database, phone);
  if (!session || session.state !== 'awaiting_place') {
    deps.log.info(
      { outcome: 'location_not_waiting' },
      'linq inbound: location share is not a place ask',
    );
    await deps.countOutcome('location_not_waiting');
    return json({ outcome: 'location_not_waiting' });
  }
  const read = deps.readSharedLocality ?? readSharedLocality;
  const shared = await read(location.chatId);
  if (shared.status !== 'locality') {
    deps.log.info(
      {
        outcome: 'location_unread',
        read: shared.status,
        ...(shared.status === 'refused' ? { code: shared.code } : {}),
      },
      'linq inbound: location share had no locality',
    );
    await deps.countOutcome('location_unread');
    return json({ outcome: 'location_unread' });
  }
  const providerId =
    location.eventId ?? `location:${location.chatId}:${location.beganAt ?? 'open'}`;
  const outcome = await routeInboundText(deps, {
    from: phone,
    transport: 'imessage',
    body: shared.locality,
    providerId,
    receivedAt: deps.now?.() ?? new Date(),
    chatId: location.chatId,
    // A location share carries no is_group, and only Linq's own is_group may record a
    // chat as a 1:1 (`channel_messages.in_group`): unknown is recorded as unknown.
    isGroup: undefined,
  });
  deps.log.info(
    { outcome: inboundOutcomeName(outcome) },
    'linq inbound: location share continued the ladder',
  );
  await deps.countOutcome(...countedInbound(outcome));
  return redeliveryJson(outcome);
}

async function routeOneToOne(
  deps: LinqDoorDeps,
  message: LinqInboundText,
  answerBy?: Date,
): Promise<InboundRouteOutcome> {
  // A forwarded link is queued for extraction. The reply the parent was already
  // going to get does not change, and a failure here is named rather than fatal.
  if (socialWatchlistEnabled()) {
    try {
      const forward = await considerSocialForward(deps.database, {
        text: message.text,
        senderHandle: message.senderHandle,
      });
      if (forward.status === 'queued') {
        deps.log.info({ outcome: 'social_forward_queued' }, 'linq inbound: social forward queued');
      }
    } catch (err) {
      deps.log.error(
        { err, outcome: 'social_forward_failed' },
        'linq inbound: social forward failed',
      );
    }
  }
  return routeInboundText(deps, {
    from: message.senderHandle,
    transport: 'imessage',
    body: message.text,
    providerId: message.messageId,
    receivedAt: message.receivedAt,
    sentAt: message.sentAt,
    chatId: message.chatId,
    isGroup: message.isGroup,
    providerAnsweredKeyword: null,
    media: message.media,
    ...(message.service ? { service: message.service } : {}),
    answerBy,
  });
}

type LinqDoorDeps = Parameters<typeof handleLinqInboundRequest>[1];

function coparentPorts(deps: LinqDoorDeps): GroupCoparentPorts {
  return {
    now: deps.now?.() ?? new Date(),
    recordInbound: (message, owner) => recordHandledInbound(deps, message, owner),
  };
}

function rosterPorts(deps: LinqDoorDeps): RosterTurnPorts {
  return {
    now: deps.now?.() ?? new Date(),
    voice: deps.groupVoice,
    readReply: deps.readGroupReply,
    send: deps.sendGroupText,
    oneToOne: deps.oneToOne,
    sharedVoice: deps.sharedGroupVoice,
    listHandles: deps.listChatHandles,
    recordInbound: (message, owner) => recordHandledInbound(deps, message, owner),
  };
}

function multiFamilyPorts(deps: LinqDoorDeps) {
  return {
    send: deps.sendGroupText,
    reader: deps.sharedGroupReader,
    listHandles: deps.listChatHandles,
    composer: deps.sharedGroupVoice,
    santaTurn: deps.secretSantaTurn,
    santaLine: deps.secretSantaLine,
  };
}

/**
 * VIL-399 — RSVP/time polls, a posted link, or a private question, behind the
 * new default-off flags. Chatter and a missed read stay quiet and leave the
 * rest of the group door the turn.
 */
async function privateCalendarReply(
  deps: LinqDoorDeps,
  message: LinqInboundText,
): Promise<{ count: InboundRouteOutcome; body: Record<string, unknown> } | null> {
  const mapped = await mapGroupHandlesToFamily(deps.database, {
    sender: message.senderHandle,
    others: [],
  });
  if (mapped.status !== 'same_family') return null;
  const reply = await considerPrivateCalendarReply(
    {
      database: deps.database,
      now: deps.now?.() ?? new Date(),
      composer: deps.groupPlanRsvpComposer,
      reader: deps.groupPlanRsvpReader,
      consentReader: deps.groupPlanCalendarConsentReader,
      oneToOne: deps.oneToOne,
    },
    {
      senderUserId: mapped.userId,
      senderName: null,
      chatId: message.chatId,
      text: message.text,
    },
  );
  if (!reply.handled) {
    const common = await considerCommonTimeCalendarReply(deps.database, {
      familyId: mapped.familyId,
      userId: mapped.userId,
      senderName: null,
      chatId: message.chatId,
      text: message.text,
      now: deps.now?.() ?? new Date(),
      ...(deps.oneToOne ? { oneToOne: deps.oneToOne } : {}),
      ...(deps.groupPlanCalendarConsentReader
        ? { reader: deps.groupPlanCalendarConsentReader }
        : {}),
      ...(deps.groupPlanRsvpComposer ? { composer: deps.groupPlanRsvpComposer } : {}),
    });
    if (!common.handled) return null;
    deps.log.info({ outcome: common.outcome }, 'linq inbound: common-time calendar reply');
    return {
      count: reasoned(common.count, 'calendar_reply_unsent'),
      body: { outcome: common.outcome },
    };
  }
  deps.log.info({ outcome: reply.outcome }, 'linq inbound: private calendar reply');
  return {
    count: reasoned(reply.count, 'calendar_reply_unsent'),
    body: {
      outcome: reply.outcome,
      ...(reply.notice ? { notice: reply.notice } : {}),
    },
  };
}

async function tryGroupExperienceTurn(
  deps: LinqDoorDeps,
  input: {
    chatId: string;
    senderHandle: string;
    text: string;
  },
): Promise<Response | null> {
  if (!groupExperienceTurnEnabled()) return null;
  const covering =
    (await familyIdForClaimedChat(deps.database, input.chatId)) ??
    (
      await presentHouseholds(deps.database, input.chatId, {
        includeStopped: false,
        includeLeft: false,
      })
    )[0] ??
    null;
  if (!covering) return null;
  const mappedSender = await mapGroupHandlesToFamily(deps.database, {
    sender: input.senderHandle,
    others: [],
  });
  const result = await considerGroupExperience(
    {
      database: deps.database,
      now: deps.now?.() ?? new Date(),
      send: deps.sendGroupText,
      reader: deps.groupExperienceReader,
      composer: deps.groupExperienceComposer,
    },
    {
      chatId: input.chatId,
      senderHandle: input.senderHandle,
      senderUserId: mappedSender.status === 'same_family' ? mappedSender.userId : null,
      senderFamilyId: mappedSender.status === 'same_family' ? mappedSender.familyId : null,
      coveringFamilyId: covering,
      text: input.text,
    },
  );
  if (!groupExperienceTakesTheTurn(result)) return null;
  deps.log.info({ outcome: result.outcome }, 'linq inbound: group experience');
  await deps.countOutcome(...countedFor(result.count, 'group_experience_quiet'));
  return json({
    outcome: result.outcome,
    ...(result.notice ? { notice: result.notice } : {}),
  });
}

async function tryGroupExperiencePollVote(
  deps: LinqDoorDeps,
  input: {
    chatId: string;
    senderHandle: string;
    optionId: string;
    event: 'added' | 'removed';
  },
): Promise<Response | null> {
  if (!groupPollsEnabled()) return null;
  const mappedSender = await mapGroupHandlesToFamily(deps.database, {
    sender: input.senderHandle,
    others: [],
  });
  const vote = await considerGroupExperiencePollVote(
    {
      database: deps.database,
      now: deps.now?.() ?? new Date(),
      send: deps.sendGroupText,
      composer: deps.groupExperienceComposer,
    },
    {
      chatId: input.chatId,
      senderHandle: input.senderHandle,
      senderUserId: mappedSender.status === 'same_family' ? mappedSender.userId : null,
      optionId: input.optionId,
      event: input.event,
    },
  );
  if (!vote.handled) return null;
  deps.log.info({ outcome: vote.outcome }, 'linq inbound: group experience poll vote');
  await deps.countOutcome(...countedFor(vote.count, 'group_experience_quiet'));
  return json({ outcome: vote.outcome });
}

/** VIL-442 — RSVP for any plan. Banter and a missed read leave the rest of the door the turn. */
async function tryGroupPlanRsvpTurn(
  deps: LinqDoorDeps,
  input: {
    chatId: string;
    senderHandle: string;
    text: string;
    tapback: LinqTapback | null;
    tapbackMessageId?: string | null;
  },
): Promise<Response | null> {
  if (!linqGroupPlanRsvpEnabled() && !linqGroupPollsEnabled()) return null;
  const mappedSender = await mapGroupHandlesToFamily(deps.database, {
    sender: input.senderHandle,
    others: [],
  });
  const rsvp = await considerGroupPlanRsvp(
    {
      database: deps.database,
      now: deps.now?.() ?? new Date(),
      send: deps.sendGroupText,
      reader: deps.groupPlanRsvpReader,
      composer: deps.groupPlanRsvpComposer,
      pollCard: deps.groupPollCard,
      consentReader: deps.groupPlanCalendarConsentReader,
      oneToOne: deps.oneToOne,
    },
    {
      chatId: input.chatId,
      senderHandle: input.senderHandle,
      senderUserId: mappedSender.status === 'same_family' ? mappedSender.userId : null,
      text: input.text,
      tapback: input.tapback,
      tapbackMessageId: input.tapbackMessageId,
      secretSanta: await secretSantaRunsInChat(deps.database, input.chatId),
    },
  );
  if (!groupPlanRsvpTakesTheTurn(rsvp)) return null;
  deps.log.info(
    { outcome: rsvp.outcome },
    input.tapback ? 'linq inbound: group plan rsvp tapback' : 'linq inbound: group plan rsvp',
  );
  await deps.countOutcome(...countedFor(rsvp.count, 'group_plan_quiet'));
  return json({
    outcome: rsvp.outcome,
    ...(rsvp.notice ? { notice: rsvp.notice } : {}),
  });
}

/**
 * VIL-471 — a tap on a native group poll card counts for anyone in the chat,
 * so it is read before the same-family sender check the 1:1 polls use.
 */
async function tryGroupPollCardVote(
  deps: LinqDoorDeps,
  input: {
    chatId: string;
    senderHandle: string;
    optionId: string;
    event: 'added' | 'removed';
  },
): Promise<Response | null> {
  if (!linqGroupPollsEnabled()) return null;
  const option = await lookupLinqPollOption(deps.database, input.optionId);
  if (!option || option.chatId !== input.chatId || !isGroupPollCardKind(option.pollKind)) {
    return null;
  }
  const mappedSender = await mapGroupHandlesToFamily(deps.database, {
    sender: input.senderHandle,
    others: [],
  });
  const vote = await considerGroupPollCardVote(
    {
      database: deps.database,
      now: deps.now?.() ?? new Date(),
      send: deps.sendGroupText,
      composer: deps.groupPlanRsvpComposer,
      pollCard: deps.groupPollCard,
    },
    {
      chatId: input.chatId,
      senderHandle: input.senderHandle,
      senderUserId: mappedSender.status === 'same_family' ? mappedSender.userId : null,
      event: input.event,
      optionId: input.optionId,
      card: {
        providerMessageId: option.providerMessageId,
        familyId: option.familyId,
        pollKind: option.pollKind,
        subjectKey: option.subjectKey,
      },
    },
  );
  if (!vote.handled) return null;
  deps.log.info({ outcome: vote.outcome }, 'linq inbound: group poll card vote');
  await deps.countOutcome(...countedFor(vote.count, 'group_plan_quiet'));
  return json({
    outcome: vote.outcome,
    ...(vote.notice ? { notice: vote.notice } : {}),
  });
}

/**
 * VIL-728, VIL-767 — the loop guard (group-loop-guard.ts), with `GROUP_LOOP_GUARD_ENABLED`
 * exactly `true`. Someone seated in the chat always goes on, and their message reopens a
 * quiet chat. Anyone else goes on until Hale has answered unseated senders the cap with no
 * seated person speaking; then this answers 200 with `group_loop_guard_quiet`: no turn runs,
 * nothing is recorded and nothing is sent. The only read is the opt-out read the group paths
 * of this door already make, and a stop or a start goes on. A guard that cannot read pages
 * #ops and the turn runs as with the flag off.
 */
async function withGroupLoopGuard(
  deps: LinqDoorDeps,
  turn: {
    chatId: string;
    providerMessageId: string | null;
    /** Empty for a tapback or a vote, which is never an opt-out. */
    text: string;
    check: (now: Date) => Promise<GroupLoopGuardVerdict>;
  },
  answer: (deps: LinqDoorDeps) => Promise<Response>,
): Promise<Response> {
  const { providerMessageId } = turn;
  let guard: GroupLoopGuardVerdict;
  try {
    guard = await turn.check(deps.now?.() ?? new Date());
  } catch (err) {
    deps.log.error(
      {
        outcome: 'group_loop_guard_unread',
        err: err instanceof Error ? err.name : 'unknown',
        providerMessageId,
      },
      'linq inbound: group loop guard could not read, the turn runs unguarded',
    );
    // Beside the turn, so a slow page never holds the parent's answer.
    const [response] = await Promise.all([
      answer(deps),
      noteGroupLoopGuardUnread(deps.database, { page: deps.groupLoopGuardPage }),
    ]);
    return response;
  }
  if (guard.verdict === 'off' || guard.verdict === 'not_group') return answer(deps);
  if (guard.verdict === 'open') return answerCounted(deps, turn, guard.run, answer);
  if (guard.verdict === 'person') {
    if (guard.resumed) {
      deps.log.info(
        { outcome: 'group_loop_guard_resumed', providerMessageId },
        'linq inbound: a person spoke, the group loop guard reopened the chat',
      );
    }
    return answer(deps);
  }
  if (guard.tripped && guard.haleSince !== null) {
    const trip = await noteGroupLoopGuardTrip(
      deps.database,
      { chatId: turn.chatId, haleSince: guard.haleSince, cap: guard.cap, run: guard.run },
      { page: deps.groupLoopGuardPage },
    );
    deps.log.warn(
      {
        outcome: 'group_loop_guard_tripped',
        haleSince: guard.haleSince,
        cap: guard.cap,
        audited: trip.audited,
        auditFailed: trip.auditFailed,
        page: trip.page,
        providerMessageId,
      },
      'linq inbound: group loop guard tripped, Hale is quiet here until a person speaks',
    );
  }
  // One cached read per text, and none at all for a message with no text.
  const optOut = turn.text.trim()
    ? await readIntentOnce(sharedOptOutReader(), { text: turn.text, language: null })
    : { intent: 'none' as const };
  if (optOut?.intent === 'stop' || optOut?.intent === 'start') {
    deps.log.info(
      { outcome: 'group_loop_guard_opt_out', optOut: optOut.intent, providerMessageId },
      'linq inbound: an opt-out goes on through a quiet group',
    );
    return answer(deps);
  }
  if (!optOut) {
    // Quiet, like any other unread group text: letting it through would end the quiet.
    // It is not a family opt-out hold and it does not page (VIL-931). A 1:1 read of the
    // same words is queued and read again.
    deps.log.warn(
      { outcome: 'group_loop_guard_opt_out_unread', cap: guard.cap, providerMessageId },
      'linq inbound: a text nobody could read was held in a quiet group',
    );
    await deps.countOutcome('ignored', 'opt_out_unread');
    return json({ outcome: 'group_loop_guard_opt_out_unread' });
  }
  deps.log.info(
    {
      outcome: 'group_loop_guard_quiet',
      tripped: guard.tripped,
      cap: guard.cap,
      providerMessageId,
    },
    'linq inbound: group turn',
  );
  await deps.countOutcome('rate_limited');
  return json({ outcome: 'group_loop_guard_quiet' });
}

/** Runs an unseated sender's turn and adds what Hale answered it with to their run. */
async function answerCounted(
  deps: LinqDoorDeps,
  turn: { chatId: string; providerMessageId: string | null },
  run: Date | null,
  answer: (deps: LinqDoorDeps) => Promise<Response>,
): Promise<Response> {
  if (!run) return answer(deps);
  const tally = groupReplyTally(turn.chatId);
  const { sendGroupText } = deps;
  const counted: LinqDoorDeps = {
    ...deps,
    enqueue: async (job) => {
      await deps.enqueue(job);
      tally.noteQueued();
    },
    ...(sendGroupText
      ? {
          sendGroupText: async (input) => {
            const sent = await sendGroupText(input);
            noteGroupReplySent(input.chatId, sent.providerMessageId);
            return sent;
          },
        }
      : {}),
  };
  try {
    return await tally.run(() => answer(counted));
  } finally {
    const replies = tally.count();
    if (replies > 0) {
      try {
        await countGroupReplies(deps.database, {
          chatId: turn.chatId,
          run,
          replies,
          now: deps.now?.() ?? new Date(),
        });
      } catch (err) {
        deps.log.error(
          {
            outcome: 'group_loop_guard_uncounted',
            replies,
            err: err instanceof Error ? err.name : 'unknown',
            providerMessageId: turn.providerMessageId,
          },
          'linq inbound: group loop guard could not count what Hale answered',
        );
        await noteGroupLoopGuardUnread(deps.database, { page: deps.groupLoopGuardPage });
      }
    }
  }
}

/**
 * A group is the household year only once Hale has claimed it. The trigger
 * from an enrolled parent of one family is that claim. Anyone else is held,
 * and a STOP from them sends nothing. A STOP from a parent still routes, so
 * the opt-out does not wait on the claim.
 */
/** VIL-466 groups · the Preview group door runs this same handler, unsigned. */
export function handleLinqGroupMessage(
  deps: LinqDoorDeps,
  message: LinqInboundText,
): Promise<Response> {
  return handleLinqGroup(deps, message);
}

async function handleLinqGroup(
  deps: LinqDoorDeps,
  message: LinqInboundText,
  answerBy?: Date,
): Promise<Response> {
  // VIL-728: before any group path can answer, so a bot loop is cut on every one of them.
  return withGroupLoopGuard(
    deps,
    {
      chatId: message.chatId,
      providerMessageId: message.messageId,
      text: message.text,
      check: (now) =>
        checkGroupLoopGuard(deps.database, {
          chatId: message.chatId,
          senderHandle: message.senderHandle,
          now,
        }),
    },
    (guarded) => answerLinqGroup(guarded, message, answerBy),
  );
}

async function answerLinqGroup(
  deps: LinqDoorDeps,
  message: LinqInboundText,
  answerBy?: Date,
): Promise<Response> {
  // VIL-686: while this chat's Secret Santa is collecting, "I'm in" and "count me out" are
  // its words, so the RSVP door waits until the shared-group turn has read them. A row,
  // not words, decides it.
  const santaCollecting =
    linqMultiFamilyGroupsEnabled() &&
    secretSantaEnabled() &&
    (await chatHasCollectingDraw(deps.database, message.chatId));
  // A plan ask in a multi-family chat must run before the shared-group reader,
  // or it is handed back as a question and falls into the mixed-family hold.
  const rsvpFirst = santaCollecting
    ? null
    : await tryGroupPlanRsvpTurn(deps, {
        chatId: message.chatId,
        senderHandle: message.senderHandle,
        text: message.text,
        tapback: null,
      });
  if (rsvpFirst) return rsvpFirst;

  if (linqMultiFamilyGroupsEnabled()) {
    const shared = await takeMultiFamilyTurn(
      deps.database,
      {
        chatId: message.chatId,
        senderHandle: message.senderHandle,
        otherHandles: message.otherHandles,
        text: message.text,
        providerMessageId: message.messageId,
        receivedAt: message.receivedAt,
        sentAt: message.sentAt,
        now: deps.now?.() ?? new Date(),
        send: deps.sendGroupText,
        privateAside: {
          model: deps.privateAsideModel ?? sharedPrivateAsideModel(),
          sendOneToOne: privateAsideOneToOne(deps.database, {
            now: deps.now?.() ?? new Date(),
            send: deps.oneToOne,
          }),
        },
      },
      {
        ...multiFamilyPorts(deps),
        commonTimePlan:
          deps.commonTimePlan ??
          productionCommonTimePlanPorts(
            deps.database,
            privateAsideOneToOne(deps.database, {
              now: deps.now?.() ?? new Date(),
              send: deps.oneToOne,
            }),
          ),
        optOut: async (text) => {
          const intent = await optOutIntentOf(text);
          return intent === 'stop' || intent === 'start' ? intent : 'none';
        },
      },
    );
    if (shared.handled) {
      deps.log.info(
        { outcome: shared.outcome, aside: shared.aside },
        'linq inbound: multi-family group',
      );
      await deps.countOutcome(...countedFor(shared.count, 'group_shared_quiet'));
      return json({
        outcome: shared.outcome,
        ...(shared.notice ? { notice: shared.notice } : {}),
      });
    }
    if (shared.quiet) {
      deps.log.info({ outcome: 'group_shared_quiet' }, 'linq inbound: multi-family group');
      await deps.countOutcome('ignored', 'group_shared_quiet');
      return json({ outcome: 'group_shared_quiet' });
    }
  }
  if (linqGroupOnboardingV2Enabled()) {
    const stopped = await stopInGroup(deps.database, message, rosterPorts(deps));
    if (stopped.handled) {
      deps.log.info({ outcome: stopped.outcome }, 'linq inbound: group STOP');
      await deps.countOutcome(...countedFor(stopped.count, 'group_opt_out'));
      return json(stopped.body);
    }
    const turn = await takeRosterTurn(deps.database, message, rosterPorts(deps));
    if (turn.handled) {
      deps.log.info({ outcome: turn.outcome }, 'linq inbound: group roster');
      await deps.countOutcome(...countedFor(turn.count, 'group_roster_quiet'));
      return json(turn.body);
    }
  }
  const coparent = await considerGroupCoparent(deps.database, message, coparentPorts(deps));
  if (coparent.type === 'claim') {
    return claimGroupFromTrigger(deps, message, coparent);
  }
  if (coparent.type === 'route_member') {
    return routeClaimedGroup(deps, message, answerBy);
  }
  if (coparent.type === 'done') {
    deps.log.info({ outcome: coparent.outcome }, 'linq inbound: group coparent');
    await deps.countOutcome(...countedFor(coparent.count, 'group_coparent_quiet'));
    return json(coparent.body);
  }

  // #868: stop/start read by the model in any wording; one cached read for this turn.
  const optOut = await optOutIntentOf(message.text);
  if (optOut !== 'stop') {
    const experience = await tryGroupExperienceTurn(deps, {
      chatId: message.chatId,
      senderHandle: message.senderHandle,
      text: message.text,
    });
    if (experience) return experience;
    const rsvp = await tryGroupPlanRsvpTurn(deps, {
      chatId: message.chatId,
      senderHandle: message.senderHandle,
      text: message.text,
      tapback: null,
    });
    if (rsvp) return rsvp;
  }

  if (!linqGroupOnboardingV2Enabled() && (await shouldHoldGroupStranger(deps.database, message))) {
    if (optOut === 'stop') {
      deps.log.info({ outcome: 'group_opt_out' }, 'linq inbound: group opt-out, no reply');
      await deps.countOutcome('ignored', 'group_opt_out');
      return json({ outcome: 'group_opt_out' });
    }
    const held = await holdTrueStrangerOnce(deps.database, {
      chatId: message.chatId,
      senderHandle: message.senderHandle,
      now: deps.now?.() ?? new Date(),
      send: deps.sendGroupText,
    });
    if (held !== 'no_family') {
      deps.log.info({ outcome: 'group_unknown_sender', hold: held }, 'linq inbound: group held');
      await deps.countOutcome('ignored', 'group_unknown_sender');
      return json({ outcome: 'group_unknown_sender', hold: held });
    }
  }

  const others = message.otherHandles.filter((handle) => handle !== message.senderHandle);
  const mapped = await mapGroupHandlesToFamily(deps.database, {
    sender: message.senderHandle,
    others,
  });
  if (mapped.status !== 'same_family') {
    if (optOut === 'stop') {
      deps.log.info({ outcome: 'group_opt_out' }, 'linq inbound: group opt-out, no reply');
      await deps.countOutcome('ignored', 'group_opt_out');
      return json({ outcome: 'group_opt_out' });
    }
    if (mapped.status === 'mixed_family') {
      const sender = await resolveVerifiedChannelByPhone(deps.database, message.senderHandle);
      if (sender) {
        const reply = await sendGroupSafeReply(deps.database, {
          chatId: message.chatId,
          familyId: sender.familyId,
          parentUserId: sender.userId,
          parentWords: message.text,
          messageId: message.messageId,
          now: deps.now?.() ?? new Date(),
          voice: deps.sharedGroupVoice,
          send: deps.sendGroupText,
          mustAnswer: true,
        });
        if (reply.sent) {
          deps.log.info(
            { outcome: 'group_mixed_family_replied', notice: reply.notice },
            'linq inbound: mixed-family ask',
          );
          await deps.countOutcome('intake');
          return json({ outcome: 'group_mixed_family_replied', notice: reply.notice });
        }
      }
    }
    const hold = deps.holdGroup ?? ((input: { chatId: string }) => holdUnknownGroupSender(input));
    const held = await hold({ chatId: message.chatId });
    const outcome =
      mapped.status === 'unknown_sender' ? 'group_unknown_sender' : 'group_mixed_family';
    deps.log.info({ outcome, hold: held }, 'linq inbound: group held');
    await deps.countOutcome('ignored', outcome);
    return json({ outcome, hold: held });
  }

  if (optOut) return routeClaimedGroup(deps, message, answerBy);

  const trigger = matchLinqGroupTrigger(message.text);
  if (trigger) return claimGroupFromTrigger(deps, message, mapped);

  const owned = await familyOwnsLinqGroupChat(deps.database, mapped.familyId, message.chatId);
  if (!owned) {
    deps.log.info(
      { outcome: 'group_unclaimed' },
      'linq inbound: group is not the household thread',
    );
    await deps.countOutcome('ignored', 'group_unclaimed');
    return json({ outcome: 'group_unclaimed' });
  }

  return routeClaimedGroup(deps, message, answerBy);
}

async function routeClaimedGroup(
  deps: LinqDoorDeps,
  message: LinqInboundText,
  answerBy?: Date,
): Promise<Response> {
  const stopping = (await optOutIntentOf(message.text)) === 'stop';
  if (!stopping && !linqGroupOnboardingV2Enabled()) {
    const welcome = await retryMemberWelcome(deps.database, {
      chatId: message.chatId,
      senderHandle: message.senderHandle,
      now: deps.now?.() ?? new Date(),
      send: deps.sendGroupText,
      voice: deps.groupVoice,
    });
    if (welcome.outcome === 'welcome_retried') {
      deps.log.info(welcome, 'linq inbound: group member welcome');
    }
  }
  if (!stopping) {
    const experience = await tryGroupExperienceTurn(deps, {
      chatId: message.chatId,
      senderHandle: message.senderHandle,
      text: message.text,
    });
    if (experience) return experience;
    const rsvp = await tryGroupPlanRsvpTurn(deps, {
      chatId: message.chatId,
      senderHandle: message.senderHandle,
      text: message.text,
      tapback: null,
    });
    if (rsvp) return rsvp;
  }
  const mapped = await mapGroupHandlesToFamily(deps.database, {
    sender: message.senderHandle,
    others: [],
  });
  if (mapped.status === 'same_family') {
    if (coparentDutyAsksArmed()) {
      await shadowWhenArmed(deps.database, deps.log, {
        familyId: mapped.familyId,
        actorUserId: mapped.userId,
        source: 'text',
        text: message.text,
        tapback: null,
        choiceKind: null,
        choiceValue: null,
        subjectKey: null,
        now: deps.now?.() ?? new Date(),
      });
      try {
        await settleDutyMemory(deps.database, {
          familyId: mapped.familyId,
          actorUserId: mapped.userId,
          text: message.text,
          now: deps.now?.() ?? new Date(),
          inboundChatId: message.chatId,
          inboundMessageId: message.messageId,
          surface: 'group',
          answerBy,
        });
      } catch (err) {
        deps.log.warn(
          { code: err instanceof Error ? err.name : 'unknown' },
          'linq inbound: duty memory was not recorded',
        );
      }
      try {
        await answerParentDutyAsk(deps.database, {
          familyId: mapped.familyId,
          actorUserId: mapped.userId,
          text: message.text,
          now: deps.now?.() ?? new Date(),
        });
      } catch (err) {
        deps.log.warn(
          { code: err instanceof Error ? err.name : 'unknown' },
          'linq inbound: duty ask was not answered',
        );
      }
    }
    try {
      await captureLogisticsText(deps.database, {
        familyId: mapped.familyId,
        parentUserId: mapped.userId,
        body: message.text,
        sentAt: message.receivedAt,
        now: deps.now?.() ?? new Date(),
      });
    } catch (err) {
      deps.log.warn(
        { code: err instanceof Error ? err.name : 'unknown' },
        'linq inbound: logistics text was not stored',
      );
    }
    // HOOK (PR #938): this read joins that shared group reader's turn; see group-pickup-claim.ts.
    try {
      const claim = await takeGroupPickupClaim(
        deps.database,
        {
          familyId: mapped.familyId,
          chatId: message.chatId,
          senderUserId: mapped.userId,
          text: message.text,
          sentAt: message.receivedAt,
          now: deps.now?.() ?? new Date(),
        },
        { reader: deps.groupPickupClaimReader, listChatHandles: deps.listChatHandles },
      );
      if (claim !== 'flag_off') {
        deps.log.info(
          { outcome: `group_pickup_${claim}`, providerMessageId: message.messageId },
          'linq inbound: group pickup claim',
        );
      }
    } catch (err) {
      deps.log.warn(
        { code: err instanceof Error ? err.name : 'unknown' },
        'linq inbound: group pickup claim was not read',
      );
    }
  }
  if (linqGroupCarpoolEnabled()) {
    const familyId =
      mapped.status === 'same_family'
        ? mapped.familyId
        : await familyIdForClaimedChat(deps.database, message.chatId);
    if (familyId) {
      try {
        const carpool = await considerCarpoolTurn(deps.database, {
          chatId: message.chatId,
          familyId,
          senderHandle: message.senderHandle,
          senderUserId: mapped.status === 'same_family' ? mapped.userId : null,
          senderName: null,
          text: message.text,
          messageId: message.messageId,
          now: deps.now?.() ?? new Date(),
          send: deps.sendGroupText,
          reader: deps.carpoolReader,
          voice: deps.carpoolVoice,
          listChatHandles: deps.listChatHandles,
        });
        if (carpool.handled && carpool.outcome === 'carpool_asked') {
          deps.log.info({ outcome: carpool.outcome }, 'linq inbound: carpool ask');
          await deps.countOutcome('intake');
          return json({ outcome: carpool.outcome, notice: carpool.notice });
        }
        if (carpool.handled) {
          deps.log.info({ outcome: carpool.outcome }, 'linq inbound: carpool');
        }
      } catch (err) {
        deps.log.warn(
          { code: err instanceof Error ? err.name : 'unknown' },
          'linq inbound: carpool turn was not recorded',
        );
      }
    }
  }
  let budget: 'sender' | 'chat' = 'sender';
  if (linqGroupOnboardingV2Enabled()) {
    const optOut = await optOutIntentOf(message.text);
    // Items 5 (groups split): the model reads whether this is Hale's turn. There is no
    // name or keyword matching behind it. With the reader dark, or a failed read, Hale
    // stays silent in the group: nothing is recorded and nothing is sent.
    if (!optOut && !linqGroupTurnAiEnabled()) {
      deps.log.info(
        { outcome: 'group_turn_reader_off', providerMessageId: message.messageId },
        'linq inbound: group turn',
      );
      await deps.countOutcome('ignored', 'group_turn_reader_off');
      return json({ outcome: 'group_turn_reader_off' });
    }
    const mentionFacts = optOut
      ? null
      : await groupMentionFactsFor(deps.database, {
          chatId: message.chatId,
          mentions: message.mentions,
        });
    const reading = optOut
      ? null
      : await (deps.groupTurnReader ?? sharedGroupTurnReader()).read({
          text: message.text,
          haleNames: ['Hale'],
          ...(mentionFacts ? { mentions: mentionFacts } : {}),
          ...(await groupTurnReadContext(deps.database, {
            familyId: mapped.status === 'same_family' ? mapped.familyId : null,
            chatId: message.chatId,
            senderUserId: mapped.status === 'same_family' ? mapped.userId : null,
          })),
        });
    if (!optOut && reading === null) {
      deps.log.info(
        { outcome: 'group_turn_unread', providerMessageId: message.messageId },
        'linq inbound: group turn',
      );
      await deps.countOutcome('ignored', 'group_turn_unread');
      return json({ outcome: 'group_turn_unread' });
    }
    const turn = groupTurnFromReading(reading, optOut);
    if (turn.route === 'duty' || turn.route === 'ignore') {
      const outcome = turn.route === 'duty' ? 'group_duty_statement' : turn.outcome;
      deps.log.info({ outcome, providerMessageId: message.messageId }, 'linq inbound: group turn');
      await deps.countOutcome(
        'ignored',
        turn.route === 'duty' ? 'group_duty_statement' : 'group_not_addressed',
      );
      return json({ outcome });
    }
    if (turn.route === 'coach') {
      const audience = await groupAudienceAllows(
        deps.database,
        message.chatId,
        GROUP_COACH_LINE,
        deps.listChatHandles ?? listLinqParticipantHandles,
      );
      if (!audience.allowed) {
        if (mapped.status === 'same_family') {
          await deps.database.insert(schema.auditLog).values({
            familyId: mapped.familyId,
            actor: 'system',
            actionTaken: 'linq_group_coach_held',
            targetTable: 'families',
            targetId: mapped.familyId,
            after: { reason: audience.reason },
          });
        }
        // The household coach stays closed while roles are unconfirmed. The ask
        // still gets a group-safe reply. An empty audience stays silent.
        if (audience.reason === 'group_roles_unconfirmed' && mapped.status === 'same_family') {
          const reply = await sendGroupSafeReply(deps.database, {
            chatId: message.chatId,
            familyId: mapped.familyId,
            parentUserId: mapped.userId,
            parentWords: message.text,
            messageId: message.messageId,
            now: deps.now?.() ?? new Date(),
            voice: deps.sharedGroupVoice,
            send: deps.sendGroupText,
            mustAnswer: true,
          });
          if (reply.sent) {
            deps.log.info(
              { outcome: 'group_safe_reply', reason: audience.reason },
              'linq inbound: group turn',
            );
            await deps.countOutcome('intake');
            return json({
              outcome: 'group_safe_reply',
              reason: audience.reason,
              notice: reply.notice,
            });
          }
        }
        deps.log.info(
          {
            outcome: 'group_coach_refused',
            reason: audience.reason,
            providerMessageId: message.messageId,
          },
          'linq inbound: group turn',
        );
        await deps.countOutcome('ignored', 'group_coach_refused');
        return json({ outcome: 'group_coach_refused', reason: audience.reason });
      }
      const limiter = deps.groupLimiter ?? new PostgresRateLimiter(deps.database);
      const spent = await limiter.check(
        message.chatId,
        GROUP_INBOUND_ROUTE,
        RATE_LIMITS[GROUP_INBOUND_ROUTE],
      );
      if (!spent.allowed) {
        deps.log.info(
          { outcome: 'group_rate_limited', providerMessageId: message.messageId },
          'linq inbound: group turn',
        );
        await deps.countOutcome('rate_limited');
        return json({ outcome: 'group_rate_limited' });
      }
      budget = 'chat';
      const reminder = await groupReminderTurn(deps, message);
      if (reminder) {
        deps.log.info(
          { outcome: reminder, providerMessageId: message.messageId },
          'linq inbound: group turn',
        );
        await deps.countOutcome(...countedInbound(reminderCount(reminder)));
        // Released for redelivery: Linq retries a 503 and the turn runs again from the top.
        if (reminder === 'group_reminder_retry') return json({ outcome: reminder }, 503);
        return json({ outcome: reminder });
      }
    }
  }
  const outcome = await routeInboundText(deps, {
    from: message.senderHandle,
    transport: 'imessage',
    body: message.text,
    providerId: message.messageId,
    receivedAt: message.receivedAt,
    sentAt: message.sentAt,
    chatId: message.chatId,
    isGroup: true,
    providerAnsweredKeyword: null,
    budget,
    media: message.media,
  });
  deps.log.info(
    { outcome: inboundOutcomeName(outcome), providerMessageId: message.messageId },
    'linq inbound: group routed',
  );
  await deps.countOutcome(...countedInbound(outcome));
  return redeliveryJson(outcome);
}

/**
 * VIL-448 — a reminder ask in the group, on a turn the AI turn reader sent to the coach.
 * Null leaves the turn to the coach: the flag is off, the model did not read it as a
 * reminder ask, or the reminder turn failed before it answered anything.
 */
async function groupReminderTurn(
  deps: LinqDoorDeps,
  message: LinqInboundText,
): Promise<GroupReminderHandled | null> {
  if (!groupRemindersLive()) return null;
  try {
    const turn = await takeGroupReminderTurn(deps.database, message, {
      now: deps.now?.() ?? new Date(),
      reader: deps.groupReminderReader ?? sharedGroupReminderReader(),
      voice:
        deps.groupReminderVoice !== undefined
          ? deps.groupReminderVoice
          : sharedGroupReminderVoice(),
      send: deps.sendGroupText,
      recordInbound: (inbound, owner) => recordHandledInbound(deps, inbound, owner),
      listChatHandles: deps.listChatHandles,
    });
    return turn.handled ? turn.outcome : null;
  } catch (err) {
    deps.log.warn(
      { code: err instanceof Error ? err.name : 'unknown' },
      'linq inbound: group reminder turn failed, left to the coach',
    );
    return null;
  }
}

function reminderCount(outcome: GroupReminderHandled): InboundRouteOutcome {
  if (outcome === 'already_answered') return 'duplicate';
  if (
    outcome === 'group_reminder_unwritten' ||
    outcome === 'group_reminder_retry' ||
    outcome === 'group_reminder_not_sent' ||
    outcome === 'group_reminder_held'
  ) {
    return 'group_reminder_unsent';
  }
  return 'intake';
}

const GROUP_INBOUND_ROUTE = 'linq-group-inbound';

/** A coach answer carries household facts, so it is gated as a kid line, not as a bare
 * `reply`: a group may hear it only once its roster is confirmed and its audience is not
 * empty. Every scoped role holds all of `GROUP_CONTENT`, so the class chosen among them
 * does not change the verdict. */
const GROUP_COACH_LINE: GroupLineClass = 'schedule';

async function claimGroupFromTrigger(
  deps: LinqDoorDeps,
  message: LinqInboundText,
  mapped: { familyId: string; userId: string },
): Promise<Response> {
  // The trigger phrase is English or French. The greeting is the family's language.
  const language = await familySpeechLanguage(deps.database, mapped.familyId);
  const recorded = await recordHandledInbound(deps, message, mapped);
  if (!recorded) {
    await deps.countOutcome('duplicate');
    return json({ outcome: 'duplicate' });
  }

  const now = deps.now?.() ?? new Date();
  const claim = await claimHouseholdLinqGroup(deps.database, {
    familyId: mapped.familyId,
    parentUserId: mapped.userId,
    chatId: message.chatId,
    now,
  });
  const accepted = claim.status === 'claimed' || claim.status === 'already_this';
  const claimWasRefused =
    claim.status === 'claimed_by_other_family' || claim.status === 'already_other_chat';
  if (!accepted && !claimWasRefused) {
    deps.log.info({ outcome: claim.status }, 'linq inbound: group claim did not land');
    await deps.countOutcome('ignored', 'group_claim_refused');
    return json({ outcome: 'group_claim_refused', claim: claim.status });
  }

  if (accepted && linqGroupOnboardingV2Enabled()) {
    const ports = rosterPorts(deps);
    const roster = await startGroupRoster(deps.database, {
      chatId: message.chatId,
      familyId: mapped.familyId,
      source: 'new_group',
      now,
      listHandles: ports.listHandles,
    });
    if (roster.outcome === 'not_migrated') {
      await deps.countOutcome('intake');
      return json({ outcome: 'group_claimed', claim: claim.status, roster: roster.outcome });
    }
    const ask = await askRoster(deps.database, { chatId: message.chatId, ...ports });
    deps.log.info(
      { outcome: 'group_claimed', claim: claim.status, roster: roster.outcome, ask: ask.outcome },
      'linq inbound: group claim',
    );
    await deps.countOutcome('intake');
    return json({
      outcome: 'group_claimed',
      claim: claim.status,
      roster: roster.outcome,
      ask: ask.outcome,
      ...('notice' in ask ? { notice: ask.notice } : {}),
    });
  }

  // VIL-582: the claiming parent's words are not the other handle's, so it is labelled only.
  const appearing =
    accepted && linqGroupCoparentEnabled()
      ? firstSeatableHandle(message.otherHandles, message.senderHandle)
      : null;
  if (appearing) {
    await labelAppearingCoparent(deps.database, {
      familyId: mapped.familyId,
      handle: appearing,
      via: 'second_handle',
    });
  }

  const claimReply = accepted
    ? await linqGroupOpenLine(language)
    : await linqGroupClaimRefused(language);
  if (!claimReply) {
    deps.log.info({ reason: 'model_unreachable' }, 'linq inbound: claim reply unreachable');
    await deps.countOutcome('intake');
    return json({ outcome: 'group_claim_refused', claim: claim.status, notice: 'not_sent' });
  }
  const notice = await deliverLinqGroupNotice(deps.database, {
    familyId: mapped.familyId,
    parentUserId: mapped.userId,
    chatId: message.chatId,
    text: claimReply,
    templateKey: accepted ? LINQ_GROUP_CLAIMED_TEMPLATE_KEY : LINQ_GROUP_CLAIM_REFUSED_TEMPLATE_KEY,
    now,
    send: deps.sendGroupText,
    lineClass: 'reply',
  });
  const outcome = accepted ? 'group_claimed' : 'group_claim_refused';
  deps.log.info({ outcome, claim: claim.status, notice }, 'linq inbound: group claim');
  await deps.countOutcome('intake');
  return json({ outcome, claim: claim.status, notice });
}

/**
 * The trigger in the 1:1 is not a claim. Point the parent at the group they
 * have to start. An unknown sender falls through to the ordinary door.
 */
async function answerGroupTriggerInOneToOne(
  deps: LinqDoorDeps,
  message: LinqInboundText,
  mapped: { familyId: string; userId: string },
): Promise<{ count: InboundRouteOutcome; body: Record<string, unknown> }> {
  const language = await familySpeechLanguage(deps.database, mapped.familyId);
  const recorded = await recordHandledInbound(deps, message, mapped);
  if (!recorded) return { count: 'duplicate', body: { outcome: 'duplicate' } };

  const from = outboundLineFrom();
  const text = from
    ? await linqGroupTriggerInOneToOne(formatLinqLineForParent(from), language)
    : await linqGroupLineMissing(language);
  if (!text) {
    deps.log.info({ reason: 'model_unreachable' }, 'linq inbound: group instruction unreachable');
    return {
      count: ignoredFor('group_trigger_unwritten'),
      body: { outcome: 'group_trigger_in_1to1', notice: 'not_sent' },
    };
  }
  const notice = await deliverLinqGroupNotice(deps.database, {
    familyId: mapped.familyId,
    parentUserId: mapped.userId,
    chatId: message.chatId,
    text,
    templateKey: LINQ_GROUP_TRIGGER_1TO1_TEMPLATE_KEY,
    now: deps.now?.() ?? new Date(),
    send: deps.sendGroupText,
    lineClass: 'reply',
  });
  return { count: 'intake', body: { outcome: 'group_trigger_in_1to1', notice } };
}

/**
 * The trigger is on the ledger and is not owed to C1. `handedOffAt` is set
 * now so the unhanded reconciler does not enqueue a second reply.
 * A second delivery of the same provider id returns null.
 */
async function recordHandledInbound(
  deps: LinqDoorDeps,
  message: LinqInboundText,
  owner: { familyId: string; userId: string },
): Promise<string | null> {
  const now = deps.now?.() ?? new Date();
  const [row] = await deps.database
    .insert(schema.channelMessages)
    .values({
      familyId: owner.familyId,
      parentUserId: owner.userId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      providerMessageId: message.messageId,
      providerChatId: message.chatId,
      status: 'delivered',
      body: message.text,
      inGroup: message.isGroup ?? null,
      sentAt: message.receivedAt,
      handedOffAt: now,
    })
    .onConflictDoNothing({
      target: schema.channelMessages.providerMessageId,
      where: sql`${schema.channelMessages.direction} = 'in' AND ${schema.channelMessages.providerMessageId} IS NOT NULL`,
    })
    .returning({ id: schema.channelMessages.id });
  const id = row?.id;
  if (!id) return null;
  // The door answers this text itself, so it holds the text's answer claim: no C1 turn
  // may fold it into another ask (router/burst.ts reads the same claim table).
  await deps.database
    .insert(schema.channelTurnAnswerClaims)
    .values({ channelMessageId: id })
    .onConflictDoNothing({ target: schema.channelTurnAnswerClaims.channelMessageId });
  await deps.database.insert(schema.auditLog).values({
    familyId: owner.familyId,
    actor: owner.userId,
    actionTaken: 'sms_reply_received',
    targetTable: 'channel_messages',
    targetId: id,
  });
  return id;
}

/** Reactions, typing, and participant changes are acked. A poll vote for a
 * find title is that title, routed like a parent typed it. The locked none
 * option is recorded and not routed. Handles are not logged. */
async function handleLinqSignal(deps: LinqDoorDeps, signal: LinqSignal): Promise<Response> {
  deps.log.info(
    {
      event: signal.event,
      chatId: signal.chatId,
      messageId: signal.messageId,
      reactionType: signal.reactionType,
      optionId: signal.optionId,
      isFromMe: signal.isFromMe,
    },
    'linq signal',
  );
  if (signal.event === 'chat.background_updated') {
    const outcome = signal.chatId
      ? await noteGroupBackgroundChange(deps.database, {
          chatId: signal.chatId,
          isFromMe: signal.isFromMe,
        })
      : 'linq_background_no_family';
    await deps.countOutcome('ignored', 'chat_background');
    return json({ outcome });
  }
  if (signal.event === 'participant.removed' && signal.chatId) {
    await forgetSharedGroupPresence(deps.database, {
      chatId: signal.chatId,
      participantHandle: signal.participantHandle,
      participantIsMe: signal.participantIsMe,
      now: deps.now?.() ?? new Date(),
    });
  }
  const rosterTrigger = groupRosterTrigger(signal);
  if (rosterTrigger && linqMultiFamilyGroupsEnabled()) {
    const added = await noticeSharedGroupAdded(
      deps.database,
      {
        chatId: rosterTrigger.chatId,
        adderHandle: signal.actorHandle ?? signal.senderHandle ?? null,
        now: deps.now?.() ?? new Date(),
        handles: rosterTrigger.handles ?? signal.handles,
      },
      multiFamilyPorts(deps),
    );
    if (added.handled) {
      deps.log.info({ outcome: added.outcome }, 'linq inbound: multi-family Hale added');
      await deps.countOutcome(...countedFor(added.count, 'group_shared_quiet'));
      return json({
        outcome: added.outcome,
        ...(added.notice ? { notice: added.notice } : {}),
      });
    }
  }
  if (rosterTrigger && linqGroupOnboardingV2Enabled()) {
    const ports = rosterPorts(deps);
    const roster = await startGroupRoster(deps.database, {
      ...rosterTrigger,
      now: ports.now,
      listHandles: ports.listHandles,
    });
    const said =
      roster.outcome === 'roster_matched' && roster.status === 'roles_proposed'
        ? await askRoster(deps.database, { chatId: rosterTrigger.chatId, ...ports })
        : roster.outcome === 'roster_no_family'
          ? await sayNoFamilyYet(deps.database, { chatId: rosterTrigger.chatId, ...ports })
          : null;
    deps.log.info({ outcome: roster.outcome, ask: said?.outcome }, 'linq roster');
    await deps.countOutcome(
      ...countedFor(said && 'notice' in said ? 'intake' : 'ignored', 'group_roster_quiet'),
    );
    return json({
      outcome: roster.outcome,
      ...(said ? { ask: said.outcome } : {}),
      ...(said && 'notice' in said ? { notice: said.notice } : {}),
    });
  }
  if (
    signal.event === 'participant.removed' &&
    signal.isFromMe &&
    signal.chatId &&
    linqGroupOnboardingV2Enabled()
  ) {
    const ejected = await ejectWithGroupSeats(deps.database, {
      chatId: signal.chatId,
      now: deps.now?.() ?? new Date(),
    });
    deps.log.info({ outcome: ejected.outcome }, 'linq inbound: Hale removed from the group');
    await deps.countOutcome('ignored', 'participant_change');
    return json({ outcome: ejected.outcome });
  }
  if (signal.isFromMe) {
    await deps.countOutcome('ignored', 'own_signal');
    return json({ outcome: 'signal_from_me' });
  }
  // VIL-767: a tapback or a vote can draw a group line too, so it passes the same guard.
  const voter = signal.senderHandle ?? signal.actorHandle;
  const { chatId } = signal;
  if (chatId && voter && DRAWS_A_GROUP_LINE.has(signal.event)) {
    return withGroupLoopGuard(
      deps,
      {
        chatId,
        providerMessageId: signal.messageId,
        text: '',
        check: (now) =>
          checkGroupLoopGuardSignal(deps.database, { chatId, senderHandle: voter, now }),
      },
      (guarded) => answerLinqSignal(guarded, signal),
    );
  }
  return answerLinqSignal(deps, signal);
}

/** The signals a person in the chat makes that a group path can answer with a line. */
const DRAWS_A_GROUP_LINE: ReadonlySet<LinqSignal['event']> = new Set([
  'reaction.added',
  'poll.vote.added',
  'poll.vote.removed',
]);

async function answerLinqSignal(deps: LinqDoorDeps, signal: LinqSignal): Promise<Response> {
  if (signal.event === 'reaction.added' || signal.event === 'reaction.removed') {
    const handled = await considerSignupReaction(
      deps.database,
      signal,
      deps.now?.() ?? new Date(),
      {
        log: deps.log,
        countOutcome: (...counted) => deps.countOutcome(...counted),
        typing: true,
      },
    );
    if (handled) return handled;
  }
  if (signal.event === 'poll.vote.added') {
    const handled = await considerSignupPoll(deps.database, signal, deps.now?.() ?? new Date(), {
      log: deps.log,
      countOutcome: (...counted) => deps.countOutcome(...counted),
    });
    if (handled) return handled;
  }
  if (
    (signal.event === 'poll.vote.added' || signal.event === 'poll.vote.removed') &&
    signal.optionId &&
    signal.senderHandle &&
    signal.chatId
  ) {
    const experienceVote = await tryGroupExperiencePollVote(deps, {
      chatId: signal.chatId,
      senderHandle: signal.senderHandle,
      optionId: signal.optionId,
      event: signal.event === 'poll.vote.added' ? 'added' : 'removed',
    });
    if (experienceVote) return experienceVote;
    const groupVote = await tryGroupPollCardVote(deps, {
      chatId: signal.chatId,
      senderHandle: signal.senderHandle,
      optionId: signal.optionId,
      event: signal.event === 'poll.vote.added' ? 'added' : 'removed',
    });
    if (groupVote) return groupVote;
  }
  if (
    signal.event === 'poll.vote.added' &&
    signal.optionId &&
    signal.senderHandle &&
    signal.chatId
  ) {
    const option = await lookupLinqPollOption(deps.database, signal.optionId);
    if (!option) {
      await deps.countOutcome('ignored', 'poll_option_unknown');
      return json({ outcome: 'poll_option_unknown' });
    }
    const mapped = await mapGroupHandlesToFamily(deps.database, {
      sender: signal.senderHandle,
      others: [],
    });
    if (mapped.status !== 'same_family' || mapped.familyId !== option.familyId) {
      await deps.countOutcome('ignored', 'poll_sender_unknown');
      return json({ outcome: 'poll_sender_unknown' });
    }
    // Same as a 1:1 message: mark read overlaps the turn and cannot fail it.
    // A group chat no-ops at Linq; the call is still the 1:1 receipt.
    const markRead = deps.markRead ?? markLinqChatRead;
    const readPromise = markRead({ chatId: signal.chatId });
    const providerId = `poll:${signal.messageId ?? 'vote'}:${signal.optionId}:${phoneBlindIndex(signal.senderHandle)}`;
    let outcome: InboundRouteOutcome;
    try {
      if (isLogisticsPollKind(option.pollKind) && option.subjectKey) {
        const recorded = await recordHandledInbound(
          deps,
          {
            messageId: providerId,
            chatId: signal.chatId,
            senderHandle: signal.senderHandle,
            text: option.text,
            mediaCount: 0,
            receivedAt: deps.now?.() ?? new Date(),
            sentAt: null,
            otherHandles: [],
            mentions: [],
          },
          { familyId: mapped.familyId, userId: mapped.userId },
        );
        if (!recorded) {
          outcome = 'duplicate';
        } else {
          if (coparentDutyAsksArmed() && option.pollKind === 'who_takes') {
            await shadowWhenArmed(deps.database, deps.log, {
              familyId: option.familyId,
              actorUserId: mapped.userId,
              source: 'poll',
              text: option.text,
              tapback: null,
              choiceKind: option.choiceKind,
              choiceValue: option.choiceValue,
              subjectKey: option.subjectKey,
              now: deps.now?.() ?? new Date(),
            });
          }
          const vote = await recordLogisticsVote(deps.database, {
            familyId: option.familyId,
            parentUserId: mapped.userId,
            subjectKey: option.subjectKey,
            pollKind: option.pollKind === 'both_free' ? 'both_free' : 'who_takes',
            choiceKind: option.choiceKind,
            choiceValue: option.choiceValue,
            optionText: option.text,
            now: deps.now?.() ?? new Date(),
          });
          outcome = vote === 'ignored' ? ignoredFor('poll_vote_not_taken') : 'poll_logistics';
        }
      } else if (option.choiceKind === 'none' || isYearFindPollNone(option.text)) {
        const recorded = await recordHandledInbound(
          deps,
          {
            messageId: providerId,
            chatId: signal.chatId,
            senderHandle: signal.senderHandle,
            text: option.text,
            mediaCount: 0,
            receivedAt: deps.now?.() ?? new Date(),
            sentAt: null,
            otherHandles: [],
            mentions: [],
          },
          { familyId: mapped.familyId, userId: mapped.userId },
        );
        outcome = recorded ? 'poll_none' : 'duplicate';
      } else {
        outcome = await routeInboundText(deps, {
          from: signal.senderHandle,
          transport: 'imessage',
          body: option.text,
          providerId,
          receivedAt: deps.now?.() ?? new Date(),
          sentAt: null,
          chatId: signal.chatId,
          providerAnsweredKeyword: null,
        });
      }
    } finally {
      try {
        const read = await readPromise;
        if (read.status !== 'accepted') {
          deps.log.warn(
            {
              outcome: read.status,
              ...(read.status === 'refused'
                ? { code: read.code, httpStatus: read.httpStatus }
                : {}),
              ...(read.status === 'unreachable' ? { reason: read.reason } : {}),
            },
            'linq inbound: mark read did not land',
          );
        }
      } catch (err) {
        deps.log.warn(
          { outcome: 'unreachable', reason: err instanceof Error ? err.name : 'unknown' },
          'linq inbound: mark read did not land',
        );
      }
    }
    await deps.countOutcome(...countedInbound(outcome));
    return redeliveryJson(outcome);
  }
  if (signal.event === 'participant.added' && signal.chatId && linqMultiFamilyGroupsEnabled()) {
    const added = await noticeSharedGroupAdded(
      deps.database,
      {
        chatId: signal.chatId,
        adderHandle: signal.actorHandle ?? signal.senderHandle ?? null,
        now: deps.now?.() ?? new Date(),
        handles: signal.participantHandle ? [signal.participantHandle] : [],
      },
      multiFamilyPorts(deps),
    );
    if (added.handled) {
      deps.log.info({ outcome: added.outcome }, 'linq inbound: multi-family Hale added');
      await deps.countOutcome(...countedFor(added.count, 'group_shared_quiet'));
      return json({
        outcome: added.outcome,
        ...(added.notice ? { notice: added.notice } : {}),
      });
    }
  }
  if (
    signal.event === 'participant.added' &&
    signal.chatId &&
    signal.participantHandle &&
    linqGroupOnboardingV2Enabled()
  ) {
    const ports = rosterPorts(deps);
    const roster = await ensureRoster(deps.database, {
      chatId: signal.chatId,
      now: ports.now,
      listHandles: ports.listHandles,
    });
    if (roster.outcome === 'not_migrated') {
      await deps.countOutcome('ignored', 'group_roster_quiet');
      return json({ outcome: roster.outcome });
    }
    const asked = await askParticipantAdded(deps.database, {
      chatId: signal.chatId,
      participantHandle: signal.participantHandle,
      now: ports.now,
      voice: ports.voice,
      send: ports.send,
    });
    await deps.countOutcome(
      ...countedFor(asked.outcome === 'member_asked' ? 'intake' : 'ignored', 'group_roster_quiet'),
    );
    return json({
      outcome: asked.outcome,
      ...('notice' in asked ? { notice: asked.notice } : {}),
    });
  }
  if (
    (signal.event === 'participant.added' || signal.event === 'participant.removed') &&
    signal.chatId &&
    signal.participantHandle &&
    linqGroupMembersEnabled() &&
    !(signal.event === 'participant.added' && linqGroupOnboardingV2Enabled())
  ) {
    const now = deps.now?.() ?? new Date();
    if (signal.event === 'participant.added') {
      const seated = await seatParticipantAdded(deps.database, {
        chatId: signal.chatId,
        participantHandle: signal.participantHandle,
        actorHandle: signal.actorHandle,
        isFromMe: signal.isFromMe,
        now,
        send: deps.sendGroupText,
        voice: deps.groupVoice,
      });
      await deps.countOutcome(
        ...countedFor(
          seated.outcome === 'group_member_seated' ? 'intake' : 'ignored',
          'participant_change',
        ),
      );
      return json({
        outcome: seated.outcome,
        ...(seated.outcome === 'group_member_seated'
          ? { notice: seated.notice, role: seated.role }
          : {}),
      });
    }
    const unseated = await unseatParticipantRemoved(deps.database, {
      chatId: signal.chatId,
      participantHandle: signal.participantHandle,
      now,
    });
    const rosterRemoved = linqGroupOnboardingV2Enabled()
      ? await removeRosterParticipant(deps.database, {
          chatId: signal.chatId,
          participantHandle: signal.participantHandle,
          now,
        })
      : null;
    const multi = linqMultiFamilyGroupsEnabled()
      ? await unseatMultiFamilyMember(deps.database, {
          chatId: signal.chatId,
          participantHandle: signal.participantHandle,
          now,
        })
      : null;
    await deps.countOutcome('ignored', 'participant_change');
    return json({
      outcome:
        multi?.outcome === 'linq_multi_family_unseated'
          ? multi.outcome
          : rosterRemoved?.outcome === 'roster_member_removed'
            ? rosterRemoved.outcome
            : unseated.outcome,
    });
  }
  if (
    signal.event === 'participant.removed' &&
    signal.chatId &&
    signal.participantHandle &&
    linqGroupOnboardingV2Enabled() &&
    !linqGroupMembersEnabled()
  ) {
    const now = deps.now?.() ?? new Date();
    const removed = await removeRosterParticipant(deps.database, {
      chatId: signal.chatId,
      participantHandle: signal.participantHandle,
      now,
    });
    // A seat from before the roster existed is not on it; it still ends here.
    const legacy =
      removed.outcome === 'roster_member_absent'
        ? await unseatParticipantRemoved(deps.database, {
            chatId: signal.chatId,
            participantHandle: signal.participantHandle,
            now,
          })
        : null;
    const multi = linqMultiFamilyGroupsEnabled()
      ? await unseatMultiFamilyMember(deps.database, {
          chatId: signal.chatId,
          participantHandle: signal.participantHandle,
          now,
        })
      : null;
    await deps.countOutcome('ignored', 'participant_change');
    return json({
      outcome:
        multi?.outcome === 'linq_multi_family_unseated'
          ? multi.outcome
          : legacy?.outcome === 'group_member_unseated'
            ? legacy.outcome
            : removed.outcome,
    });
  }
  if (
    signal.event === 'participant.removed' &&
    signal.chatId &&
    signal.participantHandle &&
    linqMultiFamilyGroupsEnabled() &&
    !linqGroupMembersEnabled()
  ) {
    const multi = await unseatMultiFamilyMember(deps.database, {
      chatId: signal.chatId,
      participantHandle: signal.participantHandle,
      now: deps.now?.() ?? new Date(),
    });
    await deps.countOutcome('ignored', 'participant_change');
    return json({ outcome: multi.outcome });
  }
  if (
    signal.event === 'participant.added' &&
    signal.chatId &&
    signal.participantHandle &&
    !linqGroupOnboardingV2Enabled() &&
    linqGroupCoparentEnabled()
  ) {
    const familyId = await familyIdForClaimedChat(deps.database, signal.chatId);
    if (familyId) {
      // VIL-582: an add carries none of the person's own words, so it is labelled only.
      const label = await labelAppearingCoparent(deps.database, {
        familyId,
        handle: signal.participantHandle,
        via: 'participant_added',
      });
      if (label.status === 'needs_own_reply') {
        await deps.countOutcome('ignored', 'group_seat_needs_own_reply');
        return json({ outcome: 'seat_needs_own_reply' });
      }
    }
  }
  if (signal.event === 'reaction.added' && signal.senderHandle && signal.messageId) {
    const mapped = await mapGroupHandlesToFamily(deps.database, {
      sender: signal.senderHandle,
      others: [],
    });
    const calendarTap = await considerCalendarTapback(
      {
        database: deps.database,
        now: deps.now?.() ?? new Date(),
        composer: deps.groupPlanRsvpComposer,
        consentReader: deps.groupPlanCalendarConsentReader,
        oneToOne: deps.oneToOne,
      },
      {
        senderUserId: mapped.status === 'same_family' ? mapped.userId : null,
        senderName: null,
        messageId: signal.messageId,
        tapback: parseLinqTapback(signal.reactionType),
      },
    );
    if (calendarTap.handled) {
      deps.log.info({ outcome: calendarTap.outcome }, 'linq inbound: calendar tapback');
      await deps.countOutcome(...countedFor(calendarTap.count, 'calendar_reply_unsent'));
      return json({
        outcome: calendarTap.outcome,
        ...(calendarTap.notice ? { notice: calendarTap.notice } : {}),
      });
    }
  }
  if (signal.event === 'reaction.added' && signal.senderHandle && signal.chatId) {
    const rsvp = await tryGroupPlanRsvpTurn(deps, {
      chatId: signal.chatId,
      senderHandle: signal.senderHandle,
      text: '',
      tapback: parseLinqTapback(signal.reactionType),
      tapbackMessageId: signal.messageId,
    });
    if (rsvp) return rsvp;
  }
  if (
    linqMultiFamilyGroupsEnabled() &&
    signal.event === 'reaction.added' &&
    signal.senderHandle &&
    signal.chatId
  ) {
    const reacted = await takeMultiFamilyReaction(
      deps.database,
      {
        chatId: signal.chatId,
        senderHandle: signal.senderHandle,
        reactionType: signal.reactionType,
        providerMessageId: signal.messageId ?? `reaction:${signal.chatId}:${Date.now()}`,
        now: deps.now?.() ?? new Date(),
      },
      multiFamilyPorts(deps),
    );
    if (reacted.handled) {
      deps.log.info({ outcome: reacted.outcome }, 'linq inbound: multi-family tapback');
      await deps.countOutcome(...countedFor(reacted.count, 'group_shared_quiet'));
      return json({
        outcome: reacted.outcome,
        ...(reacted.notice ? { notice: reacted.notice } : {}),
      });
    }
  }
  if (
    coparentDutyAsksArmed() &&
    signal.senderHandle &&
    signal.chatId &&
    (signal.event === 'poll.vote.removed' || signal.event === 'reaction.added')
  ) {
    const mapped = await mapGroupHandlesToFamily(deps.database, {
      sender: signal.senderHandle,
      others: [],
    });
    if (mapped.status === 'same_family') {
      const now = deps.now?.() ?? new Date();
      if (signal.event === 'reaction.added' && signal.messageId) {
        await shadowTapbackIfDuty(deps.database, deps.log, {
          familyId: mapped.familyId,
          actorUserId: mapped.userId,
          messageId: signal.messageId,
          reactionType: signal.reactionType,
          now,
        });
      } else if (signal.event === 'poll.vote.removed' && signal.optionId) {
        const option = await lookupLinqPollOption(deps.database, signal.optionId);
        if (
          option &&
          option.familyId === mapped.familyId &&
          option.pollKind === 'who_takes' &&
          option.subjectKey
        ) {
          await shadowWhenArmed(deps.database, deps.log, {
            familyId: option.familyId,
            actorUserId: mapped.userId,
            source: 'poll_vote_removed',
            text: option.text,
            tapback: null,
            choiceKind: option.choiceKind,
            choiceValue: option.choiceValue,
            subjectKey: option.subjectKey,
            now,
          });
        }
      }
    }
  }
  if (
    linqGroupCarpoolEnabled() &&
    signal.event === 'reaction.added' &&
    signal.chatId &&
    signal.messageId &&
    (signal.senderHandle || signal.actorHandle)
  ) {
    const covering = await familyIdForClaimedChat(deps.database, signal.chatId);
    const handle = signal.senderHandle ?? signal.actorHandle;
    if (covering && handle) {
      try {
        const carpool = await considerCarpoolTapback(deps.database, {
          chatId: signal.chatId,
          familyId: covering,
          senderHandle: handle,
          senderName: null,
          messageId: signal.messageId,
          reactionType: signal.reactionType,
          now: deps.now?.() ?? new Date(),
          send: deps.sendGroupText,
          voice: deps.carpoolVoice,
          listChatHandles: deps.listChatHandles,
        });
        if (carpool.handled) {
          deps.log.info({ outcome: carpool.outcome }, 'linq inbound: carpool tapback');
        }
      } catch (err) {
        deps.log.warn(
          { code: err instanceof Error ? err.name : 'unknown' },
          'linq inbound: carpool tapback was not recorded',
        );
      }
    }
  }
  await deps.countOutcome('ignored', SIGNAL_IGNORED_AS[signal.event]);
  return json({ outcome: signal.event });
}

async function familyIdForClaimedChat(
  database: LinqDoorDeps['database'],
  chatId: string,
): Promise<string | null> {
  const rows = await database
    .select({ id: schema.families.id, linqGroupChatId: schema.families.linqGroupChatId })
    .from(schema.families);
  return rows.find((row) => row.linqGroupChatId === chatId)?.id ?? null;
}

/**
 * VIL-226 · Linq's status for Hale's sending line (`LINQ_FROM_E164`). Flagged or
 * throttled is stored as paused, which the hourly decider reads before it sends anything
 * nobody asked for, and #ops is paged. A healthy status lifts the pause. A status for any
 * other number on the account (a test or secondary line) is stored nowhere and named
 * `other_line`, so it cannot pause the sending line's texts. With no sending line
 * configured there is nothing to pause, named `no_sending_line`. The number stays out of
 * the log and the page.
 */
async function handleLinqLineHealth(
  deps: LinqDoorDeps,
  line: LinqLineHealthEvent,
): Promise<Response> {
  const sendingLine = sendingLineE164();
  if (sendingLine === null) {
    deps.log.info({ outcome: 'no_sending_line' }, 'linq line health: no sending line, ignored');
    await deps.countOutcome('ignored', 'line_status_not_ours');
    return json({ outcome: 'no_sending_line' });
  }
  if (line.phoneNumber !== sendingLine) {
    deps.log.info({ outcome: 'other_line' }, 'linq line health: not the sending line, ignored');
    await deps.countOutcome('ignored', 'line_status_not_ours');
    return json({ outcome: 'other_line' });
  }
  const paused = lineHealthPauses(line);
  const status = lineHealthLabel(line);
  if (!lineHealthKnown(line)) {
    // Fail closed: a word Hale cannot read pauses sends until a known pair arrives.
    console.warn(
      { status, outcome: 'line_status_unknown' },
      'linq line health: unknown status word, unrequested sends held',
    );
  }
  const updatedAt = deps.now?.() ?? new Date();
  await deps.database
    .insert(schema.linqLineHealth)
    .values({ phoneNumber: line.phoneNumber, status, paused, updatedAt })
    .onConflictDoUpdate({
      target: schema.linqLineHealth.phoneNumber,
      set: { status, paused, updatedAt },
    });
  if (paused) {
    const page = await postOpsSlack(
      `Linq reports a Hale sending line as ${status}. Unrequested proactive sends are held until it clears.`,
    );
    deps.log.error({ status, page }, 'linq line health: unrequested sends paused');
  } else {
    deps.log.info({ status }, 'linq line health: line is clear');
  }
  await deps.countOutcome('line_health');
  return json({ outcome: 'line_health', paused });
}

/** What the HTTP response and the log line call each decline. Finer than the
 * counter, which only has the SMS door's vocabulary. */
const IGNORE_OUTCOME = {
  malformed: 'malformed',
  unsupported_version: 'unsupported_payload_version',
  not_message_received: 'ignored_event',
  outbound: 'ignored_outbound',
} as const;

/** A body we cannot read is `malformed`. A copy of Hale's own text is `self_echo`, so it
 * stops inflating what looks like a dropped parent. */
function ignoreCount(reason: keyof typeof IGNORE_OUTCOME): CountedInbound {
  if (reason === 'malformed' || reason === 'unsupported_version') return ['malformed'];
  return ['ignored', reason === 'outbound' ? 'self_echo' : 'unhandled_event'];
}

/** What a Linq signal no branch above took was. */
const SIGNAL_IGNORED_AS: Record<LinqSignal['event'], IgnoreReason> = {
  'reaction.added': 'reaction',
  'reaction.removed': 'reaction',
  'chat.typing_indicator.started': 'typing_indicator',
  'chat.typing_indicator.stopped': 'typing_indicator',
  'poll.vote.added': 'poll_vote',
  'poll.vote.removed': 'poll_vote',
  'participant.added': 'participant_change',
  'participant.removed': 'participant_change',
  'chat.created': 'chat_created',
  'chat.background_updated': 'chat_background',
};

function reasoned(
  count: NamedInboundOutcome | 'ignored',
  reason: IgnoreReason,
): InboundRouteOutcome {
  return count === 'ignored' ? ignoredFor(reason) : count;
}
