import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { loadCronSkill } from '~/lib/cron/skill';
import { forceToolJson } from '~/lib/pipeline/structured';

/**
 * Whether a provider message is a staff-approval wait, an approval, or neither.
 * The skill decides. This module does not match phrases. hard rule #2.
 */

export const ACCOUNT_APPROVAL_SKILL = 'signup-account-approval';
export const ACCOUNT_APPROVAL_TOOL = 'signup_account_approval';
export const ACCOUNT_APPROVAL_MAX_TOKENS = 200;
const SUBJECT_MAX = 300;
const BODY_MAX = 6_000;

export const ACCOUNT_APPROVAL_KINDS = ['pending_approval', 'approved', 'other'] as const;
export type AccountApprovalKind = (typeof ACCOUNT_APPROVAL_KINDS)[number];

const approvalSchema = z.object({ kind: z.enum(ACCOUNT_APPROVAL_KINDS) }).strict();

export const ACCOUNT_APPROVAL_TOOL_SCHEMA = {
  type: 'object',
  properties: { kind: { type: 'string', enum: [...ACCOUNT_APPROVAL_KINDS] } },
  required: ['kind'],
  additionalProperties: false,
} as const;

/** The user turn the eval records and the runtime sends. Bodies are capped, never logged. */
export function accountApprovalUserMessage(note: { subject: string; body: string }): string {
  return JSON.stringify({
    facts: {
      subject: note.subject.slice(0, SUBJECT_MAX),
      body: note.body.slice(0, BODY_MAX),
    },
  });
}

export async function judgeAccountApproval(
  client: () => AgentClient | null | Promise<AgentClient | null>,
  note: { subject: string; body: string },
): Promise<AccountApprovalKind | null> {
  let resolved: AgentClient | null;
  try {
    resolved = await client();
  } catch {
    return null;
  }
  if (!resolved) return null;
  let skill: Awaited<ReturnType<typeof loadCronSkill>>;
  try {
    skill = await loadCronSkill(ACCOUNT_APPROVAL_SKILL);
  } catch {
    return null;
  }
  try {
    const { value } = await forceToolJson({
      client: resolved,
      lane: pickLane(skill.meta.task),
      system: skill.instructions,
      userMessage: accountApprovalUserMessage(note),
      toolName: ACCOUNT_APPROVAL_TOOL,
      toolDescription: 'What this provider message means for the new account.',
      inputJsonSchema: ACCOUNT_APPROVAL_TOOL_SCHEMA,
      schema: approvalSchema,
      maxTokens: ACCOUNT_APPROVAL_MAX_TOKENS,
    });
    return value.kind;
  } catch {
    return null;
  }
}

export function defaultApprovalJudge(note: {
  subject: string;
  body: string;
}): Promise<AccountApprovalKind | null> {
  return judgeAccountApproval(() => resolveReplyClient(undefined), note);
}
