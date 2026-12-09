import { describe, expect, it } from 'vitest';
import {
  paidCalendarFacts,
  paymentMomentSends,
  paymentNoticeViolations,
  type PaymentNoticeFacts,
} from './notice';

const LINK = 'https://app.villagehale.com/l/PayFixture1';

function facts(extra: Partial<PaymentNoticeFacts> = {}): PaymentNoticeFacts {
  return {
    moment: 'pay_link',
    link: LINK,
    program: 'Swim Kids 3',
    childFirstName: 'Pip',
    providerHost: 'register.example-rec.test',
    city: 'Toronto',
    dayTime: 'Sat Jan 10 at 9:30',
    priceCents: 1815,
    currency: 'cad',
    confirmationNumber: null,
    amountCents: null,
    firstClass: null,
    holdMinutes: 10,
    minsLeft: null,
    calendar: null,
    charged: null,
    waitlist: null,
    rerun: false,
    language: null,
    ...extra,
  };
}

describe('payment notice shape', () => {
  it('sends nothing when the hold expires', () => {
    expect(paymentMomentSends('expired_idle')).toBe(false);
    expect(paymentMomentSends('expired_retry')).toBe(false);
    expect(paymentMomentSends('nudge')).toBe(true);
    expect(paymentNoticeViolations('The hold ran out.', facts({ moment: 'expired_idle', link: null }))).toEqual([
      'this moment sends nothing',
    ]);
  });

  it('rejects a live browser host, founding, and a bubble over 80 characters', () => {
    expect(paymentNoticeViolations('https://live.browser-use.com/s/secret', facts()).join(' ')).toMatch(
      /browser-use\.com/,
    );
    expect(
      paymentNoticeViolations('This is a founding note.', facts({ link: null })).join(' '),
    ).toMatch(/founding/);
    expect(paymentNoticeViolations('x'.repeat(81), facts({ link: null })).join(' ')).toMatch(/80/);
  });

  it('a nudge carries the handed link and no other', () => {
    const nudge = facts({ moment: 'nudge', minsLeft: 4 });
    expect(paymentNoticeViolations('About four minutes left.', nudge)).toContain(
      'missing the hand-off link',
    );
    expect(paymentNoticeViolations(`About four minutes left.\n\n${LINK}`, nudge)).toEqual([]);
    expect(
      paymentNoticeViolations('About four minutes.', facts({ moment: 'nudge', link: null })),
    ).not.toContain('a nudge carries no link');
  });

  it('names Google only when the placement was written', () => {
    expect(paidCalendarFacts('written', 'https://app.villagehale.com/api/ics/event/x')).toEqual({
      calendar: 'google',
      link: null,
    });
    expect(paidCalendarFacts('flag_off', 'https://app.villagehale.com/api/ics/event/x').calendar).toBe(
      'hale',
    );
    expect(paidCalendarFacts('failed', null).calendar).toBe('google_failed');
  });
});
