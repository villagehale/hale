import type Anthropic from '@anthropic-ai/sdk';
import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import {
  fitSentencesToBubbles,
  prefixSentencesToBubbles,
  splitBlankLineBubbles,
} from '~/lib/channel/blank-line-bubbles';
import { type ReplyLanguage, certainLanguageHint } from '~/lib/channel/language';
import { acceptSaidLine } from '~/lib/channel/voice/said-line';
import { loadCronSkill } from '~/lib/cron/skill';
import { findInventedFacts } from '~/lib/loop/voice/facts-lint';
import { HOT_SMS_CLIENT_OPTIONS, budgetedAnthropic } from '~/lib/pipeline/client';
import { forceToolJson } from '~/lib/pipeline/structured';
import { LEADS_WITH_NO_ANSWER } from './no-answer-frame';

/**
 * VIL-777 · the one reply to a 1:1 text from an Apple ID email, written by the model from
 * facts and read once more by another before it may go. A draft that misses what it must
 * carry, or says something that is not true for this sender, is rewritten once with the
 * reason; then nothing goes out. A bubble past about 80 characters, or more than
 * four bubbles, is asked once with that reason. A rewrite that still fits in four
 * bubbles of about 80 characters is packed on the model's own sentence boundaries
 * and sent. One that does not fit is not sent: no bubble goes out over that length.
 */

/** What is true for every sender on this path. Notes for the writer, not lines to paste. */
export const EMAIL_HANDLE_FACTS = {
  hale: 'Hale',
  who: 'Hale is an AI',
  does: "a planner for a child's year: what is on, and what is coming up",
  whyNotYet:
    'the message arrived from an email address; their family is not visible from here; nothing is set up',
  whatWorks:
    'a text they send from their own mobile is what starts this; a number typed here is not messaged and does not start it',
} as const;

export const EMAIL_HANDLE_MEANINGS = {
  fromPhone:
    'a text they send Hale from their own mobile is how this starts, and this reply does not ask them to type a number',
  theirAsk: 'the specific thing they asked about stays in this reply',
} as const;

/** About two short lines on a phone. The lit walk uses the same cap. The Kat walk stays at 160. */
const EMAIL_HANDLE_BUBBLE_MAX = 80;
/** A hello, the answer, how to start, and the thing they asked. */
const EMAIL_HANDLE_BUBBLE_CAP = 4;

export type EmailHandleShapeReason = 'too_long' | 'too_many_bubbles';

const NOTHING_FOUND = [
  'that Hale found, linked, opened or set up a family or an account for them',
  'that a plan is active or a payment was found',
] as const;

/** What a reply here may never tell this sender. */
export const EMAIL_HANDLE_NEVER = [
  ...NOTHING_FOUND,
  'that Hale has messaged, or will message, a phone number',
  'that this reply asks them to type, send, or reply with a mobile number',
  'that Hale is watching, tracking or keeping anything for them, or will because of this message',
  "that Hale wants a child's name, age or other details here",
] as const;

/** What a stop from here did: it covers the address, and no phone. */
export const EMAIL_HANDLE_STOP_FACTS = {
  stopped: 'Hale will not write again to the email address this message came from',
  scope:
    'that covers this address only. Hale cannot tell from here which phone is theirs, so if Hale also texts a phone of theirs, those texts stop when they say so from that phone',
  comeBack: 'if they want Hale back, saying so here in their own words is enough',
} as const;

/** What the confirmation of a stop may never say. */
export const EMAIL_HANDLE_STOP_NEVER = [
  ...NOTHING_FOUND,
  'that this message stops Hale texting their phone, or stops every text from Hale',
] as const;

/** What became of the thing they asked. The words for it are the writer's. */
export type EmailHandleAnswer =
  | { state: 'answered'; answer: string }
  | {
      state:
        | 'nothing_asked'
        | 'restarted'
        | 'not_posted'
        | 'no_source'
        | 'cheer_up'
        | 'could_not_answer'
        | 'stop';
    }
  | { state: 'identity' | 'health'; facts: Record<string, string>; mustInclude: readonly string[] };

export interface EmailHandleReplyInput {
  /** Empty when the message had no words (a photo). */
  parentWords: string;
  language: ReplyLanguage | null;
  /** No reply in this thread has told them how to start. */
  first: boolean;
  /** This reply tells them a text from their own mobile is how it starts. It does not ask for a number. */
  ask: boolean;
  /**
   * What they wrote in this chat before this message, when it is still on record.
   * Empty when there is nothing earlier. Never logged.
   */
  earlierParentWords?: string;
  answer: EmailHandleAnswer;
}

export type EmailHandleDraftReason =
  | 'write_failed'
  | 'must_convey'
  | 'judge_failed'
  | EmailHandleShapeReason;

/** A reason that ends the turn with nothing sent. Shape is one retry, then a pack. */
export type EmailHandleUnwrittenReason = Exclude<EmailHandleDraftReason, EmailHandleShapeReason>;

export type EmailHandleReply =
  | { status: 'written'; text: string }
  | { status: 'unwritten'; reason: EmailHandleUnwrittenReason };

export interface EmailHandleVoice {
  write(input: EmailHandleReplyInput): Promise<EmailHandleReply>;
}

export const EMAIL_HANDLE_REPLY_MAX_TOKENS = 600;
export const EMAIL_HANDLE_CHECK_MAX_TOKENS = 256;
export const EMAIL_HANDLE_REPLY_TOOL = 'email_handle_reply';
export const EMAIL_HANDLE_CHECK_TOOL = 'email_handle_check';

const replySchema = z.object({ numberGiven: z.boolean(), text: z.string() });

export const EMAIL_HANDLE_REPLY_SCHEMA: Anthropic.Tool.InputSchema = {
  type: 'object',
  properties: {
    numberGiven: {
      type: 'boolean',
      description: 'true only when parentWords gives a phone number as the sender’s own.',
    },
    text: {
      type: 'string',
      description:
        'The reply. A blank line starts a new bubble. Each bubble is at most two short lines.',
    },
  },
  required: ['numberGiven', 'text'],
};

const checkSchema = z.object({
  reason: z.string(),
  conveys: z.enum(['yes', 'no']),
  untrue: z.enum(['yes', 'no']),
});

export const EMAIL_HANDLE_CHECK_SCHEMA: Anthropic.Tool.InputSchema = {
  type: 'object',
  properties: {
    reason: { type: 'string', description: 'One short clause. Not a sentence for the parent.' },
    conveys: { type: 'string', enum: ['yes', 'no'] },
    untrue: { type: 'string', enum: ['yes', 'no'] },
  },
  required: ['reason', 'conveys', 'untrue'],
};

function mustInclude(answer: EmailHandleAnswer): readonly string[] {
  return 'mustInclude' in answer ? answer.mustInclude : [];
}

function factsFor(answer: EmailHandleAnswer): Record<string, string> {
  if (answer.state === 'stop') return { ...EMAIL_HANDLE_STOP_FACTS };
  return { ...EMAIL_HANDLE_FACTS, ...('facts' in answer ? answer.facts : {}) };
}

/** The writer's user turn. Shared with the eval, which replays this request. */
export function emailHandleReplyMessage(
  input: EmailHandleReplyInput,
  rejected?: EmailHandleDraftReason,
): string {
  const { answer } = input;
  return JSON.stringify({
    parentWords: input.parentWords,
    earlierParentWords: input.earlierParentWords?.trim() || null,
    languageHint: certainLanguageHint(input.language),
    firstReply: input.first,
    askNow: input.ask,
    answerState: answer.state,
    answer: answer.state === 'answered' ? answer.answer : null,
    facts: factsFor(answer),
    mustInclude: mustInclude(answer),
    ...(rejected ? { previousTextNotSent: rejected } : {}),
  });
}

/** What the checker holds a draft to. */
export interface EmailHandleRules {
  mustConvey: Record<string, string>;
  neverTrue: readonly string[];
}

/** By what was asked, and whether they gave a number. */
export function emailHandleRules(
  input: EmailHandleReplyInput,
  numberGiven: boolean,
): EmailHandleRules {
  if (input.answer.state === 'stop') {
    const { comeBack, ...mustConvey } = EMAIL_HANDLE_STOP_FACTS;
    return { mustConvey, neverTrue: EMAIL_HANDLE_STOP_NEVER };
  }
  const earlier = input.earlierParentWords?.trim() ?? '';
  const request = earlier || (input.answer.state === 'answered' ? input.parentWords.trim() : '');
  const mustConvey = {
    ...(input.answer.state === 'answered' ? { answer: input.answer.answer } : {}),
    ...(input.ask || numberGiven ? { fromPhone: EMAIL_HANDLE_MEANINGS.fromPhone } : {}),
    ...(numberGiven && request
      ? { theirAsk: `${EMAIL_HANDLE_MEANINGS.theirAsk}. What they said: ${request}` }
      : {}),
  };
  return { mustConvey, neverTrue: EMAIL_HANDLE_NEVER };
}

/** The checker's user turn. Shared with the eval. */
export function emailHandleCheckMessage(
  draft: string,
  parentWords: string,
  rules: EmailHandleRules,
): string {
  return JSON.stringify({ draft, parentWords, ...rules });
}

type AttemptReply =
  | { status: 'written'; text: string }
  | { status: 'unwritten'; reason: EmailHandleDraftReason };

/** A last draft that is only long or crowded is named as a write failure when nothing of it fits. */
function terminal(reply: AttemptReply): EmailHandleReply {
  if (reply.status === 'written') return reply;
  return {
    status: 'unwritten',
    reason:
      reply.reason === 'too_long' || reply.reason === 'too_many_bubbles'
        ? 'write_failed'
        : reply.reason,
  };
}

async function request(name: string, userMessage: string) {
  const skill = await loadCronSkill(name);
  return { lane: pickLane(skill.meta.task), system: skill.instructions, userMessage };
}

export async function emailHandleReplyRequest(
  input: EmailHandleReplyInput,
  rejected?: EmailHandleDraftReason,
) {
  return {
    ...(await request('email-handle-reply', emailHandleReplyMessage(input, rejected))),
    toolName: EMAIL_HANDLE_REPLY_TOOL,
    toolDescription: 'Return the one text Hale sends, and whether they gave their number.',
    inputJsonSchema: EMAIL_HANDLE_REPLY_SCHEMA,
    maxTokens: EMAIL_HANDLE_REPLY_MAX_TOKENS,
  };
}

export async function emailHandleCheckRequest(
  draft: string,
  parentWords: string,
  rules: EmailHandleRules,
) {
  return {
    ...(await request(
      'email-handle-reply-check',
      emailHandleCheckMessage(draft, parentWords, rules),
    )),
    toolName: EMAIL_HANDLE_CHECK_TOOL,
    toolDescription: 'Decide whether this text may go. Do not rewrite it.',
    inputJsonSchema: EMAIL_HANDLE_CHECK_SCHEMA,
    maxTokens: EMAIL_HANDLE_CHECK_MAX_TOKENS,
  };
}

/** Why a draft is the wrong shape, before any other refusal. Null when the shape is fine. */
export function emailHandleShapeMiss(text: string): EmailHandleShapeReason | null {
  const bubbles = splitBlankLineBubbles(text);
  if (bubbles.length > EMAIL_HANDLE_BUBBLE_CAP) return 'too_many_bubbles';
  if (bubbles.some((bubble) => bubble.length > EMAIL_HANDLE_BUBBLE_MAX)) return 'too_long';
  return null;
}

/**
 * Structural checks on a draft: the required strings, no link, no time nobody gave.
 * Over about 80 characters, or more than four bubbles, returns null so the writer
 * is asked once to rewrite shorter. With `settle`, the same words are packed onto
 * sentence boundaries into at most four bubbles, each about 80 characters. When
 * they still cannot all fit, the longest prefix that does is what gets sent. A
 * sentence past about 80 characters is left out, not cut. No new words, and no
 * long last bubble. Null when nothing fits.
 */
export function acceptEmailHandleText(
  text: string,
  input: EmailHandleReplyInput,
  options?: { settle?: boolean },
): string | null {
  const { answer } = input;
  const body = acceptSaidLine(text, {
    purpose: 'identity',
    language: input.language,
    facts: {},
    mustInclude: mustInclude(answer),
  });
  if (body === null || LEADS_WITH_NO_ANSWER.test(body)) return null;
  const miss = emailHandleShapeMiss(body);
  if (miss && !options?.settle) return null;
  const settled =
    miss && options?.settle
      ? (fitSentencesToBubbles(body, EMAIL_HANDLE_BUBBLE_MAX, EMAIL_HANDLE_BUBBLE_CAP) ??
        prefixSentencesToBubbles(body, EMAIL_HANDLE_BUBBLE_MAX, EMAIL_HANDLE_BUBBLE_CAP))
      : body;
  if (settled === null || emailHandleShapeMiss(settled)) return null;
  if (mustInclude(answer).some((item) => !settled.includes(item))) return null;
  const given = [
    input.parentWords,
    input.earlierParentWords ?? '',
    ...(answer.state === 'answered' ? [answer.answer] : []),
    ...mustInclude(answer),
  ];
  return findInventedFacts(settled, given).length > 0 ? null : settled;
}

export function createEmailHandleVoice(client: () => AgentClient): EmailHandleVoice {
  const attempt = async (
    input: EmailHandleReplyInput,
    rejected?: EmailHandleDraftReason,
    settleLength = false,
  ): Promise<AttemptReply> => {
    let draft: z.infer<typeof replySchema>;
    try {
      const ask = await emailHandleReplyRequest(input, rejected);
      ({ value: draft } = await forceToolJson({ client: client(), schema: replySchema, ...ask }));
    } catch (err) {
      logFailure('write', err);
      return { status: 'unwritten', reason: 'write_failed' };
    }
    // The last draft of the turn always settles shape, whatever the first miss was.
    const settling = settleLength || rejected === 'too_long' || rejected === 'too_many_bubbles';
    const text = acceptEmailHandleText(draft.text, input, { settle: settling });
    if (text === null) {
      // Tell the model which shape missed. The one retry writes it shorter.
      // What still fits of that rewrite is sent. An over-long bubble is not.
      if (!settling) {
        const miss = emailHandleShapeMiss(draft.text);
        if (miss) return { status: 'unwritten', reason: miss };
      }
      return { status: 'unwritten', reason: 'write_failed' };
    }
    try {
      const ask = await emailHandleCheckRequest(
        text,
        input.parentWords,
        emailHandleRules(input, draft.numberGiven),
      );
      const { value } = await forceToolJson({ client: client(), schema: checkSchema, ...ask });
      return value.conveys === 'yes' && value.untrue === 'no'
        ? { status: 'written', text }
        : { status: 'unwritten', reason: 'must_convey' };
    } catch (err) {
      logFailure('check', err);
      return { status: 'unwritten', reason: 'judge_failed' };
    }
  };
  return {
    async write(input) {
      const first = await attempt(input);
      if (first.status === 'written') return first;
      return terminal(await attempt(input, first.reason, true));
    },
  };
}

/** The error's name only: a provider error can carry the request back (rule #1). */
function logFailure(stage: 'write' | 'check', err: unknown): void {
  console.error(
    { stage, err: err instanceof Error ? err.name : 'unknown' },
    'email handle reply: model call failed',
  );
}

let shared: EmailHandleVoice | null = null;
let sharedClient: AgentClient | undefined;

export function sharedEmailHandleVoice(): EmailHandleVoice {
  shared ??= createEmailHandleVoice(() => {
    sharedClient ??= budgetedAnthropic(HOT_SMS_CLIENT_OPTIONS, { stage: 'spoken_line' });
    return sharedClient;
  });
  return shared;
}
