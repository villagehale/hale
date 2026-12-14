import type Anthropic from '@anthropic-ai/sdk';
import type { AgentClient } from '@hale/agent';
import type { Database } from '@hale/db';
import { type QueueCreateOptions, createQueueWithPolicy } from '@hale/tools-contracts';
import { createActivityFinder } from '~/lib/channel/activity/lane';
import { createAddThemYourselfVoice } from '~/lib/channel/caregiver/add-them-yourself';
import {
  CHANNEL_MESSAGE_RECEIVED_DLQ,
  CHANNEL_MESSAGE_RECEIVED_EXPIRE_SECONDS,
  CHANNEL_MESSAGE_RECEIVED_POLICY,
  CHANNEL_MESSAGE_RECEIVED_QUEUE,
  CHANNEL_MESSAGE_RECEIVED_RETRY,
} from '~/lib/channel/config';
import { createConsentAskWriter } from '~/lib/channel/consent-ask';
import { createConsentReader } from '~/lib/channel/consent-reply';
import {
  type DepartureNoticePorts,
  departureNoticeReaders,
} from '~/lib/channel/coparent/departure-notice';
import { createIdentityAskVoice } from '~/lib/channel/identity/ask-voice';
import type { ChannelMessageReceivedJob } from '~/lib/channel/inbound-route';
import { createIntakeAnswerComposer } from '~/lib/channel/intake/answer';
import { createIntakeExtractor } from '~/lib/channel/intake/extract';
import {
  createFriendVoiceComposer,
  readOnboardingFindCue,
} from '~/lib/channel/intake/friend-voice';
import { readIntakePhoto } from '~/lib/channel/intake/intake-photo';
import { intakeFriendRouteEnv, intakeTriageEnv } from '~/lib/channel/intake/intake-triage-route';
import { createReplyIntentReader } from '~/lib/channel/intake/intent';
import {
  intakeReadWatchedPages,
  intakeRegistrationLookup,
} from '~/lib/channel/intake/live-registration';
import type { IntakeDeps } from '~/lib/channel/intake/machine';
import { optOutReadEnv } from '~/lib/channel/intake/opt-out-read-route';
import { createOptOutReader, sharedOptOutReader } from '~/lib/channel/intake/opt-out-reader';
import type { OptOutRecoveryDeps } from '~/lib/channel/intake/opt-out-recovery';
import { createRadarComposer } from '~/lib/channel/intake/radar';
import { createSignupStepReader } from '~/lib/channel/intake/signup-step';
import type { WelcomeCardPorts } from '~/lib/channel/intake/welcome-card';
import { resolveGroupMention } from '~/lib/channel/linq/group-mention-reader';
import {
  type LinqIntakeEnqueue,
  type LinqIntakeTurnJob,
  linqIntakeTurnData,
} from '~/lib/channel/linq/intake-job';
import {
  createChatReplyTransport,
  createOutboundTransport,
} from '~/lib/channel/outbound-transport';
import { defaultOpenQuestionReader } from '~/lib/channel/router/wiring';
import { threadIfParent, threadProactiveMessage } from '~/lib/channel/thread';
import type { MessageTransport } from '~/lib/channel/transport-address';
import { createSaidLineWriter } from '~/lib/channel/voice/said-line';
import { channelSmsNoteKey } from '~/lib/coach/note-key';
import { db } from '~/lib/db';
import { failurePageCrisisPager } from '~/lib/monitoring/failure-page';
import { providerPreflight } from '~/lib/monitoring/provider-health';
import {
  HOT_SMS_CLIENT_OPTIONS,
  OPT_OUT_RECOVERY_CLIENT_OPTIONS,
  activityClient,
  budgetedAnthropic,
} from '~/lib/pipeline/client';
import { getQueue } from '~/lib/queue';
import { PostgresRateLimiter } from '~/lib/rate-limit/postgres';
import { postalOwnCityOpening } from '~/lib/registration/city/context';
import { createOpenMeteoWeather } from '~/lib/weather/open-meteo';

/**
 * VIL-214 · A3 — the production wiring for the inbound webhook. The one place the
 * intake machine meets a real provider, a real model, and a real queue; every other
 * module in this folder takes its collaborators as arguments so the tests never do.
 */

let cachedClient: Anthropic | undefined;
let cachedFriendClient: Anthropic | undefined;

function anthropicClient(): AgentClient {
  // Stage triage is background_classify_extract. On Preview that default is
  // gemini-3.8-flash, which aborts a fresh parent's first text. The route env
  // moves that Gemini pin to gemini-4-hydrogen (thinkingLevel low).
  cachedClient ??= budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, {
    stage: 'triage',
    env: intakeTriageEnv(),
  });
  return cachedClient;
}

function friendVoiceClient(): AgentClient {
  // Same stage, so the task class stays background_classify_extract. A Gemini
  // 429 fails over to Bedrock Haiku 4.5 inside the call. The triage client
  // above keeps the shared failover.
  cachedFriendClient ??= budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, {
    stage: 'triage',
    env: intakeFriendRouteEnv(),
  });
  return cachedFriendClient;
}

/** M2's deps, built for real. Called only AFTER the signature passes (see inbound.ts),
 * so a forged request never constructs a model client.
 *
 * `inboundTransport` is the pipe THIS turn arrived on. An iMessage turn answers
 * inside the Linq chat. Everything else is the shared phone transport
 * (`createOutboundTransport`: Linq iMessage, then RCS, then SMS on the Linq line).
 * Defaults to 'sms' for the cron callers that compose intake sends outside a
 * webhook turn. */
export function buildIntakeDeps(
  inboundTransport: MessageTransport = 'sms',
  linq: { chatId: string; replyToMessageId?: string | null; isGroup?: boolean } | null = null,
): IntakeDeps {
  const database = db();
  const client = anthropicClient();
  // An iMessage turn answers inside the Linq chat. The phone transport would put
  // the STOP ack or the media line on SMS, which is a different app.
  const transport =
    inboundTransport === 'imessage'
      ? createChatReplyTransport({
          chatId: linq?.chatId ?? null,
          replyToMessageId: linq?.replyToMessageId ?? null,
          mentionFor: linq?.chatId
            ? (text) =>
                resolveGroupMention({
                  database,
                  chatId: linq.chatId,
                  text,
                  isGroup: linq.isGroup,
                })
            : undefined,
        })
      : createOutboundTransport();
  return {
    transport,
    threadMessage: threadProactiveMessage,
    // The SAME reader the router uses for a bare affirmative (router/wiring.ts), so
    // "which questions are open" cannot get two answers on one turn depending on which
    // door the text came through.
    openQuestions: (db2, input) => defaultOpenQuestionReader().open(db2, input),
    extractor: createIntakeExtractor(client),
    intentReader: createReplyIntentReader(client),
    signupStepReader: createSignupStepReader(() => client),
    consent: createConsentReader(() => client),
    consentAsk: createConsentAskWriter(() => client),
    addThemYourself: createAddThemYourselfVoice(() => client),
    radar: createRadarComposer({
      database,
      weather: createOpenMeteoWeather(),
      client,
      yearFinder: createActivityFinder(activityClient),
    }),
    friendVoice: createFriendVoiceComposer(friendVoiceClient()),
    findCue: (parentWords) => readOnboardingFindCue(client, parentWords),
    readIntakePhoto: (input) => readIntakePhoto({ ...input, client }),
    answerComposer: createIntakeAnswerComposer(
      client,
      (postal, now) => postalOwnCityOpening(database, postal, now),
      {
        database,
        lookup: intakeRegistrationLookup(),
        readWatchedPages: intakeReadWatchedPages(database),
      },
    ),
    identityAsk: createIdentityAskVoice(() => client),
    optOutReader: sharedOptOutReader(),
    saidLine: createSaidLineWriter(client),
    limiter: new PostgresRateLimiter(database),
    weekFinder: createActivityFinder(activityClient),
  };
}

/**
 * The two ports the 08:00 contact-card re-drive needs, and nothing else.
 *
 * Built here rather than by the sweep so the outbound construction stays inside the one
 * wiring module that already owns it (outbound-transport.test.ts), and narrow rather than
 * `buildIntakeDeps()` because that one constructs a model client: a leg whose whole job
 * is re-sending a vCard must not warm an Anthropic client on every hourly tick.
 */
export function welcomeCardRedrivePorts(): WelcomeCardPorts {
  return {
    transport: createOutboundTransport(),
    threadMessage: threadProactiveMessage,
    // VIL-505: the card's line is model-written. Lazily resolved, so a tick with no
    // held card due never warms a client.
    saidLine: createSaidLineWriter(() =>
      budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, { stage: 'spoken_line' }),
    ),
  };
}

/**
 * The ports the co-parent departure notice needs. Built here for the same reason as the
 * card re-drive's: `departure-notice.ts` deliberately constructs no transport, so it
 * stays off the outbound one-door allowlist and the wiring stays in the module that owns
 * the door.
 */
export function departureNoticePorts(database: Database): DepartureNoticePorts {
  return {
    ...departureNoticeReaders(database),
    transport: createOutboundTransport(),
    threadMessage: threadProactiveMessage,
  };
}

/** The wire shape queue declarations ride — the contract package's, re-exported so the
 * producer's tests can type their recorded calls. */
export type QueueOptions = QueueCreateOptions;

/** The slice of pg-boss the producer uses, injected so the key and the policy are
 * assertable without a live queue (the ApproveQueue pattern). */
export interface MessageQueue {
  createQueue(name: string, options?: QueueOptions): Promise<void>;
  updateQueue(name: string, options?: QueueOptions): Promise<void>;
  send(
    name: string,
    data: ChannelMessageReceivedJob | LinqIntakeTurnJob,
    options?: { expireInSeconds?: number; singletonKey?: string; id?: string },
  ): Promise<string | null>;
  /** The only thing that can tell an idempotent no-op from a send that went nowhere. */
  getJobById(
    name: string,
    id: string,
    options?: { includeArchive: boolean },
  ): Promise<{ id: string } | null>;
}

/**
 * The send options, in one place because two call sites use them.
 *
 * The KEY is the CONVERSATION anchor — the same string the router threads on — not the
 * provider message id A3 shipped. A per-message key serializes nothing, because every
 * message has a different one. Per-PARENT rather than per-family, so a co-parent's text
 * never waits behind a turn that has nothing to do with them. That is ordering, not
 * deduplication.
 *
 * The ID is the deduplication, and it is deliberately the channel message id rather than
 * a key of its own: one text is one row is one job, an identity that already exists, is
 * already a uuid, and is already the pointer the payload carries. It matters because the
 * webhook is no longer the only producer — the reconciler re-drives rows that were never
 * marked handed off, and it cannot distinguish "the enqueue failed" from "the enqueue
 * worked and the mark didn't". Under a stable id it does not have to: pg-boss's insert
 * ends in ON CONFLICT DO NOTHING, so the second attempt creates nothing.
 */
function sendOptions(job: ChannelMessageReceivedJob) {
  return {
    expireInSeconds: CHANNEL_MESSAGE_RECEIVED_EXPIRE_SECONDS,
    singletonKey: channelSmsNoteKey(job.parent_user_id),
    id: job.channel_message_id,
  };
}

/**
 * Send it, then make sure it is actually there.
 *
 * pg-boss returns null from `send` for two opposite reasons: a job with this id already
 * exists (idempotency working exactly as intended) or nothing was inserted at all —
 * its insert SELECTs through a join on the queue table, so a missing or mistyped queue
 * silently yields zero rows. Treating both as success is how a caller ends up writing
 * `handed_off_at` over a job that does not exist, which is the swallowed-text bug one
 * layer further down. The job table is the only thing that can tell them apart, so on
 * the null path we ask it — including the archive, since a job that already ran and was
 * archived is still a text that was delivered to C1.
 */
function inboundQueuePolicy() {
  return {
    expireInSeconds: CHANNEL_MESSAGE_RECEIVED_EXPIRE_SECONDS,
    policy: CHANNEL_MESSAGE_RECEIVED_POLICY,
    retry: CHANNEL_MESSAGE_RECEIVED_RETRY,
    deadLetter: CHANNEL_MESSAGE_RECEIVED_DLQ,
  } as const;
}

async function sendConfirmed(
  queue: MessageQueue,
  data: ChannelMessageReceivedJob | LinqIntakeTurnJob,
  options: { expireInSeconds: number; singletonKey: string; id: string },
  label: string,
): Promise<void> {
  const created = await queue.send(CHANNEL_MESSAGE_RECEIVED_QUEUE, data, options);
  if (created) return;

  const existing = await queue.getJobById(CHANNEL_MESSAGE_RECEIVED_QUEUE, options.id, {
    includeArchive: true,
  });
  if (!existing) {
    throw new Error(
      `${CHANNEL_MESSAGE_RECEIVED_QUEUE}: pg-boss created no job and none exists for ${label}`,
    );
  }
}

async function sendAndConfirm(queue: MessageQueue, job: ChannelMessageReceivedJob): Promise<void> {
  await sendConfirmed(queue, job, sendOptions(job), `channel message ${job.channel_message_id}`);
}

/**
 * Enqueue one conversation turn for C1, ensuring the queue exists AND carries the policy
 * the key needs, the retry ceiling the defer arc runs on, and somewhere to put a turn
 * that runs out of both.
 *
 * The declaration rides `createQueueWithPolicy` — dead letter first (`job.dead_letter`
 * is a foreign key onto `queue(name)`), then createQueue AND updateQueue with the same
 * options. The update half is the one that is easy to miss, and this queue is where the
 * landmine was first stepped on: pg-boss's `create_queue` ends in ON CONFLICT DO
 * NOTHING, so on any environment where A3 already shipped the queue, create alone would
 * leave the wrong policy and pg-boss's default retry (two attempts, no delay, three
 * seconds of "waiting out" an outage) in place forever. The helper's pair is correct
 * from either starting state — and the queue-policy guard test is what keeps this path
 * from ever quietly reverting to a bare create.
 */
export async function sendChannelMessageReceived(
  queue: MessageQueue,
  job: ChannelMessageReceivedJob,
): Promise<void> {
  await createQueueWithPolicy(queue, CHANNEL_MESSAGE_RECEIVED_QUEUE, inboundQueuePolicy());
  await sendAndConfirm(queue, job);
}

/** Production entrypoint. The queue setup is cached per process (A3's discipline): one
 * pair of statements per cold start rather than per text. Shared by the conversation
 * enqueue and the deferred Linq turn, because they are the same queue. */
let queueEnsured = false;

/**
 * VIL-945 — the same queue, the same retry ceiling, the same dead letter.
 * The id is the persisted event row, so a Linq retry that enqueues again
 * does not create a second job. The payload is the pointer only.
 */
export async function sendLinqIntakeTurn(
  queue: MessageQueue,
  input: LinqIntakeEnqueue,
): Promise<void> {
  await createQueueWithPolicy(queue, CHANNEL_MESSAGE_RECEIVED_QUEUE, inboundQueuePolicy());
  await sendConfirmed(
    queue,
    linqIntakeTurnData(input),
    {
      expireInSeconds: CHANNEL_MESSAGE_RECEIVED_EXPIRE_SECONDS,
      singletonKey: input.singletonKey,
      id: input.id,
    },
    `linq event ${input.eventId}`,
  );
}

/** Production entrypoint for a deferred Linq turn. Shares the conversation
 * queue's once-per-process declaration. */
export async function enqueueLinqIntakeTurn(input: LinqIntakeEnqueue): Promise<void> {
  const queue = (await getQueue()) as unknown as MessageQueue;
  if (!queueEnsured) {
    await createQueueWithPolicy(queue, CHANNEL_MESSAGE_RECEIVED_QUEUE, inboundQueuePolicy());
    queueEnsured = true;
  }
  await sendConfirmed(
    queue,
    linqIntakeTurnData(input),
    {
      expireInSeconds: CHANNEL_MESSAGE_RECEIVED_EXPIRE_SECONDS,
      singletonKey: input.singletonKey,
      id: input.id,
    },
    `linq event ${input.eventId}`,
  );
}

export async function enqueueChannelMessageReceived(job: ChannelMessageReceivedJob): Promise<void> {
  const queue = (await getQueue()) as unknown as MessageQueue;
  if (queueEnsured) {
    await sendAndConfirm(queue, job);
    return;
  }
  await sendChannelMessageReceived(queue, job);
  queueEnsured = true;
}

/**
 * VIL-553 · the opt-out recovery pass's ports. Its own reader client (12s, no SDK retry)
 * so one held text that keeps failing cannot eat the drain's headroom, and a pre-flight
 * against that same client on its own window. VIL-602: a crisis read late is answered by
 * the live crisis writer on the live paths' client (30s, one retry), not the reader's: a
 * timeout that short would turn a working writer into a failed one.
 */
export function optOutRecoveryPorts(database: Database, now: Date): OptOutRecoveryDeps {
  // Built on the first read or preflight. Assembling the ports is not a model
  // call: a missing Gemini key fails that call by name, and the drain still runs.
  let client: Anthropic | undefined;
  const readerClient = (): Anthropic => {
    client ??= budgetedAnthropic(OPT_OUT_RECOVERY_CLIENT_OPTIONS, {
      stage: 'inbound_screen',
      env: optOutReadEnv(),
    });
    return client;
  };
  return {
    reader: createOptOutReader(readerClient),
    transport: createOutboundTransport(),
    saidLine: createSaidLineWriter(() =>
      budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, { stage: 'spoken_line' }),
    ),
    crisisPager: failurePageCrisisPager(database),
    threadMessage: threadIfParent,
    preflight: () => providerPreflight(database, 'opt_out_recovery', readerClient(), now),
    now,
  };
}
