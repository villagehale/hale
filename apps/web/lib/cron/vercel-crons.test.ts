import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { recurringMinutes } from '~/lib/cron/deadman';

/**
 * THE SCHEDULE IS A LOAD PROFILE, and this holds it to one.
 *
 * Every scheduled leg used to fire at `0 * * * *`. At the top of every hour that was a
 * dozen invocations opening database connections at the same instant — and worse, the
 * four legs that TEXT parents (reminders, nudge, party guests, the weekly plan) all
 * queued their sends into the same minute, onto one Canadian long code that transmits
 * about one segment per second. A hundred families in one timezone all match the same
 * local hour, so the pile-up is not theoretical: it is the campaign.
 *
 * The invariant: a cron with a FIXED minute gets that minute to itself, and never sits
 * on a minute one of the recurring sweeps (`*​/5`, `*​/10`, `*​/15`) already occupies.
 * It is checked against the real vercel.json because that file is the only thing the
 * platform reads — a constant in TypeScript would be a copy that drifts.
 */

const CRON_CONFIG = fileURLToPath(new URL('../../vercel.json', import.meta.url));

interface CronEntry {
  path: string;
  schedule: string;
}

function crons(): CronEntry[] {
  return (JSON.parse(readFileSync(CRON_CONFIG, 'utf8')) as { crons: CronEntry[] }).crons;
}

function minuteField(schedule: string): string {
  const field = schedule.split(' ')[0];
  if (!field) throw new Error(`cron schedule has no minute field: ${schedule}`);
  return field;
}

/** A minute field that fires more than once an hour. Same classifier as the dead-man. */
function isRecurring(field: string): boolean {
  return recurringMinutes(field) !== null;
}

/** The minutes of the hour a recurring minute field fires at. */
function sweepMinutes(field: string): number[] {
  const minutes = recurringMinutes(field);
  if (!minutes) throw new Error(`unrecognized recurring minute field: ${field}`);
  return minutes;
}

/**
 * The every-minute drain is deliberately outside the rule: it is the constant this
 * whole design leans on (the safety-net reaper behind every kick), so it cannot be
 * staggered and every other cron necessarily shares its minute.
 */
const EVERY_MINUTE = '/api/cron/drain';
/**
 * VIL-558 · day-before registration plans join an open set to the minute, so they run
 * every minute too. A tick with no plan due reads one index and sends nothing.
 */
const EVERY_MINUTE_PATHS: ReadonlySet<string> = new Set([EVERY_MINUTE, '/api/cron/signup-plans']);

describe('vercel cron schedule', () => {
  it('gives every fixed-minute cron a minute of its own', () => {
    const byMinute = new Map<number, string[]>();
    for (const cron of crons()) {
      const field = minuteField(cron.schedule);
      if (isRecurring(field)) continue;
      const minute = Number(field);
      byMinute.set(minute, [...(byMinute.get(minute) ?? []), cron.path]);
    }

    const shared = [...byMinute.entries()].filter(([, paths]) => paths.length > 1);
    expect(shared).toEqual([]);
  });

  it('keeps fixed-minute crons off the recurring sweeps’ minutes', () => {
    const all = crons();
    const occupied = new Set(
      all
        .filter(
          (cron) => !EVERY_MINUTE_PATHS.has(cron.path) && isRecurring(minuteField(cron.schedule)),
        )
        .flatMap((cron) => sweepMinutes(minuteField(cron.schedule))),
    );
    // A positive control on the set itself: if this were empty the test would pass on
    // any schedule at all.
    expect(occupied.size).toBeGreaterThan(0);

    const collisions = all
      .filter((cron) => !isRecurring(minuteField(cron.schedule)))
      .filter((cron) => occupied.has(Number(minuteField(cron.schedule))))
      .map((cron) => `${cron.path} @ ${cron.schedule}`);
    expect(collisions).toEqual([]);
  });

  it('still runs the drain every minute — the stagger must not touch the reaper', () => {
    const drain = crons().find((cron) => cron.path === EVERY_MINUTE);
    expect(drain?.schedule).toBe('* * * * *');
  });

  it('skips secret-santa at :25, the minute that came back cancelled behind proactive-review', () => {
    const santa = crons().find((cron) => cron.path === '/api/cron/secret-santa');
    if (!santa) throw new Error('secret-santa is not in vercel.json');
    const minutes = sweepMinutes(minuteField(santa.schedule));
    expect(minutes).not.toContain(25);
    expect(minutes).toContain(20);
    expect(minutes).toContain(30);
  });
});
