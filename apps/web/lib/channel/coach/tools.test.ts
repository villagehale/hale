import type { GuardDeps } from '@hale/agent';
import { invokeTool } from '@hale/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OfferedCandidate } from '~/lib/coach/tools';
import { TEEN_NAME_SHARED_MATCHER_ENABLED_ENV } from '~/lib/privacy/teen-name';
import type { ChannelDraftInput, ChannelDraftPort } from './draft';
import {
  type ChannelCoachToolArgs,
  type ChannelScheduleReader,
  MAX_DRAFTS_PER_TURN,
  PRIVATE_EVENT_WHAT,
  type ScheduleEvent,
  type ScheduleEventRow,
  buildChannelCoachTools,
  calendarBlockForCoach,
  mergeWeekSchedule,
  toScheduleEvent,
} from './tools';

/**
 * The schedule verbs, driven against a fake reader and a fake draft port.
 *
 * What is asserted here is everything the SKILL cannot be trusted to enforce, because a
 * prompt is a request and these are guarantees:
 *
 *   · an eventId the reader never handed out is REFUSED, so "move the swim I invented"
 *     cannot become a draft — the model can write a uuid, it cannot conjure a row;
 *   · a third change in one turn is REFUSED, so a multi-intent text cannot fill the
 *     approvals queue faster than a parent can read it;
 *   · a move keeps the row's OWN title and place, so the model re-times an event
 *     without getting a second chance to rename it;
 *   · nothing here ever executes — every verb ends at a draft.
 */

const FAMILY = '11111111-1111-4111-8111-111111111111';
const PARENT = '22222222-2222-4222-8222-222222222222';
const MON_SWIM = '33333333-3333-4333-8333-333333333333';
const THU_SWIM = '44444444-4444-4444-8444-444444444444';
const TEEN_KID = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2026-07-30T12:00:00.000Z');
/** 16 at NOW — the deterministic age gate, not a flag a fixture can set by hand. */
const TEEN_DOB = '2010-06-01';
const TZ = 'America/Toronto';

/**
 * A row as the reader's LEFT JOIN hands it over, projected by the production
 * `toScheduleEvent` — never a ScheduleEvent composed by hand. A fake reader that
 * assembled its own rows could disagree with the real one about what a private row
 * looks like, and every assertion below would then be about the fake (VIL-270).
 */
function scheduleEvent(overrides: Partial<ScheduleEventRow> = {}): ScheduleEvent {
  return toScheduleEvent(
    {
      id: MON_SWIM,
      title: 'Swim lesson',
      startsAt: new Date('2026-08-03T20:30:00.000Z'),
      endsAt: null,
      location: 'West pool',
      sensitive: false,
      childId: null,
      source: 'parent',
      childDob: null,
      ...overrides,
    },
    NOW,
  );
}

function fakeReader(events: ScheduleEvent[]): ChannelScheduleReader {
  return {
    async timeZone() {
      return TZ;
    },
    async weekPlanSummary() {
      return 'A quiet week with two swims.';
    },
    async eventsInWeek() {
      return events;
    },
    async resolveEvent(_familyId, eventId) {
      return events.find((e) => e.eventId === eventId) ?? null;
    },
    async connectedWeek() {
      return {
        calendarSync: 'not_connected',
        blocks: [],
        mailSync: 'not_connected',
        processedCount: 0,
        since: null,
        activities: [],
        trips: [],
      };
    },
  };
}

function fakePort(
  pendingIdentical?: ChannelDraftPort['pendingIdentical'],
): ChannelDraftPort & { drafts: ChannelDraftInput[] } {
  const port = {
    drafts: [] as ChannelDraftInput[],
    async draft(input: ChannelDraftInput) {
      port.drafts.push(input);
      return { actionId: `action-${port.drafts.length}` };
    },
    ...(pendingIdentical ? { pendingIdentical } : {}),
  };
  return port;
}

/** Guard deps shaped like the real web ones: every call audits (rule #6), and a
 * teen child's content is refused (rule #1). */
function guardDeps(audit: unknown[], teenChildIds: ReadonlySet<string>): GuardDeps {
  return {
    async writeAudit(entry) {
      audit.push(entry);
    },
    async checkChildContentAccess(_familyId, _toolName, input) {
      const childId = (input as { childId?: unknown } | null)?.childId;
      return typeof childId === 'string' && teenChildIds.has(childId)
        ? { ok: false, reason: 'teen content is redacted (rule #1)' }
        : { ok: true, reason: 'ok' };
    },
  };
}

interface Harness {
  tools: ReturnType<typeof buildChannelCoachTools>;
  port: ChannelDraftPort & { drafts: ChannelDraftInput[] };
  audit: unknown[];
  /** Every actionId the turn committed, in order — what a failed turn reports. */
  minted: string[];
  call(name: string, input: unknown): Promise<unknown>;
}

function harness(
  events: ScheduleEvent[] = [scheduleEvent()],
  teenChildIds: ReadonlySet<string> = new Set(),
  offered: readonly OfferedCandidate[] = [],
  pendingIdentical?: ChannelDraftPort['pendingIdentical'],
  parentWords?: string,
): Harness {
  const port = fakePort(pendingIdentical);
  const audit: unknown[] = [];
  const minted: string[] = [];
  const deps = guardDeps(audit, teenChildIds);
  const tools = buildChannelCoachTools({
    familyId: FAMILY,
    familyCountry: 'CA',
    reader: fakeReader(events),
    draftPort: port,
    villageTool: null,
    offeredThisTurn: () => offered,
    activity: null,
    spots: null,
    onDraft: (actionId) => minted.push(actionId),
    now: NOW,
    ...(parentWords ? { parentWords } : {}),
  });
  return {
    tools,
    port,
    audit,
    minted,
    call(name, input) {
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new Error(`no tool named ${name}`);
      return invokeTool(tool, input, { familyId: FAMILY, actor: PARENT }, deps);
    },
  };
}

describe('lookup_week', () => {
  it('returns the week summary plus every resolvable event, family-local', async () => {
    const h = harness([
      scheduleEvent(),
      scheduleEvent({ id: THU_SWIM, startsAt: new Date('2026-08-06T21:15:00.000Z') }),
    ]);

    const result = (await h.call('lookup_week', {})) as {
      summary: string | null;
      calendarSync: string;
      mail: { sync: string; note: string | null; processedCount: number; items: unknown[] };
      events: Array<{ eventId: string; what: string; when: string }>;
    };

    expect(result.summary).toBe('A quiet week with two swims.');
    expect(result.calendarSync).toBe('not_connected');
    expect(result.mail).toMatchObject({
      sync: 'not_connected',
      note: null,
      processedCount: 0,
      items: [],
    });
    expect(result.events.map((e) => e.eventId)).toEqual([MON_SWIM, THU_SWIM]);
    // Family-local wall clock, not UTC: 20:30Z in Toronto (EDT) is 4:30pm Monday.
    expect(result.events[0]?.when).toBe('Mon 4:30pm');
    expect(result.events[1]?.when).toBe('Thu 5:15pm');
  });

  it('states a trip-local time, not the home clock, for an event on a trip day', async () => {
    // 2:00pm HST / 7:00pm EST on Wednesday 2 Dec 2026 (the Preview miss).
    const startsAt = new Date('2026-12-03T00:00:00.000Z');
    const reader: ChannelScheduleReader = {
      ...fakeReader([]),
      async connectedWeek() {
        return {
          calendarSync: 'connected',
          blocks: [{ startsAt, endsAt: null, allDay: false, title: 'Keiki swim' }],
          mailSync: 'not_connected',
          processedCount: 0,
          since: null,
          activities: [],
          trips: [
            {
              city: 'Honolulu',
              startsOn: '2026-12-01',
              endsOn: '2026-12-07',
              timeZone: 'Pacific/Honolulu',
            },
          ],
        };
      },
    };
    const tools = buildChannelCoachTools({
      familyId: FAMILY,
      familyCountry: 'CA',
      reader,
      draftPort: fakePort(),
      villageTool: null,
      offeredThisTurn: () => [],
      activity: null,
      spots: null,
      onDraft: () => {},
      now: new Date('2026-12-02T18:34:00.000Z'),
    });
    const lookup = tools.find((tool) => tool.name === 'lookup_week');
    if (!lookup) throw new Error('no lookup_week');
    const result = (await invokeTool(
      lookup,
      {},
      { familyId: FAMILY, actor: PARENT },
      guardDeps([], new Set()),
    )) as { events: Array<{ what: string; when: string }> };
    const swim = result.events.find((event) => event.what === 'Keiki swim');
    expect(swim?.when).toMatch(/2:00pm/i);
    expect(swim?.when).toMatch(/HST/i);
    expect(swim?.when).not.toMatch(/7:00pm/i);
  });

  it("genericizes a teen's event title and drops its place (rule #1)", async () => {
    const h = harness([scheduleEvent({ childId: TEEN_KID, childDob: TEEN_DOB, title: 'Therapy' })]);

    const result = (await h.call('lookup_week', {})) as {
      events: Array<{ what: string; where: string | null }>;
    };

    expect(result.events[0]?.what).not.toContain('Therapy');
    expect(result.events[0]?.where).toBeNull();
  });

  it('writes an audit row for the read (rule #6)', async () => {
    const h = harness();
    await h.call('lookup_week', {});

    expect(h.audit).toHaveLength(1);
  });

  // VIL-688: "who has the kids over the holidays" asked weeks ahead reads those weeks.
  it('reads a week up to eight weeks ahead, and no further', async () => {
    const h = harness();

    const far = (await h.call('lookup_week', { weekOffset: 8 })) as {
      weekStart: string;
      days: Array<{ date: string }>;
    };
    expect(far.weekStart).toBe('2026-09-21');
    expect(far.days.map((d) => d.date)).toEqual([
      '2026-09-21',
      '2026-09-22',
      '2026-09-23',
      '2026-09-24',
      '2026-09-25',
      '2026-09-26',
      '2026-09-27',
    ]);

    await expect(h.call('lookup_week', { weekOffset: 9 })).rejects.toThrow();
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('calendar blocks the coach may see', () => {
  const start = new Date('2026-07-28T13:00:00.000Z');

  it('omits a non-kid block, so a reply cannot list or hint at it', () => {
    const view = calendarBlockForCoach(
      {
        startAt: start,
        endAt: null,
        allDay: false,
        kidRelated: false,
        title: 'Quarterly budget review',
      },
      [],
    );

    expect(view).toBeNull();
  });

  it('replaces a title that names a teenager with the private label', () => {
    const view = calendarBlockForCoach(
      {
        startAt: start,
        endAt: null,
        allDay: false,
        kidRelated: true,
        title: 'Nadia therapy',
      },
      ['Nadia'],
    );

    expect(view?.title).toBe(PRIVATE_EVENT_WHAT);
    expect(JSON.stringify(view)).not.toContain('Nadia');
    expect(JSON.stringify(view)).not.toContain('therapy');
  });

  it('unlit, keeps a title that names a teen only with an accent the legacy check misses', () => {
    vi.stubEnv(TEEN_NAME_SHARED_MATCHER_ENABLED_ENV, undefined);
    const view = calendarBlockForCoach(
      {
        startAt: start,
        endAt: null,
        allDay: false,
        kidRelated: true,
        title: 'Támsin therapy',
      },
      ['Tamsin'],
    );
    expect(view?.title).toBe('Támsin therapy');
  });

  it('lit, replaces a title that names a teen with an accent', () => {
    vi.stubEnv(TEEN_NAME_SHARED_MATCHER_ENABLED_ENV, 'true');
    const view = calendarBlockForCoach(
      {
        startAt: start,
        endAt: null,
        allDay: false,
        kidRelated: true,
        title: 'Támsin therapy',
      },
      ['Tamsin'],
    );
    expect(view?.title).toBe(PRIVATE_EVENT_WHAT);
    expect(JSON.stringify(view)).not.toContain('Támsin');
    expect(JSON.stringify(view)).not.toContain('therapy');
  });

  it('keeps one copy of a shared swim and drops a block the family event already names', () => {
    const swim = new Date('2026-07-30T20:30:00.000Z');
    const dentist = scheduleEvent({
      id: MON_SWIM,
      title: 'Dentist',
      startsAt: start,
    });
    const merged = mergeWeekSchedule(
      [dentist],
      [
        { startsAt: swim, endsAt: null, allDay: false, title: 'Maya gymnastics' },
        { startsAt: swim, endsAt: null, allDay: false, title: 'Maya gymnastics' },
        { startsAt: start, endsAt: null, allDay: false, title: 'Dentist' },
        { startsAt: start, endsAt: null, allDay: false, title: null },
      ],
    );

    expect(merged.map((entry) => entry.kind)).toEqual(['event', 'busy', 'calendar']);
    expect(merged.filter((entry) => entry.kind === 'calendar')).toHaveLength(1);
  });
});

describe('propose_calendar_move', () => {
  it('drafts a move that keeps the row title and place, re-timed to family-local', async () => {
    const h = harness();

    const result = (await h.call('propose_calendar_move', {
      eventId: MON_SWIM,
      date: '2026-08-04',
      time: '16:30',
      weekday: 'tue',
    })) as { drafted: boolean; actionId: string };

    expect(result.drafted).toBe(true);
    expect(h.port.drafts).toHaveLength(1);
    const draft = h.port.drafts[0];
    expect(draft?.actionType).toBe('calendar_move');
    expect(draft?.payload.title).toBe('Swim lesson');
    expect(draft?.payload.location).toBe('West pool');
    expect(draft?.payload.reversalHandle).toBe(MON_SWIM);
    // 4:30pm Toronto on 2026-08-04 (EDT, UTC-4) is 20:30Z.
    expect(draft?.payload.startsAt).toBe('2026-08-04T20:30:00.000Z');
  });

  it('refuses an eventId the reader never handed out — no draft, no invention', async () => {
    const h = harness();

    await expect(
      h.call('propose_calendar_move', {
        eventId: '99999999-9999-4999-8999-999999999999',
        date: '2026-08-04',
        time: '16:30',
        weekday: 'tue',
      }),
    ).rejects.toThrow(/not on this family's calendar/i);
    expect(h.port.drafts).toEqual([]);
  });

  it('flags the synthetic event as teen content when the target is a teen’s', async () => {
    const h = harness([scheduleEvent({ childId: TEEN_KID, childDob: TEEN_DOB })]);

    await h.call('propose_calendar_move', {
      eventId: MON_SWIM,
      date: '2026-08-04',
      time: '16:30',
      weekday: 'tue',
    });

    expect(h.port.drafts[0]?.teenContent).toBe(true);
    expect(h.port.drafts[0]?.payload.childId).toBe(TEEN_KID);
    // The draft carries the handle and the new time, not the item (VIL-270). A move
    // re-times by `reversalHandle`; the executor never needs the title, so nothing
    // outside the database — the reviewer model included — is handed it.
    expect(h.port.drafts[0]?.payload.title).toBe(PRIVATE_EVENT_WHAT);
    expect(h.port.drafts[0]?.payload.location).toBeNull();
  });
});

describe('propose_calendar_cancel', () => {
  it('drafts a cancel against the resolved row', async () => {
    const h = harness();

    await h.call('propose_calendar_cancel', { eventId: MON_SWIM });

    expect(h.port.drafts[0]?.actionType).toBe('calendar_cancel');
    expect(h.port.drafts[0]?.payload.reversalHandle).toBe(MON_SWIM);
  });

  it('refuses an unknown eventId — the destructive verb never guesses', async () => {
    const h = harness();

    await expect(
      h.call('propose_calendar_cancel', { eventId: '99999999-9999-4999-8999-999999999999' }),
    ).rejects.toThrow(/not on this family's calendar/i);
    expect(h.port.drafts).toEqual([]);
  });
});

describe('propose_calendar_add', () => {
  it('drafts nothing for an occasion that has already started', async () => {
    const h = harness();

    await expect(
      h.call('propose_calendar_add', {
        title: 'Gymnastics',
        date: '2026-07-29',
        time: '16:15',
        weekday: 'wed',
      }),
    ).rejects.toThrow(/already started/i);
    expect(h.port.drafts).toEqual([]);
  });

  it('does not draft again when that add is already waiting', async () => {
    const h = harness([scheduleEvent()], new Set(), [], async () => ({
      outcome: 'already_pending',
      id: 'action-waiting',
    }));

    const result = await h.call('propose_calendar_add', {
      title: 'Trunk or Treat',
      date: '2026-08-05',
      time: '10:00',
      weekday: 'wed',
    });

    expect(result).toMatchObject({
      drafted: true,
      actionId: 'action-waiting',
      alreadyPending: true,
    });
    expect(h.port.drafts).toEqual([]);
    expect(h.minted).toEqual([]);
  });

  it('refuses a Thursday draft when this message named Saturday', async () => {
    const h = harness(
      [scheduleEvent()],
      new Set(),
      [],
      undefined,
      'yes, the Saturday parent and child swim sounds good',
    );
    await expect(
      h.call('propose_calendar_add', {
        title: 'Parent & Tot Leisure swim',
        date: '2026-12-10',
        time: '10:00',
        weekday: 'thu',
      }),
    ).rejects.toThrow(/Saturday/i);
    expect(h.port.drafts).toEqual([]);
  });

  it('drafts an add from a family-local date and time', async () => {
    const h = harness();

    await h.call('propose_calendar_add', {
      title: 'Library storytime',
      date: '2026-08-05',
      time: '10:00',
      weekday: 'wed',
      location: 'Beaches branch',
    });

    const draft = h.port.drafts[0];
    expect(draft?.actionType).toBe('calendar_add');
    expect(draft?.payload.title).toBe('Library storytime');
    expect(draft?.payload.startsAt).toBe('2026-08-05T14:00:00.000Z');
    expect(draft?.payload.reversalHandle).toBeUndefined();
  });

  /**
   * PROVENANCE ON THE TEXTED ADD.
   *
   * Three of the four things that place a `family_events` row already record what
   * placed it; the texted add dropped it on the floor while the row was still in hand,
   * so every placement made over SMS — the surface the product is built on — was
   * unattributable. The match is EXACT on the normalised title, because a fuzzy one
   * would decide which venue a future verdict lands on.
   */
  const OFFERED: OfferedCandidate[] = [
    {
      title: 'Saturday storytime',
      venue: 'Riverdale branch',
      candidateId: 'cand-1',
      placeId: 'places/abc',
      civicVenueId: null,
    },
  ];

  it('records the candidate it placed when the title is one Hale just offered', async () => {
    const h = harness([scheduleEvent()], new Set(), OFFERED);

    await h.call('propose_calendar_add', {
      // The same string, with the whitespace and case a model routinely picks up.
      title: '  saturday Storytime ',
      date: '2026-08-05',
      time: '10:00',
      weekday: 'wed',
    });

    expect(h.port.drafts[0]?.payload.sourceRef).toEqual({
      table: 'family_activity_history',
      id: 'cand-1',
    });
  });

  it('records nothing when Hale never offered the thing the parent asked for', async () => {
    const h = harness();

    await h.call('propose_calendar_add', {
      title: 'Dentist',
      date: '2026-08-05',
      time: '10:00',
      weekday: 'wed',
    });

    expect(h.port.drafts[0]?.payload.sourceRef).toBeUndefined();
  });

  it('records nothing when the model reworded an offered title — a guess is not an identity', async () => {
    const h = harness([scheduleEvent()], new Set(), OFFERED);

    await h.call('propose_calendar_add', {
      title: 'Storytime on Saturday',
      date: '2026-08-05',
      time: '10:00',
      weekday: 'wed',
    });

    expect(h.port.drafts[0]?.payload.sourceRef).toBeUndefined();
  });

  it("is refused by the child-content guard for a teen's child id (rule #1)", async () => {
    const h = harness([scheduleEvent()], new Set([TEEN_KID]));

    await expect(
      h.call('propose_calendar_add', {
        title: 'Orthodontist',
        date: '2026-08-05',
        time: '10:00',
        weekday: 'wed',
        childId: TEEN_KID,
      }),
    ).rejects.toThrow(/guardrail/i);
    expect(h.port.drafts).toEqual([]);
  });
});

/**
 * VIL-295. The founder's own call, 2026-08-20 05:04: asked for swim "this Thursday at
 * four thirty" on Thursday the 20th, the turn drafted and said "Swim lessons this
 * Thursday, August twenty-second at four thirty" — the 22nd was a Saturday. The date
 * schema validated the SHAPE and nothing validated the RESOLUTION, so the model's
 * arithmetic was the only arithmetic in the system.
 */
describe('the weekday a draft claims must be the weekday its date is', () => {
  it('refuses an add whose weekday and date disagree, and mints nothing', async () => {
    const h = harness();

    const refusal = await h
      .call('propose_calendar_add', {
        title: 'Swim lessons',
        date: '2026-08-22',
        time: '16:30',
        weekday: 'thu',
      })
      .then(() => null)
      .catch((err: unknown) => (err as Error).message);

    expect(refusal).toContain('2026-08-22 is a Saturday');
    expect(refusal).toContain('2026-08-20');
    expect(h.port.drafts).toEqual([]);
    expect(h.minted).toEqual([]);
  });

  it('refuses a move the same way', async () => {
    const h = harness();

    const refusal = await h
      .call('propose_calendar_move', {
        eventId: MON_SWIM,
        date: '2026-08-22',
        time: '16:30',
        weekday: 'fri',
      })
      .then(() => null)
      .catch((err: unknown) => (err as Error).message);

    expect(refusal).toContain('not a Friday');
    expect(h.port.drafts).toEqual([]);
  });

  /** A refused draft must not spend the two-change budget: the parent asked for one
   * change and would otherwise get one fewer than they can have. */
  it('does not spend a draft from the per-turn cap when it refuses', async () => {
    const h = harness();

    await h
      .call('propose_calendar_add', {
        title: 'Swim',
        date: '2026-08-22',
        time: '16:30',
        weekday: 'thu',
      })
      .catch(() => null);

    await expect(
      h.call('propose_calendar_add', {
        title: 'Swim',
        date: '2026-08-22',
        time: '16:30',
        weekday: 'sat',
      }),
    ).resolves.toBeDefined();
    await expect(
      h.call('propose_calendar_add', {
        title: 'Second',
        date: '2026-08-22',
        time: '17:30',
        weekday: 'sat',
      }),
    ).resolves.toBeDefined();
    expect(h.port.drafts).toHaveLength(2);
  });

  /** The positive control: the same two verbs still draft when the two agree, and the
   * result hands back the FULL date so the sentence after it has one to say. */
  it('drafts when they agree, and returns the resolved date to say back', async () => {
    const h = harness();

    const result = (await h.call('propose_calendar_add', {
      title: 'Swim lessons',
      date: '2026-08-20',
      time: '16:30',
      weekday: 'thu',
    })) as { drafted: boolean; when: string };

    expect(result.drafted).toBe(true);
    expect(result.when).toContain('Thu');
    expect(result.when).toContain('Aug 20');
  });
});

describe('the per-turn draft cap', () => {
  it(`refuses the change after ${MAX_DRAFTS_PER_TURN} and tells the model to carry the rest`, async () => {
    const h = harness([scheduleEvent(), scheduleEvent({ id: THU_SWIM })]);

    await h.call('propose_calendar_cancel', { eventId: MON_SWIM });
    await h.call('propose_calendar_cancel', { eventId: THU_SWIM });

    const refusal = await h
      .call('propose_calendar_add', {
        title: 'Third thing',
        date: '2026-08-05',
        time: '10:00',
        weekday: 'wed',
      })
      .then(() => null)
      .catch((err: unknown) => (err as Error).message);

    expect(refusal).toMatch(/at most two changes/i);
    // The overflow is Hale's to keep, not the parent's to go and finish. A refusal
    // that pointed at the app would re-teach the exact move the skill just dropped —
    // the tool error is a prompt the model reads mid-turn.
    expect(refusal).toMatch(/next message/i);
    expect(refusal).not.toMatch(/\bapp\b/i);
    expect(h.port.drafts).toHaveLength(MAX_DRAFTS_PER_TURN);
  });

  it('is per turn — a fresh tool set starts from zero', async () => {
    const first = harness();
    await first.call('propose_calendar_cancel', { eventId: MON_SWIM });
    await first.call('propose_calendar_cancel', { eventId: MON_SWIM });

    const second = harness();
    await expect(
      second.call('propose_calendar_cancel', { eventId: MON_SWIM }),
    ).resolves.toBeDefined();
  });

  /**
   * VIL-260 · WS4 — the drafts are committed rows the moment a verb returns, so the turn
   * that made them has to be able to say so when it later breaks. A refusal mints
   * nothing and must report nothing, or a failed turn would claim changes that do not
   * exist.
   */
  it('reports every actionId it committed, and only those', async () => {
    const h = harness([scheduleEvent(), scheduleEvent({ id: THU_SWIM })]);

    await h.call('propose_calendar_cancel', { eventId: MON_SWIM });
    await expect(
      h.call('propose_calendar_move', {
        eventId: '99999999-9999-4999-8999-999999999999',
        date: '2026-08-04',
        time: '16:30',
        weekday: 'tue',
      }),
    ).rejects.toThrow();
    await h.call('propose_calendar_add', {
      title: 'Story time',
      date: '2026-08-05',
      time: '10:00',
      weekday: 'wed',
    });

    expect(h.minted).toEqual(['action-1', 'action-2']);
    expect(h.minted).toEqual(h.port.drafts.map((_, i) => `action-${i + 1}`));
  });

  it('a refused draft does not consume the budget', async () => {
    const h = harness();

    await expect(
      h.call('propose_calendar_cancel', { eventId: '99999999-9999-4999-8999-999999999999' }),
    ).rejects.toThrow();
    await h.call('propose_calendar_cancel', { eventId: MON_SWIM });
    await h.call('propose_calendar_cancel', { eventId: MON_SWIM });

    expect(h.port.drafts).toHaveLength(MAX_DRAFTS_PER_TURN);
  });
});

describe('get_framework_guidance — the coaching tool the skill instructs (audit find, 2026-08-12)', () => {
  it('is registered in the channel coach toolset', () => {
    const h = harness([]);
    expect(h.tools.map((t) => t.name)).toContain('get_framework_guidance');
  });

  it('answers a toddler coaching lookup with companion content and the provider note', async () => {
    const h = harness([]);
    const result = (await h.call('get_framework_guidance', {
      stage: 'toddler',
      ageMonths: 18,
    })) as {
      stage: string;
      whatsNow: unknown[];
      confirmWithProvider: string;
    };
    expect(result.stage).toBe('toddler');
    expect(result.whatsNow.length).toBeGreaterThan(0);
    expect(result.confirmWithProvider.length).toBeGreaterThan(0);
  });

  /** D6: the family's country reaches the tool, so a US family's coach answer carries no
   * Canadian cadence. The Canadian build is the positive control for the same input. */
  it("answers with the family's country: Canada's cadence only for a Canadian family", async () => {
    const guidance = async (familyCountry: ChannelCoachToolArgs['familyCountry']) => {
      const tool = buildChannelCoachTools({
        familyId: FAMILY,
        familyCountry,
        reader: {} as never,
        draftPort: {} as never,
        villageTool: null,
        activity: null,
        spots: null,
        now: NOW,
      }).find((t) => t.name === 'get_framework_guidance');
      if (!tool) throw new Error('get_framework_guidance is not registered');
      return (await tool.handler({ stage: 'newborn', ageMonths: 3 }, {} as never)) as Record<
        string,
        unknown
      >;
    };

    const us = await guidance('US');
    expect(us).not.toHaveProperty('nextHealth');
    expect(us.healthSchedule).toBe('no_verified_us_schedule');

    const ca = await guidance('CA');
    expect((ca.nextHealth as unknown[]).length).toBeGreaterThan(0);
    expect(ca).not.toHaveProperty('healthSchedule');
  });
});

/**
 * VIL-337 · the watch verb is registered by its WIRING, and by both halves of it.
 *
 * Rule #11 in its sharpest form: "I'm watching that page" whose intent nobody collects
 * is a parent told Hale is polling a portal when nothing is — and, unlike a dropped
 * draft, the sentence has already gone out by the time anyone could notice. So the
 * absent collector removes the VERB rather than silently discarding what it produced,
 * and that is asserted here rather than left to the `onWatch?:` optional marker.
 */
describe('watch_for_opening — registered only when the whole wiring is there', () => {
  const build = (extra: Partial<ChannelCoachToolArgs>) =>
    buildChannelCoachTools({
      familyId: FAMILY,
      familyCountry: 'CA',
      reader: {} as never,
      draftPort: {} as never,
      villageTool: null,
      activity: null,
      spots: null,
      now: NOW,
      ...extra,
    }).map((tool) => tool.name);

  const spots = {
    fetchBody: {} as never,
    reader: {} as never,
    watchConsentGranted: {} as never,
    readClassAvailability: {} as never,
    parentWords: '',
    linksThisTurn: () => [],
  };

  it('is registered when the ports and the collector are both wired', () => {
    expect(build({ spots, onWatch: () => {} })).toContain('watch_for_opening');
  });

  it('is DROPPED when the ports are there and nobody is collecting the watch', () => {
    expect(build({ spots })).not.toContain('watch_for_opening');
  });

  it('is DROPPED when there is a collector and no ports to read a page with', () => {
    expect(build({ onWatch: () => {} })).not.toContain('watch_for_opening');
  });
});
