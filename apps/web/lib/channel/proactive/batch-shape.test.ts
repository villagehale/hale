import { describe, expect, it } from 'vitest';
import {
  type BatchLine,
  PROACTIVE_SEND_ITEM_CAP,
  combinedSendFits,
  draftInFamilyLanguage,
  sendShapeRefusal,
  shapeProactiveBatch,
  stackedCalendarReminders,
} from './batch-shape';
import { BURST_LINES, BURST_REVIEW, BURST_TZ, burstBubble } from './burst-lines';
import { TEXT_CHARS } from './tools';

const NOW = BURST_REVIEW;
/** Tue Dec 8, 2026, 10:00 AM America/Toronto. */
const DEC8 = new Date('2026-12-08T15:00:00.000Z');
const QUEUED_DEC8 = '2026-12-08T14:00:00.000Z';

function line(input: Partial<BatchLine> & Pick<BatchLine, 'id' | 'what' | 'queuedAt'>): BatchLine {
  return {
    kind: 'email_alert',
    parentRequested: false,
    ...input,
  };
}

function burstItems(queuedAt?: string): BatchLine[] {
  return BURST_LINES.map((item) =>
    line({
      id: item.key,
      kind: item.kind,
      what: item.what,
      queuedAt: queuedAt ?? item.queuedAt,
    }),
  );
}

function shaped(items: readonly BatchLine[], now = NOW) {
  return shapeProactiveBatch({ items, now, timeZone: BURST_TZ });
}

describe('the Dec 7 burst, before a send is shaped', () => {
  it('joins the ten lines into one 2005-character bubble', () => {
    const bubble = burstBubble();
    expect(bubble).toHaveLength(2005);
    expect(bubble.split('\n\n')).toHaveLength(10);
    expect(stackedCalendarReminders(bubble)).toBe(true);
  });
});

describe('shapeProactiveBatch', () => {
  it('drops past offers and the repeated haircut, and keeps the check-in and the class', () => {
    const result = shaped(burstItems());

    expect(result.send.map((item) => item.id)).toEqual([
      'followup:activity:haircut',
      'activity_followup:gymnastics',
    ]);
    expect(result.hold).toEqual([]);
    const dropped = Object.fromEntries(result.drop.map((item) => [item.id, item.reason]));
    expect(dropped).toEqual({
      'email_alert:conn:msg-croque-1': 'past_event',
      'email_alert:conn:msg-skate-1': 'past_event',
      'email_alert:conn:msg-dinner': 'past_event',
      'followup:activity:kidscut': 'repeat_event',
      'email_alert:conn:msg-storytime-1': 'past_event',
      'email_alert:conn:msg-storytime-2': 'past_event',
      'email_alert:conn:msg-skate-2': 'past_event',
      'email_alert:conn:msg-croque-2': 'past_event',
    });
  });

  it('drops a notice whose "today" is the day it was queued, not the day it would send', () => {
    const result = shaped([
      line({
        id: 'swim',
        what: 'Swim is today at the pool, 4 to 5.',
        queuedAt: '2026-11-19T15:00:00Z',
      }),
    ]);
    expect(result.drop).toEqual([{ id: 'swim', reason: 'past_event' }]);
    expect(result.send).toEqual([]);
  });

  it('keeps a notice queued today that says today', () => {
    const item = line({
      id: 'swim',
      what: 'Swim is today at the pool, 4 to 5.',
      queuedAt: NOW.toISOString(),
    });
    expect(shaped([item]).send).toEqual([item]);
  });

  it('drops an offer for an explicit date that has passed', () => {
    const result = shaped([
      line({
        id: 'dinner',
        what: 'You are all set for the EarlyON Holiday Dinner on Wednesday, Dec 2 at 5:00 PM. Want me to add it to the calendar?',
        queuedAt: '2026-11-19T15:36:04Z',
      }),
    ]);
    expect(result.drop).toEqual([{ id: 'dinner', reason: 'past_event' }]);
  });

  it('keeps a notice when one of its dates is still ahead', () => {
    const item = line({
      id: 'range',
      what: 'The class runs Dec 2 through Dec 20 at the hall.',
      queuedAt: '2026-11-19T15:00:00Z',
    });
    expect(shaped([item]).send).toEqual([item]);
  });

  it('keeps the winter class whose start is still ahead', () => {
    const gymnastics = burstItems().find((item) => item.id === 'activity_followup:gymnastics');
    expect(gymnastics).toBeDefined();
    expect(shaped([gymnastics as BatchLine]).send.map((item) => item.id)).toEqual([
      'activity_followup:gymnastics',
    ]);
  });

  it('keeps a follow-up about a day that has passed', () => {
    const item = line({
      id: 'after',
      kind: 'followup',
      what: 'How did swim go today?',
      queuedAt: '2026-11-19T21:00:00Z',
    });
    expect(shaped([item]).send).toEqual([item]);
  });

  it('keeps a check-in the parent asked for and holds a past offer they asked for', () => {
    const offer = line({
      id: 'dinner',
      what: 'You are all set for the EarlyON Holiday Dinner on Wednesday, Dec 2 at 5:00 PM.',
      queuedAt: '2026-11-19T15:36:04Z',
      parentRequested: true,
    });
    const check = line({
      id: 'after',
      kind: 'followup',
      what: 'How did the dinner go?',
      queuedAt: '2026-12-03T15:00:00Z',
      parentRequested: true,
    });
    const result = shaped([offer, check]);
    expect(result.drop).toEqual([]);
    expect(result.hold).toEqual([{ id: 'dinner', reason: 'past_event' }]);
    expect(result.send).toEqual([check]);
  });

  it('keeps one check-in when two questions are the same haircut', () => {
    const older = line({
      id: 'older',
      kind: 'followup',
      what: 'How did KidsCut with Anyone go?',
      queuedAt: '2026-11-19T21:17:46Z',
    });
    const newer = line({
      id: 'newer',
      kind: 'followup',
      what: 'Hey! How did the kids haircut go?',
      queuedAt: '2026-11-20T13:17:48Z',
    });
    const result = shaped([older, newer]);
    expect(result.send).toEqual([newer]);
    expect(result.drop).toEqual([{ id: 'older', reason: 'repeat_event' }]);
  });

  it('does not treat two different check-ins as the same event', () => {
    const haircut = line({
      id: 'hair',
      kind: 'followup',
      what: 'How did the kids haircut go?',
      queuedAt: '2026-11-20T13:17:48Z',
    });
    const swim = line({
      id: 'swim',
      kind: 'followup',
      what: 'How did swim class go?',
      queuedAt: '2026-11-20T18:00:00Z',
    });
    expect(shaped([haircut, swim]).send).toEqual([haircut, swim]);
  });

  it('keeps two current storytimes at different branches', () => {
    const gellert = line({
      id: 'gellert',
      what: 'Heads up, your Google Calendar reminder this morning says Family Storytime is today at 10 AM at the Gellert Centre.',
      queuedAt: '2026-12-07T14:00:00Z',
    });
    const branch = line({
      id: 'branch',
      what: 'Heads up, your Google Calendar reminder this morning says Family Storytime is today at 10 AM at the Georgetown Branch.',
      queuedAt: '2026-12-07T14:30:00Z',
    });
    expect(shaped([gellert, branch]).send).toEqual([gellert, branch]);
  });

  it('keeps one current skate when two lines name the same rink', () => {
    const older = line({
      id: 'older',
      what: "Sebby's Parent & Tot Skate is Thursday at Mold-Masters SportsPlex.",
      queuedAt: '2026-12-07T14:00:00Z',
    });
    const newer = line({
      id: 'newer',
      what: 'Parent & Tot Skate is Thursday at Mold-Masters SportsPlex.',
      queuedAt: '2026-12-07T15:00:00Z',
    });
    const result = shaped([older, newer]);
    expect(result.send).toEqual([newer]);
    expect(result.drop).toEqual([{ id: 'older', reason: 'repeat_event' }]);
  });

  it('keeps the copy the parent asked for when two notices are the same event', () => {
    const asked = line({
      id: 'asked',
      what: 'Parent & Tot Skate is Thursday at Mold-Masters SportsPlex.',
      queuedAt: '2026-12-07T14:00:00Z',
      parentRequested: true,
    });
    const later = line({
      id: 'later',
      what: 'Parent & Tot Skate is Thursday at Mold-Masters SportsPlex.',
      queuedAt: '2026-12-07T15:00:00Z',
    });
    expect(shaped([asked, later]).send).toEqual([asked]);
  });

  it('does not fold a mentioned clash into the event the line is about', () => {
    const current = burstItems(NOW.toISOString()).filter((item) =>
      ['email_alert:conn:msg-croque-2', 'email_alert:conn:msg-skate-2'].includes(item.id),
    );
    expect(
      shaped(current)
        .send.map((item) => item.id)
        .sort(),
    ).toEqual(['email_alert:conn:msg-croque-2', 'email_alert:conn:msg-skate-2']);
  });

  it('keeps a tomorrow that is still today', () => {
    const item = line({
      id: 'tomorrow',
      what: 'Parent & Tot Skate is tomorrow at Mold-Masters SportsPlex.',
      queuedAt: '2026-12-06T15:00:00Z',
    });
    expect(shaped([item]).send).toEqual([item]);
  });

  it('does not treat two notes with no event name as the same event', () => {
    const older = line({
      id: 'older',
      kind: 'nudge',
      what: 'Indoor climbing by the river',
      queuedAt: '2026-12-07T14:00:00Z',
    });
    const newer = line({
      id: 'newer',
      kind: 'nudge',
      what: 'Indoor climbing by the river',
      queuedAt: '2026-12-07T15:00:00Z',
    });
    expect(shaped([older, newer]).send).toEqual([older, newer]);
  });

  it('leaves a single current item unchanged', () => {
    const item = line({
      id: 'one',
      what: 'Swim Level 2 is Thursday at 4. Want me to add it to your week?',
      queuedAt: '2026-12-07T14:00:00Z',
    });
    const result = shaped([item]);
    expect(result).toEqual({ send: [item], drop: [], hold: [] });
  });

  it('sends a parent-requested line ahead of newer ones once a send is past the cap', () => {
    const items = ['alpha', 'beta', 'gamma', 'delta'].map((id, index) =>
      line({
        id,
        kind: 'nudge',
        what: `${id} club is Thursday at the hall.`,
        queuedAt: new Date(Date.UTC(2026, 11, 7, 14, index)).toISOString(),
        parentRequested: id === 'alpha',
      }),
    );
    const result = shaped(items);
    expect(result.send.map((item) => item.id)).toEqual(['alpha', 'gamma', 'delta']);
    expect(result.hold).toEqual([{ id: 'beta', reason: 'batch_cap' }]);
    expect(result.drop).toEqual([]);
  });

  it('folds current email alerts into the send instead of holding them for the cap', () => {
    const items = ['swim', 'skate', 'piano', 'soccer'].map((id, index) =>
      line({
        id,
        what: `I saw the ${id} note.`,
        queuedAt: new Date(Date.UTC(2026, 11, 7, 14, index)).toISOString(),
      }),
    );
    expect(shaped(items).send.map((item) => item.id)).toEqual(['swim', 'skate', 'piano', 'soccer']);
    expect(shaped(items).hold).toEqual([]);
  });

  it('holds the oldest lines once a send is past the cap', () => {
    const items = ['alpha', 'beta', 'gamma', 'delta'].map((id, index) =>
      line({
        id,
        kind: 'nudge',
        what: `${id} club is Thursday at the hall.`,
        queuedAt: new Date(Date.UTC(2026, 11, 7, 14, index)).toISOString(),
      }),
    );
    const result = shaped(items);
    expect(PROACTIVE_SEND_ITEM_CAP).toBe(3);
    expect(result.send.map((item) => item.id)).toEqual(['beta', 'gamma', 'delta']);
    expect(result.hold).toEqual([{ id: 'alpha', reason: 'batch_cap' }]);
    expect(result.drop).toEqual([]);
  });
});

describe('a current day named beside an older date, read on Tue Dec 8 at 10 AM Toronto', () => {
  const examples = [
    {
      id: 'booked-today',
      parentRequested: true,
      what: 'Your Dec 3 booking is confirmed: Parent & Tot Skate is today at 4 PM at the rink.',
    },
    {
      id: 'booked-nov',
      parentRequested: false,
      what: 'Your booking from Nov 30 is confirmed: Parent & Tot Skate is today at 4 PM',
    },
    {
      id: 'tomorrow',
      parentRequested: false,
      what: 'Booked on Dec 1: swim lessons start tomorrow at 5.',
    },
    {
      id: 'newsletter',
      parentRequested: false,
      what: 'Following up on the Nov 28 newsletter: the snow day program is today at the rec centre.',
    },
  ] as const;

  it.each(examples)('keeps $id', ({ id, what, parentRequested }) => {
    const item = line({ id, what, queuedAt: QUEUED_DEC8, parentRequested });
    expect(shaped([item], DEC8).send).toEqual([item]);
    expect(shaped([item], DEC8).drop).toEqual([]);
    expect(shaped([item], DEC8).hold).toEqual([]);
  });

  it('keeps one of those lines on its own', () => {
    const item = line({
      id: 'one',
      what: 'Your booking from Nov 30 is confirmed: Parent & Tot Skate is today at 4 PM',
      queuedAt: QUEUED_DEC8,
    });
    expect(shaped([item], DEC8)).toEqual({ send: [item], drop: [], hold: [] });
  });

  it('drops a weekday that has passed, anchored to the day the line was queued', () => {
    const result = shaped(
      [
        line({
          id: 'croque',
          what: 'Croque Matin is Thursday',
          queuedAt: '2026-11-19T15:00:00Z',
        }),
      ],
      DEC8,
    );
    expect(result.drop).toEqual([{ id: 'croque', reason: 'past_event' }]);
    expect(result.send).toEqual([]);
  });
});

describe('this Sunday is the next Sunday on or after the queue day', () => {
  const skate = 'Family skate this Sunday at the rink.';

  it('keeps this Sunday queued and reviewed on Saturday, when Sunday is tomorrow', () => {
    const item = line({
      id: 'skate',
      what: skate,
      queuedAt: '2026-12-12T14:00:00.000Z',
    });
    expect(shaped([item], new Date('2026-12-12T15:00:00.000Z')).send).toEqual([item]);
  });

  it('keeps this Sunday queued and reviewed on Friday', () => {
    const item = line({
      id: 'skate',
      what: skate,
      queuedAt: '2026-12-11T14:00:00.000Z',
    });
    expect(shaped([item], new Date('2026-12-11T15:00:00.000Z')).send).toEqual([item]);
  });

  it('keeps a pajama night queued Monday and reviewed Tuesday', () => {
    const item = line({
      id: 'pajama',
      what: 'Library pajama night this Sunday.',
      queuedAt: '2026-12-07T15:00:00.000Z',
    });
    expect(shaped([item], DEC8).send).toEqual([item]);
  });

  it('keeps this Sunday queued Tuesday, including when the parent asked for it', () => {
    const asked = line({
      id: 'skate',
      what: 'Family skate this Sunday',
      queuedAt: QUEUED_DEC8,
      parentRequested: true,
    });
    const open = line({ ...asked, parentRequested: false });
    expect(shaped([open], DEC8)).toEqual({ send: [open], drop: [], hold: [] });
    expect(shaped([asked], DEC8)).toEqual({ send: [asked], drop: [], hold: [] });
  });
});

describe('a weekday that only names an explicit date', () => {
  const review = DEC8;

  it.each([
    ['Saturday Dec 5', '2026-12-05T15:00:00.000Z'],
    ['Monday Dec 7', '2026-12-07T15:00:00.000Z'],
  ])('drops the Dec 2 dinner queued %s and read on Dec 8', (_label, queuedAt) => {
    const item = line({
      id: 'dinner',
      what: "You're all set for the EarlyON Holiday Dinner on Wednesday, Dec 2 at 5:00 PM.",
      queuedAt,
    });
    expect(shaped([item], review).drop).toEqual([{ id: 'dinner', reason: 'past_event' }]);
    expect(shaped([item], review).send).toEqual([]);
  });

  it.each([
    ['Wed Dec 2', "You're all set for the EarlyON Holiday Dinner on Wed Dec 2 at 5:00 PM."],
    ['Dec 2 (Wed)', "You're all set for the EarlyON Holiday Dinner on Dec 2 (Wed) at 5:00 PM."],
  ])('drops a %s label instead of reading a later weekday', (_label, what) => {
    const item = line({
      id: 'dinner',
      what,
      queuedAt: '2026-12-05T15:00:00.000Z',
    });
    expect(shaped([item], review).drop).toEqual([{ id: 'dinner', reason: 'past_event' }]);
    expect(shaped([item], review).send).toEqual([]);
  });

  const queuedDec5 = '2026-12-05T15:00:00.000Z';

  it.each([
    ['Wednesday evening, Dec 2', 'Dinner on Wednesday evening, Dec 2 at 5.'],
    ['Wednesday night Dec 2', 'Dinner Wednesday night Dec 2.'],
    ['Dec 2, then Wednesday', 'Dinner on Dec 2 in the evening, Wednesday.'],
    ['Wednesday 2026-12-02', 'Dinner on Wednesday 2026-12-02 at 5.'],
    ['Wednesday 12月2日', 'Wednesday 12月2日 dinner.'],
    ['Wednesday 12/2', 'Dinner on Wednesday 12/2 at 5.'],
    ['2 décembre', 'Dîner mercredi 2 décembre.'],
  ])('drops %s queued Saturday and read on Tuesday', (_label, what) => {
    const item = line({ id: 'dinner', what, queuedAt: queuedDec5 });
    expect(shaped([item], review).drop).toEqual([{ id: 'dinner', reason: 'past_event' }]);
    expect(shaped([item], review).send).toEqual([]);
  });

  it('drops a weekday when the only other day is an older calendar date', () => {
    const item = line({
      id: 'saturday',
      what: 'Registration closed Dec 1, but drop-in spots are open this Saturday.',
      queuedAt: QUEUED_DEC8,
    });
    expect(shaped([item], review).drop).toEqual([{ id: 'saturday', reason: 'past_event' }]);
    expect(shaped([item], review).send).toEqual([]);
  });
});

describe('a slash number is a date only near the queue day, unless it names a year', () => {
  it.each([
    ['9/10 parents loved this class.', QUEUED_DEC8, DEC8],
    ['Parents rated it 10/10.', QUEUED_DEC8, DEC8],
    ['9/10 parents', QUEUED_DEC8, DEC8],
    ['10/10', QUEUED_DEC8, DEC8],
    ['24/7', QUEUED_DEC8, DEC8],
    ['1/2', QUEUED_DEC8, DEC8],
    ['3/4', QUEUED_DEC8, DEC8],
    ['Ages 3/4', QUEUED_DEC8, DEC8],
    ['50/50 raffle', QUEUED_DEC8, DEC8],
    ['Room 2/3', QUEUED_DEC8, DEC8],
    ['Feedback from 9/10 kids was great.', '2026-12-05T15:00:00.000Z', DEC8],
    ['It was great by 10/10 standards.', '2026-12-05T15:00:00.000Z', DEC8],
    ['Saturday 1/2 price', QUEUED_DEC8, DEC8],
    [
      'Saturday 1/2 off skate rental.',
      '2027-06-01T14:00:00.000Z',
      new Date('2027-06-03T14:00:00.000Z'),
    ],
  ] as const)('keeps %s', (what, queuedAt, now) => {
    const item = line({ id: 'note', what, queuedAt });
    expect(shaped([item], now)).toEqual({ send: [item], drop: [], hold: [] });
  });

  it('sends a parent-asked score instead of holding it', () => {
    const item = line({
      id: 'score',
      what: 'Parents rated it 10/10.',
      queuedAt: QUEUED_DEC8,
      parentRequested: true,
    });
    expect(shaped([item], DEC8)).toEqual({ send: [item], drop: [], hold: [] });
  });

  it.each(['Dinner on 12/2 at 5', 'Wed 12/2 dinner', 'Dinner 12/2/2026'])(
    'drops %s queued Dec 5',
    (what) => {
      const item = line({
        id: 'dinner',
        what,
        queuedAt: '2026-12-05T15:00:00.000Z',
      });
      expect(shaped([item], DEC8).drop).toEqual([{ id: 'dinner', reason: 'past_event' }]);
      expect(shaped([item], DEC8).send).toEqual([]);
    },
  );
});

describe('weekend and French weekdays, read from the queue day', () => {
  it.each([
    ['this weekend', 'Free skate this weekend'],
    ['weekend', 'Free skate weekend'],
  ])('drops %s queued Nov 14 and read on Dec 8', (_label, what) => {
    const item = line({
      id: 'skate',
      what,
      queuedAt: '2026-11-14T15:00:00.000Z',
    });
    expect(shaped([item], DEC8).drop).toEqual([{ id: 'skate', reason: 'past_event' }]);
    expect(shaped([item], DEC8).send).toEqual([]);
  });

  it('drops a French weekday that has passed', () => {
    const item = line({
      id: 'croque',
      what: 'Croque Matin est jeudi',
      queuedAt: '2026-11-19T15:00:00Z',
    });
    expect(shaped([item], DEC8).drop).toEqual([{ id: 'croque', reason: 'past_event' }]);
    expect(shaped([item], DEC8).send).toEqual([]);
  });

  it('keeps ce dimanche queued Tuesday, the next Sunday', () => {
    const item = line({
      id: 'skate',
      what: 'Patinage en famille ce dimanche.',
      queuedAt: QUEUED_DEC8,
    });
    expect(shaped([item], DEC8)).toEqual({ send: [item], drop: [], hold: [] });
  });
});

describe('family language and calendar openers', () => {
  const gymnastics = BURST_LINES.find((item) => item.key === 'activity_followup:gymnastics');
  const headsUp = BURST_LINES[0]?.what ?? '';

  it('reads the gymnastics paragraph as Chinese and an English heads-up as English', () => {
    expect(gymnastics).toBeDefined();
    const chinese = gymnastics?.what ?? '';
    expect(draftInFamilyLanguage(chinese, 'en')).toBe(false);
    expect(draftInFamilyLanguage(chinese, 'zh')).toBe(true);
    expect(draftInFamilyLanguage(headsUp, 'en')).toBe(true);
    expect(draftInFamilyLanguage(headsUp, 'fr')).toBe(true);
    expect(draftInFamilyLanguage(headsUp, 'zh')).toBe(false);
  });

  it('counts a stack of calendar openers and not a single one', () => {
    expect(stackedCalendarReminders(headsUp)).toBe(false);
    expect(stackedCalendarReminders(`${headsUp}\n\n${BURST_LINES[1]?.what ?? ''}`)).toBe(true);
    expect(stackedCalendarReminders('Quick one: the skate is at 10:30.')).toBe(false);
  });

  it('accepts one short combined note and refuses a long or stacked one', () => {
    expect(combinedSendFits('Quick one: how did the haircut go?', 2)).toBe(true);
    expect(combinedSendFits(burstBubble(), 10)).toBe(false);
    expect(combinedSendFits('x'.repeat(TEXT_CHARS + 1), 2)).toBe(false);
    expect(combinedSendFits('x'.repeat(TEXT_CHARS + 1), 1)).toBe(true);
  });

  it('names why a combined text stays off the phone', () => {
    const chinese = gymnastics?.what ?? '';
    expect(sendShapeRefusal(chinese, 1, 'en')).toBe('wrong_language');
    expect(sendShapeRefusal('Quick one: how did the haircut go?', 1, 'en')).toBeNull();
    expect(sendShapeRefusal(`${headsUp}\n\n${BURST_LINES[1]?.what ?? ''}`, 2, 'en')).toBe(
      'stacked_openers',
    );
    expect(sendShapeRefusal('x'.repeat(TEXT_CHARS + 1), 2, 'en')).toBe('over_length');
  });
});
