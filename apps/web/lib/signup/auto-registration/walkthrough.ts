import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { forceToolJson } from '~/lib/pipeline/structured';

import { asBubbles } from '../plan/bubbles';
import { clocksIn, moneyCentsIn, planReplyText, planReplyViolations } from '../plan/writer';

export const SIGNUP_WALKTHROUGH_SKILL = 'signup-walkthrough';
export const SIGNUP_WALKTHROUGH_TOOL = 'signup_walkthrough';
export const SIGNUP_WALKTHROUGH_MAX_TOKENS = 800;
export const SIGNUP_WALKTHROUGH_TOOL_DESCRIPTION =
  'Write the short registration walkthrough the parent sees.';
export const WALKTHROUGH_MAX_BUBBLES = 6;
export const WALKTHROUGH_MAX_CHARS = 180;

const PLATFORM_WORD =
  /\b(activenet|activecommunities|perfectmind|civicrec|recdesk|amilia|sportsplus)\b/i;

export const signupWalkthroughSchema = z
  .object({
    bubbles: z.array(z.string()).min(1),
  })
  .strict();

export const SIGNUP_WALKTHROUGH_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    bubbles: { type: 'array', items: { type: 'string' } },
  },
  required: ['bubbles'],
  additionalProperties: false,
} as const;

export interface WalkthroughFacts {
  language: string;
  childFirstName: string | null;
  sessionLabel: string | null;
  handoff: 'link_follows' | 'address';
  untrusted_steps: string[];
}

export type WalkthroughWriter = (facts: WalkthroughFacts) => Promise<string[] | null>;

export function walkthroughUserMessage(facts: WalkthroughFacts, violation: string | null): string {
  return JSON.stringify(violation === null ? { facts } : { facts, violation });
}

function allowedNumbers(facts: WalkthroughFacts): { money: Set<number>; clocks: Set<number> } {
  const money = new Set<number>();
  const clocks = new Set<number>();
  for (const blob of [facts.sessionLabel ?? '', ...facts.untrusted_steps]) {
    for (const cents of moneyCentsIn(blob)) money.add(cents);
    for (const mins of clocksIn(blob)) clocks.add(mins);
  }
  return { money, clocks };
}

/** Why a draft cannot leave. Empty means it can. Checked on the raw bubbles, before flattening. */
export function walkthroughShapeViolations(
  bubbles: readonly string[],
  facts: WalkthroughFacts,
): string[] {
  const out: string[] = [];
  if (bubbles.length < 1 || bubbles.length > WALKTHROUGH_MAX_BUBBLES) {
    out.push(`bubble count ${bubbles.length}`);
  }
  const allowed = allowedNumbers(facts);
  for (const raw of bubbles) {
    const lines = raw.split(/\r?\n/);
    if (lines.length > 2) out.push('more than two lines');
    if (raw.trim().length > WALKTHROUGH_MAX_CHARS) out.push('too long');
    if (PLATFORM_WORD.test(raw)) out.push('platform name');
    const sent = planReplyText(raw);
    out.push(...planReplyViolations(sent));
    if (moneyCentsIn(sent).some((cents) => !allowed.money.has(cents))) out.push('invented figure');
    if (clocksIn(sent).some((mins) => !allowed.clocks.has(mins))) out.push('invented figure');
  }
  return out;
}

/**
 * The exact page url goes after the first bubble, and only there. A bubble that
 * already contains it, or that fails the shape gate, sends nothing.
 */
export function walkthroughReplies(bubbles: readonly string[], exactUrl: string): string[] | null {
  const sent = bubbles.map(planReplyText);
  if (sent.some((bubble) => bubble.includes(exactUrl))) return null;
  return [sent[0] ?? '', exactUrl, ...sent.slice(1)].filter(
    (bubble, index) => index === 1 || bubble.length > 0,
  );
}

export function createWalkthroughWriter(
  client: () => AgentClient | null | Promise<AgentClient | null>,
): WalkthroughWriter {
  return async (facts) => {
    let resolved: AgentClient | null;
    try {
      resolved = await client();
    } catch {
      return null;
    }
    if (!resolved) return null;
    let skill: Awaited<ReturnType<typeof loadCronSkill>>;
    try {
      skill = await loadCronSkill(SIGNUP_WALKTHROUGH_SKILL);
    } catch {
      return null;
    }
    let note: string | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const { value } = await forceToolJson({
          client: resolved,
          lane: pickLane(skill.meta.task),
          system: skill.instructions,
          userMessage: walkthroughUserMessage(facts, note),
          toolName: SIGNUP_WALKTHROUGH_TOOL,
          toolDescription: SIGNUP_WALKTHROUGH_TOOL_DESCRIPTION,
          inputJsonSchema: SIGNUP_WALKTHROUGH_TOOL_SCHEMA,
          schema: signupWalkthroughSchema,
          maxTokens: SIGNUP_WALKTHROUGH_MAX_TOKENS,
        });
        const bubbles = asBubbles(value.bubbles);
        if (!bubbles) return null;
        const violations = walkthroughShapeViolations(bubbles, facts);
        if (violations.length === 0) return bubbles.map(planReplyText);
        note = violations.join('; ');
      } catch {
        return null;
      }
    }
    console.info({ code: 'violations', note }, 'signup walkthrough: not sent');
    return null;
  };
}
