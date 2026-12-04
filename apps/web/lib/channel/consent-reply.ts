import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { intakeKatWalkEnabled } from '~/lib/channel/intake/first-touch-place';
import { loadCronSkill } from '~/lib/cron/skill';
import { forceToolJson } from '~/lib/pipeline/structured';

/**
 * WHETHER A REPLY AGREES, REFUSES, OR DOES NEITHER.
 *
 * A model reads the reply. There is no word list and no fixed sentence. The
 * question comes from the caller, never from a keyword the parent was taught.
 *
 * A missing client, a missing skill, or a model failure is unreadable, and the
 * log names which. The parent's text is never in that line. The caller treats
 * unreadable the same as neither: it does not assent, revoke, grant, or text
 * a stranger.
 */

export type ConsentQuestion =
  | 'founder_welcome'
  | 'caregiver_scope'
  | 'caregiver_invite'
  | 'coparent_scope'
  | 'coparent_invite'
  | 'forward_revoke'
  | 'forward_allow'
  | 'weekday_search'
  | 'intro';

export type ConsentTarget = 'discoverability' | 'proposal' | 'none';

export interface ConsentReadingResult {
  verdict: 'yes' | 'no' | 'neither';
  target: ConsentTarget;
}

export interface ConsentReadInput {
  question: ConsentQuestion;
  text: string;
  /**
   * The last thing Hale said to this parent, when it is known. The model uses it to tell
   * an answer to the question from a reply to a different ask (a "go find it" after Hale
   * asked for a registration link is not consent).
   */
  lastHaleMessage?: string | null;
}

export interface ConsentReader {
  read(input: ConsentReadInput): Promise<ConsentReadingResult | null>;
}

const MAX_TEXT_CHARS = 1600;

export const CONSENT_REPLY_MAX_TOKENS = 256;

export const CONSENT_REPLY_TOOL = 'consent_reply';

const VERDICTS = ['yes', 'no', 'neither'] as const;
const TARGETS = ['discoverability', 'proposal', 'none'] as const;

export const consentReplySchema = z.object({
  verdict: z.enum(VERDICTS),
  target: z.enum(TARGETS),
  reason: z.string().optional(),
});

export const CONSENT_REPLY_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: [...VERDICTS] },
    target: { type: 'string', enum: [...TARGETS] },
    reason: { type: 'string' },
  },
  required: ['verdict', 'target'],
} as const;

/**
 * The screen prompt. The intake addendum rides only while the walk is lit, so a
 * dark consent read keeps today's system bytes.
 */
export async function consentReplyPrompt(): Promise<{
  system: string;
  extras: string[];
  task: Awaited<ReturnType<typeof loadCronSkill>>['meta']['task'];
}> {
  const skill = await loadCronSkill('consent-reply');
  const extras = intakeKatWalkEnabled()
    ? [(await loadCronSkill('intake-kat-consent')).instructions]
    : [];
  return { system: skill.instructions, extras, task: skill.meta.task };
}

/** The user-turn payload. Shared with the eval, which replicates this request shape. */
export function consentReplyUserMessage(input: ConsentReadInput): string {
  return JSON.stringify({
    question: input.question,
    text: input.text,
    ...(input.lastHaleMessage ? { lastHaleMessage: input.lastHaleMessage } : {}),
  });
}

export function toConsentReading(raw: {
  verdict?: unknown;
  target?: unknown;
}): ConsentReadingResult | null {
  if (raw.verdict !== 'yes' && raw.verdict !== 'no' && raw.verdict !== 'neither') return null;
  if (raw.target !== 'discoverability' && raw.target !== 'proposal' && raw.target !== 'none') {
    return null;
  }
  return { verdict: raw.verdict, target: raw.target };
}

function message(err: unknown): string {
  return err instanceof Error ? err.constructor.name : 'unknown';
}

function unreadable(reason: string, detail?: string): null {
  console.info({ reason, detail }, 'consent reply: unreadable');
  return null;
}

/**
 * `client` is a resolver, not a value. A missing key must not throw. It is
 * unreadable, named in the log, and the caller does not act.
 */
export function createConsentReader(client: () => AgentClient): ConsentReader {
  return {
    async read(input) {
      const bounded = input.text.slice(0, MAX_TEXT_CHARS);
      const lastHale = input.lastHaleMessage?.slice(0, MAX_TEXT_CHARS) ?? null;
      let resolved: AgentClient;
      try {
        resolved = client();
      } catch (err) {
        return unreadable('client_unavailable', message(err));
      }

      let prompt: Awaited<ReturnType<typeof consentReplyPrompt>>;
      try {
        prompt = await consentReplyPrompt();
      } catch (err) {
        return unreadable('skill_unavailable', message(err));
      }

      try {
        const { value } = await forceToolJson({
          client: resolved,
          lane: pickLane(prompt.task),
          system: prompt.system,
          ...(prompt.extras.length > 0 ? { systemExtras: prompt.extras } : {}),
          userMessage: consentReplyUserMessage({
            question: input.question,
            text: bounded,
            lastHaleMessage: lastHale,
          }),
          toolName: CONSENT_REPLY_TOOL,
          toolDescription: 'Decide whether this message agrees, refuses, or does neither.',
          inputJsonSchema: CONSENT_REPLY_TOOL_SCHEMA,
          schema: consentReplySchema,
          maxTokens: CONSENT_REPLY_MAX_TOKENS,
        });
        const reading = toConsentReading(value);
        if (!reading) return unreadable('unreadable');
        return reading;
      } catch (err) {
        return unreadable('model_failed', message(err));
      }
    },
  };
}

/** Absence is named. The caller treats null as neither and does not act. */
export async function readConsent(
  reader: ConsentReader | undefined,
  input: ConsentReadInput,
): Promise<ConsentReadingResult | null> {
  if (!reader) {
    console.info(
      { reason: 'not_configured', question: input.question },
      'consent reply: unreadable',
    );
    return null;
  }
  return reader.read(input);
}
