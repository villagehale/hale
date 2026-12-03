import { describe, expect, it } from 'vitest';
import { SIGNUP_ENDING_IDS, endingFor, unheardEnding } from './endings';

describe('every auto-registration ending has someone to tell (VIL-874)', () => {
  it.each(SIGNUP_ENDING_IDS)('%s reaches a parent through a writer on both lanes', (id) => {
    for (const lane of ['one_shot', 'plan'] as const) {
      const route = endingFor(id, lane);
      expect(route.tell).toBe('parent');
      expect(route.writer).toBe(lane === 'plan' ? 'plan-reply' : 'signup-outcome-reply');
      expect(route.audience).toBe(lane === 'plan' ? 'approving_parent' : 'direct_or_group');
    }
  });

  it('a text that cannot be written or sent pages #ops and names no parent copy', () => {
    expect(unheardEnding('one_shot')).toEqual({
      tell: 'ops',
      page: 'registration_text_unwritten',
    });
    expect(unheardEnding('plan')).toEqual({
      tell: 'ops',
      page: 'registration_notice_failed',
    });
  });
});
