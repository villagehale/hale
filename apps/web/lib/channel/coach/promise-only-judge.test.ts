import type { AgentClient } from '@hale/agent';
import { describe, expect, it } from 'vitest';
import { loadCronSkill } from '~/lib/cron/skill';
import { judgePromiseOnlyDraft, promiseOnlyUserMessage } from './promise-only-judge';

/**
 * Mechanics of the promise-only gate. Whether a real model reads the right
 * drafts is not stubbed here: this client never leaves the process.
 */

function dryClient(
  body: unknown,
  seen: { user?: string; system?: string; required?: string[] }[] = [],
) {
  return () =>
    ({
      messages: {
        async create(req: {
          system?: Array<{ text?: string }>;
          messages?: Array<{ content?: string }>;
          output_config?: { format?: { schema?: { required?: string[] } } };
        }) {
          seen.push({
            user: req.messages?.[0]?.content,
            system: (req.system ?? []).map((block) => block.text ?? '').join(''),
            required: req.output_config?.format?.schema?.required,
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(body) }],
            usage: { input_tokens: 5, output_tokens: 5 },
            stop_reason: 'end_turn',
          };
        },
      },
    }) as unknown as AgentClient;
}

describe('judgePromiseOnlyDraft', () => {
  it('reads a promise-only draft from the model verdict', async () => {
    const seen: { user?: string; required?: string[] }[] = [];
    const draft = "I'll keep looking and text you what I find.";
    const gate = await judgePromiseOnlyDraft(
      dryClient({ reason: 'only a promise, no class', promise_only: 'yes' }, seen),
      draft,
    );
    expect(gate).toEqual({ verdict: 'promise_only' });
    expect(seen[0]?.user).toBe(promiseOnlyUserMessage(draft));
    expect(seen[0]?.required).toEqual(['reason', 'promise_only']);
  });

  it('sends when the model says a class is named', async () => {
    const gate = await judgePromiseOnlyDraft(
      dryClient({ reason: 'a class is named', promise_only: 'no' }),
      'Leisure Skate: Child with Caregiver is Sundays at Irving W. Chapley.',
    );
    expect(gate).toEqual({ verdict: 'send' });
  });

  it('names a missing client and does not treat that as a promise', async () => {
    const gate = await judgePromiseOnlyDraft(() => {
      throw new Error('ANTHROPIC_API_KEY is not set');
    }, "I'll keep looking.");
    expect(gate).toEqual({ verdict: 'unjudged', reason: 'client_unavailable' });
  });

  it('names a judge that returns nothing usable', async () => {
    const gate = await judgePromiseOnlyDraft(
      dryClient({ reason: '', promise_only: 'maybe' }),
      "I'll keep looking.",
    );
    expect(gate).toEqual({ verdict: 'unjudged', reason: 'judge_failed' });
  });

  it('loads a skill that judges and does not write the reply', async () => {
    const skill = await loadCronSkill('coach-promise-only-judge');
    const prose = skill.instructions.replace(/\s+/g, ' ');
    expect(skill.meta.task).toBe('triage');
    expect(skill.meta.tools).toEqual([]);
    expect(prose).toContain('do not rewrite');
    expect(prose).toContain('whatever language');
    expect(prose).toContain('Do not match a word list');
  });
});
