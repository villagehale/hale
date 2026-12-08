import { type Database, schema } from '@hale/db';
import { asc, eq } from 'drizzle-orm';
import { withLlmContext } from '~/lib/analytics/llm-trace';
import { splitBlankLineBubbles } from '~/lib/channel/blank-line-bubbles';
import { healthLineFacts } from '~/lib/channel/health-line';
import {
  linqRefusedForCertain,
  outboundChatConfigured,
  sendLinqChatMessage,
} from '~/lib/channel/outbound-transport';
import { previewGroupCaptureOpen } from '~/lib/channel/preview-linq-capture';
import {
  type CrisisKind,
  deliverCrisisReply,
  logCrisisUnanswered,
} from '~/lib/channel/voice/said-line';
import { failurePageCrisisPager, pageOps } from '~/lib/monitoring/failure-page';
import { RATE_LIMITS } from '~/lib/rate-limit/config';
import type { IntakeAnswerComposer } from './answer';
import {
  chatIsOnRecord,
  emailHandleHash,
  handleIsStopped,
  planHandleReply,
  releaseOwed,
  reopenHandle,
  settleAsk,
  stopHandle,
} from './email-handle-store';
import {
  type EmailHandleAnswer,
  type EmailHandleUnwrittenReason,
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
 * used to get no reply. It gets one: the model answers what they asked, in short
 * bubbles, and says that a text from their own mobile is what Hale can act on. It
 * never asks them to type a number. A number typed here proves nothing, so nothing
 * is looked up, linked, read or created from it, and nothing is ever sent to it.
 * Every reply goes into the chat the text came from.
 *
 * A text is one turn by its provider id, and its reply's Linq key is that id, so a turn
 * that runs again cannot send twice. A turn that sent nothing gives its claim back and
 * asks Linq to deliver the text again.
 *
 * A chat Hale holds already is not a first text, and may be someone else's thread: there
 * nothing is sent or changed. Only the opt-out read runs in it, so that a stop is on the
 * handle's row and a stop or a crisis is paged.
 *
 * A stop covers this address only, and its confirmation says so, once. A stop stands unless
 * a start sent after it has been heard.
 */

const EMAIL_HANDLE_ROUTE = 'email-handle-inbound';

export interface EmailHandlePorts {
  voice: EmailHandleVoice;
  send: (input: { chatId: string; text: string; sendKey: string }) => Promise<unknown>;
}

/** Why a text that is owed a reply got none. Closed words: never the sender or the text. */
export type EmailHandleUnsent =
  | EmailHandleUnwrittenReason
  | 'answer_failed'
  | 'crisis_unwritten'
  | 'stop_known_chat'
  | 'send_refused'
  | 'send_unconfirmed';

export type EmailHandleOutcome =
  | { status: 'email_handle_replied'; asked: boolean }
  | { status: 'email_handle_crisis_replied' }
  /** Nothing went out, and Linq is asked to deliver this text again. */
  | { status: 'email_handle_unsent'; reason: EmailHandleUnsent }
  /** Another delivery of this text is still running. Linq is asked to come back. */
  | { status: 'email_handle_running' }
  | { status: 'stopped'; ack: 'sent' | 'voice_unsent' }
  | { status: 'rate_limited' }
  | { status: 'duplicate' };

interface Ignored {
  status: 'ignored';
  reason: 'opted_out' | 'email_handle_known_chat';
}

/** This handle said stop and has not started again. */
const OPTED_OUT: Ignored = { status: 'ignored', reason: 'opted_out' };
/** Hale holds this chat already. */
const KNOWN_CHAT: Ignored = { status: 'ignored', reason: 'email_handle_known_chat' };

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
): Promise<EmailHandleOutcome | Ignored> {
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

async function runEmailTurn(turn: EmailTurn): Promise<EmailHandleOutcome | Ignored> {
  const { database, inbound, deps, handleHash, now } = turn;
  const earlier = await ownedTurnState(database, inbound.providerId, now);
  if (earlier === 'completed') return { status: 'duplicate' };
  // Another delivery read this text. A stop in it was recorded before its claim was taken.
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
  if (reading?.intent === 'stop') return stop(turn, reading, allowed);
  if (!allowed) return { status: 'rate_limited' };
  if (await chatIsOnRecord(database, turn.chatId)) {
    if (isCrisisReading(reading)) await pageCrisis(turn, reading);
    return KNOWN_CHAT;
  }
  // A start with no time of its own cannot be shown to be newer than the stop.
  const restarted =
    reading?.intent === 'start' &&
    inbound.sentAt != null &&
    (await reopenHandle(database, { handleHash, saidAt: inbound.sentAt, now }));
  if (await handleIsStopped(database, handleHash)) return OPTED_OUT;

  return claimed(turn, (token) =>
    isCrisisReading(reading)
      ? replyToCrisis(turn, token, reading)
      : reply(turn, token, reading, restarted),
  );
}

/** Run the work under this text's claim. Work that sent nothing gives the claim back. */
async function claimed(
  turn: EmailTurn,
  work: (token: string) => Promise<EmailHandleOutcome | Ignored>,
): Promise<EmailHandleOutcome | Ignored> {
  const { database, inbound, now } = turn;
  const claim = await ownIntakeTurn(database, inbound.providerId, now);
  if (claim.status === 'completed') return { status: 'duplicate' };
  if (claim.status === 'running') return { status: 'email_handle_running' };
  const { token } = claim;
  let outcome: EmailHandleOutcome | Ignored;
  try {
    outcome = await work(token);
  } catch (err) {
    await giveBack(turn, token);
    throw err;
  }
  if (outcome.status === 'email_handle_unsent') await giveBack(turn, token);
  return outcome;
}

/**
 * The stop is on the record before anything else is read, claimed or written, so nothing
 * that fails after it can undo it. Only its confirmation is the claimed turn's.
 */
async function stop(
  turn: EmailTurn,
  reading: OptOutReading,
  allowed: boolean,
): Promise<EmailHandleOutcome | Ignored> {
  const { database, inbound, handleHash, now } = turn;
  const link = await stopHandle(database, {
    handleHash,
    providerId: inbound.providerId,
    saidAt: inbound.sentAt ?? inbound.receivedAt,
    now,
  });
  if (await chatIsOnRecord(database, turn.chatId)) {
    return claimed(turn, (token) => pageStop(turn, token, link.id));
  }
  if (link.state !== 'stopped') return { status: 'duplicate' };
  return claimed(turn, async (token) => {
    if (!allowed) return end(turn, token, { status: 'rate_limited' });
    if (!link.owed) return end(turn, token, OPTED_OUT);
    const written = await turn.ports.voice.write({
      parentWords: inbound.body,
      language: reading.language ?? null,
      first: false,
      ask: false,
      answer: { state: 'stop' },
    });
    // They asked to start again while it was being written: it would not be true any more.
    if (!(await handleIsStopped(database, handleHash))) {
      return end(turn, token, { status: 'duplicate' });
    }
    const sent = written.status === 'written' ? await trySend(turn, written.text) : written.reason;
    if (sent === 'known_chat') return pageStop(turn, token, link.id);
    if (sent !== 'sent') await unsent(turn, sent);
    return end(turn, token, { status: 'stopped', ack: sent === 'sent' ? 'sent' : 'voice_unsent' });
  });
}

/** A stop in a chat Hale holds already. Whose thread it is, and whether they meant the phone
 * in it, is for a person to look at: the page names the handle's row and nothing else. */
async function pageStop(
  turn: EmailTurn,
  token: string,
  ref: string,
): Promise<EmailHandleOutcome | Ignored> {
  const reason = 'stop_known_chat';
  const page = await pageOps(turn.database, {
    site: 'email_handle_unsent',
    ref,
    facts: { reason },
  });
  return page === 'page_failed'
    ? { status: 'email_handle_unsent', reason }
    : end(turn, token, KNOWN_CHAT);
}

async function reply(
  turn: EmailTurn,
  token: string,
  reading: OptOutReading | null,
  restarted: boolean,
): Promise<EmailHandleOutcome | Ignored> {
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
  const back = restarted && answer.answer.state === 'nothing_asked';
  const earlier = await earlierParentWords(database, turn.chatId, inbound.providerId);
  const written = await turn.ports.voice.write({
    parentWords: inbound.body,
    ...(earlier ? { earlierParentWords: earlier } : {}),
    language: reading?.language ?? null,
    first: plan.first,
    ask: plan.ask,
    answer: back ? { state: 'restarted' } : answer.answer,
  });
  if (written.status === 'unwritten') return unsent(turn, written.reason);

  // They said stop while it was being written: it is not sent, and not owed.
  if (await handleIsStopped(database, handleHash)) return end(turn, token, OPTED_OUT);
  const sent = await trySend(turn, written.text);
  if (sent === 'known_chat') return end(turn, token, KNOWN_CHAT);
  if (sent !== 'sent') return unsent(turn, sent);
  await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    await settleAsk(tx, { handleHash, providerId: inbound.providerId, now });
    // A failed opt-out read still gets this reply. The claim is given back, so a later
    // delivery of the same text is read again: the send key is this text's, so that
    // delivery does not send a second reply. A real read is what opts out (VIL-931).
    if (reading === null) await releaseOwnedTurn(tx, token);
    else await completeOwnedTurn(tx, token, now);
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

type CrisisReading = Pick<OptOutReading, 'language' | 'situation' | 'who'> & {
  intent: 'crisis_emergency' | 'crisis_mental';
};

function crisisKind({ intent }: CrisisReading): CrisisKind {
  return intent === 'crisis_emergency' ? 'emergency' : 'mental';
}

/** The crisis reply alone: nothing about a number beside it. */
async function replyToCrisis(
  turn: EmailTurn,
  token: string,
  reading: CrisisReading,
): Promise<EmailHandleOutcome | Ignored> {
  const { database, deps, inbound } = turn;
  const crisis = await deliverCrisisReply({
    kind: crisisKind(reading),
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
  const sent = await trySend(turn, crisis.body);
  if (sent === 'known_chat') {
    await pageCrisis(turn, reading);
    return end(turn, token, KNOWN_CHAT);
  }
  if (sent !== 'sent') return unsent(turn, sent);
  return end(turn, token, { status: 'email_handle_crisis_replied' });
}

/** A crisis in a chat Hale holds already: the crisis page, which needs no family and no
 * phone, and is one per text and retried by its sweep. */
async function pageCrisis(turn: EmailTurn, reading: CrisisReading): Promise<void> {
  await logCrisisUnanswered(turn.deps.crisisPager ?? failurePageCrisisPager(turn.database), {
    kind: crisisKind(reading),
    where: 'email handle known chat',
    reason: 'known_chat',
    writes: 0,
    inboundId: turn.inbound.providerId,
    familyId: null,
    parentUserId: null,
  });
}

/** This text is finished, and nothing more of it is owed. */
async function end<T extends EmailHandleOutcome | Ignored>(
  turn: EmailTurn,
  token: string,
  outcome: T,
): Promise<T> {
  const { database, handleHash, inbound, now } = turn;
  await releaseOwed(database, { handleHash, providerId: inbound.providerId });
  await completeOwnedTurn(database, token, now);
  return outcome;
}

/**
 * Parent texts already recorded for this chat, other than this one. The preview door
 * records them before the reply is written. A real Linq chat has no such row, so this
 * is empty and the reply does not invent a request. The words are not logged.
 *
 * Production does not query the preview table. The door that writes it is closed there.
 */
export function parentTextsBefore(
  rows: readonly { path: string; body: unknown }[],
  currentProviderId: string,
): string {
  const texts: string[] = [];
  for (const row of rows) {
    if (row.path !== '/preview/inbound') continue;
    if (typeof row.body !== 'object' || row.body === null) continue;
    const body = row.body as { messageId?: unknown; text?: unknown };
    if (body.messageId === currentProviderId) continue;
    if (typeof body.text !== 'string') continue;
    const text = body.text.trim();
    if (text) texts.push(text);
  }
  return texts.slice(-3).join('\n');
}

async function earlierParentWords(
  database: Database,
  chatId: string,
  currentProviderId: string,
): Promise<string> {
  if (!previewGroupCaptureOpen()) return '';
  try {
    const rows = await database
      .select({
        path: schema.previewCapturedLinqCalls.path,
        body: schema.previewCapturedLinqCalls.body,
      })
      .from(schema.previewCapturedLinqCalls)
      .where(eq(schema.previewCapturedLinqCalls.chatId, chatId))
      .orderBy(asc(schema.previewCapturedLinqCalls.capturedAt));
    return parentTextsBefore(rows, currentProviderId);
  } catch (err) {
    console.error(
      { err: err instanceof Error ? err.name : 'unknown' },
      'email handle: earlier texts not read',
    );
    return '';
  }
}

/** Anything but `sent`: Linq did not take it. The key names the text being answered, so a
 * second try is the same send. A blank line is its own bubble; the first keeps this key. */
async function trySend(
  turn: EmailTurn,
  text: string,
): Promise<'sent' | 'known_chat' | 'send_refused' | 'send_unconfirmed'> {
  if (await chatIsOnRecord(turn.database, turn.chatId)) return 'known_chat';
  await turn.deps.stopTyping?.();
  const bubbles = splitBlankLineBubbles(text);
  const parts = bubbles.length > 0 ? bubbles : [text];
  try {
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index] ?? text;
      await turn.ports.send({
        chatId: turn.chatId,
        text: part,
        sendKey:
          index === 0
            ? `email-handle:${turn.inbound.providerId}`
            : `email-handle:${turn.inbound.providerId}:${index}`,
      });
    }
    return 'sent';
  } catch (err) {
    // The error's name only: a provider error can carry the request back (rule #1).
    console.error(
      { err: err instanceof Error ? err.name : 'unknown', configured: outboundChatConfigured() },
      'email handle: reply not accepted',
    );
    return linqRefusedForCertain(err) ? 'send_refused' : 'send_unconfirmed';
  }
}

/** Names the silence and pages #ops. The crisis writer pages its own. */
async function unsent(
  turn: EmailTurn,
  reason: Exclude<EmailHandleUnsent, 'stop_known_chat'>,
): Promise<EmailHandleOutcome> {
  if (reason !== 'crisis_unwritten') {
    await pageOps(turn.database, { site: 'email_handle_unsent', facts: { reason } });
  }
  return { status: 'email_handle_unsent', reason };
}

async function giveBack(turn: EmailTurn, token: string): Promise<void> {
  const { database, handleHash, inbound } = turn;
  // A stop that runs again still owes its confirmation.
  if (!(await handleIsStopped(database, handleHash))) {
    await releaseOwed(database, { handleHash, providerId: inbound.providerId });
  }
  await releaseOwnedTurn(database, token);
}
