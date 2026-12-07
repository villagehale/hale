import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { resolveReplyClient } from '~/lib/channel/reply-copy/client';
import { loadCronSkill } from '~/lib/cron/skill';
import { hasLinkShape } from '~/lib/format/link-shape';
import { forceToolJson } from '~/lib/pipeline/structured';

import type { MemoryField, MemoryUpdate } from './memory';

const BUBBLE_MAX = 180;

const bubbleSchema = z.object({ bubble: z.string() }).strict();
const BUBBLE_TOOL = {
  type: 'object',
  properties: { bubble: { type: 'string' } },
  required: ['bubble'],
  additionalProperties: false,
} as const;

const answerSchema = z
  .object({
    known: z.boolean(),
    text: z.string().optional(),
    accepted: z.boolean().optional(),
    emergency_name: z.string().optional(),
    emergency_phone: z.string().optional(),
    emergency_relationship: z.string().optional(),
  })
  .strict();

const ANSWER_TOOL = {
  type: 'object',
  properties: {
    known: { type: 'boolean' },
    text: { type: 'string' },
    accepted: { type: 'boolean' },
    emergency_name: { type: 'string' },
    emergency_phone: { type: 'string' },
    emergency_relationship: { type: 'string' },
  },
  required: ['known'],
  additionalProperties: false,
} as const;

const parentInSchema = z.object({ in: z.boolean() }).strict();
const PARENT_IN_TOOL = {
  type: 'object',
  properties: { in: { type: 'boolean' } },
  required: ['in'],
  additionalProperties: false,
} as const;

function oneBubble(raw: string): string | null {
  const bubble = raw.trim();
  if (!bubble || bubble.length > BUBBLE_MAX) return null;
  if (bubble.split(/\r?\n/).length > 2) return null;
  if (hasLinkShape(bubble)) return null;
  return bubble;
}

async function clientOrNull(
  client: () => AgentClient | null | Promise<AgentClient | null>,
): Promise<AgentClient | null> {
  try {
    return await client();
  } catch {
    return null;
  }
}

async function skillOrNull(name: string) {
  try {
    return await loadCronSkill(name);
  } catch {
    return null;
  }
}

export async function writeFieldAsk(
  client: () => AgentClient | null | Promise<AgentClient | null>,
  facts: { field: string; language: string; label?: string },
): Promise<string | null> {
  const resolved = await clientOrNull(client);
  const skill = await skillOrNull('signup-field-ask');
  if (!resolved || !skill) return null;
  try {
    const { value } = await forceToolJson({
      client: resolved,
      lane: pickLane(skill.meta.task),
      system: skill.instructions,
      userMessage: JSON.stringify({ facts }),
      toolName: 'signup_field_ask',
      toolDescription: 'One question for the one field Hale has never been told.',
      inputJsonSchema: BUBBLE_TOOL,
      schema: bubbleSchema,
      maxTokens: 200,
    });
    return oneBubble(value.bubble);
  } catch {
    return null;
  }
}

export async function writeAccountLink(
  client: () => AgentClient | null | Promise<AgentClient | null>,
  facts: { language: string; kind: 'create' | 'sign_in' },
): Promise<string | null> {
  const resolved = await clientOrNull(client);
  const skill = await skillOrNull('signup-account-link');
  if (!resolved || !skill) return null;
  try {
    const { value } = await forceToolJson({
      client: resolved,
      lane: pickLane(skill.meta.task),
      system: skill.instructions,
      userMessage: JSON.stringify({ facts }),
      toolName: 'signup_account_link',
      toolDescription: 'One short bubble. The link is added after it.',
      inputJsonSchema: BUBBLE_TOOL,
      schema: bubbleSchema,
      maxTokens: 200,
    });
    return oneBubble(value.bubble);
  } catch {
    return null;
  }
}

export function answerUpdate(
  field: MemoryField,
  value: z.infer<typeof answerSchema>,
): MemoryUpdate | null {
  if (!value.known) return null;
  if (field === 'waiver') {
    if (typeof value.accepted !== 'boolean') return null;
    return { field, value: value.accepted };
  }
  if (field === 'emergency_contact') {
    const name = value.emergency_name?.trim() ?? '';
    const phone = value.emergency_phone?.trim() ?? '';
    const relationship = value.emergency_relationship?.trim() ?? '';
    if (!name || !phone || !relationship) return null;
    return { field, value: { name, phone, relationship } };
  }
  if (value.text === undefined) return null;
  if ((field === 'medical_notes' || field === 'allergy_notes') && value.text.trim() === '') {
    return { field, value: '' };
  }
  const text = value.text.trim();
  if (!text) return null;
  return { field, value: text };
}

export async function readFieldAnswer(
  client: () => AgentClient | null | Promise<AgentClient | null>,
  field: MemoryField,
  body: string,
): Promise<MemoryUpdate | null> {
  const resolved = await clientOrNull(client);
  const skill = await skillOrNull('signup-field-read');
  if (!resolved || !skill) return null;
  try {
    const { value } = await forceToolJson({
      client: resolved,
      lane: pickLane(skill.meta.task),
      system: skill.instructions,
      userMessage: JSON.stringify({ facts: { field, body } }),
      toolName: 'signup_field_read',
      toolDescription: 'The field the parent just answered, or known false.',
      inputJsonSchema: ANSWER_TOOL,
      schema: answerSchema,
      maxTokens: 300,
    });
    return answerUpdate(field, value);
  } catch {
    return null;
  }
}

/** The text the parent gave for a page field that is not a family column. */
export async function readPageFieldAnswer(
  client: () => AgentClient | null | Promise<AgentClient | null>,
  field: { key: string; label: string },
  body: string,
): Promise<string | null> {
  const resolved = await clientOrNull(client);
  const skill = await skillOrNull('signup-field-read');
  if (!resolved || !skill) return null;
  try {
    const { value } = await forceToolJson({
      client: resolved,
      lane: pickLane(skill.meta.task),
      system: skill.instructions,
      userMessage: JSON.stringify({ facts: { field: field.key, label: field.label, body } }),
      toolName: 'signup_field_read',
      toolDescription: 'The field the parent just answered, or known false.',
      inputJsonSchema: ANSWER_TOOL,
      schema: answerSchema,
      maxTokens: 300,
    });
    if (!value.known) return null;
    const text = value.text?.trim() ?? '';
    return text || null;
  } catch {
    return null;
  }
}

export async function readParentIn(
  client: () => AgentClient | null | Promise<AgentClient | null>,
  body: string,
): Promise<boolean | null> {
  const resolved = await clientOrNull(client);
  const skill = await skillOrNull('signup-parent-in-read');
  if (!resolved || !skill) return null;
  try {
    const { value } = await forceToolJson({
      client: resolved,
      lane: pickLane(skill.meta.task),
      system: skill.instructions,
      userMessage: JSON.stringify({ facts: { body } }),
      toolName: 'signup_parent_in_read',
      toolDescription: 'Whether the parent is signed in on the site.',
      inputJsonSchema: PARENT_IN_TOOL,
      schema: parentInSchema,
      maxTokens: 80,
    });
    return value.in;
  } catch {
    return null;
  }
}

export async function defaultAskClient(): Promise<AgentClient | null> {
  return resolveReplyClient(undefined);
}
