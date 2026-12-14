import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { hasLinkShape, noteLinkGate } from '~/lib/format/link-shape';
import { forceToolJson } from '~/lib/pipeline/structured';
import { moneyCentsIn } from './plan/writer';

/**
 * THE BUBBLES THAT ASK A PARENT BEFORE HALE FILLS A FORM (VIL-927).
 *
 * Hale's AI writes them from facts Hale actually saw. There is no fixed
 * sentence and no fallback line. A draft that drops the child, the session,
 * or the price, or that adds a link or an opt-out footer, does not send.
 * The page itself is a later bubble, never inside these.
 */

export const SIGNUP_APPROVAL_MOMENTS = [
  'ask',
  'remind',
  'price_change',
  'starting',
  'closed',
  'clarify',
] as const;

export type SignupApprovalMoment = (typeof SIGNUP_APPROVAL_MOMENTS)[number];

export interface SignupApprovalSessionFact {
  label: string;
  startsAt: string;
  endsAt: string;
  priceCents: number | null;
  full: boolean;
}

export interface SignupApprovalAskFacts {
  moment: SignupApprovalMoment;
  childFirstName: string | null;
  activityLabel: string | null;
  sessions: readonly SignupApprovalSessionFact[];
  shownPriceCents: number | null;
  registrationUrl: string | null;
  language: string | null;
  waitlist: boolean;
  /** The parent's yes is agreement to the site's terms. Omit when it is not. */
  acceptsSiteTerms?: boolean;
  /** The one session Hale will register. Their yes covers it. */
  chosenSessionLabel?: string | null;
  /** Set only after a Browser Use run exists. The starting message carries it. */
  runId?: string | null;
}

export interface SignupApprovalAskDraft {
  bubbles: string[];
  attachLink: boolean;
}

export interface SignupApprovalAskWriter {
  write(facts: SignupApprovalAskFacts): Promise<SignupApprovalAskDraft | null>;
}

const SHORT = new Set<SignupApprovalMoment>(['starting', 'closed', 'clarify']);
const LINK_MOMENTS = new Set<SignupApprovalMoment>(['ask', 'remind', 'price_change', 'closed']);

export const SIGNUP_APPROVAL_ASK_TOOL = 'signup_approval_ask';
export const SIGNUP_APPROVAL_ASK_MAX_TOKENS = 400;
export const signupApprovalAskSchema = z.object({
  bubbles: z.array(z.string()).min(1).max(4),
  attachLink: z.boolean(),
});
export const SIGNUP_APPROVAL_ASK_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    bubbles: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 4 },
    attachLink: { type: 'boolean' },
  },
  required: ['bubbles', 'attachLink'],
} as const;

function tidyBubble(bubble: string): string {
  return bubble
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function hasAmount(text: string, cents: number): boolean {
  if (moneyCentsIn(text).includes(cents)) return true;
  if (cents % 100 !== 0) return text.includes((cents / 100).toFixed(2));
  const digits = String(cents / 100);
  let from = 0;
  while (from <= text.length) {
    const at = text.indexOf(digits, from);
    if (at < 0) return false;
    const before = at === 0 ? '' : (text[at - 1] ?? '');
    const after = text[at + digits.length] ?? '';
    const digit = (char: string) => char >= '0' && char <= '9';
    if (!digit(before) && !digit(after)) return true;
    from = at + 1;
  }
  return false;
}

/** Why a draft cannot leave. Empty means it can. */
export function signupApprovalAskViolations(
  draft: { bubbles: readonly string[]; attachLink: boolean },
  facts: SignupApprovalAskFacts,
): string[] {
  const out: string[] = [];
  const bubbles = draft.bubbles.map(tidyBubble).filter((bubble) => bubble.length > 0);
  const min = SHORT.has(facts.moment) ? 1 : 2;
  const max = SHORT.has(facts.moment) ? 2 : 4;
  if (bubbles.length < min || bubbles.length > max) out.push('bubble count');
  const joined = bubbles.join('\n');
  for (const bubble of bubbles) {
    if (bubble.length > 180) out.push('bubble too long');
    if (hasLinkShape(bubble)) {
      noteLinkGate('signup-approval-ask', 'redraft');
      out.push('contains a link');
    }
    if (/reply\s+stop/i.test(bubble) || /reply\s+help/i.test(bubble)) out.push('opt-out footer');
    if (bubble === 'STOP' || bubble === 'HELP') out.push('opt-out footer');
  }
  if (facts.childFirstName && !joined.includes(facts.childFirstName)) out.push('missing the child');
  const open = facts.sessions.filter((session) => !session.full);
  const listed = open.length > 0 ? open : facts.sessions;
  const picked = facts.chosenSessionLabel
    ? listed.filter((session) => session.label === facts.chosenSessionLabel)
    : [];
  const labels = picked.length > 0 ? picked : listed;
  if (
    labels.length > 0 &&
    !labels.some((session) => session.label && joined.includes(session.label))
  ) {
    out.push('missing the session');
  }
  if (facts.chosenSessionLabel && !joined.includes(facts.chosenSessionLabel)) {
    out.push('missing the session Hale chose');
  }
  if (labels.length > 1 && facts.moment !== 'starting' && facts.moment !== 'closed') {
    for (const session of labels) {
      if (session.label && !joined.includes(session.label)) out.push('missing a choice');
    }
  }
  const prices = [
    ...new Set(
      labels
        .map((session) => session.priceCents)
        .filter((cents): cents is number => cents != null && cents > 0),
    ),
  ];
  if (facts.moment !== 'starting') {
    if (prices.length === 0) {
      if (moneyCentsIn(joined).some((cents) => cents > 0)) out.push('invented a price');
    } else {
      for (const cents of prices) {
        if (!hasAmount(joined, cents)) out.push('missing the price');
      }
    }
  }
  if (
    facts.moment === 'price_change' &&
    facts.shownPriceCents != null &&
    facts.shownPriceCents > 0
  ) {
    if (!hasAmount(joined, facts.shownPriceCents)) out.push('missing the new price');
  }
  if (draft.attachLink !== LINK_MOMENTS.has(facts.moment)) out.push('link flag');
  return [...new Set(out)];
}

export function signupApprovalAskUserMessage(
  facts: SignupApprovalAskFacts,
  violation: string | null,
): string {
  return JSON.stringify({
    facts: {
      moment: facts.moment,
      childFirstName: facts.childFirstName,
      activityLabel: facts.activityLabel,
      sessions: facts.sessions.map((session) => ({
        label: session.label,
        startsAt: session.startsAt,
        endsAt: session.endsAt,
        priceCents: session.priceCents,
        full: session.full,
      })),
      shownPriceCents: facts.shownPriceCents,
      language: facts.language,
      waitlist: facts.waitlist,
      payer: 'parent',
      ...(facts.acceptsSiteTerms ? { acceptsSiteTerms: true } : {}),
      ...(facts.chosenSessionLabel ? { chosenSessionLabel: facts.chosenSessionLabel } : {}),
      ...(facts.runId?.trim() ? { runId: facts.runId.trim() } : {}),
    },
    violation,
  });
}

function unwritten(reason: string, detail?: string): null {
  console.info({ reason, detail }, 'signup approval ask: not sent');
  return null;
}

function className(err: unknown): string {
  return err instanceof Error ? err.constructor.name : 'unknown';
}

/** `client` is a resolver: a missing key is unwritten, never a throw. */
export function createSignupApprovalAskWriter(
  client: () => AgentClient | null | Promise<AgentClient | null>,
): SignupApprovalAskWriter {
  return {
    async write(facts) {
      if (facts.sessions.length === 0 && facts.moment !== 'closed' && facts.moment !== 'clarify') {
        return unwritten('no_facts');
      }
      let resolved: AgentClient | null;
      try {
        resolved = await client();
      } catch (err) {
        return unwritten('client_unavailable', className(err));
      }
      if (!resolved) return unwritten('client_unavailable');
      let skill: Awaited<ReturnType<typeof loadCronSkill>>;
      try {
        skill = await loadCronSkill('signup-approval-ask');
      } catch (err) {
        return unwritten('skill_unavailable', className(err));
      }
      let note: string | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const { value } = await forceToolJson({
            client: resolved,
            lane: pickLane(skill.meta.task),
            system: skill.instructions,
            userMessage: signupApprovalAskUserMessage(facts, note),
            toolName: SIGNUP_APPROVAL_ASK_TOOL,
            toolDescription: 'Write the short bubbles that ask about this registration.',
            inputJsonSchema: SIGNUP_APPROVAL_ASK_TOOL_SCHEMA,
            schema: signupApprovalAskSchema,
            maxTokens: SIGNUP_APPROVAL_ASK_MAX_TOKENS,
          });
          const bubbles = value.bubbles.map(tidyBubble).filter((bubble) => bubble.length > 0);
          const draft = { bubbles, attachLink: value.attachLink };
          const violations = signupApprovalAskViolations(draft, facts);
          if (violations.length === 0) return draft;
          note = violations.join('; ');
        } catch (err) {
          return unwritten('model_failed', className(err));
        }
      }
      return unwritten('violations', note ?? '');
    },
  };
}
