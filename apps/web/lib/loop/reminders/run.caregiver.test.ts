import type { Database } from '@hale/db';
import { channelSendJobPayloadSchema } from '@hale/tools-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpokenLineRequest } from '~/lib/channel/spoken-line';
import type { CaregiverSeat } from '~/lib/loop/caregiver-audience';
import { DEFAULT_LOOP_PREFS } from '~/lib/loop/prefs';
import { loopTemplateRenderer } from '~/lib/loop/templates/registry';
import {
  type ChannelSendJob,
  type DueReminder,
  type LiveEvent,
  type ReminderRunDeps,
  runReminderCron,
} from './run';
import type { ReminderStatus, SuppressReason } from './schedule';

/** The parents' reminder lead is the event's own family-local day (reminder/core.ts). */

/**
 * VIL-241 · M6 — the event reminders a caregiver was promised, and the three events they
 * must never receive.
 *
 * The parents' rows ride every assertion here as the positive control: every gate added
 * for the caregiver leg is a gate the parents' reminders pass through too, and an absence
 * test with nothing present to compare it against fails open.
 */

const TZ = 'America/Toronto';
const SUMMER_START = new Date('2026-07-25T14:00:00Z'); // 10:00 EDT
const T1H_FIRE = new Date('2026-07-25T13:00:00Z');
const NOW = new Date('2026-07-25T13:00:00Z');

const TODDLER = { id: 'c1', name: 'Mia', dateOfBirth: '2022-06-01', gender: 'girl' };
const TEEN = { id: 'c2', name: 'Noor', dateOfBirth: '2011-06-01', gender: 'girl' };

const GRANDMA: CaregiverSeat = {
  familyId: 'fam-1',
  userId: 'g1',
  role: 'grandparent',
  timezone: TZ,
  weekStartDay: 0,
};

function event(over: Partial<LiveEvent> = {}): LiveEvent {
  return {
    id: 'e1',
    startsAt: SUMMER_START,
    deletedAt: null,
    title: 'Swim class',
    childId: TODDLER.id,
    sensitive: false,
    location: 'Stouffville Public School',
    googleEventId: null,
    createdBy: null,
    dutyOwnerUserId: null,
    kidVerdict: null,
    ...over,
  };
}

function dueRow(over: Partial<DueReminder> = {}): DueReminder {
  return {
    id: 'r1',
    familyId: 'fam-1',
    eventRef: 'e1',
    parentUserId: 'g1',
    offset: '-PT1H',
    fireAt: T1H_FIRE,
    timezone: TZ,
    role: 'grandparent',
    smsChannelActive: true,
    composeAttempts: 0,
    ...over,
  };
}

function makeDeps(over: Partial<ReminderRunDeps> = {}) {
  const enqueued: ChannelSendJob[] = [];
  const marked: { id: string; status: ReminderStatus; reason: SuppressReason | null }[] = [];
  const upserts: { eventRef: string; parentUserId: string; offset: string }[] = [];
  const captures: { event: string; distinctId: string; props: Record<string, unknown> }[] = [];
  const audited: Parameters<ReminderRunDeps['auditSuppressed']>[1][] = [];
  const deps: ReminderRunDeps = {
    selectReminderParents: async () => [],
    selectReminderCaregivers: async () => [GRANDMA],
    loadHorizonEvents: async () => [],
    upsertReminder: async (_db, row) => {
      upserts.push({ eventRef: row.eventRef, parentUserId: row.parentUserId, offset: row.offset });
    },
    cancelDeletedEventReminders: async () => {},
    loadDueReminders: async () => [],
    loadEvent: async () => null,
    recentInteraction: async () => false,
    markStatus: async (_db, id, status, reason) => {
      marked.push({ id, status, reason });
    },
    // VIL-730 · an enqueued row is pending, never 'sent', until the drain settles it.
    markSendPending: async (_db, id) => {
      marked.push({ id, status: 'scheduled', reason: 'send_pending' });
    },
    clearSendPending: async () => {},
    holdForCompose: async () => {
      throw new Error('a caregiver reminder is never written by the model, so never held');
    },
    auditSuppressed: async (_db, row) => {
      audited.push(row);
    },
    reanchor: async () => {},
    loadChildren: async () => [TODDLER, TEEN],
    enqueue: async (job) => {
      enqueued.push(job);
    },
    capture: async (event, distinctId, props = {}) => {
      captures.push({ event, distinctId, props });
      return 'sent';
    },
    // Parents' reminders are model-written; a fake writer stands in so the parent legs
    // (the positive controls) still send. The caregiver leg never calls it.
    client: {} as ReminderRunDeps['client'],
    loadLanguage: async () => 'en',
    composeText: async (_client, facts) => ({
      status: 'written',
      draft: {
        texts: [facts.events.map((e) => (e.for ? `${e.for}: ${e.what}` : e.what)).join('; ')],
        bold: null,
      },
    }),
    recordAgentRun: async () => {},
    loadNameLevel: async () => 'first_name',
    loadPrefs: async () => DEFAULT_LOOP_PREFS,
    parentPhone: async () => null,
    registeredOpeningInstants: async () => new Set(),
    ...over,
  };
  return { deps, enqueued, marked, upserts, captures, audited };
}

const db = {} as Database;

/** The code-built caregiver line is the flag-off answer, pinned here so a run with every
 * default-off flag lit still reads these tests as written (VIL-706 has its own below). */
const CAREGIVER_MODEL_COPY = 'CAREGIVER_REMINDER_MODEL_COPY_ENABLED';
beforeEach(() => {
  vi.stubEnv(CAREGIVER_MODEL_COPY, '');
});

function body(job: ChannelSendJob): string {
  const rendered = loopTemplateRenderer.render(
    {
      templateKey: job.templateKey,
      familyId: job.familyId,
      parentUserId: job.parentUserId,
      category: job.category,
      urgency: job.urgency,
      payload: job.payload,
    },
    'sms',
    DEFAULT_LOOP_PREFS.childNameLevel,
  );
  if (rendered.kind !== 'sms') throw new Error('expected an sms leg');
  return rendered.text;
}

describe('converge — which events a caregiver seat materializes at all', () => {
  it("writes rows for the household's schedule and skips the teenager's and the health one", async () => {
    const events = [
      event({ id: 'e-toddler' }),
      event({ id: 'e-teen', childId: TEEN.id }),
      event({ id: 'e-health', sensitive: true }),
      event({ id: 'e-family', childId: null }),
    ];
    const { deps, upserts } = makeDeps({
      selectReminderParents: async () => [{ familyId: 'fam-1', userId: 'p1', timezone: TZ }],
      loadHorizonEvents: async () => events,
    });
    await runReminderCron(db, deps, NOW);

    const caregiverRefs = [
      ...new Set(upserts.filter((u) => u.parentUserId === 'g1').map((u) => u.eventRef)),
    ];
    expect(caregiverRefs.sort()).toEqual(['e-family', 'e-toddler']);

    // POSITIVE CONTROL: the parent still materializes every one of the four.
    const parentRefs = [
      ...new Set(upserts.filter((u) => u.parentUserId === 'p1').map((u) => u.eventRef)),
    ];
    expect(parentRefs.sort()).toEqual(['e-family', 'e-health', 'e-teen', 'e-toddler']);
  });
});

describe('fire — what actually reaches a caregiver', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('texts the time and the address, on the caregiver template, pinned to sms', async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const { deps, enqueued } = makeDeps({
      loadDueReminders: async () => [dueRow()],
      loadEvent: async () => event(),
    });
    await runReminderCron(db, deps, NOW);

    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      templateKey: 'reminder:caregiver',
      parentUserId: 'g1',
      category: 'reminder',
      channel: 'sms',
      dedupeKey: 'reminder:-PT1H:fam-1:g1:e1',
    });
    expect(body(enqueued[0] as ChannelSendJob)).toBe(
      'Sat, Jul 25 - Swim class at 10:00, Stouffville Public School',
    );
    // And the pin survives the contract the drain parses the job through — the one place
    // a dropped `channel` key would silently route a caregiver's text to email.
    const parsed = channelSendJobPayloadSchema.parse({
      ...enqueued[0],
      familyId: '11111111-1111-4111-8111-111111111111',
      parentUserId: '22222222-2222-4222-8222-222222222222',
    });
    expect(parsed.channel).toBe('sms');
  });

  it('runs no voice stage and offers no /plan link for a caregiver', async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const loadNameLevel = vi.fn(async () => 'first_name' as const);
    const { deps, enqueued } = makeDeps({
      loadDueReminders: async () => [dueRow()],
      loadEvent: async () => event(),
      // A client IS available — the caregiver leg must decline it rather than merely
      // inherit a null one.
      client: {} as ReminderRunDeps['client'],
      loadNameLevel,
    });
    await runReminderCron(db, deps, NOW);
    expect(loadNameLevel).not.toHaveBeenCalled();
    expect(body(enqueued[0] as ChannelSendJob)).not.toMatch(/https?:\/\//);
    expect(JSON.stringify(enqueued[0]?.payload)).not.toContain('deepLink');
  });

  it("suppresses, by name, a due row for a teenager's event", async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const { deps, enqueued, marked } = makeDeps({
      loadDueReminders: async () => [
        dueRow(),
        dueRow({ id: 'r2', parentUserId: 'p1', role: 'primary_parent' }),
      ],
      loadEvent: async () => event({ childId: TEEN.id }),
    });
    const result = await runReminderCron(db, deps, NOW);

    expect(marked).toContainEqual({ id: 'r1', status: 'suppressed', reason: 'out_of_scope' });
    expect(enqueued.map((j) => j.parentUserId)).toEqual(['p1']); // the parent still gets it
    expect(result.suppressed).toBe(1);
  });

  it('suppresses a health-flagged event for a caregiver and sends it to the parent', async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const { deps, enqueued, marked } = makeDeps({
      loadDueReminders: async () => [
        dueRow(),
        dueRow({ id: 'r2', parentUserId: 'p1', role: 'primary_parent' }),
      ],
      loadEvent: async () => event({ sensitive: true }),
    });
    await runReminderCron(db, deps, NOW);
    expect(marked).toContainEqual({ id: 'r1', status: 'suppressed', reason: 'out_of_scope' });
    expect(enqueued.map((j) => j.templateKey)).toEqual(['reminder']);
  });

  it('suppresses a seat whose channel has since been revoked — the row carries the revocation', async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const { deps, enqueued, marked } = makeDeps({
      // Her STOP revoked the channel. The reminder row written last week is still sitting
      // there, due, and now arrives with the live join saying her number is gone.
      loadDueReminders: async () => [dueRow({ smsChannelActive: false })],
      loadEvent: async () => event(),
    });
    await runReminderCron(db, deps, NOW);
    expect(enqueued).toEqual([]);
    expect(marked).toEqual([{ id: 'r1', status: 'suppressed', reason: 'out_of_scope' }]);
  });

  it('still fires for a seat the converge audience did not list this run — a fan-out bound is not a refusal', async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const { deps, enqueued, marked } = makeDeps({
      // The converge selector is a FAN-OUT list: it may be bounded, re-ordered or empty
      // for reasons that say nothing about THIS row's recipient. Reading it as the fire
      // gate's truth turns a cap into a permanent `out_of_scope` on a live seat's reminder.
      selectReminderCaregivers: async () => [],
      loadDueReminders: async () => [dueRow()],
      loadEvent: async () => event(),
    });
    await runReminderCron(db, deps, NOW);
    expect(enqueued.map((j) => j.parentUserId)).toEqual(['g1']);
    expect(marked).toEqual([{ id: 'r1', status: 'scheduled', reason: 'send_pending' }]);
  });

  it('logs and audits an out_of_scope drop the same way as any other dropped reminder', async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { deps, enqueued, audited } = makeDeps({
      loadDueReminders: async () => [dueRow({ smsChannelActive: false })],
      loadEvent: async () => event(),
    });
    await runReminderCron(db, deps, NOW);

    const dropped = {
      familyId: 'fam-1',
      reminderId: 'r1',
      offset: '-PT1H',
      reason: 'out_of_scope',
    };
    expect(enqueued).toEqual([]);
    expect(audited).toEqual([dropped]);
    expect(info).toHaveBeenCalledWith(dropped, 'reminder: dropped, not sent');
  });

  it('suppresses a row whose recipient holds no seat in the family any more', async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const { deps, enqueued, marked } = makeDeps({
      loadDueReminders: async () => [dueRow({ role: null })],
      loadEvent: async () => event(),
    });
    await runReminderCron(db, deps, NOW);
    expect(enqueued).toEqual([]);
    expect(marked).toEqual([{ id: 'r1', status: 'suppressed', reason: 'out_of_scope' }]);
  });

  it("suppresses a DEPARTED co-parent's due row while the seated parent's fires", async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    // `coparent/depart.ts` deletes the family_members row and nothing else — the
    // event_reminders written while they were seated stay 'scheduled' and due. Before the
    // role gate they kept firing the household's events at someone who had left; now the
    // live seat, not the ledger row, decides. A behaviour change for the parents' leg,
    // and the only one.
    const { deps, enqueued, marked } = makeDeps({
      selectReminderCaregivers: async () => [],
      loadDueReminders: async () => [
        dueRow({ id: 'r-gone', parentUserId: 'p-gone', role: null }),
        dueRow({ id: 'r-here', parentUserId: 'p1', role: 'co_parent' }),
      ],
      loadEvent: async () => event(),
    });
    await runReminderCron(db, deps, NOW);
    expect(enqueued.map((j) => j.parentUserId)).toEqual(['p1']);
    expect(marked).toContainEqual({ id: 'r-gone', status: 'suppressed', reason: 'out_of_scope' });
  });

  it('tags the send with the audience it reached, so a caregiver ping is separable from a parent one', async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const { deps, captures } = makeDeps({
      loadDueReminders: async () => [
        dueRow(),
        dueRow({ id: 'r2', parentUserId: 'p1', role: 'primary_parent' }),
      ],
      loadEvent: async () => event(),
    });
    await runReminderCron(db, deps, NOW);
    expect(
      captures
        .filter((c) => c.event === 'reminder_sent')
        .map((c) => ({ distinctId: c.distinctId, audience: c.props.audience })),
    ).toEqual([
      { distinctId: 'g1', audience: 'caregiver' },
      { distinctId: 'p1', audience: 'parent' },
    ]);
  });

  it("leaves the parents' reminder exactly as it was (positive control)", async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const { deps, enqueued } = makeDeps({
      selectReminderCaregivers: async () => [],
      loadDueReminders: async () => [dueRow({ parentUserId: 'p1', role: 'primary_parent' })],
      loadEvent: async () => event(),
    });
    await runReminderCron(db, deps, NOW);
    expect(enqueued[0]).toMatchObject({ templateKey: 'reminder', parentUserId: 'p1' });
    expect(enqueued[0]?.channel).toBeUndefined();
    // The parents' own text is the model's, written from the parents' redacted facts
    // (the fake writer echoes them) — not the caregiver's template.
    expect(body(enqueued[0] as ChannelSendJob)).toBe('Mia: Swim class');
  });
});

/**
 * VIL-706 · with CAREGIVER_REMINDER_MODEL_COPY_ENABLED lit, the caregiver's reminder is
 * written whole by the model from the facts this caregiver may see, and a line it did not
 * write is nothing sent. The writer here is a recorder at the port: these tests are about
 * the request it is handed and what the run does with the answer, not about the words.
 */
describe("VIL-706 · lit, a caregiver's reminder is written from facts", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function writer(answer: string | null) {
    const requests: SpokenLineRequest[] = [];
    return {
      requests,
      composeCaregiverLine: async (request: SpokenLineRequest) => {
        requests.push(request);
        return answer;
      },
    };
  }

  const LINE = 'Swim class is at 10:00 this morning at Stouffville Public School.';

  it('asks for the line with the time and the place, and sends that line alone', async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    vi.stubEnv(CAREGIVER_MODEL_COPY, 'true');
    const { requests, composeCaregiverLine } = writer(LINE);
    const { deps, enqueued } = makeDeps({
      loadDueReminders: async () => [dueRow()],
      loadEvent: async () => event(),
      composeCaregiverLine,
    });
    await runReminderCron(db, deps, NOW);

    expect(requests).toEqual([
      {
        purpose: 'caregiver_reminder',
        language: 'en',
        facts: {
          when: 'hour_before',
          count: '1',
          event_1: 'Swim class',
          date_1: 'Saturday, July 25, 2026',
          day_1: 'today',
          start_1: '10:00 AM',
          minutes_until_1: '60',
          place_1: 'Stouffville Public School',
        },
        verbatim: ['Stouffville Public School'],
        mayRepeat: ['Swim class'],
        addendum: 'caregiver-reminder',
      },
    ]);
    // Nothing about the child, the roster or the teenager reaches the writer.
    expect(JSON.stringify(requests)).not.toMatch(/Mia|Noor|dateOfBirth|childId/);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({ templateKey: 'reminder:caregiver', channel: 'sms' });
    expect(enqueued[0]?.payload).toMatchObject({ texts: [LINE] });
    expect(body(enqueued[0] as ChannelSendJob)).toBe(LINE);
  });

  it('a line the model did not write is nothing sent, and a logged, audited drop', async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    vi.stubEnv(CAREGIVER_MODEL_COPY, 'true');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { composeCaregiverLine } = writer(null);
    const { deps, enqueued, marked, audited } = makeDeps({
      loadDueReminders: async () => [dueRow()],
      loadEvent: async () => event(),
      composeCaregiverLine,
    });
    await runReminderCron(db, deps, NOW);

    expect(enqueued).toEqual([]);
    expect(marked).toEqual([{ id: 'r1', status: 'suppressed', reason: 'unwritten' }]);
    expect(audited).toEqual([
      { familyId: 'fam-1', reminderId: 'r1', offset: '-PT1H', reason: 'unwritten' },
    ]);
  });

  it("never asks the caregiver writer for a parent's reminder (positive control)", async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    vi.stubEnv(CAREGIVER_MODEL_COPY, 'true');
    const { requests, composeCaregiverLine } = writer(LINE);
    const { deps, enqueued } = makeDeps({
      selectReminderCaregivers: async () => [],
      loadDueReminders: async () => [dueRow({ parentUserId: 'p1', role: 'primary_parent' })],
      loadEvent: async () => event(),
      composeCaregiverLine,
    });
    await runReminderCron(db, deps, NOW);
    expect(requests).toEqual([]);
    expect(body(enqueued[0] as ChannelSendJob)).toBe('Mia: Swim class');
  });

  it('dark: the writer is never asked and the code-built line goes out as before', async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const { requests, composeCaregiverLine } = writer(LINE);
    const { deps, enqueued } = makeDeps({
      loadDueReminders: async () => [dueRow()],
      loadEvent: async () => event(),
      composeCaregiverLine,
    });
    await runReminderCron(db, deps, NOW);
    expect(requests).toEqual([]);
    expect(enqueued[0]?.payload).not.toHaveProperty('texts');
    expect(body(enqueued[0] as ChannelSendJob)).toBe(
      'Sat, Jul 25 - Swim class at 10:00, Stouffville Public School',
    );
  });
});

/**
 * ONE RECIPIENT, TWO HOUSEHOLDS.
 *
 * A sitter works for the family down the street as well, and a parent of one family is
 * the nanny of another. `event_reminders` rows are (family, event, recipient) triples,
 * so both of those people hold due rows under two different familyIds at the same slot —
 * and the batching that turns rows into messages is the one place the familyId can be
 * dropped. Every assertion below is about WHICH HOUSEHOLD each text belongs to, and the
 * ledger + audit rows the dispatch writes from it.
 */
describe('one recipient, two households', () => {
  afterEach(() => vi.unstubAllEnvs());

  const EVE = new Date('2026-07-24T22:00:00Z'); // 18:00 EDT, the evening before
  const NOW_EVE = new Date('2026-07-24T22:30:00Z');
  const KID_B = { id: 'cb', name: 'Theo', dateOfBirth: '2021-03-04', gender: 'boy' };
  const CHILDREN_BY_FAMILY = new Map([
    ['fam-1', [TODDLER, TEEN]],
    ['fam-2', [KID_B]],
  ]);

  const jobFor = (jobs: readonly ChannelSendJob[], familyId: string): ChannelSendJob => {
    const job = jobs.find((j) => j.familyId === familyId);
    if (!job) throw new Error(`no job for ${familyId}`);
    return job;
  };

  it('texts a sitter seated in two families once per family, not one merged evening under the first', async () => {
    vi.stubEnv('LOOP_SEND_ENABLED', 'true');
    const events = new Map<string, LiveEvent>([
      ['e-a', event({ id: 'e-a', title: 'Swim class', location: 'Rec centre' })],
      ['e-b', event({ id: 'e-b', title: 'Piano', childId: KID_B.id, location: 'Bayview studio' })],
    ]);
    const { deps, enqueued, marked } = makeDeps({
      selectReminderCaregivers: async () => [],
      loadDueReminders: async () => [
        dueRow({
          id: 'r-a',
          familyId: 'fam-1',
          eventRef: 'e-a',
          parentUserId: 's1',
          role: 'babysitter',
          offset: '-P1D',
          fireAt: EVE,
        }),
        dueRow({
          id: 'r-b',
          familyId: 'fam-2',
          eventRef: 'e-b',
          parentUserId: 's1',
          role: 'babysitter',
          offset: '-P1D',
          fireAt: EVE,
        }),
      ],
      loadEvent: async (_db, ref) => events.get(ref) ?? null,
      loadChildren: async (_db, familyId) => CHILDREN_BY_FAMILY.get(familyId) ?? [],
    });
    await runReminderCron(db, deps, NOW_EVE);

    expect(enqueued).toHaveLength(2);
    expect(enqueued.map((j) => j.familyId).sort()).toEqual(['fam-1', 'fam-2']);
    // Each household's evening carries its OWN event and only its own — a merged text
    // would put the second family's child on the first family's ledger + audit row.
    expect(body(jobFor(enqueued, 'fam-1'))).toContain('Swim class');
    expect(body(jobFor(enqueued, 'fam-1'))).not.toContain('Piano');
    expect(body(jobFor(enqueued, 'fam-2'))).toContain('Piano');
    expect(body(jobFor(enqueued, 'fam-2'))).not.toContain('Swim class');
    // And the keys differ. `dedupeActive` matches on the key alone, family-blind, so a
    // T-24h key of recipient+evening would let the FIRST household consume the second
    // household's idempotency and drop its text at the dispatch.
    expect(new Set(enqueued.map((j) => j.dedupeKey)).size).toBe(2);
    expect(marked).toEqual([
      { id: 'r-a', status: 'scheduled', reason: 'send_pending' },
      { id: 'r-b', status: 'scheduled', reason: 'send_pending' },
    ]);
  });

  it.each([
    ['the parent row first', ['fam-1', 'fam-2']],
    ['the caregiver row first', ['fam-2', 'fam-1']],
  ] as const)(
    'keeps a parent-of-one/nanny-of-another on the right template for each household — %s',
    async (_label, order) => {
      vi.stubEnv('LOOP_SEND_ENABLED', 'true');
      // fam-1 is HER OWN household, and the due event is her 13-year-old's. fam-2 is the
      // family she nannies for. One user id, two roles, two families, same slot.
      const events = new Map<string, LiveEvent>([
        ['e-teen', event({ id: 'e-teen', title: 'Therapy intake', childId: TEEN.id })],
        [
          'e-piano',
          event({ id: 'e-piano', title: 'Piano', childId: KID_B.id, location: 'Bayview studio' }),
        ],
      ]);
      const rows: Record<string, DueReminder> = {
        'fam-1': dueRow({
          id: 'r-own',
          familyId: 'fam-1',
          eventRef: 'e-teen',
          parentUserId: 'u1',
          role: 'primary_parent',
        }),
        'fam-2': dueRow({
          id: 'r-work',
          familyId: 'fam-2',
          eventRef: 'e-piano',
          parentUserId: 'u1',
          role: 'nanny',
        }),
      };
      const { deps, enqueued } = makeDeps({
        selectReminderCaregivers: async () => [],
        loadDueReminders: async () => order.map((familyId) => rows[familyId] as DueReminder),
        loadEvent: async (_db, ref) => events.get(ref) ?? null,
        loadChildren: async (_db, familyId) => CHILDREN_BY_FAMILY.get(familyId) ?? [],
      });
      await runReminderCron(db, deps, NOW);

      expect(enqueued).toHaveLength(2);
      // Her own household's reminder is a PARENT's: the parents' template, on her
      // loop_channel, and the teen gate genericizes it there (rule #1).
      const own = jobFor(enqueued, 'fam-1');
      expect(own.templateKey).toBe('reminder');
      expect(own.channel).toBeUndefined();
      expect(body(own)).toBe('an appointment');
      expect(body(own)).not.toContain('Therapy intake');

      // The household she works for is a CAREGIVER's: their template, pinned to sms,
      // under THEIR familyId — and carrying nothing of her own family.
      const work = jobFor(enqueued, 'fam-2');
      expect(work.templateKey).toBe('reminder:caregiver');
      expect(work.channel).toBe('sms');
      expect(body(work)).toContain('Piano');
      expect(body(work)).toContain('Bayview studio');
      expect(JSON.stringify(work.payload)).not.toContain('Therapy intake');
      expect(JSON.stringify(work.payload)).not.toContain('Noor');
    },
  );
});

describe('preview family scope (cron family filter)', () => {
  afterEach(() => vi.unstubAllEnvs());
  const TEST_FAM = '11111111-1111-4111-8111-111111111111';

  it('regression: on preview a non-test family is skipped entirely', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('PREVIEW_FAMILY_ALLOWLIST', TEST_FAM);
    const loaded: string[] = [];
    const { deps, upserts, enqueued } = makeDeps({
      selectReminderParents: async () => [
        { familyId: 'fam-1', userId: 'p1', timezone: TZ },
        { familyId: TEST_FAM, userId: 'pt', timezone: TZ },
      ],
      loadHorizonEvents: async (_db, familyId) => {
        loaded.push(familyId);
        return [event()];
      },
      loadDueReminders: async () => [dueRow(), dueRow({ id: 'rt', familyId: TEST_FAM })],
    });
    await runReminderCron(db, deps, NOW);
    expect(loaded).toEqual([TEST_FAM]);
    expect(upserts.every((u) => u.parentUserId === 'pt')).toBe(true);
    expect(enqueued.every((job) => job.familyId === TEST_FAM)).toBe(true);
  });

  it('production behaviour is unchanged: every family is processed', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('PREVIEW_FAMILY_ALLOWLIST', TEST_FAM);
    const loaded: string[] = [];
    const { deps } = makeDeps({
      selectReminderParents: async () => [{ familyId: 'fam-1', userId: 'p1', timezone: TZ }],
      loadHorizonEvents: async (_db, familyId) => {
        loaded.push(familyId);
        return [];
      },
    });
    await runReminderCron(db, deps, NOW);
    expect(loaded).toEqual(['fam-1']);
  });
});
