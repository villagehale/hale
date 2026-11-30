import type { Database } from '@hale/db';
import { withLlmContext } from '~/lib/analytics/llm-trace';
import { healthLineFacts } from '~/lib/channel/health-line';
import {
  linqRefusedForCertain,
  outboundChatConfigured,
  sendLinqChatMessage,
} from '~/lib/channel/outbound-transport';
import { type CrisisKind, deliverCrisisReply } from '~/lib/channel/voice/said-line';
import { failurePageCrisisPager, pageOps } from '~/lib/monitoring/failure-page';
import { RATE_LIMITS } from '~/lib/rate-limit/config';
import type { IntakeAnswerComposer } from './answer';
import {
  emailHandleHash,
  handleIsStopped,
  planHandleReply,
  releaseAsk,
  reopenHandle,
  settleAsk,
  stopHandle,
} from './email-handle-store';
import {
  type EmailHandleAnswer,
  type EmailHandleDraftReason,
  type EmailHandleVoice,
  sharedEmailHandleVoice,
} from './email-handle-voice';
import { IDENTITY_FACTS } from './identity-challenge';
import type { Inbound, IntakeDeps } from './machine';
import {
  type OptOutReading,
  isCrisisReading,
  isIdentityReading,
  readTurnOnce,
  sharedOptOutReader,
} from './opt-out-reader';
import {
  completeOwnedTurn,
  ownIntakeTurn,
  ownedTurnStaleBefore,
  ownedTurnState,
  releaseOwnedTurn,
} from './turn-claim';

/**
 * VIL-777 · a 1:1 iMessage text whose sender is an Apple ID email and not a phone number.
 *
 * Every other turn is keyed by a phone, so this sender has nothing to be looked up by and
 * used to get no reply. It gets one: the model answers what they asked, and once asks for
 * their number and says that a message from that phone is what Hale can act on. A number
 * typed here proves nothing, so nothing is looked up, linked, read or created from it, and
 * nothing is ever sent to it. Every reply goes into the chat the text came from.
 *
 * A text is one turn by its provider id, and its reply's Linq key is that id, so a turn
 * that runs again cannot send twice. A turn that sent nothing gives its claim back and
 * asks Linq to deliver the text again.
 */

const EMAIL_HANDLE_ROUTE = 'email-handle-inbound';

export interface EmailHandlePorts {
  voice: EmailHandleVoice;
  send: (input: { chatId: string; text: string; sendKey: string }) => Promise<unknown>;
}

/** Why a text that is owed a reply got none. Closed words: never the sender or the text. */
export type EmailHandleUnsent =
  | EmailHandleDraftReason
  | 'opt_out_unread'
  | 'answer_failed'
  | 'crisis_unwritten'
  | 'send_refused'
  | 'send_unconfirmed';

export type EmailHandleOutcome =
  | { status: 'email_handle_replied'; asked: boolean }
  | { status: 'email_handle_crisis_replied' }
  /** Nothing went out, and Linq is asked to deliver this text again. */
  | { status: 'email_handle_unsent'; reason: EmailHandleUnsent }
  /** Another delivery of this text is still running. Linq is asked to come back. */
  | { status: 'email_handle_running' }
  | { status: 'stopped' | 'restarted'; ack: 'sent' | 'voice_unsent' }
  | { status: 'rate_limited' }
  | { status: 'duplicate' };

/** This handle said stop, and has not asked to start again. */
interface OptedOut {
  status: 'ignored';
  reason: 'opted_out';
}

interface EmailTurn {
  database: Database;
  inbound: Inbound;
  chatId: string;
  handleHash: string;
  deps: IntakeDeps;
  ports: EmailHandlePorts;
  now: Date;
}

/** The whole turn runs with its model calls' content kept out of the trace: the words are
 * those of someone Hale does not know, and may hold their number. */
export function handleEmailHandleTurn(
  database: Database,
  inbound: Inbound & { chatId: string },
  deps: IntakeDeps,
): Promise<EmailHandleOutcome | OptedOut> {
  const turn: EmailTurn = {
    database,
    inbound,
    chatId: inbound.chatId,
    handleHash: emailHandleHash(inbound.from),
    deps,
    ports: {
      voice: deps.emailHandle?.voice ?? sharedEmailHandleVoice(),
      send: deps.emailHandle?.send ?? ((input) => sendLinqChatMessage(input)),
    },
    // Not the text's own time: a redelivery carries that unchanged, and a dead turn's age
    // is measured against the clock.
    now: deps.now ?? new Date(),
  };
  return withLlmContext({ omitContent: true }, () => runEmailTurn(turn));
}

async function runEmailTurn(turn: EmailTurn): Promise<EmailHandleOutcome | OptedOut> {
  const { database, inbound, deps, handleHash, now } = turn;
  const earlier = await ownedTurnState(database, inbound.providerId, now);
  if (earlier === 'completed') return { status: 'duplicate' };
  // Another delivery read this text and found no stop in it, so it needs no second read.
  if (earlier === 'running') return { status: 'email_handle_running' };

  const { allowed } = await deps.limiter.check(
    handleHash,
    EMAIL_HANDLE_ROUTE,
    RATE_LIMITS[EMAIL_HANDLE_ROUTE],
  );

  // Read before anything is claimed, and over the limit too: a stop is never throttled away.
  const reading = await readTurnOnce(deps.optOutReader ?? sharedOptOutReader(), inbound, {
    text: inbound.body,
    language: null,
    region: null,
  });
  const hasWords = inbound.body.trim().length > 0;
  if (hasWords && reading === null) return unsent(turn, 'opt_out_unread');
  if (reading?.intent === 'stop') {
    await stopHandle(database, handleHash, now);
    return { status: 'stopped', ack: await confirm(turn, reading.confirmation) };
  }
  if (!allowed) return { status: 'rate_limited' };
  if (reading?.intent === 'start' && (await reopenHandle(database, handleHash, now))) {
    return { status: 'restarted', ack: await confirm(turn, reading.confirmation) };
  }
  if (await handleIsStopped(database, handleHash))
    return { status: 'ignored', reason: 'opted_out' };

  const claim = await ownIntakeTurn(database, inbound.providerId, now);
  if (claim.status === 'completed') return { status: 'duplicate' };
  if (claim.status === 'running') return { status: 'email_handle_running' };
  const { token } = claim;
  let outcome: EmailHandleOutcome | OptedOut;
  try {
    outcome = isCrisisReading(reading)
      ? await replyToCrisis(turn, token, reading)
      : await reply(turn, token, reading);
  } catch (err) {
    await giveBack(turn, token);
    throw err;
  }
  if (outcome.status === 'email_handle_unsent') await giveBack(turn, token);
  return outcome;
}

async function reply(
  turn: EmailTurn,
  token: string,
  reading: OptOutReading | null,
): Promise<EmailHandleOutcome | OptedOut> {
  const { database, inbound, deps, handleHash, now } = turn;
  const plan = await planHandleReply(database, {
    handleHash,
    providerId: inbound.providerId,
    now,
    staleBefore: ownedTurnStaleBefore(now),
  });

  const answer = await answerTo(turn, reading, deps.answerComposer);
  if (answer.status === 'crisis') {
    // The answer model saw a crisis the reader did not: no situation or who was read.
    return replyToCrisis(turn, token, { intent: 'crisis_mental', language: answer.language });
  }
  if (answer.status === 'failed') return unsent(turn, 'answer_failed');
  const written = await turn.ports.voice.write({
    parentWords: inbound.body,
    language: reading?.language ?? null,
    first: plan.first,
    ask: plan.ask,
    answer: answer.answer,
  });
  if (written.status === 'unwritten') return unsent(turn, written.reason);

  if (await handleIsStopped(database, handleHash)) return endStopped(turn, token);
  const failed = await trySend(turn, written.text, inbound.providerId);
  if (failed) return unsent(turn, failed);
  await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    await settleAsk(tx, { handleHash, providerId: inbound.providerId, now });
    await completeOwnedTurn(tx, token, now);
  });
  return { status: 'email_handle_replied', asked: plan.ask };
}

type Answer =
  | { status: 'ready'; answer: EmailHandleAnswer }
  | { status: 'crisis'; language: OptOutReading['language'] }
  | { status: 'failed' };

/** What they asked, answered by the lanes that answer a phone's text, as a fact. */
async function answerTo(
  turn: EmailTurn,
  reading: OptOutReading | null,
  composer: IntakeAnswerComposer,
): Promise<Answer> {
  const ready = (answer: EmailHandleAnswer): Answer => ({ status: 'ready', answer });
  const language = reading?.language ?? null;
  if (turn.inbound.body.trim().length === 0) return ready({ state: 'nothing_asked' });
  if (isIdentityReading(reading)) {
    return ready({
      state: 'identity',
      facts: { ...IDENTITY_FACTS, howThisThreadStarted: 'they wrote to Hale first' },
      mustInclude: [IDENTITY_FACTS.website, IDENTITY_FACTS.contactEmail],
    });
  }
  const outcome = await composer.compose({
    parentWords: turn.inbound.body,
    pendingAsk: '',
    children: [],
    language,
    answerOnly: true,
  });
  switch (outcome.status) {
    case 'answered':
      return ready({ state: 'answered', answer: outcome.body.trim() });
    case 'nothing_to_answer':
      return ready({ state: 'nothing_asked' });
    case 'mental_crisis':
      return { status: 'crisis', language };
    case 'safety': {
      const health = healthLineFacts(null);
      return ready({ state: 'health', facts: health.facts, mustInclude: health.mustInclude });
    }
    case 'unavailable':
      switch (outcome.reason) {
        case 'not_posted':
        case 'no_source':
        case 'cheer_up':
          return ready({ state: outcome.reason });
        case 'unusable':
          return ready({ state: 'could_not_answer' });
        case 'model_failed':
        case 'skill_unavailable':
          return { status: 'failed' };
      }
  }
}

/** The crisis reply alone: nothing about a number beside it. */
async function replyToCrisis(
  turn: EmailTurn,
  token: string,
  reading: Pick<OptOutReading, 'language' | 'situation' | 'who'> & {
    intent: 'crisis_emergency' | 'crisis_mental';
  },
): Promise<EmailHandleOutcome | OptedOut> {
  const { database, deps, inbound, now } = turn;
  const kind: CrisisKind = reading.intent === 'crisis_emergency' ? 'emergency' : 'mental';
  const crisis = await deliverCrisisReply({
    kind,
    language: reading.language ?? null,
    region: null,
    situation: reading.situation ?? null,
    who: reading.who ?? null,
    where: 'email handle crisis',
    inboundId: inbound.providerId,
    familyId: null,
    parentUserId: null,
    pager: deps.crisisPager ?? failurePageCrisisPager(database),
    writer: deps.saidLine,
  });
  if (crisis.status !== 'sent') return unsent(turn, 'crisis_unwritten');
  const failed = await trySend(turn, crisis.body, inbound.providerId);
  if (failed) return unsent(turn, failed);
  await releaseAsk(database, { handleHash: turn.handleHash, providerId: inbound.providerId });
  await completeOwnedTurn(database, token, now);
  return { status: 'email_handle_crisis_replied' };
}

/** They said stop while this reply was being written. It is not sent, and not owed. */
async function endStopped(turn: EmailTurn, token: string): Promise<OptedOut> {
  const { database, handleHash, inbound, now } = turn;
  await releaseAsk(database, { handleHash, providerId: inbound.providerId });
  await completeOwnedTurn(database, token, now);
  return { status: 'ignored', reason: 'opted_out' };
}

/** The reader's own confirmation of a stop or a start. An empty one sends nothing. */
async function confirm(turn: EmailTurn, confirmation: string): Promise<'sent' | 'voice_unsent'> {
  if (confirmation.length === 0) return 'voice_unsent';
  const failed = await trySend(turn, confirmation, `${turn.inbound.providerId}:confirm`);
  if (failed) await unsent(turn, failed);
  return failed ? 'voice_unsent' : 'sent';
}

/** Null: Linq took it. The key names the text being answered, so a second try is the same send. */
async function trySend(
  turn: EmailTurn,
  text: string,
  key: string,
): Promise<'send_refused' | 'send_unconfirmed' | null> {
  await turn.deps.stopTyping?.();
  try {
    await turn.ports.send({ chatId: turn.chatId, text, sendKey: `email-handle:${key}` });
    return null;
  } catch (err) {
    // The error's name only: a provider error can carry the request back (rule #1).
    console.error(
      { err: err instanceof Error ? err.name : 'unknown', configured: outboundChatConfigured() },
      'email handle: reply not accepted',
    );
    return linqRefusedForCertain(err) ? 'send_refused' : 'send_unconfirmed';
  }
}

/** Names the silence and pages #ops. The opt-out reader and the crisis writer page their own. */
async function unsent(turn: EmailTurn, reason: EmailHandleUnsent): Promise<EmailHandleOutcome> {
  if (reason !== 'opt_out_unread' && reason !== 'crisis_unwritten') {
    await pageOps(turn.database, { site: 'email_handle_unsent', facts: { reason } });
  }
  return { status: 'email_handle_unsent', reason };
}

async function giveBack(turn: EmailTurn, token: string): Promise<void> {
  await releaseAsk(turn.database, {
    handleHash: turn.handleHash,
    providerId: turn.inbound.providerId,
  });
  await releaseOwnedTurn(turn.database, token);
}
