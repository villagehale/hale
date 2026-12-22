import { defineTool } from '@hale/agent';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createTurnOfferLedger } from './coach/tools';
import {
  foundFromCheckpoints,
  inboundAttemptIsLast,
  memoryTurnCheckpoints,
  openTurnResume,
  toolStepKey,
  wrapToolsForResume,
} from './turn-resume';

const FAMILY = '11111111-1111-4111-8111-111111111111';
const MESSAGE = '33333333-3333-4333-8333-333333333333';

afterEach(() => {
  // biome-ignore lint/performance/noDelete: process.env only unsets with delete
  delete process.env.TURN_RESUME_ENABLED;
});

describe('inboundAttemptIsLast', () => {
  it('is the claim whose retry count has reached the job limit', () => {
    expect(inboundAttemptIsLast({ retry_count: 3, retry_limit: 3 })).toBe(true);
    expect(inboundAttemptIsLast({ retry_count: 2, retry_limit: 3 })).toBe(false);
    expect(inboundAttemptIsLast({})).toBe(false);
  });
});

describe('turn resume checkpoints', () => {
  it('reuses a finished tool result and restores the find ledger', async () => {
    process.env.TURN_RESUME_ENABLED = 'true';
    const store = memoryTurnCheckpoints();
    const resume = openTurnResume({
      familyId: FAMILY,
      channelMessageId: MESSAGE,
      store,
    });
    let calls = 0;
    const tool = defineTool({
      name: 'find_activities',
      description: 'x',
      inputSchema: z.object({ subject: z.string() }),
      monetary: false,
      touchesChildContent: false,
      handler: async () => {
        calls += 1;
        return { found: true as const, picks: [{ name: 'Saturday swim', ref: 'abc123' }] };
      },
    });
    const ledger = createTurnOfferLedger();
    const [wrapped] = wrapToolsForResume([tool], resume, ledger);
    const input = { subject: 'swim' };
    await wrapped?.handler(input, { familyId: FAMILY, actor: FAMILY });
    const again = createTurnOfferLedger();
    const [rewrapped] = wrapToolsForResume([tool], resume, again);
    const result = await rewrapped?.handler(input, { familyId: FAMILY, actor: FAMILY });

    expect(calls).toBe(1);
    expect(result).toEqual({ found: true, picks: [{ name: 'Saturday swim', ref: 'abc123' }] });
    expect(again.finds()).toEqual([{ title: 'Saturday swim', url: null }]);
    expect(toolStepKey('find_activities', input)).toBe(
      toolStepKey('find_activities', { subject: 'swim' }),
    );
  });

  it('does not open a store while the flag is off', () => {
    // biome-ignore lint/performance/noDelete: process.env only unsets with delete
    delete process.env.TURN_RESUME_ENABLED;
    expect(
      openTurnResume({
        familyId: FAMILY,
        channelMessageId: MESSAGE,
        store: memoryTurnCheckpoints(),
      }),
    ).toBeNull();
  });

  it('hands saved finds to a last-resort reply', () => {
    expect(
      foundFromCheckpoints([
        {
          stepKey: 'tool:find_activities:abcd',
          value: { found: true, picks: [{ name: 'Saturday swim', ref: 'abc123' }] },
        },
      ]),
    ).toEqual([{ title: 'Saturday swim', venue: null, ref: 'abc123' }]);
  });
});
