import { type Database, schema } from '@hale/db';
import { and, desc, eq, gte, inArray, isNotNull, isNull } from 'drizzle-orm';
import {
  type AddThemYourselfUnwritten,
  type AddThemYourselfVoice,
  type CoparentContact,
  addCommandNoColdTextEnabled,
  wordsWithoutNumbers,
  writeAddThemYourself,
} from '~/lib/channel/caregiver/add-them-yourself';
import {
  INVITE_SILENCE_MS,
  familyHasCoParent,
  loadPendingAssent,
  recordCoParentAssent,
  startCoParentInvite,
} from '~/lib/channel/caregiver/invites';
import { containsPhoneNumber } from '~/lib/channel/caregiver/parse';
import type { ConsentAskWriter } from '~/lib/channel/consent-ask';
import { writeConsentAsk } from '~/lib/channel/consent-ask';
import {
  coParentInviteSentAck,
  coParentReferrerUnnamed,
  coParentRefusal,
} from '~/lib/channel/coparent/copy';
import { type DoorLineHold, composeDoorLine, lineHeld } from '~/lib/channel/door-line';
import { f14EnabledFor } from '~/lib/channel/f14';
import { coparentStepOffersLink } from '~/lib/channel/intake/coparent-step-flag';
import { COPARENT_LINK, joinPageReachable } from '~/lib/channel/intake/coparent-way-facts';
import { coparentLinkOpen } from '~/lib/channel/intake/coparent-ways';
import {
  COPARENT_STEP_TEMPLATE_KEY,
  INTAKE_COPARENT_ASK_TEMPLATE_KEY,
  RECEIPT_COPARENT_ASK_TEMPLATE_KEY,
} from '~/lib/channel/intake/copy';
import { householdGroupClaimed } from '~/lib/channel/intake/household-group';
import {
  latestCoparentAnswer,
  latestCoparentGroupMode,
  latestCoparentGroupWish,
} from '~/lib/channel/intake/session';
import { type ReplyLanguage, copyLanguage } from '~/lib/channel/language';
import { SENT_STATUSES, acceptedStatus } from '~/lib/channel/ledger';
import { familySpeechLanguage } from '~/lib/channel/linq/family-outbound';
import { resolveMessagingDoor } from '~/lib/channel/messaging-door';
import { normalizePhoneE164 } from '~/lib/channels/phone';
import { resolveSendablePhone } from '~/lib/channels/sms-consent-core';
import { type OpsPagerOutcome, failurePageOpsPager } from '~/lib/monitoring/failure-page';
import { linqGroupOnboardingV2Enabled } from './config';
import { openChosenHouseholdGroup } from './open-chosen-group';
/**
 * A phone number texted after `intake:coparent_ask`.
 *
 * SMS still sends the locked invite body. Linq does not collect a number and
 * does not note an identity: the parent starts the iMessage group, and the
 * second real person in that group is the co-parent. A number on iMessage is
 * not this ask, so the turn is left alone.
 */

/** The outbound row that proves the SMS invite left. */
export const SMS_COPARENT_INVITE_TEMPLATE_KEY = 'sms:coparent_invite';

/** The parent's ack on the SMS door. The body is {@link coParentInviteSentAck}. */
export const COPARENT_NUMBER_ACK_TEMPLATE_KEY = 'coparent:number_invite_ack';
/** A refusal, or a send that did not leave. The body is an existing locked line. */
export const COPARENT_NUMBER_HELD_TEMPLATE_KEY = 'coparent:number_invite_held';
/**
 * The Linq parent's instructions. Not an invite ack: nobody was texted.
 */
export const LINQ_GROUP_INSTRUCTIONS_TEMPLATE_KEY = 'linq:coparent_group_instructions';

const NAME_THEN_PHONE =
  /^(?<name>[\p{L}\p{M}'’.\-]+(?:\s+[\p{L}\p{M}'’.\-]+){0,2})\s+(?<phone>\+?[\d\s().\-]{10,22})$/u;

/**
 * A number, or a name and then a number, and nothing else.
 *
 * "9055550182" and "Sam 905-555-0182" are the ask's answer. A sentence that
 * merely contains a number is not: the school line in the middle of a question
 * must still reach the coach.
 */
export function parseCoParentNumberReply(
  body: string,
): { phoneE164: string; name: string | null } | null {
  const trimmed = body.trim();
  if (trimmed.length === 0 || trimmed.length > 80) return null;
  const bare = normalizePhoneE164(trimmed);
  if (bare) return { phoneE164: bare, name: null };
  const match = NAME_THEN_PHONE.exec(trimmed);
  const phone = match?.groups?.phone ? normalizePhoneE164(match.groups.phone) : null;
  const name = match?.groups?.name?.replace(/\s+/g, ' ').trim() ?? '';
  if (!phone || name.length === 0 || name.length > 40) return null;
  return { phoneE164: phone, name };
}

/**
 * ADD_COMMAND_NO_COLD_TEXT_ENABLED on: a phone number anywhere in the text. What it is for
 * is the model's reading. A pasted contact carries its own dashes.
 */
function carriesPhoneNumber(body: string): boolean {
  return containsPhoneNumber(body.replace(/\p{Pd}/gu, '-'));
}

/** Whether a text could be the ask's answer, with nothing read by a model. */
export async function mayAnswerCoParentAsk(
  database: Database,
  input: { familyId: string; parentUserId: string; body: string; now: Date },
): Promise<boolean> {
  if (parseCoParentNumberReply(input.body)) return true;
  if (!addCommandNoColdTextEnabled()) return false;
  return carriesPhoneNumber(input.body) && (await openCoParentAsk(database, input)) !== null;
}

/** Slot fill for the locked sent-ack when the parent did not name them. */
function inviteeLabel(name: string | null, language: ReplyLanguage | null): string {
  if (name) return name;
  return copyLanguage(language) === 'fr' ? 'cette personne' : 'them';
}

export interface CoParentNumberDeps {
  /** The SMS door. Unused when this turn arrived on iMessage. */
  sendSms(input: { to: string; body: string }): Promise<{ providerMessageId: string }>;
  /** Writes the invite. Absence is named and nobody is texted. */
  ask?: ConsentAskWriter;
  /** VIL-759 · the reply with ADD_COMMAND_NO_COLD_TEXT_ENABLED on. Absence is named
   * (`voice_absent`), pages #ops and sends nothing. */
  addThemYourself?: AddThemYourselfVoice;
}

export type CoParentNumberOutcome =
  | { status: 'not_pending' }
  | {
      status: 'sent';
      reply: string | null;
      templateKey: typeof COPARENT_NUMBER_ACK_TEMPLATE_KEY;
    }
  | {
      status: 'instructed';
      reply: string | null;
      templateKey: typeof LINQ_GROUP_INSTRUCTIONS_TEMPLATE_KEY;
    }
  | { status: 'group_opened'; reply: null; templateKey: 'linq:group_open' }
  | { status: 'invite_started'; reply: string }
  | {
      status: 'refused' | 'unreached';
      reply: string | null;
      templateKey: typeof COPARENT_NUMBER_HELD_TEMPLATE_KEY;
      /** Null when the line went out, or why it did not (rule #11). */
      lineHeld: DoorLineHold | null;
    }
  /** The invite text could not be written. Nobody was texted. */
  | { status: 'ask_unwritten'; reply: null }
  /** ADD_COMMAND_NO_COLD_TEXT_ENABLED on: the parent is told how the person gets in, and
   * nobody else is texted. */
  | { status: 'told_add_themselves'; reply: string }
  /** The same reply, unwritten. Nothing was sent and #ops was paged. */
  | {
      status: 'add_them_yourself_unwritten';
      reply: null;
      reason: AddThemYourselfUnwritten;
      opsPage: OpsPagerOutcome;
    };

/**
 * iMessage, flag on, and the stored choice is a new group. A confirmed phone
 * opens the household thread. A number that is not confirmed yet starts the
 * existing co-parent invite. Flag off, and any other choice, leave the turn alone.
 */
async function answerNewGroupChoice(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    body: string;
    now: Date;
    ask?: ConsentAskWriter;
  },
  parsed: { phoneE164: string; name: string | null },
): Promise<CoParentNumberOutcome> {
  if (!linqGroupOnboardingV2Enabled()) return { status: 'not_pending' };
  const mode = await latestCoparentGroupMode(database, input.parentUserId);
  if (mode !== 'new') return { status: 'not_pending' };
  const parentPhone = await resolveSendablePhone(database, input.parentUserId);
  if (!parentPhone) return { status: 'not_pending' };
  const opened = await openChosenHouseholdGroup(database, {
    mode,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    parentPhoneE164: parentPhone,
    now: input.now,
    inboundBody: input.body,
    namedPhone: parsed,
    ask: input.ask,
  });
  if (opened.status === 'opened' || opened.status === 'added') {
    return { status: 'group_opened', reply: null, templateKey: 'linq:group_open' };
  }
  if (opened.status === 'invite_started') {
    return { status: 'invite_started', reply: opened.reply };
  }
  return { status: 'not_pending' };
}

/**
 * Answer a number reply, or decline the turn.
 *
 * `not_pending` means this message is not the answer to the ask: the handler
 * must not claim it. A number on iMessage is always `not_pending`. SMS's
 * reply is the locked sent-ack, and only after the SMS door accepted the body.
 */
export async function deliverCoParentNumberInvite(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    body: string;
    now: Date;
    inboundChannelMessageId: string | null;
    conversationId?: string;
    sendSms: CoParentNumberDeps['sendSms'];
    ask?: ConsentAskWriter;
    addThemYourself?: AddThemYourselfVoice;
  },
): Promise<CoParentNumberOutcome> {
  if (addCommandNoColdTextEnabled()) return tellThemHowToGetIn(database, input);
  const parsed = parseCoParentNumberReply(input.body);
  if (!parsed) return { status: 'not_pending' };

  const door = await resolveMessagingDoor(database, input.parentUserId);
  // Sloane, 2026-09-25. A number on iMessage is not an invite and not a note.
  // The co-parent ask already told them how to start the group.
  if (door.channel === 'imessage') return answerNewGroupChoice(database, input, parsed);

  const language = await familySpeechLanguage(database, input.familyId);
  const label = inviteeLabel(parsed.name, language);
  if (await familyHasCoParent(database, input.familyId)) return { status: 'not_pending' };
  if (!(await askWasDelivered(database, { ...input, keys: [INTAKE_COPARENT_ASK_TEMPLATE_KEY] })))
    return { status: 'not_pending' };

  // A redrive of an SMS invite that already left tells the truth again and
  // does not text the number a second time.
  if (await priorSmsInvite(database, input.familyId)) {
    return {
      status: 'sent',
      reply: await coParentInviteSentAck(label, language),
      templateKey: COPARENT_NUMBER_ACK_TEMPLATE_KEY,
    };
  }

  // The SMS add-command is waiting on YES. A bare number must not skip that
  // confirm and text someone the parent has not authorised on that door.
  const pending = await loadPendingAssent(database, input.parentUserId, input.now);
  if (pending?.role === 'co_parent') return { status: 'not_pending' };

  const held = (reply: string | null, hold: DoorLineHold | null): CoParentNumberOutcome => ({
    status: 'refused',
    reply,
    templateKey: COPARENT_NUMBER_HELD_TEMPLATE_KEY,
    lineHeld: hold,
  });

  const parentPhone = await resolveSendablePhone(database, input.parentUserId);
  const redirect = async () =>
    composeDoorLine({
      purpose: 'caregiver_co_parent_redirect',
      language,
    });
  if (!parentPhone) {
    const line = await redirect();
    return {
      status: 'unreached',
      reply: line.sent ? line.body : null,
      templateKey: COPARENT_NUMBER_HELD_TEMPLATE_KEY,
      lineHeld: lineHeld(line),
    };
  }

  // Same gate as the YES that texts a stranger (D21). The ask can be on the
  // thread while the flag is dark; the SMS send is what the flag holds.
  if (!f14EnabledFor(input.familyId)) {
    const line = await redirect();
    return held(line.sent ? line.body : null, lineHeld(line));
  }

  const name = await parentName(database, input.parentUserId);
  const unnamed = await coParentReferrerUnnamed(language);
  if (!name) {
    if (!unnamed) return { status: 'ask_unwritten', reply: null };
    return held(unnamed, null);
  }
  const inviteText = await writeConsentAsk(input.ask, {
    kind: 'coparent_invite',
    inviterName: name,
    language,
  });
  if (!inviteText) return { status: 'ask_unwritten', reply: null };

  const started = await startCoParentInvite(database, {
    familyId: input.familyId,
    invitedByUserId: input.parentUserId,
    inviterPhoneE164: parentPhone,
    inviterName: name,
    parsed: {
      ok: true,
      role: 'co_parent',
      name: label,
      phoneE164: parsed.phoneE164,
    },
    language,
    now: input.now,
    ask: input.ask,
  });
  if (started.status === 'ask_unwritten') return { status: 'ask_unwritten', reply: null };
  if (started.status === 'refused') {
    const line = await coParentRefusal(started.reason, language);
    if (!line) return { status: 'ask_unwritten', reply: null };
    return held(line, null);
  }

  const sms = await input.sendSms({
    to: parsed.phoneE164,
    body: inviteText,
  });
  await ledgerSmsInvite(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    now: input.now,
    providerMessageId: sms.providerMessageId,
  });

  const sent = await recordCoParentAssent(database, {
    invite: started.invite,
    inviterName: name,
    language,
    verbatimReply: input.body,
    channelMessageId: input.inboundChannelMessageId,
    now: input.now,
    ask: input.ask,
    prepared: inviteText,
  });
  if (sent.status !== 'ready') {
    console.warn(
      { familyId: input.familyId },
      'coparent number invite: the SMS send landed and the assent was already claimed',
    );
  }

  return {
    status: 'sent',
    reply: await coParentInviteSentAck(label, language),
    templateKey: COPARENT_NUMBER_ACK_TEMPLATE_KEY,
  };
}

/**
 * ADD_COMMAND_NO_COLD_TEXT_ENABLED on, on either door. The number is the answer to the
 * co-parent ask, and Hale never texts a number first: the reply says how that person
 * gets in. Nothing about the number is looked up, so the reply cannot say whether it has
 * an account or an open invite anywhere.
 *
 * A number in any words may answer the ask while the ask is open ({@link openCoParentAsk}).
 * Whose number it is and what it is for are then the model's reading: a grandparent's or a
 * clinic's, or the other parent's in some other request, is the coach's turn.
 */
async function tellThemHowToGetIn(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    body: string;
    now: Date;
    inboundChannelMessageId: string | null;
    conversationId?: string;
    addThemYourself?: AddThemYourselfVoice;
  },
): Promise<CoParentNumberOutcome> {
  if (!carriesPhoneNumber(input.body)) return { status: 'not_pending' };
  const answering = await openCoParentAsk(database, input);
  if (!answering) return { status: 'not_pending' };
  const { channel } = await resolveMessagingDoor(database, input.parentUserId);
  const inGroup = await arrivedInGroup(database, input);
  const written = await writeAddThemYourself(
    input.addThemYourself,
    failurePageOpsPager(() => database),
    'number_door',
    {
      language: await familySpeechLanguage(database, input.familyId),
      name: null,
      role: null,
      channel,
      coparent: {
        link: await coparentLinkOpen(database, {
          familyId: input.familyId,
          linkCanGo: channel === 'imessage' && !inGroup,
        }),
        known: false,
        words: wordsWithoutNumbers(input.body),
        answering: {
          to: answering,
          lastFromHale: inGroup ? null : await lastFromHale(database, input.conversationId),
        },
      },
    },
  );
  if (written.status === 'not_this_ask') return { status: 'not_pending' };
  if (written.status === 'unwritten') {
    return {
      status: 'add_them_yourself_unwritten',
      reply: null,
      reason: written.reason,
      opsPage: written.opsPage,
    };
  }
  return { status: 'told_add_themselves', reply: written.body };
}

/**
 * What a number from this parent may be the answer to: the ask, while it is as fresh as an
 * open invite, or the group Hale told them it would start, which has no end. Null once the
 * co-parent seat is filled, or when they said no.
 */
async function openCoParentAsk(
  database: Database,
  input: { familyId: string; parentUserId: string; now: Date },
): Promise<NonNullable<CoparentContact['answering']>['to'] | null> {
  if (await familyHasCoParent(database, input.familyId)) return null;
  if ((await latestCoparentAnswer(database, input)) === false) return null;
  if ((await latestCoparentGroupMode(database, input.parentUserId)) === 'new') {
    return 'a_new_group_hale_said_it_would_start';
  }
  const since = new Date(input.now.getTime() - INVITE_SILENCE_MS);
  const asked =
    (await askWasDelivered(database, {
      ...input,
      since,
      keys: [INTAKE_COPARENT_ASK_TEMPLATE_KEY, COPARENT_STEP_TEMPLATE_KEY],
    })) || (await receiptAskWasDelivered(database, input));
  return asked ? 'the_coparent_ask' : null;
}

/**
 * The coach's fact for a 1:1 turn while nobody is in the co-parent seat and this parent was
 * told a group would bring the other parent in, has Hale in their group, or was just asked.
 * Undefined: not in play.
 */
export async function coparentJoinForCoach(
  database: Database,
  input: { familyId: string; parentUserId: string; now: Date },
): Promise<{ how: string } | null | undefined> {
  if (!coparentStepOffersLink()) return undefined;
  if (await familyHasCoParent(database, input.familyId)) return undefined;
  const inPlay =
    (await latestCoparentGroupWish(database, input.familyId)) === true ||
    (await householdGroupClaimed(database, input.familyId)) ||
    (await openCoParentAsk(database, input)) !== null;
  if (!inPlay) return undefined;
  const { channel } = await resolveMessagingDoor(database, input.parentUserId);
  return channel === 'imessage' && joinPageReachable() ? { how: COPARENT_LINK.how } : null;
}

async function arrivedInGroup(
  database: Database,
  input: { familyId: string; inboundChannelMessageId: string | null },
): Promise<boolean> {
  if (!input.inboundChannelMessageId) return false;
  const [row] = await database
    .select({ inGroup: schema.channelMessages.inGroup })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.id, input.inboundChannelMessageId),
        eq(schema.channelMessages.familyId, input.familyId),
      ),
    )
    .limit(1);
  return row?.inGroup === true;
}

async function lastFromHale(
  database: Database,
  conversationId: string | undefined,
): Promise<string | null> {
  if (!conversationId) return null;
  const [row] = await database
    .select({ content: schema.messages.content })
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.conversationId, conversationId),
        eq(schema.messages.role, 'assistant'),
        isNull(schema.messages.deletedAt),
      ),
    )
    .orderBy(desc(schema.messages.createdAt))
    .limit(1);
  return row ? wordsWithoutNumbers(row.content) : null;
}

async function askWasDelivered(
  database: Database,
  input: { familyId: string; parentUserId: string; keys: string[]; since?: Date },
): Promise<boolean> {
  const rows = await database
    .select({
      familyId: schema.channelMessages.familyId,
      parentUserId: schema.channelMessages.parentUserId,
      templateKey: schema.channelMessages.templateKey,
      direction: schema.channelMessages.direction,
      status: schema.channelMessages.status,
    })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, input.familyId),
        eq(schema.channelMessages.parentUserId, input.parentUserId),
        inArray(schema.channelMessages.templateKey, input.keys),
        eq(schema.channelMessages.direction, 'out'),
        inArray(schema.channelMessages.status, [...SENT_STATUSES]),
        input.since ? gte(schema.channelMessages.sentAt, input.since) : undefined,
      ),
    );
  return rows.some(
    (row) =>
      row.familyId === input.familyId &&
      row.parentUserId === input.parentUserId &&
      row.templateKey !== null &&
      input.keys.includes(row.templateKey) &&
      row.direction === 'out' &&
      (SENT_STATUSES as readonly string[]).includes(row.status),
  );
}

/**
 * The ask Hale sent after a connect, as fresh as an open invite. The dark claim writes its
 * row before the send, so only a provider id says Linq took it.
 */
async function receiptAskWasDelivered(
  database: Database,
  input: { familyId: string; parentUserId: string; now: Date },
): Promise<boolean> {
  const [row] = await database
    .select({ id: schema.channelMessages.id })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, input.familyId),
        eq(schema.channelMessages.parentUserId, input.parentUserId),
        eq(schema.channelMessages.templateKey, RECEIPT_COPARENT_ASK_TEMPLATE_KEY),
        eq(schema.channelMessages.direction, 'out'),
        inArray(schema.channelMessages.status, [...SENT_STATUSES]),
        isNotNull(schema.channelMessages.providerMessageId),
        gte(schema.channelMessages.sentAt, new Date(input.now.getTime() - INVITE_SILENCE_MS)),
      ),
    )
    .limit(1);
  return row !== undefined;
}

async function priorSmsInvite(database: Database, familyId: string): Promise<boolean> {
  const rows = await database
    .select({
      familyId: schema.channelMessages.familyId,
      templateKey: schema.channelMessages.templateKey,
      direction: schema.channelMessages.direction,
    })
    .from(schema.channelMessages)
    .where(
      and(
        eq(schema.channelMessages.familyId, familyId),
        eq(schema.channelMessages.direction, 'out'),
        eq(schema.channelMessages.templateKey, SMS_COPARENT_INVITE_TEMPLATE_KEY),
      ),
    );
  return rows.some(
    (row) =>
      row.familyId === familyId &&
      row.direction === 'out' &&
      row.templateKey === SMS_COPARENT_INVITE_TEMPLATE_KEY,
  );
}

async function parentName(database: Database, userId: string): Promise<string | null> {
  const rows = await database
    .select({ id: schema.users.id, name: schema.users.name })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return rows.find((row) => row.id === userId)?.name ?? null;
}

async function ledgerSmsInvite(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    now: Date;
    providerMessageId: string;
  },
): Promise<void> {
  const [row] = await database
    .insert(schema.channelMessages)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channel: 'sms',
      direction: 'out',
      category: 'co_parent_invite',
      templateKey: SMS_COPARENT_INVITE_TEMPLATE_KEY,
      providerMessageId: input.providerMessageId,
      status: acceptedStatus('sms'),
      sentAt: input.now,
    })
    .returning({ id: schema.channelMessages.id });
  const id = row?.id;
  if (!id) throw new Error('coparent number invite: channel_messages insert returned no row');
  await database.insert(schema.auditLog).values({
    familyId: input.familyId,
    actor: input.parentUserId,
    actionTaken: 'co_parent_sms_outbound',
    targetTable: 'channel_messages',
    targetId: id,
  });
}
