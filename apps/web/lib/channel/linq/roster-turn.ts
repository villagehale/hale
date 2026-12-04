import type { Database } from '@hale/db';
import { optOutIntentOf } from '~/lib/channel/intake/opt-out-reader';
import { resolveVerifiedChannelByPhone } from '~/lib/channels/sms-consent-core';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import {
  deliverConnectLinkOneToOne,
  noticeIfGroupQuiet,
  resumeConnectLink,
} from './connect-link-1to1';
import { realHumanPhone } from './group-coparent';
import type { RoleWordKey } from './group-onboarding-line-input';
import { sendGroupSafeReply } from './group-safe-reply';
import type { LinqInboundText } from './payload';
import { type ListChatHandles, attachRosterToFamily, ensureRoster } from './roster';
import {
  type RosterVoicePorts,
  acknowledgeRole,
  askMember,
  askRoster,
  firstName,
  liveRosterMember,
  primaryParentId,
  readRosterByChat,
  reaskRole,
  sayNoFamilyYet,
} from './roster-ask';
import { type RosterReading, readRosterReply } from './roster-reading';
import { declineRosterMember, seatConfirmedMember } from './roster-seat';
import type { SharedGroupComposer } from './shared-group-voice';

/**
 * Group onboarding v2 — a group message, read against the roster before anything else.
 *
 * A member Hale asked is answered here: seated on their own words, re-asked once when
 * code cannot read them, or recorded as not family. Someone the roster never saw is
 * asked, not read. A chat Hale knows nobody in gets its one line and then silence. A
 * known parent's message, a confirmed member's, and STOP/HELP/START are not this
 * module's: they go on to the household router (STOP first through roster-stop.ts).
 * A parent seated here gets their connect links 1:1 right after the acknowledgement;
 * a decline that leaves the group quiet tells the primary parent, once, 1:1.
 */

export interface RosterTurnPorts extends RosterVoicePorts {
  listHandles?: ListChatHandles;
  /** Group-safe lines (a grant ask, a mixed-family answer). Production uses the model. */
  sharedVoice?: SharedGroupComposer;
  /** Production reads with the model. Tests pass a reader so seating does not call it. */
  readReply?: (text: string) => Promise<RosterReading>;
  recordInbound: (
    message: LinqInboundText,
    owner: { familyId: string; userId: string },
  ) => Promise<string | null>;
}

export type RosterTurn =
  | { handled: false }
  | {
      handled: true;
      outcome: string;
      count: 'intake' | 'ignored';
      body: Record<string, unknown>;
    };

const NOT_HANDLED: RosterTurn = { handled: false };

function handled(
  outcome: string,
  count: 'intake' | 'ignored',
  extra: Record<string, unknown> = {},
): RosterTurn {
  return { handled: true, outcome, count, body: { outcome, ...extra } };
}

function roleWordFor(reading: Extract<RosterReading, { kind: 'role' }>): RoleWordKey | null {
  if (reading.role === 'parent') {
    return reading.parentRole === 'mother'
      ? 'mom'
      : reading.parentRole === 'father'
        ? 'dad'
        : 'parent';
  }
  if (reading.role === 'not_family' || reading.role === 'decline') return null;
  if (reading.role === 'extended') {
    if (reading.relation === 'aunt') return 'aunt';
    if (reading.relation === 'uncle') return 'uncle';
    if (reading.relation === 'cousin') return 'cousin';
    return 'family';
  }
  return reading.role;
}

export async function takeRosterTurn(
  database: Database,
  message: LinqInboundText,
  ports: RosterTurnPorts,
): Promise<RosterTurn> {
  if ((await optOutIntentOf(message.text)) !== null) return NOT_HANDLED;
  const phone = realHumanPhone(message.senderHandle);
  if (!phone) return NOT_HANDLED;

  const ensured = await ensureRoster(database, {
    chatId: message.chatId,
    now: ports.now,
    listHandles: ports.listHandles,
  });
  if (
    ensured.outcome === 'flag_off' ||
    ensured.outcome === 'not_migrated' ||
    ensured.outcome === 'roster_absent'
  ) {
    return NOT_HANDLED;
  }
  let roster = await readRosterByChat(database, message.chatId);
  if (!roster) return NOT_HANDLED;

  if (roster.status === 'no_family') {
    if (await resolveVerifiedChannelByPhone(database, phone)) {
      await attachRosterToFamily(database, { phoneE164: phone, now: ports.now });
      roster = await readRosterByChat(database, message.chatId);
      if (!roster || roster.status === 'no_family') return NOT_HANDLED;
    } else {
      const said = await sayNoFamilyYet(database, { chatId: message.chatId, ...ports });
      return handled(said.outcome, 'ignored', 'notice' in said ? { notice: said.notice } : {});
    }
  }
  if (roster.status === 'mixed_family') {
    const channel = await resolveVerifiedChannelByPhone(database, phone);
    if (!channel) return handled('roster_mixed_family', 'ignored');
    const reply = await sendGroupSafeReply(database, {
      chatId: message.chatId,
      familyId: channel.familyId,
      parentUserId: channel.userId,
      parentWords: message.text,
      messageId: message.messageId,
      now: ports.now,
      voice: ports.sharedVoice,
      send: ports.send,
      mustAnswer: true,
    });
    return handled('roster_mixed_family', reply.sent ? 'intake' : 'ignored', {
      notice: reply.notice,
    });
  }
  if (
    roster.status !== 'roles_proposed' &&
    roster.status !== 'partial' &&
    roster.status !== 'confirmed'
  ) {
    return NOT_HANDLED;
  }

  let askedNow = false;
  if (roster.status !== 'confirmed' && !roster.askedAt) {
    const asked = await askRoster(database, { chatId: message.chatId, ...ports });
    askedNow = asked.outcome === 'roster_asked';
  }
  const member = await liveRosterMember(database, roster.id, phoneBlindIndex(phone));
  if (member?.status === 'confirmed') {
    await resumeConnectLink(database, {
      phone,
      now: ports.now,
      voice: ports.voice,
      oneToOne: ports.oneToOne,
      groupSend: ports.send,
    });
    return NOT_HANDLED;
  }
  if (member?.status === 'known_parent') return NOT_HANDLED;
  if (askedNow) return handled('roster_asked', 'intake');
  if (!member || member.status === 'proposed') {
    const asked = await askMember(database, { chatId: message.chatId, phone, ...ports });
    return handled(asked.outcome, 'intake', 'notice' in asked ? { notice: asked.notice } : {});
  }
  if (member.status !== 'asked' && member.status !== 'reasked') {
    return handled('roster_member_settled', 'ignored');
  }

  const reading = ports.readReply
    ? await ports.readReply(message.text)
    : await readRosterReply(message.text);
  const reply = { messageId: message.messageId, text: message.text };
  if (reading.kind === 'unclear') {
    if (member.status === 'reasked') return handled('role_unclear_final', 'ignored');
    const notice = await reaskRole(database, { roster, member, reply, ...ports });
    return handled('role_unclear', 'intake', { notice });
  }
  const word = roleWordFor(reading);
  if (!word) {
    const declined = await declineRosterMember(database, {
      rosterMemberId: member.id,
      status: reading.role === 'not_family' ? 'not_family' : 'declined',
      now: ports.now,
    });
    const quiet = await noticeIfGroupQuiet(database, {
      chatId: message.chatId,
      now: ports.now,
      voice: ports.voice,
      oneToOne: ports.oneToOne,
    });
    return handled('role_declined', 'ignored', {
      status: declined.outcome === 'declined' ? declined.status : null,
      quiet: quiet.outcome,
    });
  }

  const seatReading =
    reading.role === 'parent'
      ? { role: 'parent' as const, parentRole: reading.parentRole }
      : reading.role === 'extended'
        ? { role: 'extended' as const, parentRole: null }
        : reading.role === 'grandparent' ||
            reading.role === 'nanny' ||
            reading.role === 'babysitter'
          ? { role: reading.role, parentRole: null }
          : null;
  if (!seatReading) return handled('role_unclear_final', 'ignored');

  const seated = await seatConfirmedMember(database, {
    rosterMemberId: member.id,
    reading: seatReading,
    verbatimReply: message.text,
    now: ports.now,
  });
  if (seated.outcome === 'seat_refused') {
    return handled('seat_refused', 'ignored', { reason: seated.reason });
  }
  if (seated.outcome !== 'seated') {
    if (seated.outcome === 'seat_needs_parent_grant' && roster.familyId && word) {
      const parentUserId = await primaryParentId(database, roster.familyId);
      if (parentUserId) {
        const reply = await sendGroupSafeReply(database, {
          chatId: message.chatId,
          familyId: roster.familyId,
          parentUserId,
          parentWords: message.text,
          messageId: message.messageId,
          now: ports.now,
          voice: ports.sharedVoice,
          send: ports.send,
          mustAnswer: true,
          needsGrant: {
            knownParentName: await firstName(database, parentUserId),
            claimedRole: word,
          },
        });
        return handled(seated.outcome, reply.sent ? 'intake' : 'ignored', {
          notice: reply.notice,
        });
      }
    }
    return handled(seated.outcome, 'ignored');
  }
  if (roster.familyId) {
    await ports.recordInbound(message, { familyId: roster.familyId, userId: seated.userId });
  }
  const notice = await acknowledgeRole(database, {
    roster,
    member,
    role: word,
    name: await firstName(database, seated.userId),
    reply,
    ...ports,
  });
  const links =
    seated.role === 'co_parent' && roster.familyId
      ? await deliverConnectLinkOneToOne(database, {
          familyId: roster.familyId,
          userId: seated.userId,
          groupChatId: message.chatId,
          now: ports.now,
          voice: ports.voice,
          oneToOne: ports.oneToOne,
          groupSend: ports.send,
        })
      : null;
  return handled('role_confirmed', 'intake', {
    role: seated.role,
    notice,
    ...(links ? { links: links.outcome } : {}),
  });
}
