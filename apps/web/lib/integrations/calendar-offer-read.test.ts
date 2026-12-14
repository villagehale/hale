import { describe, expect, it } from 'vitest';
import { toCoachOffer } from './calendar-offer-read';
import { receiptLineOk } from './offer-receipt';

describe('toCoachOffer', () => {
  it('keeps a past instant for the recorder to refuse', () => {
    const startsAt = new Date('2026-10-01T20:15:00.000Z');
    expect(
      toCoachOffer({
        offer: true,
        title: 'Gymnastics',
        startsAt: startsAt.toISOString(),
        location: '',
      }),
    ).toEqual({ status: 'offer', title: 'Gymnastics', startsAt, location: null });
  });

  it('returns none when the sentence is not an offer', () => {
    expect(
      toCoachOffer({
        offer: false,
        title: 'Gymnastics',
        startsAt: '2026-10-04T13:00:00.000Z',
        location: '',
      }),
    ).toEqual({ status: 'none', reason: 'no_offer' });
  });

  it('returns unreadable when the instant does not parse', () => {
    expect(
      toCoachOffer({ offer: true, title: 'Gymnastics', startsAt: 'Thursday', location: 'the gym' }),
    ).toEqual({ status: 'none', reason: 'unreadable' });
  });
});

describe('receiptLineOk', () => {
  const facts = {
    happened: 'added' as const,
    title: 'Gymnastics',
    when: 'Sunday, Oct 4 at 9:00 a.m.',
    parentReply: '好的',
  };

  it('accepts a line that carries both facts', () => {
    expect(receiptLineOk('Gymnastics is on your week, Sunday, Oct 4 at 9:00 a.m.', facts)).toBe(
      true,
    );
  });

  it('rejects a line that drops the rendered instant', () => {
    expect(receiptLineOk('Gymnastics is on your week.', facts)).toBe(false);
  });

  it('accepts the same instant in the language of the latest reply, and refuses 您', () => {
    expect(receiptLineOk('好的，Gymnastics 已经在你这周了，10月4日上午9:00。', facts)).toBe(true);
    expect(
      receiptLineOk('Gymnastics is on your week, Sunday, Oct 4 at 9:00 a.m.', {
        ...facts,
        parentReply: 'yes please',
      }),
    ).toBe(true);
    expect(receiptLineOk('已为您将 Gymnastics 添加到本周日程，10月4日上午9:00。', facts)).toBe(
      false,
    );
    expect(
      receiptLineOk('Gymnastics 放在这周了。', { ...facts, parentReply: 'I meant Thursday' }),
    ).toBe(false);
  });
});
