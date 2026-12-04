import { type AgentClient, pickLane } from '@hale/agent';
import { z } from 'zod';
import { loadCronSkill } from '~/lib/cron/skill';
import { CRON_SWEEP_CLIENT_OPTIONS, budgetedAnthropic } from '~/lib/pipeline/client';
import { forceToolJson } from '~/lib/pipeline/structured';

import type { DryAction, DryView } from './dry-run';

export const DRY_RUN_STEP_SKILL = 'auto-registration-dry-run-step';
export const DRY_RUN_STEP_TOOL = 'auto_registration_dry_run_step';

const stepSchema = z
  .object({
    kind: z.enum(['click', 'type', 'select', 'stop']),
    controlId: z.string().optional(),
    text: z.string().optional(),
    reason: z.string().optional(),
  })
  .strict();

const STEP_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['click', 'type', 'select', 'stop'] },
    controlId: { type: 'string' },
    text: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['kind'],
  additionalProperties: false,
} as const;

function client(): AgentClient | null {
  try {
    return budgetedAnthropic(CRON_SWEEP_CLIENT_OPTIONS, { stage: 'registration' });
  } catch {
    return null;
  }
}

/** The next click. No key, or a draft that is not an action: stop, before a browser is asked to type. */
export async function proposeDryRunStep(view: DryView): Promise<DryAction> {
  const resolved = client();
  if (!resolved) return { kind: 'stop', reason: 'proposer_unavailable' };
  try {
    const skill = await loadCronSkill(DRY_RUN_STEP_SKILL);
    const { value } = await forceToolJson({
      client: resolved,
      lane: pickLane(skill.meta.task),
      system: skill.instructions,
      userMessage: JSON.stringify({ view }),
      toolName: DRY_RUN_STEP_TOOL,
      toolDescription:
        'Choose the next dry-run action. Stop rather than pay, submit, or invent an address.',
      inputJsonSchema: STEP_TOOL_SCHEMA,
      schema: stepSchema,
      maxTokens: 400,
    });
    if (value.kind === 'stop') return { kind: 'stop', reason: value.reason ?? 'stopped_early' };
    if (!value.controlId) return { kind: 'stop', reason: 'field_not_found' };
    if (value.kind === 'click') return { kind: 'click', controlId: value.controlId };
    return { kind: value.kind, controlId: value.controlId, text: value.text ?? '' };
  } catch {
    return { kind: 'stop', reason: 'proposer_unavailable' };
  }
}
