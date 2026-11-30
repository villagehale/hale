import type { Database } from '@hale/db';
import { withLlmContext } from '~/lib/analytics/llm-trace';
import { healthLineFacts } from '~/lib/channel/health-line';
import {
  linqRefusedForCertain,
  outboundChatConfigured,
  sendLinqChatMessage,
} from '~/lib/channel/outbound-transport';
import { type CrisisKind, deliverCrisisReply } from '~/lib/channel/voice/said-line';
import { decryptString } from '~/lib/crypto/string-cipher';
import { failurePageCrisisPager, pageOps } from '~/lib/monitoring/failure-page';
import { RATE_LIMITS } from '~/lib/rate-limit/config';
import type { IntakeAnswerComposer } from './answer';
import {
  type ChatPhone,
  chatIsStopped,
  claimStopConfirmation,
  emailHandleHash,
  handleIsStopped,
  heldLastStoppedAt,
  phonesOfChat,
  planHandleReply,
  releaseAsk,
  reopenHandle,
  settleAsk,
  settleStopConfirmation,
  stopHandle,
} from './email-handle-store';
import {
  type EmailHandleAnswer,
  type EmailHandleDraftReason,
  type EmailHandleVoice,
  sharedEmailHandleVoice,
} from './email-handle-voice';
import { IDENTITY_FACTS } from './identity-challenge';
import { type Inbound, type IntakeDeps, handleStop, writeChannelMessage } from './machine';
import { holdSender, releaseHeldMessage } from './opt-out-hold';
import {
  type OptOutReading,
  isCrisisReading,
  isIdentityReading,
  readTurnOnce,
  sharedOptOutReader,
} from './opt-out-reader';
import { loadOpenSession } from './session';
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
 * used to get no reply. It gets one: the model answers what they asked, asks for their
 * number (and not again for a day), and says that a message from that phone is what Hale
 * can act on. A number typed here proves nothing, so nothing is looked up, linked, read or
 * created from it, and nothing is ever sent to it. Every reply goes into the chat the text
 * came from.
 *
 * A text is one turn by its provider id, and its reply's Linq key is that id, so a turn
 * that runs again cannot send twice. A turn that sent nothing gives its claim back and
 * asks Linq to deliver the text again.
 *
 * A stop covers this address, and the phone too when that phone itself has written in this
 * chat (email-handle-store.ts `phonesOfChat`). Its confirmation says which, once. Of a stop
 * and a start the one sent later stands, whatever order they are delivered in.
 */

const EMAIL_HANDLE_ROUTE = 'email-handle-inbound';

export interface EmailHandlePorts {
  voice: EmailHandleVoice;
  send: (input: {
    chatId: string;
    text: string;
    sendKey: string;
  }) => Promise<{ providerMessageId: string }>;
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
  | { status: 'stopped'; ack: 'sent' | 'voice_unsent' }
  | { status: 'rate_limited' }
  | { status: 'duplicate' };

/** This handle, or the phone this chat belongs to, said stop and has not started again. */
interface OptedOut {
  status: 'ignored';
  reason: 'opted_out';
}

const OPTED_OUT: OptedOut = { status: 'ignored', reason: 'opted_out' };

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
  const hasWords = inbound.body.trim().length > 0;
  if (hasWords && reading === null) {
    await holdPhones(turn);
    return unsent(turn, 'opt_out_unread');
  }
  if (reading?.intent === 'stop') return stop(turn, reading, allowed);
  await releaseHeldMessage(database, inbound.providerId);
  if (!allowed) return { status: 'rate_limited' };
  if (chatIsStopped(await phonesOfChat(database, turn.chatId))) return OPTED_OUT;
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
  work: (token: string) => Promise<EmailHandleOutcome | OptedOut>,
): Promise<EmailHandleOutcome | OptedOut> {
  const { database, inbound, now } = turn;
  const claim = await ownIntakeTurn(database, inbound.providerId, now);
  if (claim.status === 'completed') return { status: 'duplicate' };
  if (claim.status === 'running') return { status: 'email_handle_running' };
  const { token } = claim;
  let outcome: EmailHandleOutcome | OptedOut;
  try {
    outcome = await work(token);
  } catch (err) {
    await giveBack(turn, token);
    throw err;
  }
  if (outcome.status === 'email_handle_unsent') await giveBack(turn, token);
  return outcome;
}

/** A text the reader could not read may be a stop. Where this chat is a parent's 1:1, their
 * phone is held by that text as the phone path holds it, with its words on their ledger for
 * the sweep to read. The next read of it, here or there, lets it go. */
async function holdPhones(turn: EmailTurn): Promise<void> {
  const { database, inbound, chatId, now } = turn;
  for (const phone of await phonesOfChat(database, chatId)) {
    if (!phone.held || !phone.seated || phone.revokedAt !== null) continue;
    await database.transaction(async (rawTx) => {
      const tx = rawTx as unknown as Database;
      const hold = await holdSender(tx, {
        phoneHash: phone.phoneE164Hash,
        providerMessageId: inbound.providerId,
        now,
      });
      if (hold !== 'held') return;
      await writeChannelMessage(
        tx,
        { familyId: phone.familyId, parentUserId: phone.userId },
        {
          direction: 'in',
          body: inbound.body,
          providerId: inbound.providerId,
          at: inbound.receivedAt.toISOString(),
          channel: 'imessage',
          chatId,
        },
        now,
      );
    });
  }
}

/**
 * The stop is on the record before anything is claimed or written, so nothing that fails
 * after it can undo it. Only its confirmation is the claimed turn's, and only one is owed
 * until something more stops.
 */
async function stop(
  turn: EmailTurn,
  reading: OptOutReading,
  allowed: boolean,
): Promise<EmailHandleOutcome | OptedOut> {
  const { database, inbound, handleHash, now } = turn;
  const { providerId } = inbound;
  const saidAt = inbound.sentAt ?? inbound.receivedAt;
  await stopHandle(database, { handleHash, saidAt, now });
  if (!(await handleIsStopped(database, handleHash))) return { status: 'duplicate' };
  for (const phone of await phonesOfChat(database, turn.chatId)) {
    if (!phone.held || phone.revokedAt !== null) continue;
    // A consent given after this stop was sent is not what it stopped.
    if (phone.verifiedAt && phone.verifiedAt > saidAt) continue;
    await stopPhone(turn, phone);
  }
  await releaseHeldMessage(database, providerId);
  return claimed(turn, async (token) => {
    const phones = await phonesOfChat(database, turn.chatId);
    const owed =
      allowed &&
      (await claimStopConfirmation(database, {
        handleHash,
        providerId,
        now,
        staleBefore: ownedTurnStaleBefore(now),
        changedAt: heldLastStoppedAt(phones),
      }));
    if (!owed) {
      await completeOwnedTurn(database, token, now);
      return allowed ? OPTED_OUT : { status: 'rate_limited' };
    }
    const written = await turn.ports.voice.write({
      parentWords: inbound.body,
      language: reading.language ?? null,
      first: false,
      ask: false,
      answer: { state: 'stop', phoneToo: chatIsStopped(phones) },
    });
    const sent =
      written.status === 'written' ? await trySend(turn, written.text, providerId) : written.reason;
    if (typeof sent === 'string') await unsent(turn, sent);
    await database.transaction(async (rawTx) => {
      const tx = rawTx as unknown as Database;
      if (typeof sent === 'string') {
        await releaseAsk(tx, { handleHash, providerId });
      } else {
        await recordSend(tx, turn, phones, sent.providerMessageId);
        await settleStopConfirmation(tx, { handleHash, providerId, now });
      }
      await completeOwnedTurn(tx, token, now);
    });
    return { status: 'stopped', ack: typeof sent === 'string' ? 'voice_unsent' : 'sent' };
  });
}

/** Everything a stop from the phone itself would do, without its own confirmation. All of
 * it or none: a half of it would look done to the redelivery that has to finish it. */
async function stopPhone(turn: EmailTurn, phone: ChatPhone): Promise<void> {
  const { database, inbound, deps, now } = turn;
  const phoneE164 = decryptString(phone.phoneE164Encrypted);
  await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    const open = await loadOpenSession(tx, phoneE164);
    // handleStop stops whoever the session names. Only this phone's parent is to be stopped.
    const session = open?.userId && open.userId !== phone.userId ? null : open;
    await handleStop(tx, { phoneE164, inbound, session, now, providerAnswered: true }, deps);
  });
}

/** Where this chat is a parent's 1:1, a send Linq took is on their ledger and audit log,
 * without its words. Elsewhere there is no family to record it against. */
async function recordSend(
  tx: Database,
  turn: EmailTurn,
  phones: readonly ChatPhone[],
  providerId: string,
): Promise<void> {
  const owners = phones.filter(({ held, seated }) => held && seated);
  const live = owners.find(({ revokedAt }) => revokedAt === null);
  // A number given up and not stopped may be anyone's by now.
  const owner = live ?? (chatIsStopped(phones) ? owners[0] : undefined);
  if (!owner) return;
  await writeChannelMessage(
    tx,
    { familyId: owner.familyId, parentUserId: owner.userId },
    {
      direction: 'out',
      body: '',
      providerId,
      at: turn.now.toISOString(),
      channel: 'imessage',
      chatId: turn.chatId,
    },
    turn.now,
  );
}

async function reply(
  turn: EmailTurn,
  token: string,
  reading: OptOutReading | null,
  restarted: boolean,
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
  const back = restarted && answer.answer.state === 'nothing_asked';
  const written = await turn.ports.voice.write({
    parentWords: inbound.body,
    language: reading?.language ?? null,
    first: plan.first,
    ask: plan.ask,
    answer: back ? { state: 'restarted' } : answer.answer,
  });
  if (written.status === 'unwritten') return unsent(turn, written.reason);

  const phones = await phonesOfChat(database, turn.chatId);
  if (chatIsStopped(phones) || (await handleIsStopped(database, handleHash))) {
    return endStopped(turn, token);
  }
  const sent = await trySend(turn, written.text, inbound.providerId);
  if (typeof sent === 'string') return unsent(turn, sent);
  await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    await recordSend(tx, turn, phones, sent.providerMessageId);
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
  const sent = await trySend(turn, crisis.body, inbound.providerId);
  if (typeof sent === 'string') return unsent(turn, sent);
  const phones = await phonesOfChat(database, turn.chatId);
  await database.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    await recordSend(tx, turn, phones, sent.providerMessageId);
    await releaseAsk(tx, { handleHash: turn.handleHash, providerId: inbound.providerId });
    await completeOwnedTurn(tx, token, now);
  });
  return { status: 'email_handle_crisis_replied' };
}

/** They said stop while this reply was being written. It is not sent, and not owed. */
async function endStopped(turn: EmailTurn, token: string): Promise<OptedOut> {
  const { database, handleHash, inbound, now } = turn;
  await releaseAsk(database, { handleHash, providerId: inbound.providerId });
  await completeOwnedTurn(database, token, now);
  return OPTED_OUT;
}

/** A word: Linq did not take it. The key names the text being answered, so a second try is
 * the same send. */
async function trySend(
  turn: EmailTurn,
  text: string,
  key: string,
): Promise<{ providerMessageId: string } | 'send_refused' | 'send_unconfirmed'> {
  await turn.deps.stopTyping?.();
  try {
    return await turn.ports.send({
      chatId: turn.chatId,
      text,
      sendKey: `email-handle:${key}`,
    });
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
