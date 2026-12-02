import { describe, expect, it } from 'vitest';
import {
  type ClashPerson,
  type ClashPlan,
  type ClashSourceBlock,
  type GroupClash,
  clashCalendar,
  clashCrossParent,
  clashPollOffer,
  clashPollOptions,
  clashPollPass,
  crossParentClashDedupeKey,
  findGroupClashes,
  groupConflictAlertUsable,
  groupConflictLineInput,
  groupConflictTextUsable,
} from './group-conflict';

const NOW = new Date('2026-09-25T18:00:00.000Z');
const AT_3 = new Date('2026-09-25T19:00:00.000Z');
const AT_330 = new Date('2026-09-25T19:30:00.000Z');
const AT_4 = new Date('2026-09-25T20:00:00.000Z');

const barton: ClashPerson = { id: 'barton', name: 'Barton', calendar: true };
const sam: ClashPerson = { id: 'sam', name: 'Sam', calendar: true };
const rosa: ClashPerson = { id: 'rosa', name: 'Rosa', calendar: false };

function plan(over: Partial<ClashPlan> & Pick<ClashPlan, 'key' | 'title'>): ClashPlan {
  return {
    start: AT_3,
    end: AT_330,
    holders: [],
    takerId: null,
    claimed: false,
    rows: [],
    ...over,
  };
}

function block(over: Partial<ClashSourceBlock> & Pick<ClashSourceBlock, 'eventId'>) {
  return {
    integrationId: 'gcal-barton',
    userId: 'barton',
    start: AT_3,
    end: AT_330,
    allDay: false,
    kidRelated: true,
    title: null,
    status: 'confirmed',
    ...over,
  };
}

const noDecision = () => null;

describe('findGroupClashes', () => {
  it('flags two pickups at once on one calendar and suggests the parent free on theirs', () => {
    const [clash, ...rest] = findGroupClashes({
      plans: [
        plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] }),
        plan({ key: 'b', title: 'Leo daycare pickup', holders: ['barton'] }),
      ],
      busy: [],
      people: [barton, sam],
      now: NOW,
    });
    expect(rest).toEqual([]);
    expect(clash?.first.key).toBe('a');
    expect(clash && 'plan' in clash.second && clash.second.plan.key).toBe('b');
    expect(clash?.restsOn).toEqual({ a: 'barton', b: 'barton' });
    expect(clash?.suggested).toEqual({ personId: 'sam', planKey: 'b' });
    expect(clash?.couldAsk).toEqual([]);
  });

  it('says nothing when two parents cover the overlap', () => {
    expect(
      findGroupClashes({
        plans: [
          plan({ key: 'a', title: 'Maya recital', holders: ['barton'], end: AT_4 }),
          plan({ key: 'b', title: 'Leo practice', holders: ['sam'] }),
        ],
        busy: [],
        people: [barton, sam],
        now: NOW,
      }),
    ).toEqual([]);
  });

  it('still says nothing when two parents cover two children, even with uncoverSameKid', () => {
    expect(
      findGroupClashes({
        plans: [
          plan({ key: 'a', title: 'Maya recital', holders: ['barton'], end: AT_4 }),
          plan({ key: 'b', title: 'Leo practice', holders: ['sam'] }),
        ],
        busy: [],
        people: [barton, sam],
        now: NOW,
        kids: ['Maya', 'Leo'],
        uncoverSameKid: true,
      }),
    ).toEqual([]);
  });

  it("flags one child's two overlapping plans even when each is held by a different parent", () => {
    const [clash, ...rest] = findGroupClashes({
      plans: [
        plan({ key: 'a', title: 'Maya recital', holders: ['barton'], end: AT_4 }),
        plan({ key: 'b', title: 'Maya dentist', holders: ['sam'] }),
      ],
      busy: [],
      people: [barton, sam],
      now: NOW,
      kids: ['Maya', 'Leo'],
      uncoverSameKid: true,
    });
    expect(rest).toEqual([]);
    expect(clash?.first.key).toBe('a');
    expect(clash && 'plan' in clash.second && clash.second.plan.key).toBe('b');
    expect(clash?.restsOn).toEqual({ a: 'barton', b: 'sam' });
    expect(clashCrossParent(clash as GroupClash, ['Maya', 'Leo'], ['barton', 'sam'])).toBe(true);
    expect(crossParentClashDedupeKey(clash as GroupClash, 'barton')).toBe(
      `${clash?.dedupeKey}:1to1:barton`,
    );
  });

  it("does not treat a driver on a different overlapping plan as covering one child's two", () => {
    expect(
      findGroupClashes({
        plans: [
          plan({ key: 'a', title: 'Maya recital', holders: ['barton'], end: AT_4 }),
          plan({ key: 'b', title: 'Maya dentist', holders: ['sam'] }),
        ],
        busy: [],
        people: [barton, sam],
        now: NOW,
        kids: ['Maya'],
        uncoverSameKid: true,
      }),
    ).toHaveLength(1);
  });

  it("leaves one child's two plans covered when uncoverSameKid is off", () => {
    expect(
      findGroupClashes({
        plans: [
          plan({ key: 'a', title: 'Maya recital', holders: ['barton'], end: AT_4 }),
          plan({ key: 'b', title: 'Maya dentist', holders: ['sam'] }),
        ],
        busy: [],
        people: [barton, sam],
        now: NOW,
        kids: ['Maya'],
      }),
    ).toEqual([]);
  });

  it('is not a cross-parent clash when the same parent holds both', () => {
    const [clash] = findGroupClashes({
      plans: [
        plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] }),
        plan({ key: 'b', title: "Maya's dentist", holders: ['barton'], end: AT_4 }),
      ],
      busy: [],
      people: [barton, sam],
      now: NOW,
      kids: ['Maya'],
      uncoverSameKid: true,
    });
    expect(clash).toBeDefined();
    expect(clashCrossParent(clash as GroupClash, ['Maya'], ['barton', 'sam'])).toBe(false);
  });

  it('flags a plan whose taker is busy then', () => {
    const [clash] = findGroupClashes({
      plans: [plan({ key: 'a', title: 'Maya recital', takerId: 'barton', end: AT_4 })],
      busy: [{ key: 'busy:1', personId: 'barton', start: AT_330, end: AT_4, known: false }],
      people: [barton, sam],
      now: NOW,
    });
    expect(clash && 'busy' in clash.second && clash.second.busy.personId).toBe('barton');
    expect(clash?.suggested).toEqual({ personId: 'sam', planKey: 'a' });
    expect(clash?.busy).toEqual(['barton']);
  });

  it('never calls someone free from a calendar Hale cannot see', () => {
    const [clash] = findGroupClashes({
      plans: [
        plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] }),
        plan({ key: 'b', title: 'Leo daycare pickup', holders: ['barton'] }),
      ],
      busy: [],
      people: [barton, { ...sam, calendar: false }, rosa],
      now: NOW,
    });
    expect(clash?.suggested).toBeNull();
    expect(clash?.alsoFree).toEqual([]);
    expect(clash?.couldAsk).toEqual(['sam', 'rosa']);
  });

  it('does not suggest a parent their calendar shows busy', () => {
    const [clash] = findGroupClashes({
      plans: [
        plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] }),
        plan({ key: 'b', title: 'Leo daycare pickup', holders: ['barton'] }),
      ],
      busy: [{ key: 'busy:sam', personId: 'sam', start: AT_3, end: AT_4, known: false }],
      people: [barton, sam, rosa],
      now: NOW,
    });
    expect(clash?.suggested).toBeNull();
    expect(clash?.busy).toEqual(['sam']);
    expect(clash?.couldAsk).toEqual(['rosa']);
  });

  it('counts busy time Hale holds for a taker whose calendar it cannot read', () => {
    const [clash] = findGroupClashes({
      plans: [plan({ key: 'a', title: 'Maya swim pickup', takerId: 'barton' })],
      busy: [{ key: 'plan:private', personId: 'barton', start: AT_3, end: AT_4, known: true }],
      people: [{ ...barton, calendar: false }, sam, rosa],
      now: NOW,
    });
    expect(clash && 'busy' in clash.second && clash.second.busy.personId).toBe('barton');
    expect(clash?.suggested).toEqual({ personId: 'sam', planKey: 'a' });
    expect(clash?.busy).toEqual(['barton']);
    expect(clash?.couldAsk).toEqual(['rosa']);
  });

  it('keeps whoever has a plan already under way from being called free', () => {
    const swim = plan({
      key: 'swim',
      title: 'Maya swim',
      holders: ['sam'],
      start: new Date(NOW.getTime() - 30 * 60 * 1000),
      end: AT_330,
    });
    const clashes = findGroupClashes({
      plans: [
        swim,
        plan({ key: 'a', title: 'Leo daycare pickup', holders: ['barton'] }),
        plan({ key: 'b', title: 'Ava piano pickup', holders: ['barton'] }),
      ],
      busy: [],
      people: [barton, sam],
      now: NOW,
    });
    expect(clashes).toHaveLength(1);
    expect(clashes[0]?.first.key).toBe('a');
    expect(clashes[0]?.suggested).toBeNull();
    expect(clashes[0]?.busy).toEqual(['sam']);
  });

  it('respects a stored taker over the calendar a plan sits on', () => {
    const plans = [
      plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] }),
      plan({ key: 'b', title: 'Leo daycare pickup', holders: ['barton'], takerId: 'sam' }),
    ];
    expect(findGroupClashes({ plans, busy: [], people: [barton, sam], now: NOW })).toEqual([]);
  });

  it('treats a long kid item as a container, not a clash', () => {
    expect(
      findGroupClashes({
        plans: [
          plan({
            key: 'school',
            title: 'Maya school',
            holders: ['barton'],
            start: new Date('2026-09-25T12:30:00.000Z'),
            end: new Date('2026-09-25T21:00:00.000Z'),
          }),
          plan({ key: 'b', title: 'Leo daycare pickup', holders: ['barton'] }),
        ],
        busy: [],
        people: [barton, sam],
        now: NOW,
      }),
    ).toEqual([]);
  });

  it('keeps one dedupe key for one clash across sweeps, and a new one when a time moves', () => {
    const plans = [
      plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] }),
      plan({ key: 'b', title: 'Leo daycare pickup', holders: ['barton'] }),
    ];
    const first = findGroupClashes({ plans, busy: [], people: [barton, sam], now: NOW });
    const later = findGroupClashes({
      plans,
      busy: [],
      people: [barton, sam],
      now: new Date(NOW.getTime() + 15 * 60 * 1000),
    });
    expect(first[0]?.dedupeKey).toMatch(/^linq-group:clash:[0-9a-f]{32}$/);
    expect(later[0]?.dedupeKey).toBe(first[0]?.dedupeKey);
    const moved = findGroupClashes({
      plans: [plans[0] as ClashPlan, { ...(plans[1] as ClashPlan), start: AT_330, end: AT_4 }],
      busy: [],
      people: [barton, sam],
      now: NOW,
    });
    expect(moved).toEqual([]);
    const shifted = findGroupClashes({
      plans: [
        plans[0] as ClashPlan,
        { ...(plans[1] as ClashPlan), start: new Date(AT_3.getTime() + 10 * 60 * 1000) },
      ],
      busy: [],
      people: [barton, sam],
      now: NOW,
    });
    expect(shifted[0]?.dedupeKey).not.toBe(first[0]?.dedupeKey);
  });

  it('names each plan in one clash, and still flags a third plan at the same time', () => {
    const clashes = findGroupClashes({
      plans: [
        plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] }),
        plan({ key: 'b', title: 'Leo daycare pickup', holders: ['barton'] }),
        plan({ key: 'c', title: 'Ava piano pickup', holders: ['barton'] }),
      ],
      busy: [],
      people: [barton, sam],
      now: NOW,
    });
    expect(
      clashes.map((clash) => [clash.first.key, 'plan' in clash.second && clash.second.plan.key]),
    ).toEqual([
      ['a', 'b'],
      ['a', 'c'],
    ]);
    expect(new Set(clashes.map((clash) => clash.dedupeKey)).size).toBe(2);
  });

  it('never alerts about a plan someone took in the group, even against their calendar', () => {
    const swim = plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] });
    const daycare = plan({ key: 'b', title: 'Leo daycare pickup', holders: ['barton'] });
    expect(
      findGroupClashes({ plans: [swim, daycare], busy: [], people: [barton, sam], now: NOW }),
    ).toHaveLength(1);
    const taken = { ...daycare, takerId: 'sam', claimed: true };
    expect(
      findGroupClashes({ plans: [swim, taken], busy: [], people: [barton, sam], now: NOW }),
    ).toEqual([]);
    expect(
      findGroupClashes({
        plans: [swim, taken],
        busy: [{ key: 'busy:sam', personId: 'sam', start: AT_3, end: AT_4, known: false }],
        people: [barton, sam],
        now: NOW,
      }),
    ).toEqual([]);
  });

  it('holds whoever took a plan busy then, for every other plan', () => {
    const [clash, ...rest] = findGroupClashes({
      plans: [
        plan({
          key: 'a',
          title: 'Maya swim pickup',
          holders: ['barton'],
          takerId: 'sam',
          claimed: true,
        }),
        plan({ key: 'b', title: 'Leo daycare pickup', holders: ['sam'] }),
      ],
      busy: [],
      people: [barton, sam],
      now: NOW,
    });
    expect(rest).toEqual([]);
    expect(clash?.first.key).toBe('b');
    expect(clash && 'busy' in clash.second && clash.second.busy).toMatchObject({
      key: 'a',
      personId: 'sam',
      known: true,
    });
    expect(clash?.suggested).toEqual({ personId: 'barton', planKey: 'b' });
  });

  it('keeps the dedupe key when someone takes one of the plans the group was told about', () => {
    const swim = plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] });
    const daycare = plan({ key: 'b', title: 'Leo daycare pickup', holders: ['barton'] });
    const [told] = findGroupClashes({
      plans: [swim, daycare],
      busy: [],
      people: [barton, sam],
      now: NOW,
    });
    const [after] = findGroupClashes({
      plans: [{ ...swim, takerId: 'barton', claimed: true }, daycare],
      busy: [],
      people: [barton, sam],
      now: NOW,
    });
    expect(after?.first.key).toBe('b');
    expect(after && 'busy' in after.second && after.second.busy.key).toBe('a');
    expect(after?.dedupeKey).toBe(told?.dedupeKey);
  });

  it('ignores plans already started, and plans past the lookahead', () => {
    expect(
      findGroupClashes({
        plans: [
          plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] }),
          plan({ key: 'b', title: 'Leo daycare pickup', holders: ['barton'] }),
        ],
        busy: [],
        people: [barton, sam],
        now: new Date(AT_3.getTime() + 60 * 1000),
      }),
    ).toEqual([]);
  });
});

describe('clashCalendar', () => {
  it('joins an untitled copy to the plan its titled copy on the other calendar made (VIL-651)', () => {
    const calendar = clashCalendar({
      blocks: [
        block({
          eventId: 'shared-id',
          integrationId: 'gcal-sam',
          userId: 'sam',
          title: null,
        }),
        block({ eventId: 'shared-id', title: 'Maya swim pickup' }),
        block({ eventId: 'other-id', integrationId: 'gcal-sam', userId: 'sam', title: null }),
      ],
      events: [],
      decided: noDecision,
    });
    expect(calendar.plans.map((row) => [row.title, [...row.holders].sort()])).toEqual([
      ['Maya swim pickup', ['barton', 'sam']],
    ]);
    expect(calendar.busy.map((row) => row.key)).toEqual(['busy:gcal-sam:other-id']);
  });

  it("hides a private plan's copy on every calendar, even another parent's invite copy", () => {
    const calendar = clashCalendar({
      blocks: [
        block({ eventId: 'shared-id', title: 'Maya allergist', end: AT_4 }),
        block({
          eventId: 'shared-id',
          integrationId: 'gcal-sam',
          userId: 'sam',
          title: 'Maya allergist',
          end: AT_4,
        }),
      ],
      events: [
        {
          id: 'evt-1',
          title: 'Maya allergist',
          start: AT_3,
          end: AT_4,
          private: true,
          owner: { kind: 'parent', userId: 'barton' },
          ownerSince: null,
          placedGoogleEventId: 'shared-id',
          placedGoogleIntegrationId: 'gcal-barton',
        },
      ],
      decided: noDecision,
    });
    expect(calendar.plans).toEqual([]);
    expect(calendar.busy.filter((row) => !row.known).map((row) => row.personId)).toEqual([
      'barton',
      'sam',
    ]);
    expect(JSON.stringify(calendar)).not.toMatch(/allergist/i);
  });

  it('a public placement is held by its own calendar only, never by a same-id row elsewhere', () => {
    const shown = clashCalendar({
      blocks: [
        block({
          eventId: 'shared-id',
          integrationId: 'gcal-sam',
          userId: 'sam',
          title: 'Leo swim pickup',
        }),
      ],
      events: [
        {
          id: 'swim',
          title: 'Maya swim pickup',
          start: AT_3,
          end: AT_4,
          private: false,
          owner: null,
          ownerSince: null,
          placedGoogleEventId: 'shared-id',
          placedGoogleIntegrationId: 'gcal-barton',
        },
      ],
      decided: noDecision,
    });
    expect(shown.plans.find((row) => row.key === 'plan:swim')?.holders).toEqual([]);
    expect(shown.plans.find((row) => row.title === 'Leo swim pickup')?.holders).toEqual(['sam']);
  });

  it('keeps any copy of a private plan to busy time when its connection is gone', () => {
    const calendar = clashCalendar({
      blocks: [
        block({ eventId: 'placed-allergist', title: 'Maya allergist', end: AT_4 }),
        block({
          eventId: 'placed-allergist',
          integrationId: 'gcal-sam',
          userId: 'sam',
          title: 'Maya allergist',
          end: AT_4,
        }),
      ],
      events: [
        {
          id: 'allergist',
          title: 'Maya allergist',
          start: AT_3,
          end: AT_4,
          private: true,
          owner: null,
          ownerSince: null,
          placedGoogleEventId: 'placed-allergist',
          placedGoogleIntegrationId: null,
        },
      ],
      decided: noDecision,
    });
    expect(calendar.plans).toEqual([]);
    expect(calendar.busy.map((row) => row.known)).toEqual([false, false]);
  });

  it('turns a private Hale-held plan into busy time for its taker, and drops its calendar copy', () => {
    const calendar = clashCalendar({
      blocks: [
        block({ eventId: 'swim', title: 'Maya swim pickup' }),
        block({ eventId: 'placed-allergist', title: 'Maya allergist', start: AT_3, end: AT_4 }),
      ],
      events: [
        {
          id: 'allergist',
          title: 'Maya allergist',
          start: AT_3,
          end: AT_4,
          private: true,
          owner: { kind: 'parent', userId: 'barton' },
          ownerSince: null,
          placedGoogleEventId: 'placed-allergist',
          placedGoogleIntegrationId: 'gcal-barton',
        },
      ],
      decided: noDecision,
    });
    expect(calendar.plans.map((row) => row.title)).toEqual(['Maya swim pickup']);
    expect(calendar.busy.map((row) => row.personId)).toEqual(['barton', 'barton']);

    const [clash] = findGroupClashes({ ...calendar, people: [barton, sam], now: NOW });
    expect(clash && 'busy' in clash.second).toBe(true);
    const line = groupConflictLineInput(clash as NonNullable<typeof clash>, {
      people: [barton, sam],
      kids: ['Maya'],
      timeZone: 'America/Toronto',
      language: 'en',
      poll: clashPollOffer(clash as NonNullable<typeof clash>, [barton, sam], ['Maya']),
    });
    expect(line.items[1]).toEqual({ kind: 'busy', who: 'Barton' });
    expect(line.poll).toEqual({ takes: 'Maya swim pickup', choices: ['Barton', 'Sam'] });
    expect(JSON.stringify(line)).not.toMatch(/allergist/i);
    expect(line.suggested).toEqual({ name: 'Sam', takes: 'Maya swim pickup' });
  });

  it('merges a kid item on two calendars into one plan both parents hold', () => {
    const calendar = clashCalendar({
      blocks: [
        block({ eventId: 'swim-b', title: 'Maya swim' }),
        block({
          eventId: 'swim-s',
          integrationId: 'gcal-sam',
          userId: 'sam',
          title: '  maya   SWIM ',
        }),
      ],
      events: [],
      decided: noDecision,
    });
    expect(calendar.plans).toHaveLength(1);
    expect(calendar.plans[0]?.holders).toEqual(['barton', 'sam']);
    expect(calendar.plans[0]?.rows).toHaveLength(2);
  });

  it('keeps two items that differ only in their end as two plans, each on its own calendar', () => {
    const calendar = clashCalendar({
      blocks: [
        block({ eventId: 'swim', title: 'Maya swim pickup' }),
        block({
          eventId: 'swim-long',
          integrationId: 'gcal-sam',
          userId: 'sam',
          title: 'Maya swim pickup',
          end: AT_4,
        }),
        block({
          eventId: 'daycare',
          integrationId: 'gcal-sam',
          userId: 'sam',
          title: 'Leo daycare pickup',
        }),
      ],
      events: [],
      decided: noDecision,
    });
    expect(new Set(calendar.plans.map((row) => row.key)).size).toBe(3);

    const [clash, ...rest] = findGroupClashes({ ...calendar, people: [barton, sam], now: NOW });
    expect(rest).toEqual([]);
    const second = clash && 'plan' in clash.second ? clash.second.plan : null;
    expect([clash?.first.title, second?.title, second?.end]).toEqual([
      'Leo daycare pickup',
      'Maya swim pickup',
      AT_4,
    ]);
    expect(Object.values(clash?.restsOn ?? {})).toEqual(['sam', 'sam']);
    // Barton's own swim pickup then keeps him from being called free for either.
    expect(clash?.suggested).toBeNull();
  });

  it('a pickup clash names the kid item and not either parent’s adult title', () => {
    const soccerStart = new Date('2026-09-25T21:00:00.000Z');
    const soccerEnd = new Date('2026-09-25T22:00:00.000Z');
    const calendar = clashCalendar({
      blocks: [
        block({
          eventId: 'soccer',
          title: 'Soccer practice - Noor',
          start: soccerStart,
          end: soccerEnd,
        }),
        block({
          eventId: 'call',
          title: 'Work call',
          kidRelated: false,
          start: new Date('2026-09-25T20:45:00.000Z'),
          end: new Date('2026-09-25T21:30:00.000Z'),
        }),
        block({
          eventId: 'dinner',
          integrationId: 'gcal-sam',
          userId: 'sam',
          title: 'Client dinner',
          kidRelated: false,
          start: new Date('2026-09-25T21:30:00.000Z'),
          end: new Date('2026-09-25T23:00:00.000Z'),
        }),
      ],
      events: [],
      decided: noDecision,
    });
    expect(calendar.plans.map((row) => row.title)).toEqual(['Soccer practice - Noor']);
    expect(calendar.busy.map((row) => row.personId).sort()).toEqual(['barton', 'sam']);
    const [clash] = findGroupClashes({ ...calendar, people: [barton, sam], now: NOW });
    expect(clash).toBeDefined();
    const line = groupConflictLineInput(clash as NonNullable<typeof clash>, {
      people: [barton, sam],
      kids: ['Noor'],
      timeZone: 'America/Toronto',
      language: 'en',
      poll: null,
    });
    const body = JSON.stringify(line);
    expect(body).toContain('Soccer practice - Noor');
    expect(body).not.toContain('Client dinner');
    expect(body).not.toContain('Work call');
  });

  it('keeps a non-kid block as busy time only, and skips all-day and cancelled items', () => {
    const calendar = clashCalendar({
      blocks: [
        block({ eventId: 'work', kidRelated: false }),
        block({ eventId: 'trip', title: 'Maya camp', allDay: true }),
        block({ eventId: 'gone', title: 'Maya swim', status: 'cancelled' }),
      ],
      events: [
        {
          id: 'no-end',
          title: 'Leo pickup',
          start: AT_3,
          end: null,
          private: false,
          owner: null,
          ownerSince: null,
          placedGoogleEventId: null,
          placedGoogleIntegrationId: null,
        },
      ],
      decided: noDecision,
    });
    expect(calendar.plans).toEqual([]);
    expect(calendar.busy).toEqual([
      { key: 'busy:gcal-barton:work', personId: 'barton', start: AT_3, end: AT_330, known: false },
    ]);
  });

  it('keeps the calendar copy of a private plan with no end to busy time', () => {
    const calendar = clashCalendar({
      blocks: [block({ eventId: 'placed-allergist', title: 'Maya allergist' })],
      events: [
        {
          id: 'allergist',
          title: 'Maya allergist',
          start: AT_3,
          end: null,
          private: true,
          owner: null,
          ownerSince: null,
          placedGoogleEventId: 'placed-allergist',
          placedGoogleIntegrationId: 'gcal-barton',
        },
      ],
      decided: noDecision,
    });
    expect(calendar.plans).toEqual([]);
    expect(calendar.busy.map((row) => row.personId)).toEqual(['barton']);
  });

  it('takes the taker from a duty owner or a decided who-takes, never from words', () => {
    const calendar = clashCalendar({
      blocks: [block({ eventId: 'swim', title: 'Maya swim pickup' })],
      events: [
        {
          id: 'piano',
          title: 'Leo piano pickup',
          start: AT_3,
          end: AT_330,
          private: false,
          owner: { kind: 'named', label: 'Grandma' },
          ownerSince: NOW,
          placedGoogleEventId: null,
          placedGoogleIntegrationId: null,
        },
      ],
      decided: (startIso, titleNorm) =>
        startIso === AT_3.toISOString() && titleNorm === 'maya swim pickup'
          ? { takerId: 'sam', at: NOW, claim: false }
          : null,
    });
    expect(calendar.plans.map((row) => [row.title, row.takerId, row.claimed])).toEqual([
      ['Leo piano pickup', 'named:Grandma', false],
      ['Maya swim pickup', 'sam', false],
    ]);
    expect(calendar.named).toEqual([{ id: 'named:Grandma', name: 'Grandma', calendar: false }]);
  });

  it('settles a calendar plan someone took in the group', () => {
    const calendar = clashCalendar({
      blocks: [block({ eventId: 'swim', title: 'Maya swim pickup' })],
      events: [],
      decided: () => ({ takerId: 'sam', at: NOW, claim: true }),
    });
    expect(calendar.plans.map((row) => [row.takerId, row.claimed])).toEqual([['sam', true]]);
  });

  it('lets a claim outrank a duty owner set before it, never one set after', () => {
    const piano = {
      id: 'piano',
      title: 'Leo piano pickup',
      start: AT_3,
      end: AT_330,
      private: false,
      owner: { kind: 'named' as const, label: 'Grandma' },
      ownerSince: NOW,
      placedGoogleEventId: null,
      placedGoogleIntegrationId: null,
    };
    const claimAt = (offsetMs: number) => () => ({
      takerId: 'sam',
      at: new Date(NOW.getTime() + offsetMs),
      claim: true,
    });
    const taker = (calendar: ReturnType<typeof clashCalendar>) =>
      calendar.plans.map((row) => [row.takerId, row.claimed]);

    const newer = clashCalendar({ blocks: [], events: [piano], decided: claimAt(60_000) });
    expect(taker(newer)).toEqual([['sam', true]]);
    expect(newer.named).toEqual([]);

    const older = clashCalendar({ blocks: [], events: [piano], decided: claimAt(-60_000) });
    expect(taker(older)).toEqual([['named:Grandma', false]]);
    expect(older.named).toEqual([{ id: 'named:Grandma', name: 'Grandma', calendar: false }]);

    const unowned = clashCalendar({
      blocks: [],
      events: [{ ...piano, owner: null, ownerSince: null }],
      decided: claimAt(-60_000),
    });
    expect(taker(unowned)).toEqual([['sam', true]]);
  });

  it('never lets a claim reach a private plan', () => {
    const calendar = clashCalendar({
      blocks: [],
      events: [
        {
          id: 'allergist',
          title: 'Maya allergist',
          start: AT_3,
          end: AT_4,
          private: true,
          owner: { kind: 'parent', userId: 'barton' },
          ownerSince: null,
          placedGoogleEventId: null,
          placedGoogleIntegrationId: null,
        },
      ],
      decided: () => ({ takerId: 'sam', at: NOW, claim: true }),
    });
    expect(calendar.plans).toEqual([]);
    expect(calendar.busy.map((row) => row.personId)).toEqual(['barton']);
  });
});

describe('groupConflictLineInput', () => {
  it('gives the model local day and time, names, and nothing from a hidden calendar', () => {
    const [clash] = findGroupClashes({
      plans: [
        plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] }),
        plan({ key: 'b', title: 'Leo daycare pickup', holders: ['barton'] }),
      ],
      busy: [],
      people: [barton, sam, rosa],
      now: NOW,
    });
    const line = groupConflictLineInput(clash as NonNullable<typeof clash>, {
      people: [barton, sam, rosa],
      kids: ['Maya', 'Leo'],
      timeZone: 'America/Toronto',
      language: 'fr',
      poll: null,
    });
    expect(line).toEqual({
      language: 'fr',
      kids: ['Maya', 'Leo'],
      items: [
        {
          kind: 'plan',
          title: 'Maya swim pickup',
          day: 'vendredi 25 septembre',
          start: '15:00',
          end: '15:30',
          has: 'Barton',
        },
        {
          kind: 'plan',
          title: 'Leo daycare pickup',
          day: 'vendredi 25 septembre',
          start: '15:00',
          end: '15:30',
          has: 'Barton',
        },
      ],
      sameKid: null,
      suggested: { name: 'Sam', takes: 'Leo daycare pickup' },
      alsoFree: [],
      busy: [],
      couldAsk: ['Rosa'],
      poll: null,
    });
  });

  it('gives the model the poll it may send: the plan it asks about and the names on it', () => {
    const [clash] = findGroupClashes({
      plans: [
        plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] }),
        plan({ key: 'b', title: 'Leo daycare pickup', holders: ['barton'] }),
      ],
      busy: [],
      people: [barton, sam, rosa],
      now: NOW,
    });
    const offer = clashPollOffer(clash as GroupClash, [barton, sam, rosa], ['Maya', 'Leo']);
    const line = groupConflictLineInput(clash as GroupClash, {
      people: [barton, sam, rosa],
      kids: ['Maya', 'Leo'],
      timeZone: 'America/Toronto',
      language: 'en',
      poll: offer,
    });
    expect(line.poll).toEqual({ takes: 'Leo daycare pickup', choices: ['Barton', 'Sam', 'Rosa'] });
  });

  it("hands nobody a plan when both are one child's: a second driver cannot fix that", () => {
    const [clash] = findGroupClashes({
      plans: [
        plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] }),
        plan({ key: 'b', title: "Maya's dentist", holders: ['barton'], end: AT_4 }),
      ],
      busy: [],
      people: [barton, sam, rosa],
      now: NOW,
    });
    expect(clash?.suggested?.personId).toBe('sam');
    const line = groupConflictLineInput(clash as GroupClash, {
      people: [barton, sam, rosa],
      kids: ['Maya', 'Leo'],
      timeZone: 'America/Toronto',
      language: 'en',
      poll: clashPollOffer(clash as GroupClash, [barton, sam, rosa], ['Maya', 'Leo']),
    });
    expect(line.sameKid).toBe('Maya');
    expect(line.suggested).toBeNull();
    expect(line.alsoFree).toEqual([]);
    expect(line.poll).toBeNull();
  });

  it("calls nobody else free for one child's two plans, while two children's still name them", () => {
    const jo: ClashPerson = { id: 'jo', name: 'Jo', calendar: true };
    const line = (second: string) => {
      const [clash] = findGroupClashes({
        plans: [
          plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] }),
          plan({ key: 'b', title: second, holders: ['barton'], end: AT_4 }),
        ],
        busy: [],
        people: [barton, sam, jo],
        now: NOW,
      });
      expect(clash?.alsoFree).toEqual(['jo']);
      return groupConflictLineInput(clash as GroupClash, {
        people: [barton, sam, jo],
        kids: ['Maya', 'Leo'],
        timeZone: 'America/Toronto',
        language: 'en',
        poll: null,
      });
    };
    expect(line("Maya's dentist").alsoFree).toEqual([]);
    expect(line('Leo daycare pickup').alsoFree).toEqual(['Jo']);
  });

  it("names no shared child for two children's plans, or a name that is only part of a word", () => {
    const [clash] = findGroupClashes({
      plans: [
        plan({ key: 'a', title: 'Leonie swim pickup', holders: ['barton'] }),
        plan({ key: 'b', title: 'Leo daycare pickup', holders: ['barton'] }),
      ],
      busy: [],
      people: [barton, sam],
      now: NOW,
    });
    const line = groupConflictLineInput(clash as GroupClash, {
      people: [barton, sam],
      kids: ['Leonie', 'Leo'],
      timeZone: 'America/Toronto',
      language: 'en',
      poll: null,
    });
    expect(line.sameKid).toBeNull();
    expect(line.suggested).toEqual({ name: 'Sam', takes: 'Leo daycare pickup' });
  });
});

describe('groupConflictTextUsable', () => {
  it('refuses only an empty message or a link, whatever its length or punctuation', () => {
    expect(groupConflictTextUsable('  Maya and Leo both need pickup at 3. Sam, can you?  ')).toBe(
      'Maya and Leo both need pickup at 3. Sam, can you?',
    );
    for (const text of [
      'Can Sam? Or Barton?',
      'Sam peut-il ? Ou Barton ？',
      'Oh no! Both at 3 🙃 we can sort it, right?',
      `${'Maya swim and Leo daycare are both at 3. '.repeat(40)}Sam, can you grab swim?`,
    ]) {
      expect(groupConflictTextUsable(text)).toBe(text);
    }
    expect(groupConflictTextUsable('')).toBeNull();
    expect(groupConflictTextUsable('   ')).toBeNull();
    expect(groupConflictTextUsable('Pick a time: https://hale.example/fix')).toBeNull();
    expect(groupConflictTextUsable('See www.hale.example')).toBeNull();
  });
});

describe('clashPollOffer', () => {
  const twoOnBarton = () =>
    findGroupClashes({
      plans: [
        plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] }),
        plan({ key: 'b', title: 'Leo daycare pickup', holders: ['barton'] }),
      ],
      busy: [],
      people: [barton, sam, rosa],
      now: NOW,
    })[0] as GroupClash;

  it('asks who takes the plan the alert hands over, with everyone in the chat by name', () => {
    const offer = clashPollOffer(twoOnBarton(), [barton, sam, rosa], ['Maya', 'Leo']);
    expect(offer?.plan.key).toBe('b');
    expect(offer?.people).toEqual([
      { id: 'barton', name: 'Barton' },
      { id: 'sam', name: 'Sam' },
      { id: 'rosa', name: 'Rosa' },
    ]);
  });

  it('asks about the one plan when its taker is busy, even with nobody free', () => {
    const [clash] = findGroupClashes({
      plans: [plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] })],
      busy: [
        { key: 'work-b', personId: 'barton', start: AT_3, end: AT_4, known: false },
        { key: 'work-s', personId: 'sam', start: AT_3, end: AT_4, known: false },
      ],
      people: [barton, sam],
      now: NOW,
    });
    expect(clash?.suggested).toBeNull();
    expect(clashPollOffer(clash as GroupClash, [barton, sam], ['Maya'])?.plan.key).toBe('a');
  });

  it('offers no poll for two plans with nobody to hand one to', () => {
    const [clash] = findGroupClashes({
      plans: [
        plan({ key: 'a', title: 'Maya swim pickup', holders: ['barton'] }),
        plan({ key: 'b', title: 'Leo daycare pickup', holders: ['barton'] }),
      ],
      busy: [{ key: 'work', personId: 'sam', start: AT_3, end: AT_4, known: false }],
      people: [barton, sam, rosa],
      now: NOW,
    });
    expect(clash?.suggested).toBeNull();
    expect(clashPollOffer(clash as GroupClash, [barton, sam, rosa], ['Maya', 'Leo'])).toBeNull();
  });

  it("offers no poll for one child's two plans, where a name does not answer which one", () => {
    const [clash] = findGroupClashes({
      plans: [
        plan({ key: 'a', title: 'Entraînement de soccer de Léa', holders: ['barton'] }),
        plan({ key: 'b', title: 'Récital de piano de Léa', holders: ['barton'] }),
      ],
      busy: [],
      people: [barton, sam, rosa],
      now: NOW,
    });
    expect(clash?.suggested).not.toBeNull();
    expect(clashPollOffer(clash as GroupClash, [barton, sam, rosa], ['Léa', 'Chloé'])).toBeNull();
    expect(clashPollOffer(clash as GroupClash, [barton, sam, rosa], ['Chloé'])?.plan.key).toBe('b');
  });

  it('never puts a taker with no account on it, and needs two names told apart', () => {
    const clash = twoOnBarton();
    const grandma: ClashPerson = { id: 'named:Grandma', name: 'Grandma', calendar: false };
    expect(
      clashPollOffer(clash, [barton, sam, grandma], ['Maya', 'Leo'])?.people.map((row) => row.id),
    ).toEqual(['barton', 'sam']);
    expect(clashPollOffer(clash, [barton, grandma], ['Maya', 'Leo'])).toBeNull();
    expect(clashPollOffer(clash, [barton, { ...sam, name: '' }], ['Maya', 'Leo'])).toBeNull();
    expect(
      clashPollOffer(clash, [barton, sam, { ...rosa, name: ' sam ' }], ['Maya', 'Leo']),
    ).toBeNull();
  });
});

describe('clashPollPass and clashPollOptions', () => {
  const offer = {
    plan: plan({ key: 'b', title: 'Leo daycare pickup' }),
    people: [
      { id: 'barton', name: 'Barton' },
      { id: 'sam', name: 'Sam' },
    ],
  };

  it('takes the pass the model wrote, and refuses one that is empty, a link, or a name on it', () => {
    expect(clashPollPass(['Barton', 'Sam'], "  We'll figure it out ")).toBe("We'll figure it out");
    expect(clashPollPass(['Barton', 'Sam'], 'On verra !')).toBe('On verra !');
    expect(clashPollPass(['Barton', 'Sam'], '  ')).toBeNull();
    expect(clashPollPass(['Barton', 'Sam'], 'Decide at https://hale.example')).toBeNull();
    expect(clashPollPass(['Barton', 'Sam'], ' sam ')).toBeNull();
  });

  it('puts each name on the poll as stored, then the pass, all for one plan', () => {
    expect(clashPollOptions(offer, 'No idea yet', 'who-takes/x')).toEqual([
      {
        text: 'Barton',
        pollKind: 'who_takes',
        subjectKey: 'who-takes/x',
        choiceKind: 'parent',
        choiceValue: 'barton',
      },
      {
        text: 'Sam',
        pollKind: 'who_takes',
        subjectKey: 'who-takes/x',
        choiceKind: 'parent',
        choiceValue: 'sam',
      },
      {
        text: 'No idea yet',
        pollKind: 'who_takes',
        subjectKey: 'who-takes/x',
        choiceKind: 'figure_it_out',
        choiceValue: null,
      },
    ]);
    expect(clashPollOptions(offer, 'Barton', 'who-takes/x')).toBeNull();
  });
});

describe('groupConflictAlertUsable', () => {
  const poll = { takes: 'Leo daycare pickup', choices: ['Barton', 'Sam'] };

  it('sends the poll only when one was offered and the model wrote its last option', () => {
    expect(
      groupConflictAlertUsable({ poll }, { text: ' Sam, daycare? ', figureItOut: 'TBD' }),
    ).toEqual({ text: 'Sam, daycare?', figureItOut: 'TBD' });
    expect(groupConflictAlertUsable({ poll }, { text: 'Sam, daycare?' })).toEqual({
      text: 'Sam, daycare?',
      figureItOut: null,
    });
    expect(groupConflictAlertUsable({ poll }, { text: 'Sam, daycare?', figureItOut: ' ' })).toEqual(
      { text: 'Sam, daycare?', figureItOut: null },
    );
    expect(
      groupConflictAlertUsable({ poll: null }, { text: 'Sam, daycare?', figureItOut: 'TBD' }),
    ).toEqual({ text: 'Sam, daycare?', figureItOut: null });
  });

  it('refuses the whole alert when its text or the poll it was written for cannot go', () => {
    expect(groupConflictAlertUsable({ poll }, { text: '', figureItOut: 'TBD' })).toBeNull();
    expect(
      groupConflictAlertUsable({ poll }, { text: 'Vote below', figureItOut: 'Sam' }),
    ).toBeNull();
    expect(
      groupConflictAlertUsable({ poll }, { text: 'Vote below', figureItOut: 'www.hale.example' }),
    ).toBeNull();
  });
});
