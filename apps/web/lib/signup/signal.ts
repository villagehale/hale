import { type Database, schema } from '@hale/db';
import { and, eq, sql } from 'drizzle-orm';
import type { CountedInbound } from '~/lib/channel/inbound-outcome';
import type { ChannelTransport } from '~/lib/channel/intake/transport';
import { mapGroupHandlesToFamily } from '~/lib/channel/linq/group';
import type { LinqSignal } from '~/lib/channel/linq/payload';
import { lookupLinqPollOption } from '~/lib/channel/linq/poll';
import { armDelayedImessageTyping } from '~/lib/channel/linq/presence';
import { createOutboundTransport } from '~/lib/channel/outbound-transport';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { signupReactionDecision } from './approval';
import { type SignupApprovalAskWriter, createSignupApprovalAskWriter } from './approval-ask';
import type { BrowserUseSignupRunner } from './browser-use/runner';
import { deliverSignupBubbles } from './deliver-bubbles';
import { authorizedSignupEnabled } from './flag';
import { authorizedSignupHandler } from './handler';
import type { SignupOutcomeWriter } from './outcome-reply';
import { deliverSignupApprovalNote, signupPlanPrepDepsFromEnv } from './plan/notice';
import type { SignupRunResult } from './run';
import { loadOfferByAskProviderMessage, voidSignupApproval } from './store';
import type { SignupBrowser } from './types';

/**
 * VIL-927 · a Linq tapback or a signup poll vote, into the same authorize path
 * as a typed yes. A like or a love on a stored ask message is a yes. Anything
 * else on that message is not. A tapback on any other message returns null so
 * the door keeps its own handling.
 */

export interface SignupSignalPorts {
  outcomeWriter?: SignupOutcomeWriter;
  browser?: SignupBrowser | null;
  approvalAsk?: SignupApprovalAskWriter;
  /** True arms a typing indicator and stops it before the browser. Tests leave it off. */
  typing?: boolean;
  announce?: (bubbles: readonly string[]) => Promise<void>;
  /** Browser Use runner. Absent builds it from env when the flag is on. */
  browserUseSignup?: BrowserUseSignupRunner | null;
  /** Where the outcome and a price re-ask are sent. Absent uses the env transport. */
  transport?: ChannelTransport;
  log?: { info: (obj: object, msg?: string) => void; warn?: (obj: object, msg?: string) => void };
  countOutcome?: (...counted: CountedInbound) => Promise<void>;
}

function json(body: Record<string, unknown>): Response {
  return Response.json(body);
}

export async function considerSignupReaction(
  database: Database,
  signal: LinqSignal,
  now: Date,
  ports: SignupSignalPorts = {},
): Promise<Response | null> {
  if (signal.event !== 'reaction.added' && signal.event !== 'reaction.removed') return null;
  if (!signal.messageId) return null;
  const offer = await loadOfferByAskProviderMessage(database, signal.messageId);
  if (!offer) return null;
  if (!authorizedSignupEnabled(offer.familyId)) return null;
  const open = offer.sessions.filter((session) => !session.full).length;
  const decision = signupReactionDecision({
    event: signal.event,
    reactionType: signal.reactionType,
    onAsk: true,
    status: offer.status,
    proposedSessionId: offer.proposedSessionId,
    openSessionCount: open,
  });
  const log = ports.log ?? console;
  const count = ports.countOutcome ?? (async () => undefined);
  if (decision.action === 'ignore') {
    if (offer.status !== 'pending' && offer.status !== 'submitting') return null;
    await count('ignored', 'reaction');
    return json({ outcome: 'signup_reaction_ignored' });
  }
  const handle = signal.senderHandle ?? signal.actorHandle;
  if (!handle) {
    await count('ignored', 'reaction');
    return json({ outcome: 'signup_reaction_unmapped' });
  }
  const mapped = await mapGroupHandlesToFamily(database, { sender: handle, others: [] });
  if (mapped.status !== 'same_family' || mapped.familyId !== offer.familyId) {
    await count('ignored', 'reaction');
    return json({ outcome: 'signup_reaction_unmapped' });
  }
  // A reaction payload often does not say whether the chat is a group. The ask
  // was sent on one thread, and a tapback on it is that thread.
  const isGroup = signal.isGroup ?? offer.askedInGroup;
  const recorded = await recordSignupSignal(database, {
    familyId: offer.familyId,
    parentUserId: mapped.userId,
    providerMessageId: `signup-reaction:${signal.messageId}:${phoneBlindIndex(handle)}:${signal.reactionType ?? 'none'}:${signal.event}`,
    chatId: signal.chatId,
    isGroup,
    now,
  });
  if (!recorded) {
    await count('duplicate');
    return json({ outcome: 'duplicate' });
  }
  if (decision.action === 'void') {
    const voided = await voidSignupApproval(database, {
      offerId: offer.id,
      familyId: offer.familyId,
      now,
    });
    await count('intake');
    return json({ outcome: 'signup_approval_voided', voided });
  }
  const reading =
    decision.action === 'consent'
      ? { verdict: 'consent' as const, sessionId: decision.sessionId }
      : decision.action === 'decline'
        ? { verdict: 'decline' as const }
        : { verdict: 'unclear' as const, question: '' };
  const name = await approvingName(database, mapped.userId, offer.parentUserId);
  const typing =
    ports.typing === true && signal.chatId && decision.action === 'consent'
      ? armDelayedImessageTyping({
          channel: 'imessage',
          chatId: signal.chatId,
          log: {
            warn: (message?: unknown, ...rest: unknown[]) => {
              log.info({ message, rest }, 'signup approval: typing');
            },
          },
          delayMs: 0,
        })
      : null;
  try {
    const result = await authorizedSignupHandler({
      ...(ports.outcomeWriter ? { outcomeWriter: ports.outcomeWriter } : {}),
      ...(ports.browser !== undefined ? { browser: ports.browser } : {}),
      ...(ports.browserUseSignup !== undefined ? { browserUseSignup: ports.browserUseSignup } : {}),
      ...(ports.transport ? { transport: ports.transport } : {}),
      approvalAsk:
        ports.approvalAsk ?? createSignupApprovalAskWriter(() => resolveReplyClient(undefined)),
      announce:
        ports.announce ??
        (async (bubbles) => {
          const { transport } = signupPlanPrepDepsFromEnv(database);
          const sent = await deliverSignupApprovalNote(database, ports.transport ?? transport, {
            familyId: offer.familyId,
            parentUserId: mapped.userId,
            bubbles,
            dedupeKey: `signup-starting:${recorded}`,
            now,
            ...(signal.chatId && signal.messageId && !isGroup
              ? { replyIn: { chatId: signal.chatId, messageId: signal.messageId }, inGroup: false }
              : {}),
            ...(isGroup && signal.chatId ? { groupChatId: signal.chatId, inGroup: true } : {}),
          });
          if (sent !== 'sent') {
            log.info(
              { reason: 'starting_unsent', absent: sent === 'withheld' ? 'phone' : 'send' },
              'signup approval: the start line was not sent',
            );
          }
        }),
      ...(typing ? { quiet: () => typing.stop() } : {}),
    }).approveSignal(database, {
      familyId: offer.familyId,
      parentUserId: mapped.userId,
      body: '',
      inboundChannelMessageId: recorded,
      now,
      structuredReading: reading,
      askSurface: 'tapback',
      offerId: offer.id,
      ...(name ? { approvedByFirstName: name } : {}),
      existingThread: true,
      ...(signal.chatId && signal.messageId
        ? {
            replyTo: {
              chatId: signal.chatId,
              messageId: signal.messageId,
              isGroup,
            },
          }
        : {}),
    });
    await deliverRunOnThread(database, ports, {
      familyId: offer.familyId,
      parentUserId: mapped.userId,
      result,
      now,
      chatId: signal.chatId,
      messageId: signal.messageId,
      isGroup,
      dedupeKey: `signup-outcome:${recorded}`,
    });
    await count('intake');
    return json({ outcome: 'signup_reaction', result: result.outcome });
  } finally {
    await typing?.stop();
  }
}

/** A signup-session poll vote is the same yes. Any other poll is left to the door. */
export async function considerSignupPoll(
  database: Database,
  signal: LinqSignal,
  now: Date,
  ports: SignupSignalPorts = {},
): Promise<Response | null> {
  if (signal.event !== 'poll.vote.added' || !signal.optionId || !signal.senderHandle) return null;
  const option = await lookupLinqPollOption(database, signal.optionId);
  if (!option || option.pollKind !== 'signup_session' || !option.choiceValue) return null;
  if (!authorizedSignupEnabled(option.familyId)) return null;
  const mapped = await mapGroupHandlesToFamily(database, {
    sender: signal.senderHandle,
    others: [],
  });
  const count = ports.countOutcome ?? (async () => undefined);
  if (mapped.status !== 'same_family' || mapped.familyId !== option.familyId) {
    await count('ignored', 'poll_sender_unknown');
    return json({ outcome: 'signup_poll_unmapped' });
  }
  const offers = schema.authorizedSignupOffers;
  const rows = await database
    .select()
    .from(offers)
    .where(and(eq(offers.familyId, option.familyId), eq(offers.status, 'pending')));
  const sessionId = option.choiceValue;
  const matching = rows.filter((row) => row.sessions.some((session) => session.id === sessionId));
  if (matching.length !== 1) {
    await count('ignored', 'poll_vote');
    return json({ outcome: 'signup_poll_unmatched' });
  }
  const offer = matching[0];
  if (!offer) return null;
  const isGroup = signal.isGroup ?? offer.askedInGroup;
  const recorded = await recordSignupSignal(database, {
    familyId: offer.familyId,
    parentUserId: mapped.userId,
    providerMessageId: `signup-poll:${signal.optionId}:${phoneBlindIndex(signal.senderHandle)}`,
    chatId: signal.chatId,
    isGroup,
    now,
  });
  if (!recorded) {
    await count('duplicate');
    return json({ outcome: 'duplicate' });
  }
  const name = await approvingName(database, mapped.userId, offer.parentUserId);
  const result = await authorizedSignupHandler({
    ...(ports.outcomeWriter ? { outcomeWriter: ports.outcomeWriter } : {}),
    ...(ports.browser !== undefined ? { browser: ports.browser } : {}),
    ...(ports.browserUseSignup !== undefined ? { browserUseSignup: ports.browserUseSignup } : {}),
    ...(ports.transport ? { transport: ports.transport } : {}),
    approvalAsk:
      ports.approvalAsk ?? createSignupApprovalAskWriter(() => resolveReplyClient(undefined)),
    ...(ports.announce ? { announce: ports.announce } : {}),
  }).approveSignal(database, {
    familyId: offer.familyId,
    parentUserId: mapped.userId,
    body: option.text,
    inboundChannelMessageId: recorded,
    now,
    structuredReading: { verdict: 'consent', sessionId },
    askSurface: 'poll',
    offerId: offer.id,
    ...(name ? { approvedByFirstName: name } : {}),
    ...(signal.chatId && signal.messageId
      ? {
          replyTo: { chatId: signal.chatId, messageId: signal.messageId, isGroup },
        }
      : {}),
  });
  await deliverRunOnThread(database, ports, {
    familyId: offer.familyId,
    parentUserId: mapped.userId,
    result,
    now,
    chatId: signal.chatId,
    messageId: signal.messageId,
    isGroup,
    dedupeKey: `signup-outcome:${recorded}`,
  });
  await count('intake');
  return json({ outcome: 'signup_poll', result: result.outcome });
}

async function deliverRunOnThread(
  database: Database,
  ports: SignupSignalPorts,
  input: {
    familyId: string;
    parentUserId: string;
    result: SignupRunResult;
    now: Date;
    chatId: string | null;
    messageId: string | null;
    isGroup: boolean;
    dedupeKey: string;
  },
): Promise<void> {
  if (!input.result.deliverOnThread) return;
  const bubbles =
    input.result.replies && input.result.replies.length > 0
      ? input.result.replies
      : input.result.reply
        ? [input.result.reply]
        : [];
  if (bubbles.length === 0) {
    console.info(
      { reason: 'outcome_unsent', absent: 'reply' },
      'signup approval: the outcome was not sent',
    );
    return;
  }
  try {
    const transport = ports.transport ?? createOutboundTransport();
    const sent = await deliverSignupBubbles(database, transport, {
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      bubbles,
      dedupeKey: input.dedupeKey,
      now: input.now,
      stamp: input.result.stamp,
      inGroup: input.isGroup,
      ...(input.result.outcome === 'plan_approved' && input.result.offerId
        ? { approvedStartOfferId: input.result.offerId }
        : {}),
      ...(input.isGroup && input.chatId ? { groupChatId: input.chatId } : {}),
      ...(!input.isGroup && input.chatId && input.messageId
        ? { replyIn: { chatId: input.chatId, messageId: input.messageId } }
        : {}),
    });
    if (sent !== 'sent') {
      console.info(
        { reason: 'outcome_unsent', absent: sent === 'withheld' ? 'phone' : 'send' },
        'signup approval: the outcome was not sent',
      );
    }
  } catch (err) {
    console.info(
      { reason: 'outcome_unsent', detail: err instanceof Error ? err.name : 'unknown' },
      'signup approval: the outcome was not sent',
    );
  }
}

async function approvingName(
  database: Database,
  userId: string,
  offerParentUserId: string,
): Promise<string | null> {
  if (userId === offerParentUserId) return null;
  const [user] = await database
    .select({ name: schema.users.name })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  const name = user?.name?.trim() ?? '';
  if (!name) return null;
  const first = name.split(' ')[0] ?? '';
  return first.length > 0 ? first : null;
}

async function recordSignupSignal(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    providerMessageId: string;
    chatId: string | null;
    isGroup: boolean;
    now: Date;
  },
): Promise<string | null> {
  const [row] = await database
    .insert(schema.channelMessages)
    .values({
      familyId: input.familyId,
      parentUserId: input.parentUserId,
      channel: 'imessage',
      direction: 'in',
      category: 'reply',
      providerMessageId: input.providerMessageId,
      providerChatId: input.chatId,
      inGroup: input.isGroup,
      status: 'delivered',
      body: '',
      sentAt: input.now,
      handedOffAt: input.now,
    })
    .onConflictDoNothing({
      target: schema.channelMessages.providerMessageId,
      where: sql`${schema.channelMessages.direction} = 'in' AND ${schema.channelMessages.providerMessageId} IS NOT NULL`,
    })
    .returning({ id: schema.channelMessages.id });
  const id = row?.id;
  if (!id) return null;
  await database
    .insert(schema.channelTurnAnswerClaims)
    .values({ channelMessageId: id })
    .onConflictDoNothing({ target: schema.channelTurnAnswerClaims.channelMessageId });
  await database.insert(schema.auditLog).values({
    familyId: input.familyId,
    actor: input.parentUserId,
    actionTaken: 'sms_reply_received',
    targetTable: 'channel_messages',
    targetId: id,
  });
  return id;
}
