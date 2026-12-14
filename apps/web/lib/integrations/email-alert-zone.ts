/**
 * The clock an email named, read in that email's zone.
 *
 * The extractor is told to emit the family's zone. A 10:30 class in another zone then
 * lands as 10:30 at home, and the notice and the receipt both say 10:30. The zone is
 * an IANA name the model returned, or the zone of a postal code on the venue's
 * address. This rebases the wall clock only when the offset on the ISO is the
 * family's. An ISO that already carries the venue's offset is left alone. No zone
 * leaves the instant as it was written, and an unshifted instant is not labelled.
 */

import { timezoneForIntakePostal } from '~/lib/channel/intake/postal-zone';

/**
 * A canonical IANA zone. An abbreviation is not one: the runtime still accepts a
 * few of those, and they are not the zone the model was asked to name.
 */
export function ianaZone(name: string | null | undefined): string | null {
  const zone = name?.trim() ?? '';
  if (zone.length === 0 || zone.length > 80 || !zone.includes('/')) return null;
  try {
    const canonical = new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions()
      .timeZone;
    if (!canonical || canonical === 'UTC' || !canonical.includes('/')) return null;
    return canonical;
  } catch {
    return null;
  }
}

/**
 * The zone of a postal code at the end of a street address, or null.
 *
 * The code is the one intake already maps. A street number is not at the end of the
 * line, so it is not read as a code.
 */
export function zoneFromAddress(address: string | null | undefined): string | null {
  const text = address?.trim() ?? '';
  if (text.length === 0) return null;
  const zip = /\b(\d{5})(?:-\d{4})?\s*$/.exec(text);
  if (zip?.[1]) return timezoneForIntakePostal('US', zip[1]);
  const postal = /\b([A-Za-z]\d[A-Za-z])[ -]?\d[A-Za-z]\d\s*$/.exec(text);
  const fsa = postal?.[1];
  if (!fsa) return null;
  return timezoneForIntakePostal('CA', fsa.toUpperCase());
}

/** The model's IANA zone when it named one, otherwise the address's postal zone. */
export function venueZone(input: {
  named: string | null | undefined;
  address: string | null | undefined;
}): string | null {
  return ianaZone(input.named) ?? zoneFromAddress(input.address);
}

export interface OccasionClock {
  at: Date;
  /** Set when the instant was read in the venue's zone. Null leaves the family's clock. */
  zone: string | null;
}

interface Wall {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

function isoOffsetMinutes(iso: string): number | null {
  const trimmed = iso.trim();
  if (/Z$/i.test(trimmed)) return 0;
  const match = /([+-])(\d{2}):(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

function zoneOffsetMinutes(at: Date, timeZone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(at);
    const n = (type: string) => Number(parts.find((part) => part.type === type)?.value);
    const asUtc = Date.UTC(
      n('year'),
      n('month') - 1,
      n('day'),
      n('hour'),
      n('minute'),
      n('second'),
    );
    if (Number.isNaN(asUtc)) return null;
    return Math.round((asUtc - at.getTime()) / 60_000);
  } catch {
    return null;
  }
}

function wallOf(iso: string): Wall | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(iso.trim());
  if (!match) return null;
  return {
    y: Number(match[1]),
    mo: Number(match[2]),
    d: Number(match[3]),
    h: Number(match[4]),
    mi: Number(match[5]),
    s: Number(match[6] ?? 0),
  };
}

function zonedWallToUtc(wall: Wall, timeZone: string): Date | null {
  let utc = Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi, wall.s);
  for (let i = 0; i < 3; i += 1) {
    const offset = zoneOffsetMinutes(new Date(utc), timeZone);
    if (offset === null) return null;
    const next = Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi, wall.s) - offset * 60_000;
    if (next === utc) return new Date(utc);
    utc = next;
  }
  return new Date(utc);
}

/**
 * The occasion's instant. The family's offset on the ISO is the wall clock mislabeled
 * with home: 10:30-05:00 and a Hawaii venue becomes 10:30 in Hawaii. An offset that
 * already matches the venue is kept. Anything else is unchanged.
 */
export function readOccasionClock(
  iso: string | null,
  familyZone: string,
  venueZone: string | null,
): OccasionClock | null {
  if (iso === null) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  if (!venueZone || venueZone === familyZone) return { at, zone: null };
  const written = isoOffsetMinutes(iso);
  const venueOffset = zoneOffsetMinutes(at, venueZone);
  const familyOffset = zoneOffsetMinutes(at, familyZone);
  if (written === null || venueOffset === null || familyOffset === null) return { at, zone: null };
  if (written === venueOffset) return { at, zone: venueZone };
  if (written !== familyOffset) return { at, zone: null };
  const wall = wallOf(iso);
  if (!wall) return { at, zone: null };
  const rebased = zonedWallToUtc(wall, venueZone);
  if (!rebased) return { at, zone: null };
  return { at: rebased, zone: venueZone };
}
