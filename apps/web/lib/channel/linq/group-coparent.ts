import { type Database, schema } from '@hale/db';
import { and, eq, isNull } from 'drizzle-orm';
import {
  SeatGrantChangedError,
  closeInviteOnGroupSeat,
  recordedSeatGrant,
  unlessSeatGrantChanged,
} from '~/lib/channel/caregiver/invites';
import { matchConnectorRequest } from '~/lib/channel/connect/detect';
import { offerConnectorLinks } from '~/lib/channel/connect/offer';
import { householdTimezone } from '~/lib/channel/household-timezone';
import { soleGivenName } from '~/lib/channel/identity/name-reply';
import { optOutIntentOf } from '~/lib/channel/intake/opt-out-reader';
import { type ReplyLanguage, acceptReplyLanguage } from '~/lib/channel/language';
import { acceptedStatus } from '~/lib/channel/ledger';
import { familySpeechLanguage } from '~/lib/channel/linq/family-outbound';
import { outboundLineFrom, sendLinqChatMessage } from '~/lib/channel/outbound-transport';
import {
  type OwnedParentSend,
  type ParentSendResult,
  beginParentSend,
  completeParentSend,
  deliverParentText,
  parentSendReceiptEnabled,
  releaseParentSend,
} from '~/lib/channel/parent-send';
import {
  type SaidLineWriter,
  createSaidLineWriter,
  writeGroupConnectAsk,
} from '~/lib/channel/voice/said-line';
import { normalizePhoneE164 } from '~/lib/channels/phone';
import {
  resolveSendablePhone,
  resolveVerifiedChannelByPhone,
} from '~/lib/channels/sms-consent-core';
import { POLICY_VERSION } from '~/lib/consent';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { failurePageOpsPager } from '~/lib/monitoring/failure-page';
import { HOT_SMS_CLIENT_OPTIONS, budgetedAnthropic } from '~/lib/pipeline/client';
import {
  linqFromE164,
  linqGroupCoparentEnabled,
  linqGroupMembersEnabled,
  linqGroupOnboardingV2Enabled,
} from './config';
import {
  formatLinqLineForParent,
  linqGroupLineMissing,
  linqGroupMakeInstruction,
  matchLinqGroupTrigger,
} from './group';
import {
  groupCalendarReceipt,
  groupGmailReceipt,
  groupWelcome,
  matchBothFreeAsk,
} from './group-coparent-copy';
import { liveSeatBlocksPrivileged, nonParentWithoutLiveSeat } from './group-members';
import { planBothFreeAsk, rememberBothFreeAsked } from './household-calendar';
import { sendLinqLinkPreview } from './link-preview';
import type { LinqInboundText } from './payload';
import { sendChoicePoll } from './poll';
import { LinqSendError } from './transport';

/**
 * Seat a co-parent inside a claimed Linq group. SMS is not this module.
 *
 * No phone is collected in the 1:1. The enrolled parent claims the group.
 * The second real person in that group — not Hale, not a bot, not a handle
 * that will not parse as a phone — is seated on the SAME family. A legacy
 * `identity_noted` row is accepted if one still exists; it is not required.
 * Children and postal code are not asked again. One welcome carries the name
 * ask. The name ack is the locked line. The next beat asks for that parent's
 * calendar. The connect link is a card in the group, bound to that parent,
 * never a 1:1 and never written into the ask. The beat after that asks for
 * Gmail the same way. One ask per turn. A Google account already on the
 * family is still refused at the connect callback.
 *
 * On unless `LINQ_GROUP_COPARENT` is exactly `off`.
 */

const WELCOME_KEY = 'linq:coparent_welcome';
const CALENDAR_ASK_KEY = 'linq:coparent_calendar_ask';
const GMAIL_ASK_KEY = 'linq:coparent_gmail_ask';
const GMAIL_RECEIPT_KEY = 'linq:coparent_gmail_receipt';
const UNCLAIMED_KEY = 'linq:coparent_unclaimed';
const RECEIPT_KEY = 'linq:coparent_calendar_receipt';
export const GROUP_CONNECT_ASK_TEMPLATE_KEYS = [CALENDAR_ASK_KEY, GMAIL_ASK_KEY] as const;

export type GroupCoparentEffect =
  | { type: 'none' }
  | { type: 'route_member' }
  | {
      type: 'claim';
      familyId: string;
      userId: string;
    }
  | {
      type: 'done';
      outcome: string;
      count: 'intake' | 'duplicate' | 'ignored';
      body: Record<string, unknown>;
    };

export interface GroupCoparentPorts {
  now: Date;
  fetch?: typeof fetch;
  /** Writes the connect ask. Defaults to the production line writer. */
  saidLine?: SaidLineWriter;
  recordInbound: (
    message: LinqInboundText,
    owner: { familyId: string; userId: string },
  ) => Promise<string | null>;
}

export async function considerGroupCoparent(
  database: Database,
  message: LinqInboundText,
  ports: GroupCoparentPorts,
): Promise<GroupCoparentEffect> {
  if (!linqGroupCoparentEnabled()) return { type: 'none' };
  // STOP, HELP, and START stay on the door that already answers them.
  if ((await optOutIntentOf(message.text)) !== null) return { type: 'none' };

  const senderPhone = normalizePhoneE164(message.senderHandle);
  if (!senderPhone) return { type: 'none' };
  const sender = await resolveVerifiedChannelByPhone(database, senderPhone);
  const owner = await familyForChat(database, message.chatId);
  const language = owner ? await familySpeechLanguage(database, owner.familyId) : null;

  if (sender && owner && sender.familyId === owner.familyId) {
    if (
      await nonParentWithoutLiveSeat(database, {
        familyId: owner.familyId,
        userId: sender.userId,
        chatId: message.chatId,
      })
    ) {
      return { type: 'none' };
    }
    if (await liveSeatBlocksPrivileged(database, sender.userId)) {
      return { type: 'route_member' };
    }
    const stepped = await advanceSeatedCoparent(database, message, sender, language, ports);
    if (stepped) return stepped;
    return { type: 'route_member' };
  }

  const trigger = matchLinqGroupTrigger(message.text);
  if (sender && trigger) {
    const allowed = await humansAllowClaim(database, sender.familyId, message.otherHandles);
    if (allowed) {
      return {
        type: 'claim',
        familyId: sender.familyId,
        userId: sender.userId,
      };
    }
  }

  if (sender) return { type: 'none' };

  if (!owner) {
    const noted = await notedInviteForPhone(database, senderPhone, ports.now);
    if (!noted) return { type: 'none' };
    // No claimed chat, so the inviting household's stored language writes the
    // instruction. The chat owner is absent here, and that null is not a language.
    const notedLanguage = await familySpeechLanguage(database, noted.familyId);
    return sayUnclaimed(database, message, noted, notedLanguage, ports);
  }

  // V2 asks who they are and seats only on their reply. Flag off keeps today's
  // automatic seat of the second person in the claimed group.
  if (linqGroupOnboardingV2Enabled()) return { type: 'none' };

  if (linqGroupMembersEnabled()) return { type: 'none' };

  const seated = await seatAppearingCoparent(database, {
    familyId: owner.familyId,
    chatId: message.chatId,
    ownReply: { senderPhoneE164: senderPhone, text: message.text },
    now: ports.now,
  });
  if (seated.status !== 'seated') return { type: 'none' };

  const recorded = await ports.recordInbound(message, {
    familyId: owner.familyId,
    userId: seated.userId,
  });
  if (!recorded) {
    return {
      type: 'done',
      outcome: 'duplicate',
      count: 'duplicate',
      body: { outcome: 'duplicate' },
    };
  }
  const notice = await sendLine(database, {
    familyId: owner.familyId,
    parentUserId: seated.userId,
    chatId: message.chatId,
    text: await groupWelcome(language),
    templateKey: WELCOME_KEY,
    dedupeKey: `linq:coparent_welcome:${seated.userId}`,
    now: ports.now,
    fetch: ports.fetch,
  });
  return {
    type: 'done',
    outcome: 'group_coparent_seated',
    count: 'intake',
    body: { outcome: 'group_coparent_seated', notice },
  };
}

/**
 * A noted co-parent texting the 1:1 must not start a second family. Point them
 * at the group with the locked instruction. One send per number.
 */
export async function steerNotedCoparentOneToOne(
  database: Database,
  message: LinqInboundText,
  ports: GroupCoparentPorts,
): Promise<GroupCoparentEffect> {
  if (!linqGroupCoparentEnabled()) return { type: 'none' };
  if ((await optOutIntentOf(message.text)) !== null) return { type: 'none' };
  const senderPhone = normalizePhoneE164(message.senderHandle);
  if (!senderPhone) return { type: 'none' };
  if (await resolveVerifiedChannelByPhone(database, senderPhone)) return { type: 'none' };
  const noted = await notedInviteForPhone(database, senderPhone, ports.now);
  if (!noted) return { type: 'none' };
  const language = await familySpeechLanguage(database, noted.familyId);
  const from = outboundLineFrom();
  const text = from
    ? await linqGroupMakeInstruction(formatLinqLineForParent(from), language)
    : await linqGroupLineMissing(language);
  const notice = await sendLine(database, {
    familyId: noted.familyId,
    parentUserId: noted.invitedByUserId,
    chatId: message.chatId,
    text,
    templateKey: 'linq:coparent_group_instructions',
    dedupeKey: `linq:coparent_1to1:${phoneBlindIndex(senderPhone)}`,
    now: ports.now,
    fetch: ports.fetch,
  });
  return {
    type: 'done',
    outcome: 'group_coparent_steered',
    count: 'intake',
    body: { outcome: 'group_coparent_steered', notice },
  };
}

async function advanceSeatedCoparent(
  database: Database,
  message: LinqInboundText,
  sender: { familyId: string; userId: string },
  language: ReplyLanguage | null,
  ports: GroupCoparentPorts,
): Promise<GroupCoparentEffect | null> {
  const [step] = await database
    .select({
      step: schema.linqGroupOnboarding.step,
      chatId: schema.linqGroupOnboarding.providerChatId,
    })
    .from(schema.linqGroupOnboarding)
    .where(eq(schema.linqGroupOnboarding.userId, sender.userId))
    .limit(1);
  if (!step || step.chatId !== message.chatId) return null;
  if (step.step === 'done') {
    return answerDoneStep(database, message, sender, language, ports);
  }
  if (
    step.step !== 'awaiting_name' &&
    step.step !== 'awaiting_calendar' &&
    step.step !== 'awaiting_gmail'
  ) {
    return null;
  }

  const recorded = await ports.recordInbound(message, sender);
  if (!recorded) {
    return {
      type: 'done',
      outcome: 'duplicate',
      count: 'duplicate',
      body: { outcome: 'duplicate' },
    };
  }

  if (step.step === 'awaiting_name') {
    const name = soleGivenName(message.text);
    if (!name) {
      return {
        type: 'done',
        outcome: 'group_coparent_name_waiting',
        count: 'ignored',
        body: { outcome: 'group_coparent_name_waiting' },
      };
    }
    const updated = await database
      .update(schema.users)
      .set({ name, updatedAt: ports.now })
      .where(and(eq(schema.users.id, sender.userId), isNull(schema.users.name)))
      .returning({ id: schema.users.id });
    if (updated.length > 0) {
      await database.insert(schema.auditLog).values({
        familyId: sender.familyId,
        actor: sender.userId,
        actionTaken: 'parent_name_captured',
        targetTable: 'users',
        targetId: sender.userId,
        after: { source: 'linq_group', name },
      });
    }
    await setStep(database, sender.userId, 'awaiting_calendar', ports.now);
    // VIL-504 · no fixed name ack: the write is the receipt; nothing is sent.
    const notice = null;
    return {
      type: 'done',
      outcome: 'group_coparent_named',
      count: 'intake',
      body: { outcome: 'group_coparent_named', notice },
    };
  }

  if (step.step === 'awaiting_calendar' || step.step === 'awaiting_gmail') {
    const [named] = await database
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, sender.userId))
      .limit(1);
    const name = named?.name?.trim();
    if (!name) {
      return {
        type: 'done',
        outcome: 'group_coparent_link_held',
        count: 'ignored',
        body: { outcome: 'group_coparent_link_held' },
      };
    }
    if (step.step === 'awaiting_gmail') {
      // Their reply to the calendar ask. One bubble, and never again if they ignore it.
      const asked = await sendGmailAskOnce(database, {
        familyId: sender.familyId,
        parentUserId: sender.userId,
        chatId: message.chatId,
        name,
        language,
        now: ports.now,
        fetch: ports.fetch,
        saidLine: ports.saidLine,
      });
      const outcome = asked === 'not_sent' ? 'group_coparent_link_held' : 'group_coparent_gmail';
      return {
        type: 'done',
        outcome,
        count: 'intake',
        body: { outcome },
      };
    }
    const sent = await sendAskWithLink(database, {
      familyId: sender.familyId,
      parentUserId: sender.userId,
      groupChatId: message.chatId,
      name,
      language,
      saidLine: ports.saidLine,
      templateKey: CALENDAR_ASK_KEY,
      dedupeKey: `${CALENDAR_ASK_KEY}:${sender.userId}`,
      provider: 'gcal',
      now: ports.now,
      fetch: ports.fetch,
    });
    if (sent === 'sent' || (sent === 'already_sent' && parentSendReceiptEnabled())) {
      await setStep(database, sender.userId, 'awaiting_gmail', ports.now);
    }
    const outcome = sent === 'sent' ? 'group_coparent_gcal' : 'group_coparent_link_held';
    return {
      type: 'done',
      outcome,
      count: 'intake',
      body: { outcome },
    };
  }

  return null;
}

/**
 * After both asks have gone out, a later "connect my gmail" (or calendar)
 * still gets a fresh 1:1 link. A both-free question is answered here and
 * nowhere else in the sweep.
 */
async function answerDoneStep(
  database: Database,
  message: LinqInboundText,
  sender: { familyId: string; userId: string },
  language: ReplyLanguage | null,
  ports: GroupCoparentPorts,
): Promise<GroupCoparentEffect | null> {
  const asked = matchConnectorRequest(message.text);
  const bothFree = matchBothFreeAsk(message.text);
  if (asked !== 'gmail' && asked !== 'gcal' && !bothFree) return null;
  const recorded = await ports.recordInbound(message, sender);
  if (!recorded) {
    return {
      type: 'done',
      outcome: 'duplicate',
      count: 'duplicate',
      body: { outcome: 'duplicate' },
    };
  }
  if (bothFree && asked !== 'gmail' && asked !== 'gcal') {
    const plan = await planBothFreeAsk(database, {
      familyId: sender.familyId,
      now: ports.now,
      language,
    });
    if (plan.mode === 'none') {
      return {
        type: 'done',
        outcome: 'group_coparent_both_free_none',
        count: 'ignored',
        body: { outcome: 'group_coparent_both_free_none' },
      };
    }
    // Flag on: the locked prompt replaces the both-free sentence. Do not send both.
    const text = plan.mode === 'text' ? plan.text : plan.prompt;
    const sent = await sendLine(database, {
      familyId: sender.familyId,
      parentUserId: sender.userId,
      chatId: message.chatId,
      text,
      templateKey: 'linq:coparent_both_free',
      dedupeKey: `linq:coparent_both_free:${sender.userId}:${ports.now.toISOString().slice(0, 10)}`,
      now: ports.now,
      fetch: ports.fetch,
    });
    if (plan.mode === 'poll' && (sent === 'sent' || sent === 'already_sent')) {
      const poll = await sendChoicePoll(database, {
        chatId: message.chatId,
        prompt: null,
        options: plan.options,
        familyId: sender.familyId,
        parentUserId: sender.userId,
        now: ports.now,
        fetch: ports.fetch,
        idempotencyKey: `poll:${plan.factKey}:${sender.familyId}`.slice(0, 180),
      });
      if (poll.status === 'sent' || poll.status === 'prompted') {
        await rememberBothFreeAsked(database, {
          familyId: sender.familyId,
          parentUserId: sender.userId,
          factKey: plan.factKey,
          day: plan.day,
          slots: plan.slots,
          now: ports.now,
        });
      }
    }
    return {
      type: 'done',
      outcome: 'group_coparent_both_free',
      count: 'intake',
      body: { outcome: 'group_coparent_both_free' },
    };
  }
  const provider = asked === 'gmail' ? 'gmail' : 'gcal';
  const sent = await deliverGroupLink(database, {
    familyId: sender.familyId,
    parentUserId: sender.userId,
    groupChatId: message.chatId,
    provider,
    now: ports.now,
    fetch: ports.fetch,
    invalidatePrior: provider === 'gcal',
  });
  return {
    type: 'done',
    outcome: sent === 'sent' ? `group_coparent_${provider}` : 'group_coparent_link_held',
    count: 'intake',
    body: { outcome: sent === 'sent' ? `group_coparent_${provider}` : 'group_coparent_link_held' },
  };
}

function productionSaidLine(): SaidLineWriter {
  return createSaidLineWriter(() =>
    budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, { stage: 'spoken_line' }),
  );
}

/**
 * The ask and its card, one bubble. Linq refuses a link part beside text, so
 * the URL sits inside the model's words in the same text part. The model never sees
 * the token; it writes a slot and code fills it. Nothing here opens a 1:1.
 *
 * On the receipt the ask is claimed before the link is minted, so a turn that will not
 * send cannot revoke the link already in the chat. A try that continues one which may have
 * landed revokes nothing either: Linq drops its copy, and the first link is the one there.
 */
async function sendAskWithLink(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    groupChatId: string;
    name: string;
    language: ReplyLanguage | null;
    saidLine?: SaidLineWriter;
    templateKey: string;
    dedupeKey: string;
    provider: 'gcal' | 'gmail';
    now: Date;
    fetch?: typeof fetch;
    invalidatePrior?: boolean;
  },
): Promise<'sent' | 'already_sent' | 'not_sent'> {
  const row = {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    chatId: input.groupChatId,
    templateKey: input.templateKey,
    dedupeKey: input.dedupeKey,
    now: input.now,
    fetch: input.fetch,
  };
  let owned: OwnedParentSend | null = null;
  if (parentSendReceiptEnabled()) {
    const begun = await beginParentSend(database, groupLineReceipt(row));
    if (begun.state === 'already_sent') return 'already_sent';
    if (begun.state === 'in_flight') return 'not_sent';
    owned = begun.owned;
  }
  const release = async (): Promise<'not_sent'> => {
    if (owned) await releaseParentSend(database, owned);
    return 'not_sent';
  };
  const minted = await offerConnectorLinks(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    providers: [input.provider],
    now: input.now,
    invalidatePrior: owned?.prior?.mayHaveLanded
      ? false
      : (input.invalidatePrior ?? input.provider === 'gcal'),
  });
  if (minted.status !== 'minted') {
    console.warn(
      { familyId: input.familyId, provider: input.provider, reason: minted.status },
      'linq group coparent: no connector link',
    );
    return release();
  }
  const url = minted.urls[0];
  if (!url) return release();
  // THE MODEL WRITES THE ASK, caution included, as it does for the 1:1 link; code only
  // fills the link slot. A failed write sends nothing rather than a canned line.
  const text = await writeGroupConnectAsk(input.saidLine ?? productionSaidLine(), {
    language: input.language,
    provider: input.provider,
    name: input.name,
    url,
  });
  if (text === null) return release();
  if (!owned) return sendLine(database, { ...row, text });
  if (!(await resolveSendablePhone(database, input.parentUserId))) {
    console.info(
      { familyId: input.familyId, provider: input.provider, reason: 'no_send_target' },
      'linq group coparent: the parent stopped while the ask was written',
    );
    return release();
  }
  return groupLineOutcome(
    await completeParentSend(database, owned, {
      ...groupLineReceipt(row),
      ...groupLineSend(database, row, text),
    }),
  );
}

/**
 * A card on its own, when the parent already asked for the link. The token is
 * the link part only. Nothing here opens a 1:1.
 */
async function deliverGroupLink(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    groupChatId: string;
    provider: 'gcal' | 'gmail';
    now: Date;
    fetch?: typeof fetch;
    invalidatePrior?: boolean;
  },
): Promise<'sent' | 'not_sent'> {
  const minted = await offerConnectorLinks(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    providers: [input.provider],
    now: input.now,
    // A later Gmail ask must not invalidate the calendar token already out.
    invalidatePrior: input.invalidatePrior ?? input.provider === 'gcal',
  });
  if (minted.status !== 'minted') {
    console.warn(
      { familyId: input.familyId, provider: input.provider, reason: minted.status },
      'linq group coparent: no connector link',
    );
    return 'not_sent';
  }
  const url = minted.urls[0];
  if (!url) return 'not_sent';
  const preview = await sendLinqLinkPreview({
    channel: 'imessage',
    chatId: input.groupChatId,
    url,
    fetch: input.fetch,
    database,
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    now: input.now,
  });
  if (preview.status !== 'sent') {
    console.warn(
      { familyId: input.familyId, provider: input.provider, reason: preview.reason },
      'linq group coparent: group card was not sent',
    );
    return 'not_sent';
  }
  return 'sent';
}

/**
 * The group receipt for a co-parent connect. Its own bubble, only into
 * `families.linq_group_chat_id`, and never paired with the next ask. Gmail's
 * line names the connect and nothing from the mailbox. A Linq refusal is not
 * retried as a 1:1. The 1:1 receipt is a different send.
 */
export async function sendCoparentGroupCalendarReceipt(
  database: Database,
  input: {
    familyId: string;
    userId: string;
    provider: 'gcal' | 'gmail' | 'gdrive';
    connectId: string;
    now: Date;
    fetch?: typeof fetch;
    saidLine?: SaidLineWriter;
  },
): Promise<'sent' | 'skipped'> {
  if (!linqGroupCoparentEnabled()) return 'skipped';
  if (input.provider !== 'gcal' && input.provider !== 'gmail') return 'skipped';
  const members = await database
    .select({
      userId: schema.familyMembers.userId,
      role: schema.familyMembers.role,
      familyId: schema.familyMembers.familyId,
    })
    .from(schema.familyMembers)
    .where(eq(schema.familyMembers.familyId, input.familyId));
  const seat = members.find(
    (row) =>
      row.familyId === input.familyId && row.userId === input.userId && row.role === 'co_parent',
  );
  if (!seat) return 'skipped';
  const [family] = await database
    .select({
      linqGroupChatId: schema.families.linqGroupChatId,
      primaryLanguage: schema.families.primaryLanguage,
    })
    .from(schema.families)
    .where(eq(schema.families.id, input.familyId))
    .limit(1);
  if (!family?.linqGroupChatId) return 'skipped';
  const [user] = await database
    .select({ name: schema.users.name })
    .from(schema.users)
    .where(eq(schema.users.id, input.userId))
    .limit(1);
  const name = user?.name?.trim();
  if (!name) return 'skipped';
  const language = acceptReplyLanguage(family.primaryLanguage);
  const gmail = input.provider === 'gmail';
  const templateKey = gmail ? GMAIL_RECEIPT_KEY : RECEIPT_KEY;
  const notice = await sendLine(database, {
    familyId: input.familyId,
    parentUserId: input.userId,
    chatId: family.linqGroupChatId,
    text: gmail
      ? await groupGmailReceipt(language, name)
      : await groupCalendarReceipt(language, name),
    templateKey,
    dedupeKey: `${templateKey}:${input.connectId}`,
    now: input.now,
    fetch: input.fetch,
  });
  if (gmail) {
    // Connected already. The receipt is the whole turn; do not attach an ask.
    await setStep(database, input.userId, 'done', input.now);
    return notice === 'sent' ? 'sent' : 'skipped';
  }
  if (notice === 'sent' || notice === 'already_sent') {
    // The receipt has landed. The ask, if it has not gone out, is the next bubble.
    await sendGmailAskOnce(database, {
      familyId: input.familyId,
      parentUserId: input.userId,
      chatId: family.linqGroupChatId,
      name,
      language,
      now: input.now,
      fetch: input.fetch,
      saidLine: input.saidLine,
    });
  }
  return notice === 'sent' ? 'sent' : 'skipped';
}

/**
 * The Gmail ask, once. A later ignore does not send it again: the dedupe
 * row is the record, and the step moves to done when the bubble goes out.
 */
async function sendGmailAskOnce(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    chatId: string;
    name: string;
    language: ReplyLanguage | null;
    now: Date;
    fetch?: typeof fetch;
    saidLine?: SaidLineWriter;
  },
): Promise<'sent' | 'already_sent' | 'not_sent'> {
  const notice = await sendAskWithLink(database, {
    familyId: input.familyId,
    parentUserId: input.parentUserId,
    groupChatId: input.chatId,
    name: input.name,
    language: input.language,
    saidLine: input.saidLine,
    templateKey: GMAIL_ASK_KEY,
    dedupeKey: `${GMAIL_ASK_KEY}:${input.parentUserId}`,
    provider: 'gmail',
    now: input.now,
    fetch: input.fetch,
    invalidatePrior: false,
  });
  if (notice === 'not_sent') return 'not_sent';
  await setStep(database, input.parentUserId, 'done', input.now);
  return notice;
}

async function sayUnclaimed(
  database: Database,
  message: LinqInboundText,
  noted: NotedInvite,
  language: ReplyLanguage | null,
  ports: GroupCoparentPorts,
): Promise<GroupCoparentEffect> {
  const from = linqFromE164();
  const text = from
    ? await linqGroupMakeInstruction(formatLinqLineForParent(from), language)
    : await linqGroupLineMissing(language);
  const notice = await sendLine(database, {
    familyId: noted.familyId,
    parentUserId: noted.invitedByUserId,
    chatId: message.chatId,
    text,
    templateKey: UNCLAIMED_KEY,
    dedupeKey: `${UNCLAIMED_KEY}:${phoneBlindIndex(noted.phoneE164)}`,
    now: ports.now,
    fetch: ports.fetch,
  });
  return {
    type: 'done',
    outcome: 'group_coparent_unclaimed',
    count: 'intake',
    body: { outcome: 'group_coparent_unclaimed', notice },
  };
}

interface NotedInvite {
  id: string;
  familyId: string;
  invitedByUserId: string;
  phoneE164: string;
  displayName: string;
}

async function notedInviteForPhone(
  database: Database,
  phoneE164: string,
  now: Date,
): Promise<NotedInvite | null> {
  const hash = phoneBlindIndex(phoneE164);
  const rows = await database
    .select({
      id: schema.caregiverInvites.id,
      familyId: schema.caregiverInvites.familyId,
      invitedByUserId: schema.caregiverInvites.invitedByUserId,
      displayName: schema.caregiverInvites.displayName,
      state: schema.caregiverInvites.state,
      role: schema.caregiverInvites.role,
      expiresAt: schema.caregiverInvites.expiresAt,
      closedAt: schema.caregiverInvites.closedAt,
      phoneE164Hash: schema.caregiverInvites.phoneE164Hash,
    })
    .from(schema.caregiverInvites)
    .where(eq(schema.caregiverInvites.phoneE164Hash, hash));
  const row = rows.find(
    (invite) =>
      invite.phoneE164Hash === hash &&
      invite.state === 'identity_noted' &&
      invite.role === 'co_parent' &&
      invite.closedAt === null &&
      invite.expiresAt.getTime() > now.getTime(),
  );
  if (!row) return null;
  return {
    id: row.id,
    familyId: row.familyId,
    invitedByUserId: row.invitedByUserId,
    displayName: row.displayName,
    phoneE164,
  };
}

async function familyForChat(
  database: Database,
  chatId: string,
): Promise<{ familyId: string } | null> {
  const rows = await database
    .select({ id: schema.families.id, linqGroupChatId: schema.families.linqGroupChatId })
    .from(schema.families)
    .where(eq(schema.families.linqGroupChatId, chatId));
  const row = rows.find((family) => family.linqGroupChatId === chatId);
  return row ? { familyId: row.id } : null;
}

function isHaleLine(phone: string): boolean {
  const from = linqFromE164();
  if (!from) return false;
  return normalizePhoneE164(from) === phone;
}

/** A phone Hale can seat. Email, short junk, and Hale's own line are not people. */
export function realHumanPhone(handle: string): string | null {
  const phone = normalizePhoneE164(handle);
  if (!phone || isHaleLine(phone)) return null;
  return phone;
}

/**
 * Claim is allowed without a stored number. Another family's member blocks
 * the claim. A handle that is not a phone is ignored here and never seated.
 */
async function humansAllowClaim(
  database: Database,
  familyId: string,
  others: readonly string[],
): Promise<boolean> {
  for (const handle of others) {
    const phone = realHumanPhone(handle);
    if (!phone) continue;
    const member = await resolveVerifiedChannelByPhone(database, phone);
    if (member && member.familyId !== familyId) return false;
  }
  return true;
}

type LabelRefusal = 'not_a_person' | 'family_has_coparent' | 'number_verified';

/**
 * A Linq add, or a handle beside the parent who claimed the chat, carries none of that
 * person's own words, so it never seats them (VIL-582). The audit row is the label; their
 * own message in the chat is what can reach {@link seatAppearingCoparent}. Only someone
 * who could hold the empty co-parent seat is labelled: Hale's line, a non-phone, a number
 * already verified anywhere, or a family that has its co-parent is `refused` unlabelled.
 */
export async function labelAppearingCoparent(
  database: Database,
  input: {
    familyId: string;
    handle: string;
    via: 'participant_added' | 'second_handle';
  },
): Promise<{ status: 'needs_own_reply' } | { status: 'refused'; reason: LabelRefusal }> {
  const refuse = (reason: LabelRefusal) => {
    console.info(
      { outcome: 'label_refused', reason, via: input.via },
      'linq group co-parent: not labelled',
    );
    return { status: 'refused' as const, reason };
  };
  const phone = realHumanPhone(input.handle);
  if (!phone) return refuse('not_a_person');
  if (await familyHasCoParent(database, input.familyId)) return refuse('family_has_coparent');
  if (await resolveVerifiedChannelByPhone(database, phone)) return refuse('number_verified');
  await database.insert(schema.auditLog).values({
    familyId: input.familyId,
    actor: 'system',
    actionTaken: 'linq_group_member_refused',
    targetTable: 'linq_group_members',
    targetId: input.familyId,
    after: { reason: 'seat_needs_own_reply', via: input.via },
  });
  console.info(
    { outcome: 'seat_needs_own_reply', via: input.via },
    'linq group co-parent: not seated',
  );
  return { status: 'needs_own_reply' };
}

/**
 * Seat the person who just spoke in a claimed Linq group as its co-parent, on both keys
 * (VIL-582): their own words, from their own handle, are their consent; and a household
 * parent's recorded co-parent grant for that phone through the 1:1 invite, which closes
 * `accepted` with the seat and names who invited them. A legacy `identity_noted` invite
 * for this number is closed when one exists.
 */
export async function seatAppearingCoparent(
  database: Database,
  input: {
    familyId: string;
    chatId: string;
    /** The person's own message: its sender is who is seated, its words the consent. */
    ownReply: { senderPhoneE164: string; text: string };
    now: Date;
  },
): Promise<
  | { status: 'seated'; userId: string }
  | { status: 'refused' }
  | { status: 'needs_own_reply' }
  | { status: 'needs_parent_grant' }
  | { status: 'grant_changed_during_seat' }
> {
  const phone = realHumanPhone(input.ownReply.senderPhoneE164);
  if (!phone) return { status: 'refused' };
  if (input.ownReply.text.trim() === '') {
    console.info({ outcome: 'seat_needs_own_reply' }, 'linq group co-parent: not seated');
    return { status: 'needs_own_reply' };
  }
  if (await familyHasCoParent(database, input.familyId)) return { status: 'refused' };
  const existing = await resolveVerifiedChannelByPhone(database, phone);
  if (existing) return { status: 'refused' };

  const noted = await notedInviteForPhone(database, phone, input.now);
  // A live note for a different household stays on that household.
  if (noted && noted.familyId !== input.familyId) return { status: 'refused' };
  const phoneHash = phoneBlindIndex(phone);
  const grant = await recordedSeatGrant(database, {
    familyId: input.familyId,
    phoneE164Hash: phoneHash,
    role: 'co_parent',
    now: input.now,
  });
  if (!grant) {
    console.info({ outcome: 'seat_needs_parent_grant' }, 'linq group co-parent: not seated');
    return { status: 'needs_parent_grant' };
  }
  const seat = database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    const held = await recordedSeatGrant(tx, {
      familyId: input.familyId,
      phoneE164Hash: phoneHash,
      role: 'co_parent',
      now: input.now,
    });
    if (held?.inviteId !== grant.inviteId || held.open !== grant.open) {
      throw new SeatGrantChangedError();
    }
    await tx
      .insert(schema.users)
      .values({
        externalAuthId: `sms:${phoneHash}`,
        email: null,
        name: null,
        timezone: await householdTimezone(tx, input.familyId),
      })
      .onConflictDoNothing({ target: schema.users.externalAuthId });
    const [user] = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.externalAuthId, `sms:${phoneHash}`))
      .limit(1);
    if (!user) throw new Error('seatAppearingCoparent: users insert returned no row');

    await tx
      .insert(schema.familyMembers)
      .values({
        familyId: input.familyId,
        userId: user.id,
        role: 'co_parent',
        invitedByUserId: held.grantedByUserId,
      })
      .onConflictDoNothing();

    await tx
      .insert(schema.loopPrefs)
      .values({ userId: user.id, loopChannel: 'sms' })
      .onConflictDoNothing({ target: schema.loopPrefs.userId });

    const [consent] = await tx
      .insert(schema.consentRecords)
      .values({
        userId: user.id,
        familyId: input.familyId,
        consentType: 'sms_service_messages',
        granted: true,
        consentScope: 'sms_coparent_invite_reply',
        policyVersion: POLICY_VERSION,
        evidence: {
          verbatimReply: input.ownReply.text,
          interpretation:
            'the second person in the household iMessage group the other parent started',
          channel: 'imessage',
        },
      })
      .returning({ id: schema.consentRecords.id });
    if (!consent) throw new Error('seatAppearingCoparent: consent insert returned no row');

    await tx.insert(schema.parentChannels).values({
      userId: user.id,
      familyId: input.familyId,
      kind: 'sms',
      phoneE164Encrypted: encryptString(phone),
      phoneE164Hash: phoneHash,
      verifiedAt: input.now,
      consentRecordId: consent.id,
    });
    if (
      held.open &&
      !(await closeInviteOnGroupSeat(tx, {
        inviteId: held.inviteId,
        role: 'co_parent',
        familyId: input.familyId,
        seatedUserId: user.id,
        now: input.now,
      }))
    ) {
      throw new SeatGrantChangedError();
    }

    await tx.insert(schema.linqGroupOnboarding).values({
      familyId: input.familyId,
      userId: user.id,
      providerChatId: input.chatId,
      step: 'awaiting_name',
      createdAt: input.now,
      updatedAt: input.now,
    });

    if (noted && noted.familyId === input.familyId) {
      await tx
        .update(schema.caregiverInvites)
        .set({
          state: 'accepted',
          caregiverUserId: user.id,
          closedAt: input.now,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(schema.caregiverInvites.id, noted.id),
            eq(schema.caregiverInvites.state, 'identity_noted'),
          ),
        );
    }

    await tx.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: user.id,
      actionTaken: 'co_parent_invite_accepted',
      targetTable: 'family_members',
      targetId: user.id,
      after: { via: 'linq_group', priorPhone: noted ? 'noted' : 'none' },
    });
    return user.id;
  });
  const userId = await unlessSeatGrantChanged(seat);
  if (!userId) {
    console.info({ outcome: 'grant_changed_during_seat' }, 'linq group co-parent: not seated');
    return { status: 'grant_changed_during_seat' };
  }

  return { status: 'seated', userId };
}

/** The first other phone in the chat that can be a co-parent. Hale's line is not one. */
export function firstSeatableHandle(
  handles: readonly string[],
  senderHandle?: string,
): string | null {
  const sender = senderHandle ? normalizePhoneE164(senderHandle) : null;
  for (const handle of handles) {
    const phone = realHumanPhone(handle);
    if (!phone || phone === sender) continue;
    return phone;
  }
  return null;
}

async function familyHasCoParent(database: Database, familyId: string): Promise<boolean> {
  const rows = await database
    .select({ role: schema.familyMembers.role, familyId: schema.familyMembers.familyId })
    .from(schema.familyMembers)
    .where(eq(schema.familyMembers.familyId, familyId));
  return rows.some((row) => row.familyId === familyId && row.role === 'co_parent');
}

async function setStep(database: Database, userId: string, step: string, now: Date): Promise<void> {
  await database
    .update(schema.linqGroupOnboarding)
    .set({ step, updatedAt: now })
    .where(eq(schema.linqGroupOnboarding.userId, userId));
}

interface GroupLineRow {
  familyId: string;
  parentUserId: string;
  chatId: string;
  templateKey: string;
  dedupeKey: string;
  now: Date;
  fetch?: typeof fetch;
}

function groupLineReceipt(row: GroupLineRow) {
  return {
    familyId: row.familyId,
    parentUserId: row.parentUserId,
    logicalKey: row.dedupeKey,
    channel: 'imessage',
    category: 'reply',
    templateKey: row.templateKey,
    providerChatId: row.chatId,
    now: row.now,
    recordBody: null,
    surface: 'group_line',
  } as const;
}

function groupLineSend(database: Database, row: GroupLineRow, text: string) {
  return {
    final: true,
    pager: failurePageOpsPager(() => database),
    send: async (sendKey: string) => {
      const sent = await sendLinqChatMessage({
        chatId: row.chatId,
        text,
        sendKey,
        fetch: row.fetch,
      });
      return { providerMessageId: sent.providerMessageId, chatId: row.chatId };
    },
  };
}

function groupLineOutcome(result: ParentSendResult): 'sent' | 'already_sent' | 'not_sent' {
  if (result.outcome === 'sent' || result.outcome === 'already_sent') return result.outcome;
  return 'not_sent';
}

async function deliverGroupLine(
  database: Database,
  input: GroupLineRow & { text: string | null },
): Promise<'sent' | 'already_sent' | 'not_sent'> {
  if (!input.text) return 'not_sent';
  return groupLineOutcome(
    await deliverParentText(database, {
      ...groupLineReceipt(input),
      ...groupLineSend(database, input, input.text),
    }),
  );
}

async function sendLine(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    chatId: string;
    text: string | null;
    templateKey: string;
    dedupeKey: string;
    now: Date;
    fetch?: typeof fetch;
  },
): Promise<'sent' | 'already_sent' | 'not_sent'> {
  if (!input.text) {
    console.info(
      { familyId: input.familyId, templateKey: input.templateKey, reason: 'model_unreachable' },
      'linq group coparent: spoken line unreachable',
    );
    return 'not_sent';
  }
  if (parentSendReceiptEnabled()) return deliverGroupLine(database, input);
  const [claimed] = await database
    .insert(schema.channelMessages)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channel: 'imessage',
      direction: 'out',
      category: 'reply',
      templateKey: input.templateKey,
      dedupeKey: input.dedupeKey,
      providerChatId: input.chatId,
      status: acceptedStatus('imessage'),
      sentAt: input.now,
    })
    .onConflictDoNothing()
    .returning({ id: schema.channelMessages.id });
  if (!claimed) return 'already_sent';
  try {
    const sent = await sendLinqChatMessage({
      chatId: input.chatId,
      text: input.text,
      fetch: input.fetch,
    });
    await database
      .update(schema.channelMessages)
      .set({ providerMessageId: sent.providerMessageId })
      .where(eq(schema.channelMessages.id, claimed.id));
    await database.insert(schema.auditLog).values({
      familyId: input.familyId,
      actor: input.parentUserId,
      actionTaken: 'sms_reply_sent',
      targetTable: 'channel_messages',
      targetId: claimed.id,
    });
    return 'sent';
  } catch (err) {
    const code = err instanceof LinqSendError ? err.code : 'unknown';
    await database
      .update(schema.channelMessages)
      .set({ status: 'failed', errorCode: code })
      .where(eq(schema.channelMessages.id, claimed.id));
    console.warn({ familyId: input.familyId, code }, 'linq group coparent: the line did not land');
    return 'not_sent';
  }
}
