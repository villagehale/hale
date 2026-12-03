import { describe, expect, it } from 'vitest';
import { RATE_LIMITS } from '~/lib/rate-limit/config';
import { FREE_TIER_FAIR_USE_PROPOSAL_USD_CENTS_PER_MONTH } from './free-tier.js';

describe('free tier', () => {
  it('proposes US$2 a month as the fair-use line and does not enforce it', () => {
    expect(FREE_TIER_FAIR_USE_PROPOSAL_USD_CENTS_PER_MONTH).toBe(200);
  });

  it('documents the abuse guards that exist today', () => {
    expect(RATE_LIMITS['sms-agent-turn']).toEqual({ limit: 20, windowSec: 3600 });
    expect(RATE_LIMITS['sms-inbound']).toEqual({ limit: 30, windowSec: 3600 });
    expect(RATE_LIMITS['email-inbound']).toEqual({ limit: 30, windowSec: 3600 });
    expect(RATE_LIMITS['email-forward']).toEqual({ limit: 20, windowSec: 3600 });
  });
});
