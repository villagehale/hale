import type Anthropic from '@anthropic-ai/sdk';
import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { type ReplyLanguage, certainLanguageHint } from '~/lib/channel/language';
import { acceptSaidLine } from '~/lib/channel/voice/said-line';
import { loadCronSkill } from '~/lib/cron/skill';
import { findInventedFacts } from '~/lib/loop/voice/facts-lint';
import { HOT_SMS_CLIENT_OPTIONS, budgetedAnthropic } from '~/lib/pipeline/client';
import { forceToolJson } from '~/lib/pipeline/structured';

/**
 * VIL-777 · the one reply to a 1:1 text from an Apple ID email, written by the model from
 * facts and read once more by another before it may go. A draft that misses what it must
 * carry, or says something that is not true for this sender, is rewritten once with the
 * reason; then nothing goes out.
 */

/** What is true for every sender on this path. Facts, never sentences. */
export const EMAIL_HANDLE_FACTS = {
  hale: "Hale, a family AI agent that carries the family's mental load: signups, scheduling, logistics and remembering",
  whyNotYet:
    'Hale finds or sets up a family by mobile number, and this message reached Hale from an email address instead of a number, so Hale does not know whose family this is and nothing is set up here',
  numberNeeded: 'which US or Canadian mobile number is theirs',
  whatWorks:
    'a message sent to Hale from that phone number itself is what finds or starts their family. A number typed in this thread does not, and Hale does not message a number typed here',
} as const;

export const EMAIL_HANDLE_MEANINGS = {
  ask: 'asks them which US or Canadian mobile number is theirs',
  next: 'their own message to Hale from that phone number is what gets them going',
} as const;

/** What a reply here may never tell this sender. */
export const EMAIL_HANDLE_NEVER = [
  'that Hale found, linked, opened or set up a family or an account for them',
  'that a plan is active or a payment was found',
  'that Hale has messaged, or will message, a phone number',
] as const;

/** What became of the thing they asked. The words for it are the writer's. */
export type EmailHandleAnswer =
  | { state: 'answered'; answer: string }
  | { state: 'nothing_asked' | 'not_posted' | 'no_source' | 'cheer_up' | 'could_not_answer' }
  | { state: 'identity' | 'health'; facts: Record<string, string>; mustInclude: readonly string[] };

export interface EmailHandleReplyInput {
  /** Empty when the message had no words (a photo). */
  parentWords: string;
  language: ReplyLanguage | null;
  /** No reply in this thread has asked them before. */
  first: boolean;
  /** This reply is the one that asks for the number. */
  ask: boolean;
  answer: EmailHandleAnswer;
}

export type EmailHandleDraftReason = 'write_failed' | 'must_convey' | 'judge_failed';

export type EmailHandleReply =
  | { status: 'written'; text: string }
  | { status: 'unwritten'; reason: EmailHandleDraftReason };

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
    text: { type: 'string', description: 'The one text Hale sends.' },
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

/** The writer's user turn. Shared with the eval, which replays this request. */
export function emailHandleReplyMessage(
  input: EmailHandleReplyInput,
  rejected?: EmailHandleDraftReason,
): string {
  const { answer } = input;
  return JSON.stringify({
    parentWords: input.parentWords,
    languageHint: certainLanguageHint(input.language),
    firstReply: input.first,
    askNow: input.ask,
    answerState: answer.state,
    answer: answer.state === 'answered' ? answer.answer : null,
    facts: { ...EMAIL_HANDLE_FACTS, ...('facts' in answer ? answer.facts : {}) },
    mustInclude: mustInclude(answer),
    ...(rejected ? { previousTextNotSent: rejected } : {}),
  });
}

/** Every meaning this text must carry, by what was asked and whether they gave a number. */
export function emailHandleMeanings(
  input: EmailHandleReplyInput,
  numberGiven: boolean,
): Record<string, string> {
  return {
    ...(input.answer.state === 'answered' ? { answer: input.answer.answer } : {}),
    ...(input.ask && !numberGiven ? { ask: EMAIL_HANDLE_MEANINGS.ask } : {}),
    ...(input.ask || numberGiven ? { next: EMAIL_HANDLE_MEANINGS.next } : {}),
  };
}

/** The checker's user turn. Shared with the eval. */
export function emailHandleCheckMessage(
  draft: string,
  parentWords: string,
  meanings: Record<string, string>,
): string {
  return JSON.stringify({
    draft,
    parentWords,
    mustConvey: meanings,
    neverTrue: EMAIL_HANDLE_NEVER,
  });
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
  meanings: Record<string, string>,
) {
  return {
    ...(await request(
      'email-handle-reply-check',
      emailHandleCheckMessage(draft, parentWords, meanings),
    )),
    toolName: EMAIL_HANDLE_CHECK_TOOL,
    toolDescription: 'Decide whether this text may go. Do not rewrite it.',
    inputJsonSchema: EMAIL_HANDLE_CHECK_SCHEMA,
    maxTokens: EMAIL_HANDLE_CHECK_MAX_TOKENS,
  };
}

/** Structural checks on a draft: the required strings, no link, no time nobody gave. */
export function acceptEmailHandleText(text: string, input: EmailHandleReplyInput): string | null {
  const { answer } = input;
  const body = acceptSaidLine(text, {
    purpose: 'identity',
    language: input.language,
    facts: {},
    mustInclude: mustInclude(answer),
  });
  if (body === null) return null;
  const given = [
    input.parentWords,
    ...(answer.state === 'answered' ? [answer.answer] : []),
    ...mustInclude(answer),
  ];
  return findInventedFacts(body, given).length > 0 ? null : body;
}

export function createEmailHandleVoice(client: () => AgentClient): EmailHandleVoice {
  const attempt = async (
    input: EmailHandleReplyInput,
    rejected?: EmailHandleDraftReason,
  ): Promise<EmailHandleReply> => {
    let draft: z.infer<typeof replySchema>;
    try {
      const ask = await emailHandleReplyRequest(input, rejected);
      ({ value: draft } = await forceToolJson({ client: client(), schema: replySchema, ...ask }));
    } catch (err) {
      logFailure('write', err);
      return { status: 'unwritten', reason: 'write_failed' };
    }
    const text = acceptEmailHandleText(draft.text, input);
    if (text === null) return { status: 'unwritten', reason: 'write_failed' };
    try {
      const ask = await emailHandleCheckRequest(
        text,
        input.parentWords,
        emailHandleMeanings(input, draft.numberGiven),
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
      return first.status === 'written' ? first : attempt(input, first.reason);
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
