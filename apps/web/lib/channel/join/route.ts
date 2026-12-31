import { type Database, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { coParentSeatTakenLate } from '~/lib/channel/coparent/copy';
import { type DoorLineHold, composeDoorLine, lineHeld } from '~/lib/channel/door-line';
import { dialableOrUnaddressed } from '~/lib/channel/intake/imessage-email';
import type { ChannelTransport, InboundMessage } from '~/lib/channel/intake/transport';
import { acceptedStatus } from '~/lib/channel/ledger';
import { familySpeechLanguage } from '~/lib/channel/linq/family-outbound';
import { urlOwnBubbleEnabled, urlOwnBubbles } from '~/lib/channel/url-own-bubble';
import { inProactiveQuietHours } from '~/lib/channel/outbound-gate';
import type { threadProactiveMessage } from '~/lib/channel/thread';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import { DEFAULT_TIMEZONE } from '~/lib/format/datetime';
import { joinLink } from './code';
import {
  JOIN_LINK_TTL_DAYS,
  type JoinInvite,
  loadOpenJoinInvite,
  mintJoinInvite,
  redeemJoinInvite,
} from './invites';

/**
 * The two ends of the forwardable co-parent link: where it is minted, and where it is
 * spent.
 *
 * They are one module because they are one loop — the message a parent is handed is the
 * message their partner reads, and the token in it is the only thing connecting them.
 * Splitting the halves would put the copy the partner sees in a file the mint never
 * imports, which is exactly how a link and the promise printed beside it drift apart.
 *
 * NEITHER END TEXTS A STRANGER. The mint replies only to the parent who asked; the
 * redemption replies only to a number that has just texted us. That is what makes the
 * whole feature CASL-clean without a double opt-in: there is no message here that
 * anybody did not originate.
 */

export interface JoinDeps {
  transport: ChannelTransport;
  /** The recipient's own coach thread — REQUIRED (rule #11). Both messages this module
   * sends are ones the next C1 turn has to be able to see it having sent: the mint is
   * an offer the parent may ask about ("did they get it?"), and the welcome is the
   * partner's FIRST sentence from Hale, which their reply will be read against. */
  threadMessage: typeof threadProactiveMessage;
}

/**
 * What the redemption itself decided.
 *
 * `inviterNotified` names an absence rather than hiding one (rule #11): the parent who
 * minted the link may have pressed STOP in the days since, and a revoked channel is a
 * message we may not send. The join still happens — their authorisation was recorded
 * when they asked — but an operator reading this outcome has to be able to tell a
 * delivered confirmation from a skipped one.
 *
 * `supersededInviteId` is the second: the redeeming number may have had a CAREGIVER
 * invite still in flight, which the seat closes (see supersedeOpenInviteOnEnrollment). Null is
 * the ordinary case — nothing was open — and an id means a question somebody was asked
 * ended without either side answering it.
 */
export interface JoinAcceptance {
  status: 'join_link_accepted';
  familyId: string;
  inviterNotified: boolean;
  /**
   * Why the inviter's confirmation was withheld when `inviterNotified` is false, or null
   * when it went (rule #11 — the absence is typed, never inferred). `no_channel` is a
   * STOP since minting; `quiet_hours` is the 2026-08-28 ads-week fix: the ack is a
   * PROACTIVE message to somebody who texted nothing tonight — the partner's own welcome
   * is the direct reply and still goes — so at 22:36 local it holds. The join itself
   * happens either way, and the inviter finds out the way they always could: their
   * partner is in the same house.
   */
  inviterHeld: 'no_channel' | 'quiet_hours' | DoorLineHold | null;
  /**
   * The partner's welcome. Null when it went out. `flag_off` is the dark flag;
   * `unwritten` is a model that wrote nothing. The seat exists either way.
   */
  welcomeHeld: DoorLineHold | null;
  supersededInviteId: string | null;
}

/**
 * A LIVE link whose household has no co-parent seat left.
 *
 * Its own status rather than the greeting, and that is rule #11 read strictly: this is a
 * real other parent holding a good token, and the ordinary fallback would ask them for
 * their children's names and start a SECOND household for the family that invited them —
 * the exact failure the join-tag branch exists to prevent. The lane's SMS door already
 * names this fact (`CoParentAcceptance`'s `seat_taken`); the same person arrives through
 * both, and must not be told two different things.
 */
export interface JoinSeatTaken {
  status: 'join_seat_taken';
  familyId: string;
}

export type JoinOutcome =
  /** The link exists and the parent was handed it. */
  | { status: 'join_link_minted' }
  /**
   * The forward line was not written, so no link was minted: no invite, no grant, no
   * audit row. `flag_off` is the dark flag; `unwritten` is a model that wrote nothing;
   * `group_chat` is an ask made in a chat other people may read.
   */
  | { status: 'join_link_held'; lineHeld: DoorLineHold | 'group_chat' }
  | JoinSeatTaken
  /**
   * `supersededSessionId` is the other absence this path has to name: a link can arrive
   * mid-conversation, and the intake session it interrupts is CLOSED in the same turn
   * that seats the co-parent. Null means there was nothing open to close — which is the
   * ordinary case — and an id means a conversation ended without finishing, which
   * nobody should have to infer from a closed_at they went looking for. The intake
   * machine fills it: that row is intake's to close, not this module's.
   */
  | (JoinAcceptance & { supersededSessionId: string | null });

/**
 * One channel_messages row + its audit row (rule #6).
 *
 * The CATEGORY is the lane that wrote the message, and this feature spans two. The
 * inviting parent's side is `caregiver` — the household-invite lane, where the rest of
 * "add somebody to my family" already lives. The joining partner's side is `intake`:
 * their arrival is literally the intake path, diverted a step before it would have
 * minted a household, and intake is the category whose whole point is that loop
 * enforcement (quiet hours, caps, prefs) must not apply to a live conversation somebody
 * just started.
 */
async function record(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    category: 'caregiver' | 'intake' | 'co_parent_invite';
    direction: 'in' | 'out';
    providerId: string;
    /** Null on an inbound from somebody who has consented to nothing — see
     * {@link tellRedeemerTheSeatIsGone}. Outbound bodies are never stored either way. */
    body: string | null;
    now: Date;
  },
): Promise<string> {
  const [row] = await database
    .insert(schema.channelMessages)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channel: 'sms',
      direction: input.direction,
      category: input.category,
      providerMessageId: input.providerId,
      status: input.direction === 'in' ? 'delivered' : acceptedStatus('sms'),
      // Verbatim for INBOUND only, the rule the whole ledger keeps: an outbound
      // is model-written and not stored, and an outbound here carries a live
      // capability token (rule #1).
      body: input.direction === 'in' ? input.body : null,
      sentAt: input.now,
    })
    .returning({ id: schema.channelMessages.id });
  const id = row?.id;
  if (!id) {
    throw new Error('join record: channel_messages insert returned no row');
  }
  await database.insert(schema.auditLog).values({
    familyId: input.familyId,
    actor: input.parentUserId,
    actionTaken: input.direction === 'in' ? 'join_sms_inbound' : 'join_sms_outbound',
    targetTable: 'channel_messages',
    targetId: id,
  });
  return id;
}

/** Send one message, ledger it, and put it in the recipient's own thread. Every send on
 * this path goes to somebody whose thread it belongs in — there is no third party here
 * (contrast caregiver/route.ts, where the caregiver's side deliberately is not threaded
 * because it is not the parent's conversation). */
async function sendThreaded(
  database: Database,
  deps: JoinDeps,
  input: {
    to: string;
    body: string;
    /** What the thread keeps when it must differ from the wire (a line carrying a token). */
    threadBody?: string;
    familyId: string;
    parentUserId: string;
    category: 'caregiver' | 'intake' | 'co_parent_invite';
    now: Date;
  },
): Promise<void> {
  const pieces = urlOwnBubbleEnabled() ? urlOwnBubbles(input.body) : [input.body];
  for (const piece of pieces) {
    const { providerMessageId } = await deps.transport.send({ to: input.to, body: piece });
    await record(database, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      category: input.category,
      direction: 'out',
      providerId: providerMessageId,
      body: piece,
      now: input.now,
    });
  }
  await deps.threadMessage(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    body: input.threadBody ?? input.body,
  });
}

async function inviterRow(
  database: Database,
  userId: string,
): Promise<{ name: string | null; timeZone: string }> {
  const rows = await database
    .select({ id: schema.users.id, name: schema.users.name, timezone: schema.users.timezone })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  const row = rows.find((r) => r.id === userId);
  // The column is NOT NULL with a default in prod; the fallback only ever serves a
  // store that skipped the default.
  return { name: row?.name ?? null, timeZone: row?.timezone ?? DEFAULT_TIMEZONE };
}

/** Where the forward line puts the link. The model never holds the token (it is a capability). */
const JOIN_LINK_SLOT = '[[link]]';

/**
 * What the parent's thread keeps where the line carried the link, the way history withholds
 * a live-view link: the coach re-reads the thread every turn. Model context only, never sent.
 */
export const JOIN_LINK_IN_THREAD = '[join link, not kept]';

/**
 * "add my partner" — a parent asking for their co-parent, with no number to text.
 *
 * The reply is one forwardable message and nothing else happens: no stranger is
 * contacted, no seat exists yet, and the partner's own first text is what creates both.
 */
export async function handleJoinRequest(
  database: Database,
  args: {
    owner: { userId: string; familyId: string };
    phoneE164: string;
    inbound: InboundMessage;
    now: Date;
  },
  deps: JoinDeps,
): Promise<JoinOutcome> {
  const { owner, inbound, now } = args;
  // Ledgered before anything acts on it: this sentence is the authorisation for a
  // co-parent seat, so it is recorded whether or not the rest of the turn succeeds.
  const channelMessageId = await record(database, {
    familyId: owner.familyId,
    parentUserId: owner.userId,
    category: 'caregiver',
    direction: 'in',
    providerId: inbound.providerId,
    body: inbound.body,
    now,
  });

  // The link seats whoever opens it, and a turn's transport posts into its own chat
  // whatever `to` says. A chat Linq did not call a 1:1 is treated as a group.
  if (inbound.isGroup === true || (inbound.isGroup === undefined && Boolean(inbound.chatId))) {
    console.info(
      { familyId: owner.familyId, reason: 'group_chat' },
      'join: asked for in a chat others may read - no link minted, nothing sent',
    );
    return { status: 'join_link_held', lineHeld: 'group_chat' };
  }

  // Written BEFORE the link exists. The model never holds the token, and a line nobody
  // wrote leaves no invite, grant or audit row for a link nobody can ever receive.
  const forward = await composeDoorLine({
    purpose: 'join_invite_forward',
    language: await familySpeechLanguage(database, owner.familyId),
    facts: { validForDays: String(JOIN_LINK_TTL_DAYS) },
    slot: JOIN_LINK_SLOT,
  });
  if (!forward.sent) return { status: 'join_link_held', lineHeld: forward.held };

  const { code } = await mintJoinInvite(database, {
    familyId: owner.familyId,
    invitedByUserId: owner.userId,
    verbatimRequest: inbound.body,
    channelMessageId,
    now,
  });
  await sendThreaded(database, deps, {
    to: dialableOrUnaddressed(inbound.from),
    body: forward.body.replace(JOIN_LINK_SLOT, () => joinLink(code)),
    threadBody: forward.body.replace(JOIN_LINK_SLOT, JOIN_LINK_IN_THREAD),
    familyId: owner.familyId,
    parentUserId: owner.userId,
    category: 'caregiver',
    now,
  });
  return { status: 'join_link_minted' };
}

/**
 * The link was good and the seat was not there. Said to the REDEEMER, and to nobody else.
 *
 * To them, because they answered something Hale offered them and silence would leave a
 * real co-parent believing the tap had worked — and because the alternative, falling
 * through to the greeting, asks them for their children's names and starts them a second
 * household. Not to the inviting parent: they are the one who filled the seat, and the
 * caregiver precedent keeps a number's own answer out of the household's thread.
 *
 * UNTHREADED, unlike everything else this module sends. `sendThreaded` puts a message in
 * the RECIPIENT's coach thread, and this recipient has no seat and therefore no thread;
 * the rows below are ledgered against the parent who minted the link because
 * `channel_messages.parent_user_id` is NOT NULL and there is no user for this number to
 * be — the same seam the SMS lane keeps with `reply` rather than `replyToParent`.
 *
 * WITHOUT THE WORDS, for the same reason: the verbatim text of somebody who has consented
 * to nothing has no business sitting indefinitely in another household's ledger (rule #1),
 * and the decision it carried is already the outcome this returns.
 */
async function tellRedeemerTheSeatIsGone(
  database: Database,
  args: { invite: JoinInvite; phoneE164: string; inbound: InboundMessage; now: Date },
  deps: JoinDeps,
): Promise<JoinSeatTaken> {
  const { invite, inbound, now } = args;
  await record(database, {
    familyId: invite.familyId,
    parentUserId: invite.invitedByUserId,
    category: 'co_parent_invite',
    direction: 'in',
    providerId: inbound.providerId,
    body: null,
    now,
  });
  const body = await coParentSeatTakenLate(await familySpeechLanguage(database, invite.familyId));
  if (!body) {
    console.info(
      { familyId: invite.familyId, reason: 'model_unreachable' },
      'join: seat-taken line unreachable - nothing sent',
    );
    return { status: 'join_seat_taken', familyId: invite.familyId };
  }
  const pieces = urlOwnBubbleEnabled() ? urlOwnBubbles(body) : [body];
  for (const piece of pieces) {
    const { providerMessageId } = await deps.transport.send({
      to: dialableOrUnaddressed(inbound.from),
      body: piece,
    });
    await record(database, {
      familyId: invite.familyId,
      parentUserId: invite.invitedByUserId,
      category: 'co_parent_invite',
      direction: 'out',
      providerId: providerMessageId,
      body: piece,
      now,
    });
  }
  return { status: 'join_seat_taken', familyId: invite.familyId };
}

/**
 * A first-ever text carrying a join tag: `Hi (via join-…)`, pre-written by the /text
 * page the forwarded link opens.
 *
 * Returns NULL when the token buys nothing — spent, lapsed, or never ours. That is not
 * an error and must not be answered as one: the caller falls back to the ordinary
 * greeting, so somebody holding a dead forward simply meets Hale like anyone else
 * instead of being told they are too late by a product they have never used.
 */
export async function handleJoinArrival(
  database: Database,
  args: { code: string; phoneE164: string; inbound: InboundMessage; now: Date },
  deps: JoinDeps,
): Promise<JoinAcceptance | JoinSeatTaken | null> {
  const { inbound, now } = args;
  const invite = await loadOpenJoinInvite(database, args.code, now);
  if (!invite) return null;

  // Both read BEFORE the transaction, while the inviting parent is still the only
  // channel on this family: what we are about to write is a second one.
  const inviter = await inviterRow(database, invite.invitedByUserId);
  const inviterPhone = await resolveSendablePhone(database, invite.invitedByUserId);

  const redeemed = await redeemJoinInvite(database, {
    invite,
    phoneE164: args.phoneE164,
    verbatimReply: inbound.body,
    now,
  });
  // Somebody else spent this link between the read above and the burn. That is the
  // single-use rule working, and it is the SAME answer a link spent yesterday gives:
  // null, and the ordinary greeting.
  if (redeemed.outcome === 'spent') return null;
  // A GOOD link onto a filled seat is not that, and must not be answered as if it were.
  if (redeemed.outcome === 'seat_taken') {
    return tellRedeemerTheSeatIsGone(
      database,
      { invite, phoneE164: args.phoneE164, inbound, now },
      deps,
    );
  }
  const { coParentUserId, supersededInviteId } = redeemed;

  // Recorded AFTER the seat exists, not before: channel_messages.parent_user_id is a
  // NOT NULL reference to a users row, and until the transaction above commits there is
  // no user for this number to be. (The caregiver flow can ledger its inbound first
  // because it has a parent to attribute it to; a join arrival has nobody yet.)
  await record(database, {
    familyId: invite.familyId,
    parentUserId: coParentUserId,
    category: 'intake',
    direction: 'in',
    providerId: inbound.providerId,
    body: inbound.body,
    now,
  });

  const welcome = await composeDoorLine({
    purpose: 'join_welcome',
    language: await familySpeechLanguage(database, invite.familyId),
    facts: { inviterName: inviter.name?.trim() ?? '' },
  });
  if (welcome.sent) {
    await sendThreaded(database, deps, {
      to: dialableOrUnaddressed(inbound.from),
      body: welcome.body,
      familyId: invite.familyId,
      parentUserId: coParentUserId,
      category: 'intake',
      now,
    });
  }

  // The ack is the one send on this path to somebody who texted NOTHING this turn — a
  // proactive extra, not a reply — so it keeps the proactive quiet window (2026-08-28
  // ads-week audit: a 22:36-local ack went out around the gate). The join above is
  // already done and the partner already answered; only this sentence waits.
  let inviterHeld: JoinAcceptance['inviterHeld'] = inviterPhone === null ? 'no_channel' : null;
  if (inviterPhone && inProactiveQuietHours(now, inviter.timeZone)) {
    inviterHeld = 'quiet_hours';
    console.warn(
      { familyId: invite.familyId },
      'join accepted: the inviter ack is held for quiet hours - they learn in the morning, or from their partner',
    );
  }
  if (inviterPhone && inviterHeld === null) {
    const ack = await composeDoorLine({
      purpose: 'join_accepted_ack',
      language: await familySpeechLanguage(database, invite.familyId),
    });
    if (ack.sent) {
      await sendThreaded(database, deps, {
        to: inviterPhone,
        body: ack.body,
        familyId: invite.familyId,
        parentUserId: invite.invitedByUserId,
        category: 'caregiver',
        now,
      });
    } else {
      inviterHeld = ack.held;
    }
  }

  return {
    status: 'join_link_accepted',
    familyId: invite.familyId,
    inviterNotified: inviterHeld === null,
    inviterHeld,
    welcomeHeld: lineHeld(welcome),
    supersededInviteId,
  };
}
