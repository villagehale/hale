import { describe, expect, it } from 'vitest';
import {
  absorbHowItWentLines,
  groupActivityHowItWent,
  groupAddressedLine,
  groupBothFreeText,
  groupBothReaderFrench,
  groupCalendarReceipt,
  groupConflictText,
  groupDepartureNotice,
  groupGmailReceipt,
  groupHandoffText,
  groupKidEventText,
  groupPostEventText,
  groupWelcome,
} from './group-coparent-copy';
import {
  type BusyBlock,
  classifyKidCalendarItem,
  formatDay,
  formatTime,
  kidMailboxSubject,
  listSharedFreeSlots,
  planAmbiguousWhoTakes,
  planHouseholdNotices,
  proposeSharedFree,
  splitKidEvent,
} from './household-calendar';
import { whoTakesFactKey, whoTakesPrompt } from './logistics-poll';

/**
 * Kid vs not-kid is a function, not a prompt. A non-kid title must be unable
 * to appear in a group notice even when the block still carries one.
 */

const PARENT_A = 'parent-a';
const PARENT_B = 'parent-b';
const FAMILY_ID = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-09-24T18:00:00.000Z');
const ZONE = 'America/Toronto';

function block(over: Partial<BusyBlock> & Pick<BusyBlock, 'eventId' | 'userId'>): BusyBlock {
  return {
    integrationId: `int-${over.userId}`,
    start: new Date('2026-09-25T19:00:00.000Z'),
    end: new Date('2026-09-25T20:00:00.000Z'),
    allDay: false,
    kidRelated: false,
    title: null,
    kid: null,
    standing: 'organizer',
    teen: false,
    status: 'confirmed',
    announced: false,
    followupSent: false,
    recurringEventId: null,
    ...over,
  };
}

async function notices(blocks: BusyBlock[], now = NOW) {
  return planHouseholdNotices({
    blocks,
    familyId: FAMILY_ID,
    parentUserIds: [PARENT_A, PARENT_B],
    parentNames: { [PARENT_A]: 'Barton', [PARENT_B]: 'Sam' },
    childNames: ['Maya'],
    now,
    timeZone: ZONE,
    language: 'en',
  });
}

function when(date: Date): { day: string; time: string } {
  return { day: formatDay(date, ZONE, 'en'), time: formatTime(date, ZONE, 'en') };
}

describe('classifyKidCalendarItem', () => {
  it('shares a class, a child name, and a gymnastics session', () => {
    expect(classifyKidCalendarItem({ title: 'Maya gymnastics', childNames: ['Maya'] })).toBe(true);
    expect(classifyKidCalendarItem({ title: 'swim class', childNames: [] })).toBe(true);
    expect(classifyKidCalendarItem({ title: 'school pickup', childNames: [] })).toBe(true);
  });

  it('does not treat a parent meeting or the word classic as a class', () => {
    expect(
      classifyKidCalendarItem({ title: 'Quarterly budget review', childNames: ['Maya'] }),
    ).toBe(false);
    expect(classifyKidCalendarItem({ title: 'classic rock night', childNames: [] })).toBe(false);
    expect(classifyKidCalendarItem({ title: '', childNames: ['Maya'] })).toBe(false);
  });
});

describe('kidMailboxSubject', () => {
  it('returns nothing from a subject, a sender, or a body', () => {
    expect(
      kidMailboxSubject({
        subject: 'Gymnastics registration',
        from: 'coach@gym.test',
        body: 'Maya is registered for Tuesday at 4.',
        childNames: ['Maya'],
      }),
    ).toBeNull();
    expect(kidMailboxSubject({ subject: 'Maya <maya@school.test>', childNames: ['Maya'] })).toBe(
      null,
    );
    expect(kidMailboxSubject({ subject: 'Quarterly budget review', childNames: ['Maya'] })).toBe(
      null,
    );
  });
});

describe('two-reader group lines', () => {
  it('names a known parent on how-it-went', async () => {
    expect(await groupActivityHowItWent('en', 'Sam', { title: 'swim', origin: 'household' })).toBe(
      'Sam, how did swim go? One line is plenty.',
    );
    expect(
      await groupActivityHowItWent('fr', 'Sam', { title: 'natation', origin: 'household' }),
    ).toBe("Sam, comment ca s'est passe pour natation ? Une ligne suffit.");
    expect(await groupActivityHowItWent('fr', null, { title: 'swim', origin: 'household' })).toBe(
      "Comment ca s'est passe pour swim ? Une ligne suffit.",
    );
  });

  it('has no how-it-went line for what came out of one parent’s inbox or calendar', async () => {
    const swim = { title: 'swim', origin: 'one_parent' } as const;
    expect(await groupActivityHowItWent('en', 'Sam', swim)).toBeNull();
    expect(await groupActivityHowItWent('en', null, swim)).toBeNull();
  });

  it('prefixes a known evening and leaves an unknown one alone', () => {
    expect(
      groupAddressedLine('Sam', 'How did today go with Mia and Leo? One line is plenty.'),
    ).toBe('Sam, how did today go with Mia and Leo? One line is plenty.');
    expect(groupAddressedLine('Sam', 'What was the best bit of today with Mia?')).toBe(
      'Sam, what was the best bit of today with Mia?',
    );
  });

  it('uses the locked group departure line, and the role when the name is unknown', async () => {
    expect(await groupDepartureNotice('en', 'Sam')).toBe(
      "Sam left Hale. Nothing in the kids' year changed, and I'm still here.",
    );
    expect(await groupDepartureNotice('fr', 'Sam')).toBe(
      "Sam a quitte Hale. Rien n'a change dans l'annee des enfants, et je suis toujours la.",
    );
    expect(await groupDepartureNotice('en', null)).toBe(
      "Your co-parent left Hale. Nothing in the kids' year changed, and I'm still here.",
    );
    expect(await groupDepartureNotice('fr', null)).toBe(
      "Votre co-parent a quitte Hale. Rien n'a change dans l'annee des enfants, et je suis toujours la.",
    );
  });

  it('switches a both-parents French line to vous and keeps English', () => {
    expect(groupBothReaderFrench('Tu veux une idee? Envoie-moi un oui.')).toBe(
      'Vous voulez une idee? Envoyez-moi un oui.',
    );
    expect(groupBothReaderFrench('Regarde ton calendrier et ta liste.')).toBe(
      'Regarde votre calendrier et votre liste.',
    );
    expect(groupBothReaderFrench('Want one nearby find?')).toBe('Want one nearby find?');
  });

  it('folds up to three how-it-went lines into the weekly bubble', () => {
    const weekly = 'This week: swim on Tuesday.';
    const lines = [
      'Sam, how did swim go? One line is plenty.',
      'Sam, how did art go? One line is plenty.',
      'Sam, how did music go? One line is plenty.',
      'Sam, how did dance go? One line is plenty.',
    ];
    const body = absorbHowItWentLines(weekly, lines);
    expect(body).toContain(weekly);
    expect(body).toContain('swim');
    expect(body).toContain('music');
    expect(body).not.toContain('dance');
    expect(body.split('\n')).toHaveLength(4);
  });
});

describe('design-locked group strings', () => {
  it('matches Sloane byte for byte', async () => {
    expect(await groupWelcome('en')).toBe(
      "Hi, I'm Hale. This thread is your kids' year — both of you, and me. What should I call you?",
    );
    expect(await groupWelcome('fr')).toBe(
      "Salut, c'est Hale. Ce fil, c'est l'annee des enfants: vous deux, et moi. Comment je t'appelle?",
    );
    expect(await groupWelcome('fr')).not.toBe(await groupWelcome('en'));
    expect(await groupCalendarReceipt('en', 'Sam')).toBe(
      "Sam's calendar is connected. I'll keep the kids' stuff straight across both.",
    );
    expect(await groupCalendarReceipt('fr', 'Sam')).toBe(
      'Le calendrier de Sam est connecte. Je suis les activites des enfants sur les deux.',
    );
    expect(await groupGmailReceipt('en', 'Sam')).toBe(
      "Sam's Gmail is connected. I'll pull out the kids' dates; the inbox stays private.",
    );
    expect(await groupGmailReceipt('fr', 'Sam')).toBe(
      'Le Gmail de Sam est connecte. Je garde les dates des enfants; la boite reste privee.',
    );
    const kid = { name: 'Sam', kid: 'Maya', event: 'gymnastics', day: 'Fri', time: '15:00' };
    expect(await groupKidEventText('en', kid)).toBe(
      "Heads up: Sam added Maya's gymnastics, Fri at 15:00.",
    );
    expect(await groupKidEventText('fr', kid)).toBe(
      'Pour info: Sam a ajoute gymnastics pour Maya, Fri a 15:00.',
    );
    expect(
      await groupConflictText('en', {
        kid: 'Maya',
        event: 'gymnastics',
        day: 'Fri',
        time: '15:00',
      }),
    ).toBe("Maya's gymnastics is Fri at 15:00, and you're both busy then. Who's taking it?");
    expect(
      await groupConflictText('fr', {
        kid: 'Maya',
        event: 'gymnastics',
        day: 'ven.',
        time: '15:00',
      }),
    ).toBe("gymnastics pour Maya, ven. a 15:00, et vous etes pris tous les deux. Qui s'en occupe?");
    expect(
      await groupHandoffText('en', {
        name: 'Sam',
        kid: 'Maya',
        event: 'gymnastics',
        time: '15:00',
      }),
    ).toBe("Tomorrow: Sam has Maya's gymnastics at 15:00.");
    expect(
      await groupHandoffText('fr', {
        name: 'Sam',
        kid: 'Maya',
        event: 'gymnastics',
        time: '15:00',
      }),
    ).toBe("Demain: Sam s'occupe de gymnastics pour Maya a 15:00.");
    expect(await groupBothFreeText('en', 'Thu 15:00', 'Fri 16:00')).toBe(
      "You're both free Thu 15:00 or Fri 16:00. Want the sign-up page for one?",
    );
    expect(await groupBothFreeText('fr', 'jeu. 15:00', 'ven. 16:00')).toBe(
      "Vous etes libres tous les deux jeu. 15:00 ou ven. 16:00. Vous voulez la page d'inscription pour l'un des deux?",
    );
    expect(await groupPostEventText('en', 'Sam', 'swim')).toBe(
      'Sam, how did swim go? One line is plenty.',
    );
    expect(await groupPostEventText('fr', 'Sam', 'natation')).toBe(
      "Sam, comment ca s'est passe pour natation ? Une ligne suffit.",
    );
  });
});

describe('planHouseholdNotices', () => {
  const start = new Date('2026-09-25T19:00:00.000Z');

  it('sends one heads-up and never the private title', async () => {
    const planned = await notices([
      block({
        eventId: 'gym',
        userId: PARENT_A,
        kidRelated: true,
        title: 'Maya gymnastics',
        start,
        end: new Date('2026-09-25T20:00:00.000Z'),
      }),
    ]);
    const clock = when(start);
    expect(planned).toHaveLength(1);
    expect(planned[0]?.text).toBe(
      `Heads up: Barton added Maya's gymnastics, ${clock.day} at ${clock.time}.`,
    );
    expect(planned[0]?.text).not.toMatch(/I(?:'ll| will) book/i);
    expect(planned[0]?.recipientUserId).toBe(PARENT_B);
  });

  it('says both are busy and does not name the other event', async () => {
    const planned = await notices([
      block({
        eventId: 'gym',
        userId: PARENT_A,
        kidRelated: true,
        title: 'Maya gymnastics',
        start,
        end: new Date('2026-09-25T20:00:00.000Z'),
      }),
      block({
        eventId: 'budget',
        userId: PARENT_B,
        kidRelated: false,
        title: 'Quarterly budget review',
        start,
        end: new Date('2026-09-25T20:00:00.000Z'),
      }),
    ]);
    const clock = when(start);
    expect(planned).toHaveLength(1);
    expect(planned[0]?.kind).toBe('conflict');
    expect(planned[0]?.text).toBe(
      `Maya's gymnastics is ${clock.day} at ${clock.time}, and you're both busy then. Who's taking it?`,
    );
    expect(planned[0]?.text).not.toContain('Quarterly');
    expect(planned[0]?.text).not.toContain('budget');
    expect(planned[0]?.text).not.toContain('free');
    const passed = await planHouseholdNotices({
      blocks: [
        block({
          eventId: 'gym',
          userId: PARENT_A,
          kidRelated: true,
          title: 'Maya gymnastics',
          start,
          end: new Date('2026-09-25T20:00:00.000Z'),
        }),
        block({
          eventId: 'budget',
          userId: PARENT_B,
          kidRelated: false,
          title: 'Quarterly budget review',
          start,
          end: new Date('2026-09-25T20:00:00.000Z'),
        }),
      ],
      familyId: FAMILY_ID,
      parentUserIds: [PARENT_A, PARENT_B],
      parentNames: { [PARENT_A]: 'Barton', [PARENT_B]: 'Sam' },
      childNames: ['Maya'],
      now: NOW,
      timeZone: ZONE,
      language: 'en',
      statements: [{ userId: PARENT_A, text: "We'll figure it out", at: NOW }],
    });
    expect(passed.find((notice) => notice.kind === 'conflict')).toBeUndefined();
  });

  it('does not treat two calendars a week apart as a handoff', async () => {
    const evening = new Date('2026-09-24T22:00:00.000Z');
    const planned = await notices(
      [
        block({
          eventId: 'this-week',
          userId: PARENT_A,
          kidRelated: true,
          title: 'Maya gymnastics',
          announced: true,
          start: new Date('2026-09-26T19:00:00.000Z'),
          end: new Date('2026-09-26T20:00:00.000Z'),
        }),
        block({
          eventId: 'next-week',
          userId: PARENT_B,
          kidRelated: true,
          title: 'Maya gymnastics',
          announced: true,
          start: new Date('2026-10-02T19:00:00.000Z'),
          end: new Date('2026-10-02T20:00:00.000Z'),
        }),
      ],
      evening,
    );
    expect(planned.find((notice) => notice.kind === 'handoff')).toBeUndefined();
  });

  it('states a handoff the evening before when the event is on one calendar', async () => {
    const evening = new Date('2026-09-24T22:00:00.000Z');
    const planned = await notices(
      [
        block({
          eventId: 'tomorrow',
          userId: PARENT_A,
          kidRelated: true,
          title: 'Maya gymnastics',
          start,
          end: new Date('2026-09-25T20:00:00.000Z'),
        }),
      ],
      evening,
    );
    expect(planned).toHaveLength(1);
    expect(planned[0]?.text).toBe(
      `Tomorrow: Barton has Maya's gymnastics at ${formatTime(start, ZONE, 'en')}.`,
    );
  });

  it("uses a parent's own words for a handoff when both calendars show the event", async () => {
    const evening = new Date('2026-09-24T22:00:00.000Z');
    const planned = await planHouseholdNotices({
      blocks: [
        block({
          eventId: 'a',
          userId: PARENT_A,
          kidRelated: true,
          title: 'Maya gymnastics',
          start,
          end: new Date('2026-09-25T20:00:00.000Z'),
        }),
        block({
          eventId: 'b',
          userId: PARENT_B,
          kidRelated: true,
          title: 'Maya gymnastics',
          start,
          end: new Date('2026-09-25T20:00:00.000Z'),
        }),
      ],
      familyId: FAMILY_ID,
      parentUserIds: [PARENT_A, PARENT_B],
      parentNames: { [PARENT_A]: 'Barton', [PARENT_B]: 'Sam' },
      childNames: ['Maya'],
      now: evening,
      timeZone: ZONE,
      language: 'en',
      statements: [{ userId: PARENT_B, text: "I'll take Maya gymnastics" }],
    });
    expect(planned).toHaveLength(1);
    expect(planned[0]?.kind).toBe('handoff');
    expect(planned[0]?.text).toBe(
      `Tomorrow: Sam has Maya's gymnastics at ${formatTime(start, ZONE, 'en')}.`,
    );
  });

  it('asks the parent who took the kid, once, with the locked how-it-went line', async () => {
    const planned = await notices([
      block({
        eventId: 'done-1',
        userId: PARENT_A,
        kidRelated: true,
        title: 'Maya gymnastics',
        announced: true,
        start: new Date('2026-09-24T15:00:00.000Z'),
        end: new Date('2026-09-24T16:00:00.000Z'),
      }),
    ]);
    expect(planned).toHaveLength(1);
    expect(planned[0]?.kind).toBe('followup');
    expect(planned[0]?.text).toBe('Barton, how did gymnastics go? One line is plenty.');
    expect(planned[0]?.recipientUserId).toBe(PARENT_A);
  });

  it('suppresses a follow-up when both calendars hold the event and nobody said who took it', async () => {
    const planned = await notices([
      block({
        eventId: 'done-a',
        userId: PARENT_A,
        kidRelated: true,
        title: 'Maya gymnastics',
        announced: true,
        start: new Date('2026-09-24T15:00:00.000Z'),
        end: new Date('2026-09-24T16:00:00.000Z'),
      }),
      block({
        eventId: 'done-b',
        userId: PARENT_B,
        kidRelated: true,
        title: 'Maya gymnastics',
        announced: true,
        start: new Date('2026-09-24T15:00:00.000Z'),
        end: new Date('2026-09-24T16:00:00.000Z'),
      }),
    ]);
    expect(planned.filter((notice) => notice.kind === 'followup')).toHaveLength(0);
  });

  it('folds several new kid events into one bubble of at most three lines', async () => {
    const planned = await notices(
      ['one', 'two', 'three', 'four'].map((eventId, index) =>
        block({
          eventId,
          userId: PARENT_A,
          kidRelated: true,
          title: 'Maya gymnastics',
          start: new Date(start.getTime() + index * 24 * 60 * 60 * 1000),
          end: new Date(start.getTime() + index * 24 * 60 * 60 * 1000 + 60 * 60 * 1000),
        }),
      ),
    );
    expect(planned).toHaveLength(1);
    expect(planned[0]?.text.split('\n')).toHaveLength(3);
    expect(planned[0]?.mark).toHaveLength(3);
  });

  it('does not offer a shared free window unless someone asked', async () => {
    expect(
      await proposeSharedFree({
        requested: false,
        blocks: [],
        now: NOW,
        timeZone: ZONE,
        language: 'en',
      }),
    ).toBeNull();
    const asked = await proposeSharedFree({
      requested: true,
      blocks: [],
      now: NOW,
      timeZone: ZONE,
      language: 'en',
    });
    expect(asked).toMatch(/^You're both free .+ or .+\. Want the sign-up page for one\?$/);
    expect(splitKidEvent('swim class', ['Maya', 'Leo'])).toBeNull();
    const oneHour = listSharedFreeSlots({
      requested: true,
      blocks: [
        block({
          eventId: 'fill',
          userId: PARENT_A,
          start: new Date('2026-09-24T19:00:00.000Z'),
          end: new Date('2026-09-30T23:00:00.000Z'),
        }),
      ],
      now: NOW,
      timeZone: ZONE,
      language: 'en',
    });
    expect(oneHour.length).toBeLessThan(2);
  });

  it('reads a stored taker at the evening handoff and does not invent one', async () => {
    const evening = new Date('2026-09-24T22:00:00.000Z');
    const both = [
      block({
        eventId: 'a',
        userId: PARENT_A,
        kidRelated: true,
        title: 'Maya gymnastics',
        announced: true,
        start,
        end: new Date('2026-09-25T20:00:00.000Z'),
      }),
      block({
        eventId: 'b',
        userId: PARENT_B,
        kidRelated: true,
        title: 'Maya gymnastics',
        announced: true,
        start,
        end: new Date('2026-09-25T20:00:00.000Z'),
      }),
    ];
    const key = whoTakesFactKey(start.toISOString(), 'maya gymnastics');
    const remembered = {
      factKey: key,
      kind: 'who_takes' as const,
      startIso: start.toISOString(),
      titleNorm: 'maya gymnastics',
      slotLabel: null,
      slotStart: null,
      kid: 'Maya',
      event: 'gymnastics',
      day: null,
      slots: [],
      source: 'poll' as const,
      since: evening,
    };
    const decided = await planHouseholdNotices({
      blocks: both,
      familyId: FAMILY_ID,
      parentUserIds: [PARENT_A, PARENT_B],
      parentNames: { [PARENT_A]: 'Barton', [PARENT_B]: 'Sam' },
      childNames: ['Maya'],
      now: evening,
      timeZone: ZONE,
      language: 'en',
      remembered: [{ ...remembered, status: 'decided', takerUserId: PARENT_B }],
    });
    expect(decided[0]?.kind).toBe('handoff');
    expect(decided[0]?.text).toBe(
      `Tomorrow: Sam has Maya's gymnastics at ${formatTime(start, ZONE, 'en')}.`,
    );
    const unanswered = await planHouseholdNotices({
      blocks: both,
      familyId: FAMILY_ID,
      parentUserIds: [PARENT_A, PARENT_B],
      parentNames: { [PARENT_A]: 'Barton', [PARENT_B]: 'Sam' },
      childNames: ['Maya'],
      now: evening,
      timeZone: ZONE,
      language: 'en',
      remembered: [{ ...remembered, status: 'open', takerUserId: null }],
    });
    expect(unanswered.find((notice) => notice.kind === 'handoff')).toBeUndefined();
    expect(unanswered.find((notice) => notice.text.includes('Tomorrow:'))).toBeUndefined();
    const declined = await planHouseholdNotices({
      blocks: both,
      familyId: FAMILY_ID,
      parentUserIds: [PARENT_A, PARENT_B],
      parentNames: { [PARENT_A]: 'Barton', [PARENT_B]: 'Sam' },
      childNames: ['Maya'],
      now: evening,
      timeZone: ZONE,
      language: 'en',
      remembered: [{ ...remembered, status: 'declined', takerUserId: null }],
    });
    expect(declined.find((notice) => notice.kind === 'handoff')).toBeUndefined();
    expect(declined.find((notice) => notice.kind === 'conflict')).toBeUndefined();
  });
});

describe('planAmbiguousWhoTakes', () => {
  it('asks who takes a tomorrow event when nobody is the taker and nobody else is busy', async () => {
    const evening = new Date('2026-09-24T22:00:00.000Z');
    const start = new Date('2026-09-25T19:00:00.000Z');
    const ask = await planAmbiguousWhoTakes({
      blocks: [
        block({
          eventId: 'gym',
          userId: PARENT_A,
          kidRelated: true,
          title: 'Maya gymnastics',
          start,
          end: start,
        }),
      ],
      familyId: FAMILY_ID,
      parentUserIds: [PARENT_A, PARENT_B],
      parentNames: { [PARENT_A]: 'Barton', [PARENT_B]: 'Sam' },
      childNames: ['Maya'],
      now: evening,
      timeZone: ZONE,
      language: 'en',
    });
    expect(ask?.kind).toBe('who_takes');
    const clock = when(start);
    expect(ask?.text).toBe(
      await whoTakesPrompt('en', {
        kid: 'Maya',
        event: 'gymnastics',
        day: clock.day,
        time: clock.time,
      }),
    );
    expect(ask?.text).not.toContain('busy');
    expect(ask?.text).not.toContain("Who's taking it?");
  });

  it("asks about someone else's event by its kid alone, keyed so the answer is read back (VIL-651)", async () => {
    const evening = new Date('2026-09-24T22:00:00.000Z');
    const start = new Date('2026-09-25T19:00:00.000Z');
    const input = {
      blocks: [
        block({
          eventId: 'invite',
          userId: PARENT_A,
          kidRelated: true,
          title: null,
          kid: 'Maya',
          standing: 'accepted',
          start,
          end: start,
        }),
      ],
      familyId: FAMILY_ID,
      parentUserIds: [PARENT_A, PARENT_B] as const,
      parentNames: { [PARENT_A]: 'Barton', [PARENT_B]: 'Sam' },
      childNames: ['Maya'],
      now: evening,
      timeZone: ZONE,
      language: 'en' as const,
    };
    const ask = await planAmbiguousWhoTakes(input);
    const clock = when(start);
    expect(ask?.whoTakes).toEqual({
      startIso: start.toISOString(),
      titleNorm: 'maya',
      kid: 'Maya',
      event: null,
      day: clock.day,
      time: clock.time,
    });
    expect(ask?.text).toBe(
      await whoTakesPrompt('en', { kid: 'Maya', event: null, day: clock.day, time: clock.time }),
    );
    const answered = await planAmbiguousWhoTakes({
      ...input,
      remembered: [
        {
          factKey: whoTakesFactKey(start.toISOString(), 'maya'),
          kind: 'who_takes',
          status: 'decided',
          startIso: start.toISOString(),
          titleNorm: 'maya',
          takerUserId: PARENT_B,
          slotLabel: null,
          slotStart: null,
          kid: 'Maya',
          event: null,
          day: null,
          slots: [],
          source: 'text',
          since: evening,
        },
      ],
    });
    expect(answered).toBeNull();
    const unanswered = await planAmbiguousWhoTakes({
      ...input,
      blocks: input.blocks.map((row) => ({ ...row, standing: 'invited' as const })),
    });
    expect(unanswered).toBeNull();
  });
});
