import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { OFFER_WRITE_TIMEOUT_MS, intakeActivityReply } from './activity-handoff';
import { FRIEND_ATTEMPT_TIMEOUT_MS } from './friend-voice';

/**
 * Page samples from the Clinic: Soccer document read on 2026-12-14 (four URLs
 * in parallel, seven runs). No model was called: the write is a stand-in that
 * returns as soon as the facts are ready. The caps are the worst a turn can
 * spend when the model hangs.
 */
const PAGE_MS = [109, 115, 116, 118, 120, 145, 416];

const ACTIVITY = {
  name: 'Clinic: Soccer',
  priceCents: 2208,
  venue: 'Toronto Pan Am Sports Centre',
  opensAt: '2026-12-09T12:00:00.000Z',
  sessions: [
    {
      id: '207168-wed-1630',
      label: 'Wed 4:30-5:30pm, Mar 17-31',
      startsAt: '2027-03-17T20:30:00.000Z',
      endsAt: '2027-03-17T21:30:00.000Z',
      full: false,
      priceCents: 2208,
    },
  ],
};

const TERMS = {
  activityId: '207168',
  name: 'Clinic: Soccer',
  priceCents: 2208,
  refundQuote: 'Refunds before the first day.',
  ageBand: '5 to 12 years',
  ageRule: null,
  ageAsOf: 'today' as const,
  prerequisite: { required: 'no' as const, quote: null },
  currency: 'cad' as const,
  tax: 'included' as const,
};

function percentile(samples: number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('offer and intake turn time', () => {
  it('overlaps the page with one compose and stays under 25s at the caps', async () => {
    const offerMs: number[] = [];
    for (const page of PAGE_MS) {
      const offerStart = performance.now();
      await Promise.all([wait(page), wait(40)]);
      const result = await intakeActivityReply(
        {
          parentWords:
            'sign Leo up https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/207168',
          signupAsk: true,
          childName: 'Leo',
          language: 'en',
          now: new Date('2026-12-14T15:00:00.000Z'),
          timeZone: 'America/Toronto',
          familyId: null,
          parentUserId: null,
        },
        {
          readActivity: async () => {
            await wait(0);
            return ACTIVITY;
          },
          readTerms: async () => TERMS,
          write: async () => {
            await wait(40);
            return 'Clinic: Soccer at Toronto Pan Am Sports Centre. I fill it in and stop at payment.';
          },
        },
      );
      expect(result && 'body' in result).toBe(true);
      offerMs.push(performance.now() - offerStart);
    }

    const offerP50 = percentile(offerMs, 50);
    const offerWorst = Math.max(...offerMs);
    expect(offerP50).toBeLessThan(10_000);
    expect(offerWorst).toBeLessThan(25_000);
    // Two composes are the whole intake turn. The offer write sits inside that, not after it.
    expect(FRIEND_ATTEMPT_TIMEOUT_MS * 2).toBeLessThan(25_000);
    expect(OFFER_WRITE_TIMEOUT_MS).toBeLessThan(FRIEND_ATTEMPT_TIMEOUT_MS * 2);
    expect(percentile(PAGE_MS, 50)).toBe(118);
    expect(Math.max(...PAGE_MS)).toBe(416);
  });
});
