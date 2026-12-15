import { type Database, schema } from '@hale/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { mediaKindOf } from '~/lib/analytics/product';
import { noteMessage } from '~/lib/analytics/product-hooks';
import { isCanaryInbound } from '~/lib/channel/canary/config';
import { gateDeploymentField, gateDeploymentUnset } from '~/lib/channel/canary/probe';
import { persistableMedia } from '~/lib/channel/inbound-media';
import {
  type CountedInbound,
  INTAKE_RESEND,
  type IgnoredInbound,
  ignoredFor,
  inboundOutcomeName,
} from '~/lib/channel/inbound-outcome';
import { type IntakeDeps, type KeywordAck, handleInboundSms } from '~/lib/channel/intake/machine';
import type { InboundMessage } from '~/lib/channel/intake/transport';
import type { WalkHandOff } from '~/lib/channel/intake/walk-hand-off';
import { liveMemberMayTalk } from '~/lib/channel/linq/group-members';
import { armDelayedImessageTyping } from '~/lib/channel/linq/presence';
import { isParentRole } from '~/lib/channel/role-scope';
import type { MessageTransport } from '~/lib/channel/transport-address';
import { normalizePhoneE164 } from '~/lib/channels/phone';
import { resolveVerifiedChannelByPhone } from '~/lib/channels/sms-consent-core';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';

/**
 * The shared inbound router: one authenticated text, the intake machine, then C1.
 * Linq is the only door that calls this. Signature checks live on that door.
 *
 * M2 already built the hard part. `handleInboundSms` owns the order everything rests on
 * (normalize → read the keyword → rate limit → duplicate → act on the keyword → stored
 * state → model), and it
 * has had no caller in production until now — this module is the caller. So A3
 * deliberately does NOT re-implement STOP/HELP/START, rate limiting, or dedupe: a
 * second copy of a CASL guard is a second copy that can drift, and the drifted one is
 * the one that fails a compliance audit.
 *
 * A3 adds exactly the three things the machine cannot see:
 *
 *   1. AUTHENTICATION. The machine trusts its `from`; the webhook must not. Signature
 *      first, before parsing intent or writing anything (see signature.ts).
 *   2. MEDIA. A photo or a video is a turn, not a fixed sentence. STOP still runs
 *      first, inside the machine, because a STOP sent with a photo attached is still
 *      a STOP. The parts ride on the inbound row so the coach can read an image and
 *      write the reply when a video arrives.
 *   3. THE HANDOFF. The machine returns `no_open_conversation` for a text from a family
 *      that finished intake — its own comment names this seam as A3's. That is the
 *      conversation C1 will answer, so it is recorded and queued here.
 *
 * The handoff's gate is `resolveVerifiedChannelByPhone`, which resolves only an ACTIVE,
 * verified, non-revoked channel. That is not incidental: it is what makes a stopped
 * number structurally unable to reach C1. A parent who texted STOP has a revoked row,
 * so they resolve to null, so nothing is recorded and nothing is queued — the consent
 * check cannot be forgotten downstream because there is no downstream without it.
 */

export interface ChannelMessageReceivedJob {
  family_id: string;
  parent_user_id: string;
  channel_message_id: string;
  provider_message_id: string;
  received_at: string;
  /**
   * The door's own group bit. REQUIRED (VIL-463): every producer must say it, and
   * `undefined` is written only where the producer genuinely cannot know (the
   * reconciler re-drives from the row, which does not store it). The router treats
   * `undefined` on an iMessage chat as possibly a group and refuses the turn, so an
   * unknown can never be run on the sender's 1:1 thread.
   */
  in_group: boolean | undefined;
  /**
   * The door's opt-out read could not read this text, so it may be a stop: the router
   * moves no sign-up ask on this turn, whether or not the door's hold row was written.
   * The door always says it, and the row keeps it for a re-drive and for a turn that
   * reads several texts as one. Absent on a job queued before it existed, which runs as
   * before (the hold row alone).
   */
  opt_out_unread?: boolean;
  /**
   * Set only when `provider_message_id` is a prod-text-gate id and this process
   * has `VERCEL_DEPLOYMENT_ID`. The claim query refuses the job everywhere else.
   */
  gate_deployment_id?: string;
}

export interface InboundRouteDeps {
  database: Database;
  /**
   * Built LAZILY. Constructing the intake deps reaches for an Anthropic client and a
   * Linq transport; a forged request must never cause either, so nothing is built
   * until the signature has passed. Told which pipe the message arrived on so an
   * iMessage turn can answer inside that Linq chat.
   */
  intake: (
    inboundTransport: MessageTransport,
    linq?: { chatId: string; replyToMessageId?: string | null; isGroup?: boolean },
  ) => IntakeDeps;
  enqueue: (job: ChannelMessageReceivedJob) => Promise<void>;
  /** Required, not optional: the one thing that must never happen quietly here is a
   * text Hale accepted and never queued (rule #11). `info` carries the one routed-
   * outcome line every authentic request ends with — ids and enums, never a body. */
  log: Pick<Console, 'info' | 'warn' | 'error'>;
  /** Count one authentic request's FINAL outcome (PostHog, no PII — see
   * captureInboundRouted). Required (rule #11): the silence outcomes — rate_limited,
   * ignored, not_a_parent, malformed — are only distinguishable from "nobody texts
   * us" if every one of them is written down as a rate. Wired to a counter that
   * never throws; a refused count must not take the webhook down. */
  countOutcome: (...counted: CountedInbound) => Promise<void>;
  now?: () => Date;
}

export type NamedInboundOutcome =
  /** Authentic, but carrying no sender or no message id — nothing to act on. */
  | 'malformed'
  | 'invalid_number'
  | 'rate_limited'
  /** Recorded and handed to C1's queue. */
  | 'handed_off'
  /** The same, for the synthetic probe household (channel/canary/config.ts). Its own
   * value so the routed rates stay a measure of REAL traffic: the canary hands off on
   * a clock, and folding its turns into `handed_off` would swamp the one denominator
   * that says how much of what parents send Hale actually answers. */
  | 'handed_off_canary'
  /** Recorded, but the queue refused it: the row is left unmarked for the reconciler,
   * and the parent is owed a reply Hale has not yet given. Never folded into
   * `handed_off` — that value is a claim that C1 has the text. */
  | 'enqueue_failed'
  /** Already recorded under this provider id — a retry, not a second text. */
  | 'duplicate'
  /** The machine handled it; its own outcome is the detail. */
  | 'intake'
  /** A new parent's opening turn sent NOTHING: the model could not write it. Never
   * folded into `intake`, which says Hale replied. The session stays owed a reply, and
   * the first-reply sweep (intake/first-reply-recovery.ts) sends it within minutes. */
  | 'intake_unsent'
  /** VIL-348 — a CASL keyword turn the machine did in full while sending NOTHING,
   * because the provider's own keyword handling had already answered the sender. Kept
   * out of `intake` because that value says Hale replied: the rate of this one is the
   * only measure, anywhere, of how much of the French/English keyword experience the
   * provider's configuration is actually carrying. */
  | 'keyword_provider_answered'
  /** VIL-348 — the machine did every consent write and the provider then PERMANENTLY
   * refused Hale's own acknowledgment (21610 above all: an opt-out list that still holds
   * a number whose owner has just re-enrolled). The ledger says reachable and the number
   * is not. Never folded into `intake` (rule #11): before this it was, and a webhook that
   * answers 200 was then the only trace of a household Hale can no longer text. */
  | 'keyword_ack_refused'
  /** Linq only: a delivered, read, or failed receipt was applied to the ledger
   * (or logged when no row carries that provider id). Counted on its own so a
   * receipt is not an ignored text. SMS never produces this. */
  | 'receipt'
  /** VIL-479 · Linq `message.edited` was applied to the transcript or the inbound
   * body, or logged when no row carries that provider id. Not an ignored text. */
  | 'message_edited'
  /** A verified channel, but not a parent's — never handed to a household agent. */
  | 'not_a_parent'
  /** Linq year-find poll: the parent chose "None of these". Recorded, not routed,
   * so this turn does not ask again. A later text still advances the ladder. */
  | 'poll_none'
  /** Linq logistics poll: the vote is stored. It is not routed as a find title. */
  | 'poll_logistics'
  /** Linq location share ended. No text. */
  | 'location_stopped'
  /** Location share arrived while the first-touch ladder is off. No text. */
  | 'location_ignored'
  /** shared_by was an email, not a phone. Not guessed from an area code. */
  | 'location_handle_not_phone'
  /** No open place-ask for this number. No text. */
  | 'location_not_waiting'
  /** The share started but Linq had no city locality yet. No nudge. */
  | 'location_unread'
  /** VIL-226 · Linq said a sending line is flagged or throttled, or that it recovered. */
  | 'line_health'
  /** VIL-448 · Linq group: a reminder ask whose confirmation could not be written, did
   * not land, or was held because the group may no longer hear it. Nothing was set and
   * nothing was sent. Never folded into `intake`, which says Hale replied. */
  | 'group_reminder_unsent'
  /** VIL-777. A 1:1 text from an Apple ID email was owed a reply and nothing went out.
   * Linq is asked to deliver it again. */
  | 'email_handle_unsent'
  /** VIL-777. Another delivery of the same text is still being answered. Linq is asked to
   * come back. A turn that died is answered only by a delivery after its life ran out. */
  | 'email_handle_running'
  /** VIL-830. An intake turn holds this text and is still inside its lease. Linq is asked
   * to deliver it again. A lease older than the turn's life is taken over instead. */
  | 'intake_running'
  /** VIL-830. The opt-out read failed and the hold row was not stored. Nothing was
   * written, so Linq is asked to deliver the text again. */
  | 'opt_out_reread';

/** Ignored is never a bare word: it carries the closed reason it was ignored for. */
export type InboundRouteOutcome = NamedInboundOutcome | IgnoredInbound | typeof INTAKE_RESEND;

/**
 * Route one authenticated inbound text. Exported so the routing decisions are testable
 * without building an HTTP request. Linq's webhook is the request shell.
 */
/**
 * 1:1 intake and cold-start replies are plain bubbles. A reply_to target makes
 * iMessage draw a curved connector under the inbound, which reads as a quote
 * of a first hello. Groups keep the connector: several people are in the thread
 * and the line shows which message Hale is answering.
 */
function linqTurnBind(
  inbound: InboundMessage,
): { chatId: string; replyToMessageId?: string | null; isGroup: boolean } | undefined {
  if (!inbound.chatId) return undefined;
  if (inbound.isGroup === true) {
    return { chatId: inbound.chatId, replyToMessageId: inbound.providerId, isGroup: true };
  }
  return { chatId: inbound.chatId, isGroup: false };
}

export async function routeInboundText(
  deps: InboundRouteDeps,
  inbound: InboundMessage,
): Promise<InboundRouteOutcome> {
  const typing = armDelayedImessageTyping({
    channel: inbound.transport ?? 'sms',
    chatId: inbound.chatId ?? null,
    log: deps.log,
    delayMs: 0,
  });
  const intakeStarted = Date.now();
  let intakeMs: number | null = null;
  let handoffMs: number | undefined;
  let stageOutcome: string | undefined;
  try {
    const intake = {
      ...deps.intake(inbound.transport ?? 'sms', linqTurnBind(inbound)),
      stopTyping: typing.stop,
      keepTyping: typing.rearm,
    };

    const outcome = await handleInboundSms(deps.database, inbound, intake);
    intakeMs = Date.now() - intakeStarted;
    stageOutcome = outcome.status;
    if (outcome.status === 'rate_limited') return 'rate_limited';
    if (outcome.status === 'ignored' && outcome.reason === 'no_open_conversation') {
      await typing.stop();
      const handoffStarted = Date.now();
      try {
        const handed = await handOffToConversation(
          deps,
          inbound,
          outcome.optOutUnread === true,
          outcome.walkHandOff ?? null,
        );
        stageOutcome = inboundOutcomeName(handed);
        return handed;
      } finally {
        handoffMs = Date.now() - handoffStarted;
      }
    }
    if (outcome.status === 'ignored') return ignoredFor(outcome.reason);
    if (outcome.status === 'duplicate') return INTAKE_RESEND;
    if (outcome.status === 'intake_running' || outcome.status === 'opt_out_reread') {
      return outcome.status;
    }
    if (outcome.status === 'email_handle_running') return outcome.status;
    if (outcome.status === 'email_handle_unsent') {
      deps.log.error(
        { providerMessageId: inbound.providerId, reason: outcome.reason },
        'inbound: a text from an Apple ID email got no reply',
      );
      return outcome.status;
    }
    if (outcome.status === 'secret_santa_draw' && outcome.delivered === 0) {
      deps.log.error(
        { providerMessageId: inbound.providerId },
        "inbound: a guest's Secret Santa turn sent nothing",
      );
      return 'intake_unsent';
    }
    if (outcome.status === 'google_connect_answered' && !outcome.spoke) {
      deps.log.error(
        { providerMessageId: inbound.providerId },
        "inbound: a parent's word about a Google consent was acted on and nothing was sent",
      );
      return 'intake_unsent';
    }
    if (outcome.status === 'reply_garbled') {
      deps.log.error(
        { providerMessageId: inbound.providerId, reason: outcome.status },
        'inbound: an onboarding reply was garbled and not sent',
      );
      return 'intake_unsent';
    }
    if (outcome.status === 'first_touch_unsent') {
      deps.log.error(
        { providerMessageId: inbound.providerId, reason: outcome.reason },
        'inbound: an onboarding text got no reply',
      );
      return 'intake_unsent';
    }
    if (outcome.status === 'add_them_yourself_unwritten') {
      deps.log.error(
        { providerMessageId: inbound.providerId, reason: outcome.reason },
        'inbound: the reply to an add command was not written, nothing sent',
      );
      return 'intake_unsent';
    }
    if (
      outcome.status === 'stopped' ||
      outcome.status === 'helped' ||
      outcome.status === 'restarted'
    ) {
      return keywordOutcome(deps, inbound, outcome.ack);
    }
    return 'intake';
  } finally {
    await typing.stop();
    if (intakeMs !== null) {
      // Ids and milliseconds only. The parent's words stay out of the log (rule #1).
      deps.log.info(
        {
          providerMessageId: inbound.providerId,
          intakeMs,
          ...(handoffMs === undefined ? {} : { handoffMs }),
          outcome: stageOutcome,
        },
        'inbound: job 1 stages',
      );
    }
  }
}

/**
 * VIL-348 — what became of HALE'S OWN acknowledgment, carried out through the door.
 *
 * The machine names it (`KeywordAck`), and this is the only place that name can reach an
 * operator: the webhook answers Linq with an empty document whatever happens, so the
 * routed line and its counter are the entire observable surface of an inbound text. A
 * `provider_refused` flattened to `intake` — which is what this door did before — is a
 * household whose ledger says enrolled, whose number the provider will not accept, and
 * whose only trace is a 200 (rule #11).
 *
 * The refusal is also the one of the three that is ACTIONABLE, and the action is not in
 * this codebase: the provider's localized opt-out set has to hold the words parents use. So it is logged at error level beside the enqueue failure, the
 * other outcome that means a parent is owed something Hale has not delivered.
 */
function keywordOutcome(
  deps: InboundRouteDeps,
  inbound: InboundMessage,
  ack: KeywordAck,
): InboundRouteOutcome {
  if (ack === 'provider_answered') return 'keyword_provider_answered';
  if (ack === 'sent') return 'intake';
  if (ack === 'voice_unsent') {
    // The opt-out reader's stop or start ran; its confirmation was empty or withheld, so
    // nothing went out.
    deps.log.error(
      { providerMessageId: inbound.providerId },
      'inbound: opt-out read handled, model confirmation unsent',
    );
    return 'intake_unsent';
  }
  deps.log.error(
    { providerMessageId: inbound.providerId },
    'inbound: re-enrolled this number and the provider permanently refused the acknowledgment — its opt-out list still holds a number our ledger now says is reachable',
  );
  return 'keyword_ack_refused';
}

/**
 * Record a post-intake reply and hand it to C1.
 *
 * TWO gates, and they answer different questions. `resolveVerifiedChannelByPhone` asks
 * "may we talk to this number at all" (active, verified, not revoked — so a STOP can
 * never become a conversation). The ROLE check asks "is this person a parent", which
 * the channel lookup cannot answer: it resolves any household member holding a verified
 * channel, caregivers included.
 *
 * The role gate is a POSITIVE list on purpose. M6 catches caregivers upstream via
 * `isCaregiverRole`, but that is false for the legacy `extended` and `service` roles —
 * the two buckets role-scope.ts gives an EMPTY scope precisely so they fail closed. A
 * negative check would let those fall through to be recorded as `parent_user_id` and
 * handed to an agent that answers with household data. Anyone who is not demonstrably a
 * parent is dropped, so a role we cannot vouch for is silence rather than disclosure.
 *
 * Idempotent on the provider's message id, and the INSERT is what makes it so. Linq
 * resends past its webhook timeout (LINQ_WEBHOOK_TIMEOUT_MS), so the resend can arrive
 * while this handler is still running: a select-then-insert guard is a guard both
 * deliveries walk straight through. The unique index on `provider_message_id` where `direction = 'in'` decides it
 * in the database instead — exactly one request wins the row, and winning the row is what
 * confers the right (and the duty) to enqueue.
 *
 * `handed_off_at` is then the answer to a DIFFERENT question: not "have we seen this
 * text" but "does C1 actually have it". Those were one question before, and that is how a
 * failed enqueue swallowed a parent's approval forever — the ledger row committed, the
 * enqueue threw, and every Linq retry found the row and answered 'duplicate'. The mark
 * is written only after the job really exists, so a row left null is a text still owed a
 * reply, and `reconcileUnhandedInbound` (queue-maintenance cron) is what re-drives it.
 * Nothing re-drives it inside the request: a retry arriving seconds later cannot tell a
 * dead attempt from one still in flight, and the reconciler can, because it uses age.
 */
/**
 * The household the first text opened, before provisioning writes its channel.
 *
 * The first text creates the family row, but `parent_channels` (and its CASL row) wait
 * for provisioning. A live sign-up ask hands the parent's yes to C1 while intake is
 * still open, and the verified-channel gate then dropped it as `no_channel_owner`.
 * Only when this number has NO channel row at all (never enrolled, never revoked) and
 * its open intake session already holds a family does that family stand in as owner.
 * A revoked or unverified row still fails closed, so STOP keeps its guarantee.
 */
async function intakeFamilyAwaitingChannel(
  database: Database,
  phoneE164: string,
): Promise<{ familyId: string; userId: string } | null> {
  const phoneHash = phoneBlindIndex(phoneE164);
  const [channel] = await database
    .select({ id: schema.parentChannels.id })
    .from(schema.parentChannels)
    .where(eq(schema.parentChannels.phoneE164Hash, phoneHash))
    .limit(1);
  if (channel) return null;
  const [session] = await database
    .select({
      familyId: schema.smsIntakeSessions.familyId,
      userId: schema.smsIntakeSessions.userId,
      state: schema.smsIntakeSessions.state,
    })
    .from(schema.smsIntakeSessions)
    .where(
      and(
        eq(schema.smsIntakeSessions.phoneHash, phoneHash),
        isNull(schema.smsIntakeSessions.closedAt),
      ),
    )
    .limit(1);
  if (!session?.familyId || !session.userId || session.state === 'stopped') return null;
  return { familyId: session.familyId, userId: session.userId };
}

async function handOffToConversation(
  deps: InboundRouteDeps,
  inbound: InboundMessage,
  optOutUnread: boolean,
  walkHandOff: WalkHandOff | null,
): Promise<InboundRouteOutcome> {
  const phoneE164 = normalizePhoneE164(inbound.from);
  if (!phoneE164) return 'invalid_number';

  const owner =
    (await resolveVerifiedChannelByPhone(deps.database, phoneE164)) ??
    (await intakeFamilyAwaitingChannel(deps.database, phoneE164));
  if (!owner) return ignoredFor('no_channel_owner');

  const members = await deps.database
    .select({
      familyId: schema.familyMembers.familyId,
      userId: schema.familyMembers.userId,
      role: schema.familyMembers.role,
    })
    .from(schema.familyMembers)
    .where(eq(schema.familyMembers.userId, owner.userId));
  const member = members.find(
    (row) => row.userId === owner.userId && row.familyId === owner.familyId,
  );
  const groupTalk =
    inbound.isGroup === true &&
    Boolean(inbound.chatId) &&
    (await liveMemberMayTalk(deps.database, owner.familyId, owner.userId, inbound.chatId ?? ''));
  if ((!member || !isParentRole(member.role)) && !groupTalk) {
    return 'not_a_parent';
  }

  const claimInbound = (database: Database) =>
    database
      .insert(schema.channelMessages)
      .values({
        familyId: owner.familyId,
        parentUserId: owner.userId,
        // The pipe this turn arrived on. iMessage is its own ledger value; SMS is the
        // rest.
        channel: inbound.transport ?? 'sms',
        direction: 'in',
        category: 'reply',
        providerMessageId: inbound.providerId,
        providerChatId: inbound.chatId ?? null,
        status: 'delivered',
        // Inbound bodies ARE stored: this is the parent's own instruction, and C3 treats
        // it as the legal instrument of an approval (the locked A2 contract).
        body: inbound.body,
        inboundMedia: persistableMedia(inbound.media),
        // VIL-463: the door's group bit, so a reconciler re-drive can say it too.
        inGroup: inbound.isGroup ?? null,
        // The service Linq said carried it: only a real iMessage chat takes several bubbles.
        providerService: inbound.service ?? null,
        // In the one write every hand-off needs, so a re-drive and a burst read it too.
        optOutUnread,
        sentAt: inbound.receivedAt,
      })
      .onConflictDoNothing({
        target: schema.channelMessages.providerMessageId,
        where: sql`${schema.channelMessages.direction} = 'in' AND ${schema.channelMessages.providerMessageId} IS NOT NULL`,
      })
      .returning({ id: schema.channelMessages.id });
  // The model's read lands with the row, so a re-drive of this row still acts on it.
  const [row] = walkHandOff
    ? await deps.database.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Database;
        const claimed = await claimInbound(tx);
        const id = claimed[0]?.id;
        if (id) {
          await tx.insert(schema.auditLog).values({
            familyId: owner.familyId,
            actor: owner.userId,
            actionTaken: 'onboarding_walk_handed_off',
            targetTable: 'channel_messages',
            targetId: id,
            audience: owner.userId,
            after: { read: walkHandOff },
          });
        }
        return claimed;
      })
    : await claimInbound(deps.database);
  // No row means another delivery of this same MessageSid won the claim. It owns the
  // hand-off; a second job here would be a second reply to one text. A row this door
  // stored while the opt-out read was still failing is the exception: the read has now
  // succeeded, so that row becomes the hand-off instead of a duplicate.
  const channelMessageId = row?.id;
  if (!channelMessageId) {
    // A row stored while an older build held an unread read (category intake) becomes
    // the hand-off once a later delivery's read succeeds. A failed read no longer
    // stores that shape: it is handed off on the turn it arrived (VIL-931).
    if (!optOutUnread) {
      const resumed = await resumeUnreadHold(deps, inbound, owner, phoneE164);
      if (resumed) return resumed;
    }
    const adopted = await adoptUnhandedLanding(deps, inbound, owner, phoneE164, optOutUnread);
    if (adopted) return adopted;
    return 'duplicate';
  }

  return queueRecordedInbound(deps, inbound, owner, channelMessageId, phoneE164, optOutUnread);
}

/** The read succeeded on a later delivery of a text an older build had stored unread. */
async function resumeUnreadHold(
  deps: InboundRouteDeps,
  inbound: InboundMessage,
  owner: { familyId: string; userId: string },
  phoneE164: string,
): Promise<InboundRouteOutcome | null> {
  const [existing] = await deps.database
    .select({
      id: schema.channelMessages.id,
      familyId: schema.channelMessages.familyId,
      parentUserId: schema.channelMessages.parentUserId,
      category: schema.channelMessages.category,
      optOutUnread: schema.channelMessages.optOutUnread,
      handedOffAt: schema.channelMessages.handedOffAt,
    })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.providerMessageId, inbound.providerId),
        eq(schema.channelMessages.direction, 'in'),
      ),
    )
    .limit(1);
  if (
    !existing ||
    existing.category !== 'intake' ||
    existing.optOutUnread !== true ||
    existing.handedOffAt ||
    existing.familyId !== owner.familyId ||
    existing.parentUserId !== owner.userId
  ) {
    return null;
  }
  const [updated] = await deps.database
    .update(schema.channelMessages)
    .set({ category: 'reply', optOutUnread: false })
    .where(
      and(
        eq(schema.channelMessages.id, existing.id),
        eq(schema.channelMessages.category, 'intake'),
        eq(schema.channelMessages.optOutUnread, true),
      ),
    )
    .returning({ id: schema.channelMessages.id });
  if (!updated) return null;
  return queueRecordedInbound(deps, inbound, owner, updated.id, phoneE164, false);
}

/**
 * A row the burst wrote before intake ran. Intake's insert loses the unique index and
 * would otherwise answer duplicate and drop the text. Queue that row, unless this
 * delivery already recorded it or another turn already claimed it.
 *
 * The receipt is written before the enqueue, under the row lock, so a delete that
 * lost the race against this function cannot remove the only copy.
 */
async function adoptUnhandedLanding(
  deps: InboundRouteDeps,
  inbound: InboundMessage,
  owner: { familyId: string; userId: string },
  phoneE164: string,
  optOutUnread: boolean,
): Promise<InboundRouteOutcome | null> {
  const adoptedId = await deps.database.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: schema.channelMessages.id,
        familyId: schema.channelMessages.familyId,
        parentUserId: schema.channelMessages.parentUserId,
        handedOffAt: schema.channelMessages.handedOffAt,
        category: schema.channelMessages.category,
        direction: schema.channelMessages.direction,
        providerMessageId: schema.channelMessages.providerMessageId,
      })
      .from(schema.channelMessages)
      .where(
        and(
          eq(schema.channelMessages.providerMessageId, inbound.providerId),
          eq(schema.channelMessages.direction, 'in'),
        ),
      )
      .for('update');
    const existing = rows.find(
      (row) => row.providerMessageId === inbound.providerId && row.direction === 'in',
    );
    if (
      !existing ||
      existing.handedOffAt ||
      existing.category !== 'reply' ||
      existing.familyId !== owner.familyId ||
      existing.parentUserId !== owner.userId
    ) {
      return null;
    }
    const [received] = await tx
      .select({ id: schema.auditLog.id })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.targetId, existing.id),
          eq(schema.auditLog.actionTaken, 'sms_reply_received'),
        ),
      )
      .limit(1);
    if (received) return null;
    const claims = await tx
      .select({ id: schema.channelTurnAnswerClaims.id })
      .from(schema.channelTurnAnswerClaims)
      .where(eq(schema.channelTurnAnswerClaims.channelMessageId, existing.id));
    if (claims.some((claim) => claim.id)) return null;
    await tx.insert(schema.auditLog).values({
      familyId: owner.familyId,
      actor: owner.userId,
      actionTaken: 'sms_reply_received',
      targetTable: 'channel_messages',
      targetId: existing.id,
    });
    return existing.id;
  });
  if (!adoptedId) return null;
  return queueRecordedInbound(deps, inbound, owner, adoptedId, phoneE164, optOutUnread);
}

async function queueRecordedInbound(
  deps: InboundRouteDeps,
  inbound: InboundMessage,
  owner: { familyId: string; userId: string },
  channelMessageId: string,
  phoneE164: string,
  optOutUnread: boolean,
): Promise<InboundRouteOutcome> {
  const [received] = await deps.database
    .select({ id: schema.auditLog.id })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.targetId, channelMessageId),
        eq(schema.auditLog.actionTaken, 'sms_reply_received'),
      ),
    )
    .limit(1);
  if (!received) {
    await deps.database.insert(schema.auditLog).values({
      familyId: owner.familyId,
      actor: owner.userId,
      actionTaken: 'sms_reply_received',
      targetTable: 'channel_messages',
      targetId: channelMessageId,
    });
  }
  noteMessage({
    direction: 'in',
    familyId: owner.familyId,
    channel: inbound.transport ?? 'sms',
    isGroup: inbound.isGroup,
    chatId: inbound.chatId,
    mediaKind: mediaKindOf(inbound.media),
    database: deps.database,
  });

  if (gateDeploymentUnset(inbound.providerId)) {
    deps.log.error(
      { channelMessageId, outcome: 'gate_deployment_unset' },
      'inbound: prod gate canary queued without a deployment id',
    );
  }
  try {
    await deps.enqueue({
      family_id: owner.familyId,
      parent_user_id: owner.userId,
      channel_message_id: channelMessageId,
      provider_message_id: inbound.providerId,
      received_at: inbound.receivedAt.toISOString(),
      // As the door said it, and absent when the door did not say: an unknown is not a
      // 1:1 thread (the router's `group_unknown`).
      in_group: inbound.isGroup,
      opt_out_unread: optOutUnread,
      ...gateDeploymentField(inbound.providerId),
    });
  } catch (err) {
    // The ids an operator can act on, and nothing the parent typed (rule #1).
    deps.log.error(
      {
        channelMessageId,
        providerMessageId: inbound.providerId,
        err: err instanceof Error ? err.message : String(err),
      },
      'inbound: recorded the text but could not queue it for C1 — left unmarked for the reconciler',
    );
    return 'enqueue_failed';
  }

  // Only now is the message really C1's. An enqueue that failed leaves this null and the
  // reconciler picks it up; marking before the enqueue would re-create the exact bug
  // this column exists to end.
  await deps.database
    .update(schema.channelMessages)
    .set({ handedOffAt: deps.now?.() ?? new Date() })
    .where(eq(schema.channelMessages.id, channelMessageId));

  // Pure, over the canonical `From` the door already holds: a label computed
  // after the row, the audit and the enqueue have committed must not be able to
  // fail the hand-off it is labelling.
  return isCanaryInbound(phoneE164) ? 'handed_off_canary' : 'handed_off';
}
