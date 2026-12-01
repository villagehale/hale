import { type Database, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import type { ConsentAskWriter } from '~/lib/channel/consent-ask';
import { writeConsentAsk } from '~/lib/channel/consent-ask';
import { type ConsentReader, readConsent } from '~/lib/channel/consent-reply';
import { acceptCoParentInvite } from '~/lib/channel/coparent/accept';
import {
  coParentDeclineAck,
  coParentInviteDroppedAck,
  coParentInviteExpired,
  coParentInviteSentAck,
  coParentReferrerUnnamed,
  coParentRefusal,
  coParentSeatTakenLate,
  coParentWelcome,
  inviterNameIsAffordable,
} from '~/lib/channel/coparent/copy';
import {
  type ComposedDoorLine,
  type DoorLineHold,
  type DoorLinePurpose,
  composeDoorLine,
  lineHeld,
} from '~/lib/channel/door-line';
import { f14EnabledFor } from '~/lib/channel/f14';
import type { ChannelTransport, InboundMessage } from '~/lib/channel/intake/transport';
import { looksLikeJoinRequest } from '~/lib/channel/join/parse';
import { type JoinOutcome, handleJoinRequest } from '~/lib/channel/join/route';
import { acceptedStatus } from '~/lib/channel/ledger';
import { familySpeechLanguage } from '~/lib/channel/linq/family-outbound';
import { openHouseholdLinqGroup } from '~/lib/channel/linq/group';
import { liveMemberMayTalk } from '~/lib/channel/linq/group-members';
import { inProactiveQuietHours } from '~/lib/channel/outbound-gate';
import { sendResolvingNewChat } from '~/lib/channel/outbound-transport';
import { type FamilyRole, isCaregiverRole, isParentRole } from '~/lib/channel/role-scope';
import { type OpenQuestion, soleOpenKind } from '~/lib/channel/router/open-questions';
import type { threadProactiveMessage } from '~/lib/channel/thread';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import { DEFAULT_TIMEZONE } from '~/lib/format/datetime';
import { type OpsPagerOutcome, failurePageOpsPager } from '~/lib/monitoring/failure-page';
import {
  type AddThemYourselfUnwritten,
  type AddThemYourselfVoice,
  addCommandNoColdTextEnabled,
  writeAddThemYourself,
} from './add-them-yourself';
import { settleFailedInviteSend, transportToPerson } from './invite-send';
import {
  type CaregiverInvite,
  type CaregiverLaneInvite,
  type CoParentInvite,
  type CoParentRefusal,
  InviteNotAwaitingReply,
  acceptInvite,
  declineInvite,
  inviteSendKey,
  loadPendingAssent,
  recordCoParentAssent,
  recordInviteRefusal,
  recordLapsedInviteAnswered,
  recordParentAssent,
  startCaregiverInvite,
  startCoParentInvite,
  thirdPartyInviteRouteEnabled,
} from './invites';
import { looksLikeAddCommand, parseAddCaregiver } from './parse';

/**
 * VIL-241 · M6 — where a caregiver-shaped inbound is routed, and the only place a
 * caregiver's text is answered.
 *
 * The intake machine owns the ORDER (normalize → rate limit → duplicate → CASL
 * keywords → stored state); this module owns two branches it hands off to, both of
 * which sit AFTER the keyword guards so STOP stays a legal instruction rather than a
 * message anyone interprets.
 *
 * WHAT A CAREGIVER CAN ASK: nothing. Every inbound from an accepted caregiver that is
 * not STOP/HELP gets one line pointing them at the parent, written by the door-line
 * writer from the parent's name alone (`caregiver_scoped_reply`, VIL-706); what they
 * asked never reaches the model, and a line it does not write is not sent. A
 * conversational surface for a third party is a surface that can be talked into
 * answering about a child, and no amount of prompt care makes that safe enough to ship
 * as a side effect of M6.
 *
 * The parent's confirmation is a model read of what they meant, in whatever
 * words they used. A failed read assents to nothing and texts nobody. STOP never
 * reaches this lane: the keyword branch upstream closes the invite first.
 */

/**
 * What Hale is still waiting to hear back about from THIS parent (router/
 * open-questions.ts), read at the one moment this module needs it: just before a bare
 * affirmative is claimed for a co-parent invite (VIL-355).
 *
 * A function rather than the reader object, because that is all this lane asks of it and
 * a whole reader here would let some later branch start resolving questions the router
 * owns. Required, never nullable (rule #11): with no way to see the other open questions
 * this module cannot tell an answer from a coincidence, and the failure mode of guessing
 * is an unsolicited text to a stranger.
 */
export type OpenQuestionsForParent = (
  database: Database,
  input: { familyId: string; parentUserId: string; now: Date },
) => Promise<readonly OpenQuestion[]>;

export interface CaregiverDeps {
  transport: ChannelTransport;
  /** The parent's own coach thread — REQUIRED (rule #11), and used for the parent's
   * side ONLY. See {@link replyToParent} for which sends reach it and why the
   * caregiver's side deliberately does not. */
  threadMessage: typeof threadProactiveMessage;
  openQuestions: OpenQuestionsForParent;
  /** Reads assent. Absence is named and assents to nothing. */
  consent?: ConsentReader;
  /** Writes the ask. Absence is named and sends no keyword sentence. */
  ask?: ConsentAskWriter;
  /** Writes the add command's reply with ADD_COMMAND_NO_COLD_TEXT_ENABLED on. Absence is
   * named (`voice_absent`), pages #ops and sends nothing. */
  addThemYourself?: AddThemYourselfVoice;
}

/**
 * ADD_COMMAND_NO_COLD_TEXT_ENABLED on: the add command's answer. One reply to the parent,
 * nothing to the number they named, and no invite row.
 */
export type AddThemYourselfOutcome =
  | { status: 'add_them_yourself_sent' }
  | {
      status: 'add_them_yourself_unwritten';
      reason: AddThemYourselfUnwritten;
      opsPage: OpsPagerOutcome;
    };

/**
 * A late answer, answered. Its own outcome rather than a member of either lane's union
 * (rule #11): nothing was invited, refused or seated, and folding it into
 * `caregiver_prompted` would tell an operator Hale had asked the question again.
 */
export type LapsedInviteOutcome = {
  status: 'invite_expired_answered';
  role: CaregiverInvite['role'];
};

/** Null when the door line went out. */
type DoorLineOutcome = { lineHeld: DoorLineHold | null };

type CaregiverAddRefusal =
  | 'own_number'
  | 'number_in_use'
  | 'already_invited'
  | 'too_many'
  /** The number has told Hale no before, on either lane (VIL-355). */
  | 'previously_declined'
  | 'unsupported_role'
  | 'unparseable';

export type CaregiverOutcome =
  | { status: 'caregiver_invite_started' }
  | ({ status: 'caregiver_invite_sent' } & DoorLineOutcome)
  /** Linq did not accept the invite. #ops was paged and the parent was not told. */
  | { status: 'caregiver_invite_unsent'; opsPage: OpsPagerOutcome }
  /** Another turn already took this yes. Nothing was sent here. */
  | { status: 'caregiver_assent_already_claimed' }
  | ({ status: 'caregiver_invite_dropped' } & DoorLineOutcome)
  | ({
      status: 'caregiver_add_refused';
      reason: CaregiverAddRefusal;
    } & DoorLineOutcome)
  | ({ status: 'caregiver_accepted' } & DoorLineOutcome)
  | ({ status: 'caregiver_declined' } & DoorLineOutcome)
  | { status: 'caregiver_prompted' }
  /** The reply was not a yes or a no, and the nudge could not be written. Nothing was sent. */
  | { status: 'caregiver_reply_unreadable' }
  /** The scope question or the invite could not be written. Nobody new was texted. */
  | { status: 'caregiver_ask_unwritten' }
  | ({ status: 'caregiver_scoped_reply' } & DoorLineOutcome);

/**
 * VIL-355 · the co-parent lane's outcomes, separate from the caregiver's rather than
 * folded into it (rule #11): every one of these names a different thing that did or did
 * not reach a phone, and `caregiver_add_refused` on a co-parent ask would tell an
 * operator the wrong story about which person Hale declined to text.
 */
export type CoParentOutcome =
  | { status: 'co_parent_invite_started' }
  | { status: 'co_parent_invite_sent' }
  /** Linq did not accept the invite. #ops was paged and the parent was not told. */
  | { status: 'co_parent_invite_unsent'; opsPage: OpsPagerOutcome }
  | { status: 'co_parent_invite_dropped' }
  /** `dark` is the flag, and it is a refusal like any other: the parent asked and the
   * number was not texted. With the door flag lit Hale says so and points at the
   * forwardable link; with it off the line is held and named in `lineHeld`. */
  | ({ status: 'co_parent_add_refused'; reason: CoParentRefusal | 'dark' } & DoorLineOutcome)
  | {
      status: 'co_parent_accepted';
      /** Whether the inviting parent's confirmation actually went out, and why it did
       * not (rule #11 — the absence is typed, never inferred). `no_channel` is a STOP
       * since they asked; `quiet_hours` is the ads-week fix: the ack is a PROACTIVE
       * message to somebody who texted nothing tonight, so at 22:36 local it holds. The
       * seat happens either way, and they find out the way they always could. */
      inviterNotified: boolean;
      inviterHeld: 'no_channel' | 'quiet_hours' | DoorLineHold | null;
      /** A caregiver invite in flight on the same number, closed by the seating
       * transaction. Null is the ordinary case. */
      supersededInviteId: string | null;
    }
  | { status: 'co_parent_declined' }
  /**
   * They said yes and the household's one seat had been filled in the meantime. Its own
   * outcome rather than a refusal or a decline (rule #11): nobody refused anything, the
   * message HAD already reached a stranger, and the person who answered is owed a
   * sentence saying why the answer bought them nothing.
   */
  | { status: 'co_parent_seat_taken' }
  /**
   * The parent's YES arrived at an invite that was no longer awaiting one — the losing
   * half of two affirmatives in the same moment. Nothing was sent and nothing was
   * written; the turn that won did both.
   */
  | { status: 'co_parent_assent_already_claimed' }
  /** Also the answer to a LOST race for one invite: nobody was seated twice, and the
   * loser is answered with the same one nudge any unreadable reply gets. */
  | { status: 'co_parent_prompted' }
  /** The reply was not a yes or a no, and the nudge could not be written. Nothing was sent. */
  | { status: 'co_parent_reply_unreadable' }
  /** The scope question or the invite could not be written. Nobody new was texted. */
  | { status: 'co_parent_ask_unwritten' };

/**
 * Which lane a message belongs to, which decides its `channel_messages.category` and its
 * audit verb.
 *
 * `co_parent_invite` is its own category (migration 0112) and not `caregiver`: a
 * caregiver row is a DISCLOSURE to somebody outside the household, and filing a
 * co-parent's own messages under it would describe the opposite of what happened in a
 * PIPEDA right-to-access read (rule #1).
 */
type Lane = 'caregiver' | 'co_parent';

const LANE = {
  caregiver: {
    category: 'caregiver',
    inbound: 'caregiver_sms_inbound',
    outbound: 'caregiver_sms_outbound',
  },
  co_parent: {
    category: 'co_parent_invite',
    inbound: 'co_parent_sms_inbound',
    outbound: 'co_parent_sms_outbound',
  },
} as const satisfies Record<Lane, { category: string; inbound: string; outbound: string }>;

/** One channel_messages row + its audit row (rule #6), on its lane's category. */
async function record(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    lane: Lane;
    direction: 'in' | 'out';
    providerId: string;
    /**
     * Verbatim for an inbound, and NULL for one Hale may not keep (rule #1).
     *
     * The null case is the co-parent invitee before they have accepted: their words are
     * a non-member's, held only because a parent asked us to text their number, and
     * `channel_messages` here is keyed to the INVITING parent's family. What they decided
     * is already durable without the sentence — the invite's terminal state, and, when
     * they accept, the verbatim reply inside their own consent row.
     */
    body: string | null;
    now: Date;
  },
): Promise<string> {
  const lane = LANE[input.lane];
  const [row] = await database
    .insert(schema.channelMessages)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channel: 'sms',
      direction: input.direction,
      category: lane.category,
      providerMessageId: input.providerId,
      status: input.direction === 'in' ? 'delivered' : acceptedStatus('sms'),
      // Verbatim for INBOUND only — the same rule the loop ledger keeps: an outbound
      // is model-written and not stored, and storing rendered household detail is a
      // liability (rule #1).
      body: input.direction === 'in' ? input.body : null,
      sentAt: input.now,
    })
    .returning({ id: schema.channelMessages.id });
  const id = row?.id;
  if (!id) {
    throw new Error('caregiver record: channel_messages insert returned no row');
  }
  await database.insert(schema.auditLog).values({
    familyId: input.familyId,
    actor: input.parentUserId,
    actionTaken: input.direction === 'in' ? lane.inbound : lane.outbound,
    targetTable: 'channel_messages',
    targetId: id,
  });
  return id;
}

/**
 * Send one message to a THIRD PARTY and ledger it against the parent who authorised it.
 *
 * Deliberately not threaded, and the name is the guard: what Hale says to a caregiver
 * is not the parent's conversation. Putting it in their transcript would disclose an
 * exchange they are not part of, and would make the transcript claim Hale said to the
 * parent something it said to somebody else. The parent's own side goes through
 * {@link replyToParent}.
 */
async function reply(
  database: Database,
  deps: CaregiverDeps,
  input: {
    to: string;
    body: string | null;
    familyId: string;
    parentUserId: string;
    lane: Lane;
    now: Date;
  },
): Promise<void> {
  if (!input.body) {
    // The composer already logged why (a dark flag, or a model that wrote nothing and
    // paged #ops), and the caller names the hold on its outcome. Nothing goes out.
    console.info(
      { familyId: input.familyId, lane: input.lane, reason: 'no_line' },
      'caregiver reply: no line to send - nothing sent',
    );
    return;
  }
  const { providerMessageId } = await deps.transport.send({ to: input.to, body: input.body });
  await record(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    lane: input.lane,
    direction: 'out',
    providerId: providerMessageId,
    body: input.body,
    now: input.now,
  });
}

/**
 * The invite itself, to the person's own number under the row's one key. A failed send
 * stays inside the turn: it is settled here, and a throw would have the job redelivered.
 * Null means Linq accepted it; otherwise the answer names whether #ops heard.
 */
async function sendInviteToPerson(
  database: Database,
  deps: CaregiverDeps,
  input: {
    invite: CaregiverInvite;
    body: string;
    parentUserId: string;
    lane: Lane;
    now: Date;
  },
): Promise<{ opsPage: OpsPagerOutcome } | null> {
  const { invite, now } = input;
  let providerMessageId: string;
  try {
    ({ providerMessageId } = await sendResolvingNewChat(transportToPerson(deps.transport), {
      to: invite.phoneE164,
      body: input.body,
      sendKey: inviteSendKey(invite),
    }));
  } catch (err) {
    return { opsPage: await settleFailedInviteSend(database, invite, err, now) };
  }
  await record(database, {
    familyId: invite.familyId,
    parentUserId: input.parentUserId,
    lane: input.lane,
    direction: 'out',
    providerId: providerMessageId,
    body: input.body,
    now,
  });
  return null;
}

/**
 * Send one message to the PARENT themselves — the same send, plus their thread.
 *
 * A parent who has finished intake has no open session, so every ordinary text they
 * write arrives here first and falls through to C1 the moment this route has nothing to
 * say (inbound-route.ts). That makes this module the last thing that spoke before a
 * coach turn, and the scope question is an open question the model wrote.
 * Unthreaded, the coach reads the answer with nothing above it, which is the state
 * lib/channel/thread.ts exists to end.
 *
 * A separate function rather than a flag on {@link reply}: which of the two a call site
 * wants is decided by WHO is being texted, and making that a parameter is making it a
 * thing five call sites have to remember.
 */
async function replyToParent(
  database: Database,
  deps: CaregiverDeps,
  input: {
    to: string;
    body: string | null;
    familyId: string;
    parentUserId: string;
    lane: Lane;
    now: Date;
  },
): Promise<void> {
  await reply(database, deps, input);
  if (!input.body) return;
  await deps.threadMessage(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    body: input.body,
  });
}

async function memberRole(
  database: Database,
  familyId: string,
  userId: string,
): Promise<FamilyRole | null> {
  const rows = await database
    .select({
      familyId: schema.familyMembers.familyId,
      userId: schema.familyMembers.userId,
      role: schema.familyMembers.role,
    })
    .from(schema.familyMembers)
    .where(eq(schema.familyMembers.userId, userId));
  const row = rows.find((r) => r.userId === userId && r.familyId === familyId);
  return row ? (row.role as FamilyRole) : null;
}

async function userName(database: Database, userId: string): Promise<string | null> {
  const rows = await database
    .select({ id: schema.users.id, name: schema.users.name })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return rows.find((r) => r.id === userId)?.name ?? null;
}

/** The name a caregiver is pointed at. The primary parent's, when we have one — the
 * caregiver knows the household by a person, not by a family id. */
async function primaryParentName(database: Database, familyId: string): Promise<string | null> {
  const rows = await database
    .select({
      familyId: schema.familyMembers.familyId,
      userId: schema.familyMembers.userId,
      role: schema.familyMembers.role,
    })
    .from(schema.familyMembers)
    .where(eq(schema.familyMembers.familyId, familyId));
  const primary = rows.find((r) => r.familyId === familyId && r.role === 'primary_parent');
  return primary ? userName(database, primary.userId) : null;
}

/** Everything the INVITING parent's acknowledgment needs, in one read: whether Hale may
 * text them at all, what to call them, and which clock their night runs on. */
interface InviterContact {
  /** Null means no live channel — a STOP since they asked. */
  phoneE164: string | null;
  name: string | null;
  timeZone: string;
}

async function inviterContact(database: Database, userId: string): Promise<InviterContact> {
  const rows = await database
    .select({ id: schema.users.id, name: schema.users.name, timezone: schema.users.timezone })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  const row = rows.find((r) => r.id === userId);
  return {
    phoneE164: await resolveSendablePhone(database, userId),
    name: row?.name ?? null,
    // The column is NOT NULL with a default in prod; the fallback only ever serves a
    // store that skipped the default.
    timeZone: row?.timezone ?? DEFAULT_TIMEZONE,
  };
}

/**
 * One door line for this family, in the family's language (VIL-706). Held lines come back
 * named, and every caller carries the hold onto its outcome instead of reporting a send.
 */
async function doorLine(
  database: Database,
  familyId: string,
  purpose: DoorLinePurpose,
  facts?: Record<string, string>,
): Promise<ComposedDoorLine> {
  return composeDoorLine({
    purpose,
    language: await familySpeechLanguage(database, familyId),
    facts,
  });
}

/** Why the inviter's confirmation is being withheld, or null when it may go. */
function heldReason(inviter: InviterContact, now: Date): 'no_channel' | 'quiet_hours' | null {
  if (inviter.phoneE164 === null) return 'no_channel';
  return inProactiveQuietHours(now, inviter.timeZone) ? 'quiet_hours' : null;
}

/**
 * An inbound from a number we have texted an invite to. Their yes is their consent,
 * their no closes it, and anything else gets one plain restatement of the choice.
 *
 * DISPATCHED BY THE INVITE'S OWN ROLE rather than by anything about the message: the two
 * lanes write different consent rows, seat different scopes and say different words, and
 * the only thing that knows which is the row the parent opened (VIL-355).
 */
export async function handleInviteReply(
  database: Database,
  args: { invite: CaregiverInvite; phoneE164: string; inbound: InboundMessage; now: Date },
  deps: CaregiverDeps,
): Promise<CaregiverOutcome | CoParentOutcome> {
  return args.invite.role === 'co_parent'
    ? handleCoParentInviteReply(database, { ...args, invite: args.invite }, deps)
    : handleCaregiverInviteReply(database, { ...args, invite: args.invite }, deps);
}

/**
 * The answer that arrived after the invitation had already lapsed (VIL-355 follow-up).
 *
 * WHAT IT REPLACES. `loadOpenInviteByPhone` applies the 72h bound on READ: it closes the
 * row as 'expired' and answers null. Downstream of that null the intake machine found no
 * verified channel either and fell through to `greet` — so the stranger Hale had cold-
 * texted once, answering the question Hale asked them, was met with an intake greeting
 * and asked for their children's names. One honest sentence instead.
 *
 * NOTHING CHANGES BUT THE TRAIL. No seat, no reopened clock, no session: the invitation
 * is over, and the parent's own re-issue (`startCoParentInvite`, which blocks on OPEN
 * invites and on refusals — never on an expired row) is the door back in.
 *
 * `reply`, not `replyToParent`: this goes to the third party, and what Hale says to them
 * is not the inviting parent's conversation.
 */
export async function handleLapsedInviteReply(
  database: Database,
  args: { invite: CaregiverInvite; phoneE164: string; inbound: InboundMessage; now: Date },
  deps: CaregiverDeps,
): Promise<LapsedInviteOutcome> {
  const { invite, inbound, now } = args;
  const lane: Lane = invite.role === 'co_parent' ? 'co_parent' : 'caregiver';
  await record(database, {
    familyId: invite.familyId,
    parentUserId: invite.invitedByUserId,
    lane,
    direction: 'in',
    providerId: inbound.providerId,
    // The co-parent lane's rule (see the note on `record`): a non-member's words are not
    // this household's to keep. The caregiver lane keeps its own convention.
    body: lane === 'co_parent' ? null : inbound.body,
    now,
  });
  await reply(database, deps, {
    to: args.phoneE164,
    body: await coParentInviteExpired(await familySpeechLanguage(database, invite.familyId)),
    familyId: invite.familyId,
    parentUserId: invite.invitedByUserId,
    lane,
    now,
  });
  await recordLapsedInviteAnswered(database, invite);
  return { status: 'invite_expired_answered', role: invite.role };
}

async function handleCaregiverInviteReply(
  database: Database,
  args: { invite: CaregiverLaneInvite; phoneE164: string; inbound: InboundMessage; now: Date },
  deps: CaregiverDeps,
): Promise<CaregiverOutcome> {
  const { invite, inbound, now } = args;
  // Pre-acceptance there is no users row for them (nobody who has not consented gets an
  // identity), so the exchange is ledgered against the parent who authorised it.
  await record(database, {
    familyId: invite.familyId,
    parentUserId: invite.invitedByUserId,
    lane: 'caregiver',
    direction: 'in',
    providerId: inbound.providerId,
    body: inbound.body,
    now,
  });

  const reading = await readConsent(deps.consent, {
    question: 'caregiver_invite',
    text: inbound.body,
  });
  const answer = reading?.verdict ?? 'neither';

  if (answer === 'yes') {
    let caregiverUserId: string;
    try {
      ({ caregiverUserId } = await acceptInvite(database, {
        invite,
        verbatimReply: inbound.body,
        now,
      }));
    } catch (err) {
      if (err instanceof InviteNotAwaitingReply) return { status: 'caregiver_prompted' };
      throw err;
    }
    const welcome = await doorLine(database, invite.familyId, 'caregiver_welcome', {
      role: invite.role,
    });
    await reply(database, deps, {
      to: args.phoneE164,
      body: welcome.sent ? welcome.body : null,
      familyId: invite.familyId,
      parentUserId: caregiverUserId,
      lane: 'caregiver',
      now,
    });
    return { status: 'caregiver_accepted', lineHeld: lineHeld(welcome) };
  }

  if (answer === 'no') {
    await declineInvite(database, { invite, by: 'caregiver', now });
    const decline = await doorLine(database, invite.familyId, 'caregiver_decline_ack');
    await reply(database, deps, {
      to: args.phoneE164,
      body: decline.sent ? decline.body : null,
      familyId: invite.familyId,
      parentUserId: invite.invitedByUserId,
      lane: 'caregiver',
      now,
    });
    return { status: 'caregiver_declined', lineHeld: lineHeld(decline) };
  }

  const nudge = await writeConsentAsk(deps.ask, { kind: 'caregiver_nudge' });
  if (!nudge) return { status: 'caregiver_reply_unreadable' };
  await reply(database, deps, {
    to: args.phoneE164,
    body: nudge,
    familyId: invite.familyId,
    parentUserId: invite.invitedByUserId,
    lane: 'caregiver',
    now,
  });
  return { status: 'caregiver_prompted' };
}

/**
 * The invitee's answer to the one cold text Hale sent them (VIL-355).
 *
 * Their YES is their OWN express consent, given from the number itself — the second half
 * of the double opt-in, and the reason this path does not lean on CASL's referral
 * exemption. Their NO tells the inviting parent NOTHING: the caregiver precedent, because
 * a refusal from a number is that person's business and not the household's. Their STOP
 * never reaches here at all — the keyword branch upstream closes the invite by number
 * before anybody interprets a word of it.
 */
async function handleCoParentInviteReply(
  database: Database,
  args: { invite: CoParentInvite; phoneE164: string; inbound: InboundMessage; now: Date },
  deps: CaregiverDeps,
): Promise<CoParentOutcome> {
  const { invite, inbound, now } = args;
  const language = await familySpeechLanguage(database, invite.familyId);
  // Pre-acceptance there is no users row for them, so the exchange is ledgered against
  // the parent who authorised it — and NOT threaded into that parent's coach thread
  // (`reply`, not `replyToParent`): this is not their conversation.
  //
  // WITHOUT THE WORDS. The row proves a message arrived and when; the verbatim text of
  // somebody who has consented to nothing, kept indefinitely in another household's
  // ledger, is what a PIPEDA read of "what do you hold about me" would have to hand back
  // — and the decision it carries is already recorded in the invite's own state.
  await record(database, {
    familyId: invite.familyId,
    parentUserId: invite.invitedByUserId,
    lane: 'co_parent',
    direction: 'in',
    providerId: inbound.providerId,
    body: null,
    now,
  });

  const reading = await readConsent(deps.consent, {
    question: 'coparent_invite',
    text: inbound.body,
  });
  const answer = reading?.verdict ?? 'neither';

  if (answer === 'yes') {
    // Both read BEFORE the transaction, while the inviting parent is still the only
    // channel on this family: what is about to be written is a second one.
    const inviter = await inviterContact(database, invite.invitedByUserId);
    const seated = await acceptCoParentInvite(database, {
      invite,
      verbatimReply: inbound.body,
      now,
    });
    // The LOSER of a race for the same invite — two phones, one forwarded thread, both
    // saying yes. Nobody was seated twice and nobody is answered twice.
    if (seated.outcome === 'lost_race') return { status: 'co_parent_prompted' };
    // The seat went to somebody else while they thought about it. They are told, because
    // Hale asked them a question and they answered it; the inviting parent is not, for
    // the same reason a refusal is not passed on — and because they are the one who
    // seated the other person.
    if (seated.outcome === 'seat_taken') {
      await reply(database, deps, {
        to: args.phoneE164,
        body: await coParentSeatTakenLate(language),
        familyId: invite.familyId,
        parentUserId: invite.invitedByUserId,
        lane: 'co_parent',
        now,
      });
      return { status: 'co_parent_seat_taken' };
    }
    await reply(database, deps, {
      to: args.phoneE164,
      body: await coParentWelcome(inviter.name, language),
      familyId: invite.familyId,
      parentUserId: seated.coParentUserId,
      lane: 'co_parent',
      now,
    });

    // The inviter's ack is the one send here to somebody who texted NOTHING this turn — a
    // proactive extra, not a reply — so it keeps the proactive quiet window, exactly as
    // the join link's does. The seat is already done and the partner already answered;
    // only this sentence waits.
    let inviterHeld: 'no_channel' | 'quiet_hours' | DoorLineHold | null = heldReason(inviter, now);
    if (inviterHeld === 'quiet_hours') {
      console.warn(
        { familyId: invite.familyId },
        'co-parent invite accepted: the inviter ack is held for quiet hours - they learn in the morning, or from their partner',
      );
    }
    if (inviter.phoneE164 !== null && inviterHeld === null) {
      const ack = await doorLine(database, invite.familyId, 'join_accepted_ack');
      if (ack.sent) {
        const inviterDeps = thirdPartyInviteRouteEnabled()
          ? { ...deps, transport: transportToPerson(deps.transport) }
          : deps;
        await replyToParent(database, inviterDeps, {
          to: inviter.phoneE164,
          body: ack.body,
          familyId: invite.familyId,
          parentUserId: invite.invitedByUserId,
          lane: 'co_parent',
          now,
        });
      } else {
        inviterHeld = ack.held;
      }
    }

    return {
      status: 'co_parent_accepted',
      inviterNotified: inviterHeld === null,
      inviterHeld,
      supersededInviteId: seated.supersededInviteId,
    };
  }

  if (answer === 'no') {
    await declineInvite(database, { invite, by: 'caregiver', now });
    await reply(database, deps, {
      to: args.phoneE164,
      body: await coParentDeclineAck(language),
      familyId: invite.familyId,
      parentUserId: invite.invitedByUserId,
      lane: 'co_parent',
      now,
    });
    return { status: 'co_parent_declined' };
  }

  const nudge = await writeConsentAsk(deps.ask, { kind: 'coparent_nudge', language });
  if (!nudge) return { status: 'co_parent_reply_unreadable' };
  await reply(database, deps, {
    to: args.phoneE164,
    body: nudge,
    familyId: invite.familyId,
    parentUserId: invite.invitedByUserId,
    lane: 'co_parent',
    now,
  });
  return { status: 'co_parent_prompted' };
}

/**
 * An inbound from a number that already owns a verified channel and has no open intake
 * conversation. Two people can be here: a CAREGIVER (who gets the one scoped line) or a
 * PARENT (who may be answering an invite confirmation, or starting one).
 *
 * Returns null when the message is none of those — the intake machine's existing
 * silence is the right answer, and inventing a reply would teach a parent that Hale
 * responds to everything.
 */
export async function handleKnownNumberInbound(
  database: Database,
  args: {
    owner: { userId: string; familyId: string };
    phoneE164: string;
    inbound: InboundMessage;
    now: Date;
  },
  deps: CaregiverDeps,
): Promise<CaregiverOutcome | CoParentOutcome | JoinOutcome | AddThemYourselfOutcome | null> {
  const { owner, inbound, now } = args;
  const role = await memberRole(database, owner.familyId, owner.userId);

  if (role && isCaregiverRole(role)) {
    if (
      args.inbound.isGroup === true &&
      args.inbound.chatId &&
      (await liveMemberMayTalk(database, owner.familyId, owner.userId, args.inbound.chatId))
    ) {
      return null;
    }
    await record(database, {
      familyId: owner.familyId,
      parentUserId: owner.userId,
      lane: 'caregiver',
      direction: 'in',
      providerId: inbound.providerId,
      body: inbound.body,
      now,
    });
    const scoped = await doorLine(database, owner.familyId, 'caregiver_scoped_reply', {
      parentName: (await primaryParentName(database, owner.familyId)) ?? '',
    });
    await reply(database, deps, {
      to: args.phoneE164,
      body: scoped.sent ? scoped.body : null,
      familyId: owner.familyId,
      parentUserId: owner.userId,
      lane: 'caregiver',
      now,
    });
    return { status: 'caregiver_scoped_reply', lineHeld: lineHeld(scoped) };
  }

  const parentPhoneE164 = args.phoneE164;

  // "add my partner" — the ONE add command with no number in it, because the person
  // being added is not somebody Hale may text. It is answered with a link the parent
  // forwards themselves, and only ever to a PARENT: a co_parent seat is the whole family
  // surface, so the ability to hand one out belongs to nobody else in the household.
  if (role && isParentRole(role) && looksLikeJoinRequest(inbound.body)) {
    return handleJoinRequest(database, { owner, phoneE164: parentPhoneE164, inbound, now }, deps);
  }

  // Flag on, no yes texts anybody: an invite opened before the flag was lit is never
  // read here, so it is never sent and lapses on its own 72h clock.
  const pending = addCommandNoColdTextEnabled()
    ? null
    : await loadPendingAssent(database, owner.userId, now);
  if (pending) {
    const reading = await readConsent(deps.consent, {
      question: pending.role === 'co_parent' ? 'coparent_scope' : 'caregiver_scope',
      text: inbound.body,
    });
    const answer = reading?.verdict ?? 'neither';
    const claimable =
      pending.role !== 'co_parent' ||
      (await coParentAssentIsSoleQuestion(database, owner, now, deps));
    if (answer === 'yes' && claimable) {
      return pending.role === 'co_parent'
        ? sendCoParentInvite(database, { pending, owner, inbound, parentPhoneE164, now }, deps)
        : sendInvite(database, { pending, owner, inbound, parentPhoneE164, now }, deps);
    }
    if (answer === 'no' && claimable) {
      return pending.role === 'co_parent'
        ? dropCoParentInvite(database, { pending, owner, inbound, parentPhoneE164, now }, deps)
        : dropInvite(database, { pending, owner, inbound, parentPhoneE164, now }, deps);
    }
    // Neither, or claimed by nobody. The invite is left alone to lapse on its own clock
    // rather than nagging — the parent may simply be talking about something else.
  }

  return startFromCommand(database, { owner, inbound, parentPhoneE164, now }, deps);
}

/**
 * Whether a bare affirmative may be read as the answer to the CO-PARENT scope question.
 *
 * `caregiver/route.ts` claimed one straight off the pending assent, and for a caregiver
 * that was tolerable. Here a mis-claimed YES texts a stranger, so the claim waits on
 * `soleOpenKind` exactly as the founder ping's does (router/handlers.ts): with a question
 * of another kind also open, NOBODY claims the word and the invite lapses unanswered —
 * which is the correct failure, and the only one that cannot put a message on a phone
 * nobody meant to reach.
 */
async function coParentAssentIsSoleQuestion(
  database: Database,
  owner: { userId: string; familyId: string },
  now: Date,
  deps: CaregiverDeps,
): Promise<boolean> {
  const questions = await deps.openQuestions(database, {
    familyId: owner.familyId,
    parentUserId: owner.userId,
    now,
  });
  return soleOpenKind(questions, 'co_parent_assent');
}

/**
 * The parent's YES: their authorisation recorded, then the ONE message, then their own
 * acknowledgment. In that order, because each step is the licence for the next.
 */
async function sendCoParentInvite(
  database: Database,
  args: {
    pending: CoParentInvite;
    owner: { userId: string; familyId: string };
    inbound: InboundMessage;
    parentPhoneE164: string;
    now: Date;
  },
  deps: CaregiverDeps,
): Promise<CoParentOutcome> {
  const { pending, owner, inbound, now } = args;
  // The family's stored language. The authorising sentence is not classified.
  const language = await familySpeechLanguage(database, owner.familyId);
  const channelMessageId = await record(database, {
    familyId: owner.familyId,
    parentUserId: owner.userId,
    lane: 'co_parent',
    direction: 'in',
    providerId: inbound.providerId,
    body: inbound.body,
    now,
  });

  // THE FLAG IS RE-READ AT THE SEND, not only at the ask (D21). An invite lives for 72
  // hours, so a gate on the start command alone leaves every invite opened before a flip
  // still able to cold-text a stranger afterwards — and the send is the thing the flag
  // exists to hold back. The invitee's own reply is deliberately NOT gated: Hale already
  // texted them, and refusing to read their yes or their STOP would punish them for a
  // switch somebody else threw.
  if (!f14EnabledFor(owner.familyId)) {
    const redirect = await doorLine(database, owner.familyId, 'caregiver_co_parent_redirect');
    return refuseAfterAssent(
      database,
      {
        ...args,
        reason: 'dark',
        body: redirect.sent ? redirect.body : null,
        lineHeld: lineHeld(redirect),
      },
      deps,
    );
  }

  const inviterName = await userName(database, owner.userId);
  // Re-asked at the last moment rather than trusted from the start: the name is free text
  // a parent can clear between the ask and the yes, and an anonymous cold text is the one
  // message this feature exists not to send. The invite stays open and lapses on its own
  // clock — nothing here closes a question the parent answered correctly.
  if (!inviterNameIsAffordable(inviterName)) {
    const unnamed = await coParentReferrerUnnamed(language);
    return refuseAfterAssent(
      database,
      {
        ...args,
        reason: 'referrer_unnamed',
        body: unnamed,
        lineHeld: unnamed ? null : 'unwritten',
      },
      deps,
    );
  }

  const sent = await recordCoParentAssent(database, {
    invite: pending,
    inviterName,
    language,
    verbatimReply: inbound.body,
    channelMessageId,
    now,
    ask: deps.ask,
  });
  // already_claimed means another turn already sent the one message. Nothing to
  // send here. unwritten means the invite text could not be written, and the
  // state was not advanced.
  if (sent.status === 'unwritten') return { status: 'co_parent_ask_unwritten' };
  if (sent.status === 'already_claimed') return { status: 'co_parent_assent_already_claimed' };

  if (thirdPartyInviteRouteEnabled()) {
    const unsent = await sendInviteToPerson(database, deps, {
      invite: pending,
      body: sent.body,
      parentUserId: owner.userId,
      lane: 'co_parent',
      now,
    });
    if (unsent) return { status: 'co_parent_invite_unsent', opsPage: unsent.opsPage };
  } else {
    await reply(database, deps, {
      to: pending.phoneE164,
      body: sent.body,
      familyId: owner.familyId,
      parentUserId: owner.userId,
      lane: 'co_parent',
      now,
    });
  }
  await replyToParent(database, deps, {
    to: args.parentPhoneE164,
    body: await coParentInviteSentAck(pending.displayName, language),
    familyId: owner.familyId,
    parentUserId: owner.userId,
    lane: 'co_parent',
    now,
  });
  try {
    await openHouseholdLinqGroup(database, {
      familyId: owner.familyId,
      parentUserId: owner.userId,
      parentPhoneE164: args.parentPhoneE164,
      coParentPhoneE164: pending.phoneE164,
      now,
    });
  } catch (err) {
    console.warn(
      { familyId: owner.familyId, code: err instanceof Error ? err.name : 'unknown' },
      'linq group: opener threw — the SMS invite still went out',
    );
  }
  return { status: 'co_parent_invite_sent' };
}

/**
 * The parent said YES and Hale is still not going to text anybody — the flag came down,
 * or their name went away between the ask and the answer.
 *
 * ON THE RECORD, both halves (rule #6). The refusals at the ASK write their row inside
 * `startCoParentInvite`; this one happens after an authorisation the parent actually
 * gave, and without a row the durable record would say they never answered a question
 * they did answer. The invite is deliberately left open to lapse on its own clock:
 * nothing here closes a question the parent answered correctly.
 */
async function refuseAfterAssent(
  database: Database,
  args: {
    pending: CoParentInvite;
    owner: { userId: string; familyId: string };
    parentPhoneE164: string;
    now: Date;
    reason: CoParentRefusal | 'dark';
    body: string | null;
    lineHeld: DoorLineHold | null;
  },
  deps: CaregiverDeps,
): Promise<CoParentOutcome> {
  const { owner, pending, now } = args;
  await recordInviteRefusal(database, {
    familyId: owner.familyId,
    actorUserId: owner.userId,
    role: 'co_parent',
    reason: args.reason,
    phoneE164: pending.phoneE164,
    targetId: pending.id,
  });
  await replyToParent(database, deps, {
    to: args.parentPhoneE164,
    body: args.body,
    familyId: owner.familyId,
    parentUserId: owner.userId,
    lane: 'co_parent',
    now,
  });
  return { status: 'co_parent_add_refused', reason: args.reason, lineHeld: args.lineHeld };
}

/** The parent's NO, before anybody was contacted. The invite closes; nothing was sent to
 * the number they named and nothing ever will be on this row. */
async function dropCoParentInvite(
  database: Database,
  args: {
    pending: CoParentInvite;
    owner: { userId: string; familyId: string };
    inbound: InboundMessage;
    parentPhoneE164: string;
    now: Date;
  },
  deps: CaregiverDeps,
): Promise<CoParentOutcome> {
  const { pending, owner, inbound, now } = args;
  const language = await familySpeechLanguage(database, owner.familyId);
  await record(database, {
    familyId: owner.familyId,
    parentUserId: owner.userId,
    lane: 'co_parent',
    direction: 'in',
    providerId: inbound.providerId,
    body: inbound.body,
    now,
  });
  await declineInvite(database, { invite: pending, by: 'parent', now });
  await replyToParent(database, deps, {
    to: args.parentPhoneE164,
    body: await coParentInviteDroppedAck(pending.displayName, language),
    familyId: owner.familyId,
    parentUserId: owner.userId,
    lane: 'co_parent',
    now,
  });
  return { status: 'co_parent_invite_dropped' };
}

async function sendInvite(
  database: Database,
  args: {
    pending: CaregiverLaneInvite;
    owner: { userId: string; familyId: string };
    inbound: InboundMessage;
    parentPhoneE164: string;
    now: Date;
  },
  deps: CaregiverDeps,
): Promise<CaregiverOutcome> {
  const { pending, owner, inbound, now } = args;
  const channelMessageId = await record(database, {
    familyId: owner.familyId,
    parentUserId: owner.userId,
    lane: 'caregiver',
    direction: 'in',
    providerId: inbound.providerId,
    body: inbound.body,
    now,
  });

  const sent = await recordParentAssent(database, {
    invite: pending,
    inviterName: await userName(database, owner.userId),
    verbatimReply: inbound.body,
    channelMessageId,
    now,
    ask: deps.ask,
  });
  if (sent.status === 'already_claimed') return { status: 'caregiver_assent_already_claimed' };
  if (sent.status !== 'ready') return { status: 'caregiver_ask_unwritten' };

  if (thirdPartyInviteRouteEnabled()) {
    const unsent = await sendInviteToPerson(database, deps, {
      invite: pending,
      body: sent.body,
      parentUserId: owner.userId,
      lane: 'caregiver',
      now,
    });
    if (unsent) return { status: 'caregiver_invite_unsent', opsPage: unsent.opsPage };
  } else {
    await reply(database, deps, {
      to: pending.phoneE164,
      body: sent.body,
      familyId: owner.familyId,
      parentUserId: owner.userId,
      lane: 'caregiver',
      now,
    });
  }
  const ack = await doorLine(database, owner.familyId, 'caregiver_invite_sent', {
    name: pending.displayName,
  });
  await replyToParent(database, deps, {
    to: args.parentPhoneE164,
    body: ack.sent ? ack.body : null,
    familyId: owner.familyId,
    parentUserId: owner.userId,
    lane: 'caregiver',
    now,
  });
  return { status: 'caregiver_invite_sent', lineHeld: lineHeld(ack) };
}

async function dropInvite(
  database: Database,
  args: {
    pending: CaregiverLaneInvite;
    owner: { userId: string; familyId: string };
    inbound: InboundMessage;
    parentPhoneE164: string;
    now: Date;
  },
  deps: CaregiverDeps,
): Promise<CaregiverOutcome> {
  const { pending, owner, inbound, now } = args;
  await record(database, {
    familyId: owner.familyId,
    parentUserId: owner.userId,
    lane: 'caregiver',
    direction: 'in',
    providerId: inbound.providerId,
    body: inbound.body,
    now,
  });
  await declineInvite(database, { invite: pending, by: 'parent', now });
  const dropped = await doorLine(database, owner.familyId, 'caregiver_invite_dropped', {
    name: pending.displayName,
  });
  await replyToParent(database, deps, {
    to: args.parentPhoneE164,
    body: dropped.sent ? dropped.body : null,
    familyId: owner.familyId,
    parentUserId: owner.userId,
    lane: 'caregiver',
    now,
  });
  return { status: 'caregiver_invite_dropped', lineHeld: lineHeld(dropped) };
}

async function startFromCommand(
  database: Database,
  args: {
    owner: { userId: string; familyId: string };
    inbound: InboundMessage;
    parentPhoneE164: string;
    now: Date;
  },
  deps: CaregiverDeps,
): Promise<CaregiverOutcome | CoParentOutcome | AddThemYourselfOutcome | null> {
  const { owner, inbound, now } = args;
  if (!looksLikeAddCommand(inbound.body)) return null;
  const role = await memberRole(database, owner.familyId, owner.userId);
  if (!role || !isParentRole(role)) return null;

  // Read before the ledger row so the row lands in the right LANE. Parsing acts on
  // nothing and sends nothing; what must not happen before the row exists is a decision,
  // and the first of those is still below.
  const parsed = parseAddCaregiver(inbound.body);
  const lane: Lane = parsed.ok && parsed.role === 'co_parent' ? 'co_parent' : 'caregiver';

  // Ledgered before anything acts on it: the parent's instruction is the first link in
  // the chain that ends with a stranger being texted, so it is recorded whether or not
  // we end up able to read it.
  await record(database, {
    familyId: owner.familyId,
    parentUserId: owner.userId,
    lane,
    direction: 'in',
    providerId: inbound.providerId,
    body: inbound.body,
    now,
  });

  const answer = async <O>(body: string | null, outcome: O): Promise<O> => {
    await replyToParent(database, deps, {
      to: args.parentPhoneE164,
      body,
      familyId: owner.familyId,
      parentUserId: owner.userId,
      lane,
      now,
    });
    return outcome;
  };

  const explain = async (
    purpose: DoorLinePurpose,
    outcome: { status: 'caregiver_add_refused'; reason: CaregiverAddRefusal },
  ) => {
    const line = await doorLine(database, owner.familyId, purpose);
    return answer(line.sent ? line.body : null, { ...outcome, lineHeld: lineHeld(line) });
  };

  // Before any guard below: each of them looks the named number up, and the reply must
  // not tell the parent whether that number has an account or an open invite anywhere.
  if (addCommandNoColdTextEnabled()) {
    const written = await writeAddThemYourself(
      deps.addThemYourself,
      failurePageOpsPager(() => database),
      'add_command',
      {
        language: await familySpeechLanguage(database, owner.familyId),
        name: parsed.ok ? parsed.name : null,
        role: parsed.ok ? parsed.role : null,
        channel: inbound.transport === 'imessage' ? 'imessage' : 'sms',
      },
    );
    if (written.status === 'unwritten') {
      return {
        status: 'add_them_yourself_unwritten',
        reason: written.reason,
        opsPage: written.opsPage,
      };
    }
    return answer(written.body, { status: 'add_them_yourself_sent' as const });
  }

  if (!parsed.ok) {
    return parsed.reason === 'unsupported_role'
      ? explain('caregiver_co_parent_redirect', {
          status: 'caregiver_add_refused',
          reason: 'unsupported_role',
        })
      : explain('caregiver_add_example', {
          status: 'caregiver_add_refused',
          reason: 'unparseable',
        });
  }

  if (parsed.role === 'co_parent') {
    // DARK BY DEFAULT (D21). An un-armed family's "add Sam 647… as my partner" is
    // refused here rather than read as a caregiver role. The words are model-written
    // when the door-copy flag is on.
    if (!f14EnabledFor(owner.familyId)) {
      const redirect = await doorLine(database, owner.familyId, 'caregiver_co_parent_redirect');
      return answer(redirect.sent ? redirect.body : null, {
        status: 'co_parent_add_refused',
        reason: 'dark',
        lineHeld: lineHeld(redirect),
      });
    }
    const language = await familySpeechLanguage(database, owner.familyId);
    const opened = await startCoParentInvite(database, {
      familyId: owner.familyId,
      invitedByUserId: owner.userId,
      inviterPhoneE164: args.parentPhoneE164,
      inviterName: await userName(database, owner.userId),
      parsed,
      language,
      now,
      ask: deps.ask,
    });
    if (opened.status === 'ask_unwritten') return { status: 'co_parent_ask_unwritten' };
    if (opened.status === 'refused') {
      const body = await coParentRefusal(opened.reason, language);
      return answer(body, {
        status: 'co_parent_add_refused',
        reason: opened.reason,
        lineHeld: body ? null : 'unwritten',
      });
    }
    return answer(opened.reply, { status: 'co_parent_invite_started' });
  }

  const started = await startCaregiverInvite(database, {
    familyId: owner.familyId,
    invitedByUserId: owner.userId,
    inviterPhoneE164: args.parentPhoneE164,
    parsed,
    now,
    ask: deps.ask,
  });

  if (started.status === 'own_number') {
    return explain('caregiver_own_number', {
      status: 'caregiver_add_refused',
      reason: 'own_number',
    });
  }
  if (started.status === 'number_in_use') {
    return explain('caregiver_number_in_use', {
      status: 'caregiver_add_refused',
      reason: 'number_in_use',
    });
  }
  if (started.status === 'already_invited') {
    return explain('caregiver_already_invited', {
      status: 'caregiver_add_refused',
      reason: 'already_invited',
    });
  }
  if (started.status === 'too_many') {
    return explain('caregiver_too_many', {
      status: 'caregiver_add_refused',
      reason: 'too_many',
    });
  }
  if (started.status === 'previously_declined') {
    return explain('caregiver_cannot_text', {
      status: 'caregiver_add_refused',
      reason: 'previously_declined',
    });
  }
  if (started.status === 'ask_unwritten') return { status: 'caregiver_ask_unwritten' };
  return answer(started.reply, { status: 'caregiver_invite_started' });
}
