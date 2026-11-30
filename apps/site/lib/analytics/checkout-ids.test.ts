import { describe, expect, it } from 'vitest';
import { readCheckoutIds, writeCheckoutIds } from './checkout-ids';

const distinctId = '0123456789abcdef';
const sessionId = '019a22b6-0000-7000-8000-0000000000e2';

describe('the ids a sale tap sends', () => {
  it('are read as they were written', () => {
    expect(readCheckoutIds(writeCheckoutIds({ distinctId, sessionId }))).toEqual({
      distinctId,
      sessionId,
    });
    expect(readCheckoutIds(writeCheckoutIds({ distinctId, sessionId: null }))).toEqual({
      distinctId,
      sessionId: null,
    });
  });

  it.each([
    { distinctId: null, sessionId },
    { distinctId: 'parent@example.com', sessionId },
    { distinctId: 'cs_test_session_id', sessionId },
    { distinctId: 'short', sessionId },
  ])('are none, the session included, with %o', (ids) => {
    expect(writeCheckoutIds(ids).toString()).toBe('');
    const sent = new URLSearchParams({ ph_session_id: sessionId });
    if (ids.distinctId) sent.set('ph_distinct_id', ids.distinctId);
    expect(readCheckoutIds(sent)).toBeNull();
  });

  it('drop a session id that is not one', () => {
    const sent = new URLSearchParams({
      ph_distinct_id: distinctId,
      ph_session_id: 'cs_test_session_id',
    });
    expect(readCheckoutIds(sent)).toEqual({ distinctId, sessionId: null });
  });
});
