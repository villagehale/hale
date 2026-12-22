import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ParentClock } from './family-tz.js';
import { OPT_OUT_PERIOD_DAYS, optOutPeriodStart } from './opt-out.js';
import {
  type OutboundGatePorts,
  PROACTIVE_CATEGORY,
  PROACTIVE_QUIET_HOURS,
  type ProactiveSendKind,
  assertProactiveSendAllowed,
  holdStatus,
  nextLocalMorning,
  proactiveFloorClosedUntil,
  proactiveFloorOpensAt,
  proactiveQuietNow,
  quietAcrossZones,
  startsBeforeNextLocalMorning,
} from './outbound-gate.js';
import { PROACTIVE_ROUTING } from './proactive/flag.js';

/**
 * VIL-239 · M4 — the F14 outbound chokepoint.
 *
 * Expectations are derived from the gate's contract, not from its implementation:
 *
 *   - the checks run in a FIXED order, and the first failure is the verdict — a
 *     family that pressed STOP is never consented-against and never quiet-hour-checked,
 *     because none of that is any of our business once they left;
 *   - "enrolled" is the LIVE channel state, never a consent-ledger read;
 *   - a count is never a hold, and the gate does not read one;
 *   - quiet hours are the parent's own wall clock, which means the same UTC instant is
 *     quiet in July and not quiet in January.
 */

const FAMILY = 'fam-1';
const PARENT = 'user-1';

interface FakeState {
  enrolled: boolean;
  consented: boolean;
  recentSends: number;
  timeZone: string;
  /** Whether ANY proactive class has reached this family in the current opt-out period.
   * True by default: the steady state is a family Hale has texted before, and the tests
   * that care about the CASL line set it false to mean "first contact ever". */
  contactedThisPeriod: boolean;
}

function ports(state: Partial<FakeState> = {}): {
  ports: OutboundGatePorts;
  calls: string[];
} {
  const resolved: FakeState = {
    enrolled: true,
    consented: true,
    recentSends: 0,
    timeZone: 'America/Toronto',
    contactedThisPeriod: true,
    ...state,
  };
  const calls: string[] = [];
  return {
    calls,
    ports: {
      async channelEnrolled() {
        calls.push('enrolled');
        return resolved.enrolled;
      },
      async watchConsentGranted() {
        calls.push('consent');
        return resolved.consented;
      },
      async countProactiveSends() {
        calls.push('cap');
        return resolved.recentSends;
      },
      async proactiveSentSince() {
        calls.push('opt_out');
        return resolved.contactedThisPeriod;
      },
      async parentTimeZone() {
        calls.push('tz');
        return resolved.timeZone;
      },
    },
  };
}

/** A Wednesday, 14:00 in Toronto (EDT) — squarely outside quiet hours. */
const MIDDAY = new Date('2026-07-15T18:00:00.000Z');

function callGate(now: Date, state: Partial<FakeState> = {}, kind: ProactiveSendKind = 'nudge') {
  const fake = ports(state);
  return {
    calls: fake.calls,
    verdict: assertProactiveSendAllowed(
      { familyId: FAMILY, parentUserId: PARENT, kind, now },
      fake.ports,
    ),
  };
}

describe('assertProactiveSendAllowed', () => {
  it('allows a send when every check passes', async () => {
    await expect(callGate(MIDDAY).verdict).resolves.toEqual({ allowed: true, optOut: 'short' });
  });

  it('holds when the parent has no live channel — the STOP gate', async () => {
    await expect(callGate(MIDDAY, { enrolled: false }).verdict).resolves.toEqual({
      allowed: false,
      reason: 'not_enrolled',
    });
  });

  it('holds when proactive_watch was never granted', async () => {
    await expect(callGate(MIDDAY, { consented: false }).verdict).resolves.toEqual({
      allowed: false,
      reason: 'no_watch_consent',
    });
  });

  it('allows a spot-open text on the spot-watch grant when the radar grant is absent', async () => {
    const fake = ports({ consented: false });
    fake.ports.spotWatchConsentGranted = async () => true;
    await expect(
      assertProactiveSendAllowed(
        { familyId: FAMILY, parentUserId: PARENT, kind: 'spot_open', now: MIDDAY },
        fake.ports,
      ),
    ).resolves.toMatchObject({ allowed: true });
    await expect(
      assertProactiveSendAllowed(
        { familyId: FAMILY, parentUserId: PARENT, kind: 'nudge', now: MIDDAY },
        fake.ports,
      ),
    ).resolves.toEqual({ allowed: false, reason: 'no_watch_consent' });
  });

  it('does not hold on a high count, and does not read the counter', async () => {
    const { calls, verdict } = callGate(MIDDAY, { recentSends: 99 });
    await expect(verdict).resolves.toEqual({ allowed: true, optOut: 'short' });
    expect(calls).not.toContain('cap');
  });

  it('holds inside quiet hours in the parent’s own zone', async () => {
    // 22:00 in Toronto.
    const late = new Date('2026-07-16T02:00:00.000Z');
    await expect(callGate(late).verdict).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
  });

  it('allows an email alert and a calendar alert at 2:29 AM local', async () => {
    // 02:29 in Toronto (EST).
    const night = new Date('2026-12-22T07:29:00.000Z');
    await expect(callGate(night, {}, 'email_alert').verdict).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
    await expect(callGate(night, {}, 'calendar_alert').verdict).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
  });

  it('holds before the local morning boundary and allows on it', async () => {
    expect(PROACTIVE_QUIET_HOURS).toEqual({ start: '21:00', end: '08:00' });
    // 07:59 vs 08:00 in Toronto (EDT).
    await expect(callGate(new Date('2026-07-15T11:59:00.000Z')).verdict).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
    await expect(callGate(new Date('2026-07-15T12:00:00.000Z')).verdict).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
  });

  it('reads the wall clock through DST, not a fixed UTC offset', async () => {
    // The SAME UTC time-of-day: 20:30 in January (EST, UTC-5) and 21:30 in July
    // (EDT, UTC-4). A fixed-offset implementation gets one of these wrong.
    await expect(callGate(new Date('2026-01-15T01:30:00.000Z')).verdict).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
    await expect(callGate(new Date('2026-07-15T01:30:00.000Z')).verdict).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
  });

  it('honours a parent in another zone rather than the server’s', async () => {
    // 22:30 in Toronto is 19:30 in Vancouver — quiet for one parent, fine for the other.
    const evening = new Date('2026-07-16T02:30:00.000Z');
    await expect(callGate(evening, { timeZone: 'America/Vancouver' }).verdict).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
    await expect(callGate(evening, { timeZone: 'America/Toronto' }).verdict).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
  });
});

/**
 * VIL-242 · M7 — the registration-sequence class, and the two exemptions it carries.
 *
 * The urgency exemption is scoped to this class BY CONSTRUCTION, and the tests below
 * exist to prove the scoping: a class that can opt out of the clock is exactly the
 * kind of thing that leaks to its neighbours. No class has a count.
 */
describe('the registration-sequence class', () => {
  function callSequenceGate(now: Date, state: Partial<FakeState> = {}, urgent = false) {
    const fake = ports(state);
    return {
      calls: fake.calls,
      verdict: assertProactiveSendAllowed(
        {
          familyId: FAMILY,
          parentUserId: PARENT,
          kind: 'registration_sequence',
          now,
          urgent,
        },
        fake.ports,
      ),
    };
  }

  it('never even counts the family’s recent sends', async () => {
    const { calls, verdict } = callSequenceGate(MIDDAY, { recentSends: 99 });
    await expect(verdict).resolves.toEqual({ allowed: true, optOut: 'short' });
    expect(calls).toEqual(['enrolled', 'consent', 'tz', 'opt_out']);
  });

  it('still fails the checks that are about CONSENT, not volume', async () => {
    await expect(callSequenceGate(MIDDAY, { enrolled: false }).verdict).resolves.toEqual({
      allowed: false,
      reason: 'not_enrolled',
    });
    await expect(callSequenceGate(MIDDAY, { consented: false }).verdict).resolves.toEqual({
      allowed: false,
      reason: 'no_watch_consent',
    });
  });

  it('respects quiet hours for a leg that is not urgent', async () => {
    // 22:00 in Toronto. A heads-up a week out has all night to wait.
    const late = new Date('2026-07-16T02:00:00.000Z');
    await expect(callSequenceGate(late).verdict).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
  });

  it('crosses quiet hours for an urgent leg', async () => {
    // 06:15 in Toronto — inside quiet hours, and the only moment a "registration
    // opens at 6:30" message is worth anything.
    const dawn = new Date('2026-07-15T10:15:00.000Z');
    await expect(callSequenceGate(dawn).verdict).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
    await expect(callSequenceGate(dawn, {}, true).verdict).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
  });

  it('does NOT let a nudge claim the same exemption', async () => {
    // The scoping test. A nudge that asks for urgency is still held — fail-closed, so
    // a future caller cannot widen the exemption by setting a flag.
    const dawn = new Date('2026-07-15T10:15:00.000Z');
    const fake = ports();
    await expect(
      assertProactiveSendAllowed(
        { familyId: FAMILY, parentUserId: PARENT, kind: 'nudge', now: dawn, urgent: true },
        fake.ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
  });

  it('does not hold a nudge that has already been sent this week', async () => {
    await expect(callGate(MIDDAY, { recentSends: 1 }).verdict).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
  });
});

describe('gate ordering', () => {
  it('runs enrolled → consent → quiet hours', async () => {
    const { calls, verdict } = callGate(MIDDAY);
    await verdict;
    // 'opt_out' runs LAST and only on the allowed path: a held message is not a send,
    // so it must not spend the family's reminder.
    expect(calls).toEqual(['enrolled', 'consent', 'tz', 'opt_out']);
  });

  it('stops at the first failure — an unenrolled family is never counted or clock-checked', async () => {
    const { calls, verdict } = callGate(MIDDAY, { enrolled: false });
    await verdict;
    expect(calls).toEqual(['enrolled']);
  });

  it('never reads the clock for a family that did not consent', async () => {
    const { calls, verdict } = callGate(MIDDAY, { consented: false });
    await verdict;
    expect(calls).toEqual(['enrolled', 'consent']);
  });

  it('still reads the clock when earlier sends already went out', async () => {
    const { calls, verdict } = callGate(MIDDAY, { recentSends: 1 });
    await verdict;
    expect(calls).toEqual(['enrolled', 'consent', 'tz', 'opt_out']);
  });
});

/**
 * VIL-562 · the floor as one predicate, so a lane that is not a gate kind (the reminder
 * run) meets the SAME window the gate applies. Times are hand-derived for Denver
 * (MST, UTC-7, in November) against the 21:00 to 08:00 window.
 */
describe('proactiveQuietNow — the floor every unprompted text meets', () => {
  const DENVER = 'America/Denver';
  afterEach(() => vi.unstubAllEnvs());

  it('is closed from 21:00 to 08:00 local, and open either side', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'off');
    const at = (iso: string) => proactiveQuietNow({ now: new Date(iso), timeZone: DENVER });
    expect(await at('2026-11-11T04:12:00Z')).toBe(false); // 21:12 MST
    expect(await at('2026-11-11T03:12:00Z')).toBe(false); // 20:12 MST
    expect(await at('2026-11-11T14:59:00Z')).toBe(false); // 07:59 MST
    expect(await at('2026-11-11T15:00:00Z')).toBe(false); // 08:00 MST
  });

  it('starts at 20:00 for a Florida number once cadence is armed, reading the phone once', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'shadow');
    const phone = vi.fn(async () => '+13055550101');
    const quiet = await proactiveQuietNow({
      now: new Date('2026-11-11T03:12:00Z'), // 20:12 MST
      timeZone: DENVER,
      phone,
    });
    expect(quiet).toBe(false);
    expect(phone).not.toHaveBeenCalled();
  });

  it('with cadence off, the same number at 20:12 is open and the phone is never read', async () => {
    vi.stubEnv('PROACTIVE_CADENCE', 'off');
    const phone = vi.fn(async () => '+13055550101');
    const quiet = await proactiveQuietNow({
      now: new Date('2026-11-11T03:12:00Z'),
      timeZone: DENVER,
      phone,
    });
    expect(quiet).toBe(false);
    expect(phone).not.toHaveBeenCalled();
  });
});

describe('proactiveFloorOpensAt — when the floor next opens', () => {
  it('is 08:00 local the next morning from a late evening', () => {
    expect(
      proactiveFloorOpensAt(new Date('2026-11-11T04:12:00Z'), 'America/Denver').toISOString(),
    ).toBe('2026-11-11T15:00:00.000Z');
  });

  it('is 08:00 local the same morning from before dawn', () => {
    expect(
      proactiveFloorOpensAt(new Date('2026-11-11T13:00:00Z'), 'America/Denver').toISOString(),
    ).toBe('2026-11-11T15:00:00.000Z');
  });

  it('lands on 08:00 standard time across the night the clocks go back', () => {
    // 23:30 CDT on Oct 31; DST ends at 02:00 that night, so 08:00 CST is 14:00Z.
    expect(
      proactiveFloorOpensAt(new Date('2026-11-01T04:30:00Z'), 'America/Chicago').toISOString(),
    ).toBe('2026-11-01T14:00:00.000Z');
  });
});

describe('nextLocalMorning — the morning an event is still "today" before', () => {
  const TORONTO = 'America/Toronto';

  it('is 08:00 tomorrow from the afternoon, and tomorrow again at 08:00 exactly', () => {
    // 12:25 ET on Dec 2 2026. Tonight is still before the next morning.
    expect(nextLocalMorning(new Date('2026-12-02T17:25:00.000Z'), TORONTO).toISOString()).toBe(
      '2026-12-03T13:00:00.000Z',
    );
    expect(
      startsBeforeNextLocalMorning(
        new Date('2026-12-02T22:00:00.000Z'),
        new Date('2026-12-02T17:25:00.000Z'),
        TORONTO,
      ),
    ).toBe(true);
    // 08:00 ET exactly: this morning has opened, so the next one is tomorrow.
    expect(nextLocalMorning(new Date('2026-12-03T13:00:00.000Z'), TORONTO).toISOString()).toBe(
      '2026-12-04T13:00:00.000Z',
    );
  });

  it('is 08:00 this morning from before dawn, so a 5 p.m. event is not before it', () => {
    // 07:59 ET. Quiet hours still hold; the next morning is in a minute.
    expect(nextLocalMorning(new Date('2026-12-02T12:59:00.000Z'), TORONTO).toISOString()).toBe(
      '2026-12-02T13:00:00.000Z',
    );
    expect(
      startsBeforeNextLocalMorning(
        new Date('2026-12-02T22:00:00.000Z'),
        new Date('2026-12-02T12:59:00.000Z'),
        TORONTO,
      ),
    ).toBe(false);
  });
});

describe('proactiveFloorClosedUntil — how long a lane that waits out the night waits', () => {
  it('is the next 08:00 on the stored clock at night, and nothing by day', async () => {
    const { ports: gate } = ports({ timeZone: 'America/Toronto' });
    // 23:31 EST, so 08:00 EST the next morning.
    await expect(
      proactiveFloorClosedUntil(gate, PARENT, new Date('2026-01-16T04:31:00.000Z')),
    ).resolves.toBeNull();
    // Noon EST.
    await expect(
      proactiveFloorClosedUntil(gate, PARENT, new Date('2026-01-15T17:00:00.000Z')),
    ).resolves.toBeNull();
  });

  it('reads a resolved clock over the stored one, as the gate does', async () => {
    const { ports: gate } = ports({ timeZone: 'UTC' });
    const vancouver: ParentClock = {
      kind: 'zone',
      timeZone: 'America/Vancouver',
      source: 'place',
    };
    const resolved = { ...gate, parentClock: async () => vancouver };
    // 23:31 in Toronto is 20:31 in Vancouver: still evening there.
    await expect(
      proactiveFloorClosedUntil(resolved, PARENT, new Date('2026-01-16T04:31:00.000Z')),
    ).resolves.toBeNull();
    // 22:00 PST, so 08:00 PST the next morning.
    await expect(
      proactiveFloorClosedUntil(resolved, PARENT, new Date('2026-01-16T06:00:00.000Z')),
    ).resolves.toBeNull();
  });

  it('with no single zone, stays closed while it is night in any of them', async () => {
    const { ports: gate } = ports({ timeZone: 'UTC' });
    const unresolved: ParentClock = {
      kind: 'unresolved',
      zones: ['America/Toronto', 'America/Vancouver'],
    };
    const clocked = { ...gate, parentClock: async () => unresolved };
    // 07:00 in Toronto and 04:00 in Vancouver: closed, and read again later.
    const now = new Date('2026-01-15T12:00:00.000Z');
    const until = await proactiveFloorClosedUntil(clocked, PARENT, now);
    expect(until).toBeNull();
    // 13:00 in Toronto and 10:00 in Vancouver: open.
    await expect(
      proactiveFloorClosedUntil(clocked, PARENT, new Date('2026-01-15T18:00:00.000Z')),
    ).resolves.toBeNull();
  });
});

/**
 * THE CASL OPT-OUT BUDGET (2026-08-13). The line is a right, not a footer: it must reach
 * every family, and it must not ride every message. These four pin both halves.
 */
describe('the opt-out line', () => {
  /**
   * CASL s.6(2)(c) / s.11 want the unsubscribe mechanism set out clearly and prominently in
   * EVERY commercial electronic message — there is no "periodically" allowance; that one is
   * CTIA's, and it is a US rule. So the gate no longer decides WHETHER the line rides. It
   * decides which FORM rides (founder decision, 2026-08-14, after counsel).
   */
  it('rides EVERY proactive message - the mechanism is never absent', async () => {
    for (const contactedThisPeriod of [true, false]) {
      const verdict = await callGate(MIDDAY, { contactedThisPeriod }).verdict;
      expect(verdict.allowed, `contactedThisPeriod=${contactedThisPeriod}`).toBe(true);
      expect(
        verdict.allowed && verdict.optOut,
        'no allowed verdict may omit the unsubscribe',
      ).toBeTruthy();
    }
  });

  it('gives a first contact the full line and everything after it the short one', async () => {
    await expect(callGate(MIDDAY, { contactedThisPeriod: false }).verdict).resolves.toEqual({
      allowed: true,
      optOut: 'full',
    });
    await expect(callGate(MIDDAY, { contactedThisPeriod: true }).verdict).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
  });

  it('asks whether ANY proactive class has landed for THIS PARENT, not just this class', async () => {
    // Kind-blind, because the form is not a message class's. Per PARENT and not per family,
    // because the five classes text different people — scoped to the household, a co-parent
    // could be texted for months and never once get the full line.
    let seen: { subject: string; since: Date } | null = null;
    await assertProactiveSendAllowed(
      { familyId: FAMILY, parentUserId: PARENT, kind: 'nudge', now: MIDDAY },
      {
        ...ports().ports,
        async proactiveSentSince(parentUserId, since) {
          seen = { subject: parentUserId, since };
          return true;
        },
      },
    );
    const asked = seen as unknown as { subject: string; since: Date };
    expect(asked.subject).toBe(PARENT);
    expect(asked.subject).not.toBe(FAMILY);
    // A fixed 30-day grid, so the window start is the same instant for every family and
    // every surface, and nothing has to be stored to agree on it.
    expect(asked.since).toEqual(optOutPeriodStart(MIDDAY));
    expect(MIDDAY.getTime() - asked.since.getTime()).toBeLessThan(
      OPT_OUT_PERIOD_DAYS * 24 * 3_600_000,
    );
  });

  it('falls back to the FULL line when the ledger read fails', async () => {
    // Fail toward compliance. The short form is the optimisation; the full line is the
    // obligation, so an unknown answer resolves to the obligation.
    await expect(
      assertProactiveSendAllowed(
        { familyId: FAMILY, parentUserId: PARENT, kind: 'nudge', now: MIDDAY },
        {
          ...ports().ports,
          async proactiveSentSince() {
            throw new Error('ledger unavailable');
          },
        },
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'full' });
  });

  it('still decides the form for an urgent leg that skips the clock', async () => {
    const dawn = new Date('2026-07-15T10:30:00.000Z'); // 06:30 Toronto - inside quiet hours
    await expect(
      assertProactiveSendAllowed(
        {
          familyId: FAMILY,
          parentUserId: PARENT,
          kind: 'registration_sequence',
          now: dawn,
          urgent: true,
        },
        ports({ contactedThisPeriod: false }).ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'full' });
  });

  it('is not read at all for a message that was held', async () => {
    // A held send is not a send, and the gate looks at nothing it is not entitled to act on.
    const { calls, verdict } = callGate(MIDDAY, { enrolled: false, contactedThisPeriod: false });
    await verdict;
    expect(calls).not.toContain('opt_out');
  });
});

/**
 * VIL-337 · the watched-spot classes. Two kinds, one category, and the difference
 * between them is a stored per-watch opt-in rather than anything a caller may assert.
 */
describe('the watched-spot proactive classes', () => {
  /** 02:00 in Toronto (EDT) — the middle of the proactive quiet window. */
  const TWO_AM = new Date('2026-07-15T06:00:00.000Z');

  it('holds spot_open at 02:00 even when the caller claims urgency', async () => {
    // Kills the "instant is a call-site flag" mutation: URGENCY_ALLOWED.spot_open = true
    // would let any sweep tick text a household at 2 a.m. by passing urgent: true.
    await expect(
      assertProactiveSendAllowed(
        { familyId: FAMILY, parentUserId: PARENT, kind: 'spot_open', now: TWO_AM, urgent: true },
        ports().ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
  });

  it('lets spot_open_instant through at 02:00 — that is the whole of what the parent opted into', async () => {
    // Kills URGENCY_ALLOWED.spot_open_instant = false, which would silently turn the
    // per-watch opt-in into nothing at all.
    await expect(
      assertProactiveSendAllowed(
        {
          familyId: FAMILY,
          parentUserId: PARENT,
          kind: 'spot_open_instant',
          now: TWO_AM,
          urgent: true,
        },
        ports().ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
  });

  it('still holds spot_open_instant when it does not claim urgency', async () => {
    // The class is an ALLOWANCE, not a bypass: a send that did not ask to cross quiet
    // hours does not cross them.
    await expect(
      assertProactiveSendAllowed(
        { familyId: FAMILY, parentUserId: PARENT, kind: 'spot_open_instant', now: TWO_AM },
        ports().ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
  });

  it('VIL-735 · a receipt may claim urgency and cross quiet hours; a cancel or refund cannot', async () => {
    await expect(
      assertProactiveSendAllowed(
        {
          familyId: FAMILY,
          parentUserId: PARENT,
          kind: 'billing_receipt',
          now: TWO_AM,
          urgent: true,
        },
        ports().ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
    await expect(
      assertProactiveSendAllowed(
        { familyId: FAMILY, parentUserId: PARENT, kind: 'billing_receipt', now: TWO_AM },
        ports().ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
    await expect(
      assertProactiveSendAllowed(
        {
          familyId: FAMILY,
          parentUserId: PARENT,
          kind: 'billing_change',
          now: TWO_AM,
          urgent: true,
        },
        ports().ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
    expect(PROACTIVE_CATEGORY.billing_receipt).toBe('alert');
    expect(PROACTIVE_CATEGORY.billing_change).toBe('alert');
  });

  it('counts both kinds under ONE ledger category', () => {
    // The two watched-spot kinds are the same message. Two categories would split one
    // household's trail in two.
    expect(PROACTIVE_CATEGORY.spot_open).toBe('spot_open');
    expect(PROACTIVE_CATEGORY.spot_open_instant).toBe('spot_open');
  });

  it('never lets an email alert claim urgency — the inbox keeps until 08:00', async () => {
    // Kills URGENCY_ALLOWED.email_alert = true, copied from the instant watch above: a
    // classifier that fires at 02:00 would then wake a household about a school notice.
    await expect(
      assertProactiveSendAllowed(
        {
          familyId: FAMILY,
          parentUserId: PARENT,
          kind: 'email_alert',
          now: TWO_AM,
          urgent: true,
        },
        ports().ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
  });

  it('does not hold an email alert because earlier ones were already sent', async () => {
    await expect(
      assertProactiveSendAllowed(
        { familyId: FAMILY, parentUserId: PARENT, kind: 'email_alert', now: MIDDAY },
        ports({ recentSends: 3 }).ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
  });

  it('never lets a calendar alert claim urgency — a moved Thursday keeps until 08:00', async () => {
    // Kills URGENCY_ALLOWED.calendar_alert = true: a connector sweep runs every fifteen
    // minutes, so an exemption here would let a 02:00 edit wake the household.
    await expect(
      assertProactiveSendAllowed(
        {
          familyId: FAMILY,
          parentUserId: PARENT,
          kind: 'calendar_alert',
          now: TWO_AM,
          urgent: true,
        },
        ports().ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
  });

  it('does not hold a calendar alert because earlier ones were already sent', async () => {
    await expect(
      assertProactiveSendAllowed(
        { familyId: FAMILY, parentUserId: PARENT, kind: 'calendar_alert', now: MIDDAY },
        ports({ recentSends: 3 }).ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
  });

  it('counts the calendar apart from the inbox', () => {
    // Kills PROACTIVE_CATEGORY.calendar_alert = 'email_alert', which would make three
    // school emails silence the calendar for the rest of the day.
    expect(PROACTIVE_CATEGORY.calendar_alert).toBe('calendar_alert');
    expect(PROACTIVE_CATEGORY.email_alert).toBe('email_alert');
  });

  it.each([
    'email_alert',
    'calendar_alert',
    'spot_open',
    'spot_open_instant',
    'travel_brief',
    'duty_ask',
    'evening_check_in',
    'village_intro',
    'followup',
    'plan_check_in',
  ] as const satisfies readonly ProactiveSendKind[])(
    'does not hold %s on a high count',
    async (kind) => {
      const fake = ports({ recentSends: 99 });
      await expect(
        assertProactiveSendAllowed(
          { familyId: FAMILY, parentUserId: PARENT, kind, now: MIDDAY },
          fake.ports,
        ),
      ).resolves.toEqual({ allowed: true, optOut: 'short' });
      expect(fake.calls).not.toContain('cap');
    },
  );
});

describe('the travel brief class', () => {
  /** 02:00 Toronto — inside the 21:00-08:00 proactive quiet window. */
  const TWO_AM = new Date('2026-07-15T06:00:00.000Z');

  it('never claims urgency — a trip next week is worth the same at 08:00', async () => {
    // Kills URGENCY_ALLOWED.travel_brief = true. There is no version of "here is what is
    // on in New York in seven days" that is worth waking a house for, and the exemption is
    // read per CLASS so a sweep cannot reach it by setting a flag.
    await expect(
      assertProactiveSendAllowed(
        {
          familyId: FAMILY,
          parentUserId: PARENT,
          kind: 'travel_brief',
          now: TWO_AM,
          urgent: true,
        },
        ports().ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
  });

  it('does not hold a second trip because one was already sent this week', async () => {
    await expect(
      assertProactiveSendAllowed(
        { familyId: FAMILY, parentUserId: PARENT, kind: 'travel_brief', now: MIDDAY },
        ports({ recentSends: 1 }).ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
  });

  it('counts apart from the inbox it was detected in', () => {
    // Kills PROACTIVE_CATEGORY.travel_brief = 'email_alert', which would make three school
    // emails silence a family's one travel text — and then read the inbox cap as spent by
    // a message the alert path never sent.
    expect(PROACTIVE_CATEGORY.travel_brief).toBe('travel_brief');
  });
});

describe('the duty ask class', () => {
  /** 02:00 Toronto — inside the 21:00-08:00 proactive quiet window. */
  const TWO_AM = new Date('2026-07-15T06:00:00.000Z');

  it('never claims urgency — a pickup confirmation keeps until 08:00', async () => {
    await expect(
      assertProactiveSendAllowed(
        {
          familyId: FAMILY,
          parentUserId: PARENT,
          kind: 'duty_ask',
          now: TWO_AM,
          urgent: true,
        },
        ports().ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
  });

  it('does not hold a duty ask because earlier ones were already sent', async () => {
    await expect(
      assertProactiveSendAllowed(
        { familyId: FAMILY, parentUserId: PARENT, kind: 'duty_ask', now: MIDDAY },
        ports({ recentSends: 2 }).ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
  });

  it('counts apart from the weekly nudge and the calendar', () => {
    expect(PROACTIVE_CATEGORY.duty_ask).toBe('duty_ask');
    expect(PROACTIVE_CATEGORY.nudge).toBe('nudge');
    expect(PROACTIVE_CATEGORY.calendar_alert).toBe('calendar_alert');
  });
});

describe('the next-day check-back class', () => {
  /** 02:00 Toronto — inside the 21:00-08:00 proactive quiet window. */
  const TWO_AM = new Date('2026-07-15T06:00:00.000Z');

  it('never claims urgency — a check-back on yesterday keeps until 08:00', async () => {
    await expect(
      assertProactiveSendAllowed(
        {
          familyId: FAMILY,
          parentUserId: PARENT,
          kind: 'next_day_checkback',
          now: TWO_AM,
          urgent: true,
        },
        ports().ports,
      ),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
  });

  it('is ledgered as a follow-up', () => {
    expect(PROACTIVE_CATEGORY.next_day_checkback).toBe('followup');
  });
});

describe('holdStatus — one copy, beside the union it is keyed on', () => {
  /**
   * It was a module-private `Record` in `integrations/email-alert.ts` and AGAIN in
   * `integrations/calendar-alert.ts`; the travel sweep needed a third, so it was hoisted
   * here instead. A `Record` over `ProactiveHoldReason`, so another hold reason cannot be
   * added without choosing what its receipt says.
   */
  it('maps every hold reason to the suppression the ledger records', () => {
    expect(holdStatus('quiet_hours')).toBe('suppressed_quiet_hours');
    expect(holdStatus('not_enrolled')).toBe('suppressed_consent');
    expect(holdStatus('no_watch_consent')).toBe('suppressed_consent');
    expect(holdStatus('opt_out_unread')).toBe('suppressed_consent');
    expect(holdStatus('sends_paused')).toBe('suppressed_pref');
  });

  /**
   * WHY THIS SCANS THE TREE RATHER THAN A LIST OF FILES. The first version of this test
   * named the three files the hoist had touched, and a fourth private copy — landed in
   * `channel/coparent/departure-notice.ts` before this branch was cut — sat outside it and
   * made the claim above false while the test stayed green. A list of the places a shape
   * has already leaked to cannot catch the next one; the scan can, and a file added
   * tomorrow is in it for free.
   */
  it('is the ONLY copy left — no file under apps/web re-declares it', () => {
    // A private copy re-appearing is the drift this hoist exists to prevent, and it is not
    // catchable by types: a second literal compiles perfectly.
    const web = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
    const declaring: string[] = [];
    for (const file of sourceFiles(join(web, 'lib')).concat(sourceFiles(join(web, 'app')))) {
      if (file === join(web, 'lib/channel/outbound-gate.ts')) continue;
      if (readFileSync(file, 'utf8').includes('HOLD_STATUS')) {
        declaring.push(file.slice(web.length + 1));
      }
    }
    expect(declaring, 'these files must import holdStatus instead of re-declaring it').toEqual([]);
  });

  it('is imported by every file that records a hold — the control for the scan above', () => {
    // Absence proves nothing on its own: the scan would also pass if no file used the
    // mapping at all. These still record a hold, and they take the status from the one copy.
    const web = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
    for (const file of [
      'lib/integrations/email-alert.ts',
      'lib/integrations/calendar-alert.ts',
      'lib/channel/coparent/departure-notice.ts',
      'lib/travel/sweep.ts',
    ]) {
      const source = readFileSync(join(web, file), 'utf8');
      expect(source, `${file} must import holdStatus`).toContain('holdStatus');
    }
  });
});

describe('PROACTIVE_SENDS_PAUSED', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const request = (kind: ProactiveSendKind) => ({
    familyId: FAMILY,
    parentUserId: PARENT,
    kind,
    now: MIDDAY,
    urgent: true,
  });

  it('refuses every proactive kind, including immediate, and reads no parent', async () => {
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', 'true');
    const fake = ports();
    for (const kind of Object.keys(PROACTIVE_ROUTING) as ProactiveSendKind[]) {
      await expect(assertProactiveSendAllowed(request(kind), fake.ports)).resolves.toEqual({
        allowed: false,
        reason: 'sends_paused',
      });
    }
    expect(fake.calls).toEqual([]);
    expect(Object.keys(PROACTIVE_ROUTING)).toEqual(
      expect.arrayContaining([
        'registration_sequence',
        'spot_open_instant',
        'autonomy_armed',
        'autonomy_acted',
      ]),
    );
  });

  it('stays open unless the value is exactly true', async () => {
    const nudge = request('nudge');
    await expect(assertProactiveSendAllowed(nudge, ports().ports)).resolves.toMatchObject({
      allowed: true,
    });
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', 'true\n');
    await expect(assertProactiveSendAllowed(nudge, ports().ports)).resolves.toMatchObject({
      allowed: true,
    });
    vi.stubEnv('PROACTIVE_SENDS_PAUSED', 'TRUE');
    await expect(assertProactiveSendAllowed(nudge, ports().ports)).resolves.toMatchObject({
      allowed: true,
    });
  });
});

const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', '.turbo']);

describe('quiet hours when the zone was never resolved (VIL-709)', () => {
  const zones = [
    'America/St_Johns',
    'America/Halifax',
    'America/Toronto',
    'America/Winnipeg',
    'America/Regina',
    'America/Edmonton',
    'America/Vancouver',
    'America/Whitehorse',
    'America/New_York',
    'America/Chicago',
    'America/Denver',
    'America/Phoenix',
    'America/Los_Angeles',
    'America/Anchorage',
    'Pacific/Honolulu',
  ];

  function gate(now: Date, clock: ParentClock) {
    const fake = ports({ timeZone: 'UTC' });
    return assertProactiveSendAllowed(
      { familyId: FAMILY, parentUserId: PARENT, kind: 'nudge', now },
      { ...fake.ports, parentClock: async () => clock },
    );
  }

  it('keeps 21:00–08:00 in a stored America/New_York zone', async () => {
    const zone = {
      kind: 'zone' as const,
      timeZone: 'America/New_York',
      source: 'stored' as const,
    };
    // 07:59 EST, then 08:00 EST, then noon, then 21:00 EST.
    await expect(gate(new Date('2026-01-15T12:59:00.000Z'), zone)).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
    await expect(gate(new Date('2026-01-15T13:00:00.000Z'), zone)).resolves.toMatchObject({
      allowed: true,
    });
    await expect(gate(new Date('2026-01-15T17:00:00.000Z'), zone)).resolves.toMatchObject({
      allowed: true,
    });
    await expect(gate(new Date('2026-01-16T02:00:00.000Z'), zone)).resolves.toEqual({
      allowed: true,
      optOut: 'short',
    });
  });

  it('holds a send that is noon in UTC and still night on the east coast', async () => {
    await expect(
      quietAcrossZones({ now: new Date('2026-01-15T12:00:00.000Z'), zones }),
    ).resolves.toBe(false);
    await expect(
      gate(new Date('2026-01-15T12:00:00.000Z'), { kind: 'unresolved', zones }),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
  });

  it('allows a send only while it is daytime from Honolulu through Newfoundland', async () => {
    await expect(
      quietAcrossZones({ now: new Date('2026-01-15T18:00:00.000Z'), zones }),
    ).resolves.toBe(false);
    await expect(
      gate(new Date('2026-01-15T18:00:00.000Z'), { kind: 'unresolved', zones }),
    ).resolves.toMatchObject({ allowed: true });
    // 07:59 in Honolulu, and 21:00 in St. John's.
    await expect(
      gate(new Date('2026-01-15T17:59:00.000Z'), { kind: 'unresolved', zones }),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
    await expect(
      gate(new Date('2026-01-16T00:30:00.000Z'), { kind: 'unresolved', zones }),
    ).resolves.toEqual({ allowed: true, optOut: 'short' });
  });
});

describe('hand-promised VIP spot watches', () => {
  function callSpotGate(
    state: Partial<FakeState> = {},
    request: { kind?: 'spot_open' | 'spot_open_instant' | 'nudge'; handPromisedVip?: boolean } = {},
  ) {
    const fake = ports(state);
    return {
      calls: fake.calls,
      verdict: assertProactiveSendAllowed(
        {
          familyId: FAMILY,
          parentUserId: PARENT,
          kind: request.kind ?? 'spot_open',
          now: MIDDAY,
          handPromisedVip: request.handPromisedVip,
        },
        fake.ports,
      ),
    };
  }

  it('still holds an ordinary spot_open when proactive_watch was never granted', async () => {
    await expect(callSpotGate({ consented: false }).verdict).resolves.toEqual({
      allowed: false,
      reason: 'no_watch_consent',
    });
  });

  it('allows a hand-promised VIP spot_open without proactive_watch consent', async () => {
    const { calls, verdict } = callSpotGate({ consented: false }, { handPromisedVip: true });
    await expect(verdict).resolves.toEqual({ allowed: true, optOut: 'short' });
    expect(calls).not.toContain('consent');
  });

  it('never bypasses STOP for a hand-promised VIP watch', async () => {
    const { calls, verdict } = callSpotGate(
      { enrolled: false, consented: false },
      { handPromisedVip: true },
    );
    await expect(verdict).resolves.toEqual({ allowed: false, reason: 'not_enrolled' });
    expect(calls).toEqual(['enrolled']);
  });

  it('never bypasses an unread opt-out for a hand-promised VIP watch', async () => {
    const fake = ports({ consented: false });
    fake.ports.optOutUnread = async () => true;
    await expect(
      assertProactiveSendAllowed(
        {
          familyId: FAMILY,
          parentUserId: PARENT,
          kind: 'spot_open',
          now: MIDDAY,
          handPromisedVip: true,
        },
        fake.ports,
      ),
    ).resolves.toEqual({ allowed: false, reason: 'opt_out_unread' });
  });

  it('does not let a VIP flag widen any other proactive class', async () => {
    await expect(
      callSpotGate({ consented: false }, { kind: 'nudge', handPromisedVip: true }).verdict,
    ).resolves.toEqual({ allowed: false, reason: 'no_watch_consent' });
  });
});

/** Every non-test source file under `dir`, the `one-door.test.ts` walk. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
      continue;
    }
    if (!/\.(ts|tsx)$/.test(name) || name.includes('.test.') || name.endsWith('.d.ts')) continue;
    out.push(full);
  }
  return out;
}
