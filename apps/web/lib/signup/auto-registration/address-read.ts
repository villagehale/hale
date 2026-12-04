import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { budgetedAnthropic } from '~/lib/pipeline/client';
import { forceToolJson } from '~/lib/pipeline/structured';

import type { AddressClassifier, AddressLabel, AddressLabelKind } from './address';

export const ADDRESS_READ_SKILL = 'auto-registration-address-read';
export const ADDRESS_READ_TOOL = 'auto_registration_address_read';

const KINDS = ['country', 'region', 'locality', 'postal', 'street', 'other'] as const;

const labelSchema = z
  .object({
    controls: z
      .array(
        z
          .object({
            id: z.string(),
            kind: z.enum(KINDS),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

const LABEL_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    controls: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          kind: { type: 'string', enum: [...KINDS] },
        },
        required: ['id', 'kind'],
        additionalProperties: false,
      },
    },
  },
  required: ['controls'],
  additionalProperties: false,
} as const;

/** One small extract. Twelve seconds, no SDK retry: a stalled read hands the page back. */
const ADDRESS_READ_BUDGET = { timeout: 12_000, maxRetries: 0 } as const;

function client(): AgentClient | null {
  try {
    return budgetedAnthropic(ADDRESS_READ_BUDGET, { stage: 'registration' });
  } catch {
    return null;
  }
}

function covered(
  controls: readonly { id: string }[],
  labels: readonly { id: string; kind: AddressLabelKind }[],
): AddressLabel[] | null {
  const kindOf = new Map(labels.map((label) => [label.id, label.kind]));
  if (!controls.every((control) => kindOf.has(control.id))) return null;
  return controls.map((control) => ({
    id: control.id,
    kind: kindOf.get(control.id) ?? 'other',
  }));
}

/**
 * Asks the model which controls are the address. No key, a draft that skips an
 * id, or a throw: null. The caller hands the page back and types nothing.
 */
export const classifyAddressControls: AddressClassifier = async (controls) => {
  if (controls.length === 0) return [];
  const resolved = client();
  if (!resolved) return null;
  try {
    const skill = await loadCronSkill(ADDRESS_READ_SKILL);
    const shown = controls.map((control) => ({
      id: control.id,
      name: control.name.slice(0, 120),
      required: control.required,
      options: control.options.slice(0, 40).map((option) => option.slice(0, 80)),
    }));
    const { value } = await forceToolJson({
      client: resolved,
      lane: pickLane(skill.meta.task),
      system: skill.instructions,
      userMessage: JSON.stringify({ controls: shown }),
      toolName: ADDRESS_READ_TOOL,
      toolDescription: 'Label each form control. Do not invent an id.',
      inputJsonSchema: LABEL_TOOL_SCHEMA,
      schema: labelSchema,
      maxTokens: 600,
    });
    return covered(controls, value.controls);
  } catch {
    return null;
  }
};
