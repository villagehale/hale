import { dayKeyIn } from '~/lib/plan/spine';

/** A trip whose dates can move the family's clock. */
export interface ClockTrip {
  startsOn: string;
  endsOn: string;
  /** IANA zone at the destination, when known. */
  timeZone?: string | null;
}

function covers(trip: ClockTrip, day: string): boolean {
  return day >= trip.startsOn && day <= trip.endsOn;
}

/**
 * The clock for an instant on the family's week (E5).
 *
 * When a trip covers this instant at the destination, use that zone so a
 * 2pm Honolulu swim is not labeled 7pm on the home clock. Days the trip does
 * not cover stay on the home zone. A trip with no zone cannot move the clock.
 */
export function clockForInstant(
  at: Date,
  homeTimeZone: string,
  trips: readonly ClockTrip[],
): string {
  for (const trip of trips) {
    const zone = trip.timeZone?.trim();
    if (!zone) continue;
    if (covers(trip, dayKeyIn(at, zone))) return zone;
  }
  return homeTimeZone;
}

/** Short zone name such as "HST", or null when the formatter has nothing useful. */
export function shortZoneName(at: Date, timeZone: string): string | null {
  const name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' })
    .formatToParts(at)
    .find((part) => part.type === 'timeZoneName')?.value;
  if (!name || name === timeZone) return null;
  return name;
}

/**
 * Append the short zone when it is not the family's home clock, so a wrong
 * guess is visible and the model does not "correct" 2pm back to 7pm.
 */
export function withZoneIfAway(
  label: string,
  at: Date,
  timeZone: string,
  homeTimeZone: string,
): string {
  if (timeZone === homeTimeZone) return label;
  const name = shortZoneName(at, timeZone);
  return name ? `${label} ${name}` : label;
}
