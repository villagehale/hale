/**
 * The clock an email named, read in that email's zone.
 *
 * The extractor is told to emit the family's zone. A 10:30 HST class then lands as
 * 10:30 in Toronto, and the notice and the receipt both say 10:30. This rebases the
 * wall clock only when the offset on the ISO is the family's, which is the model
 * following that instruction. An ISO that already carries the venue's offset is left
 * alone. No zone in the email leaves the instant as it was written.
 */

const ABBREV: Readonly<Record<string, string>> = {
  HST: 'Pacific/Honolulu',
  HDT: 'Pacific/Honolulu',
  AKST: 'America/Anchorage',
  AKDT: 'America/Anchorage',
  PST: 'America/Los_Angeles',
  PDT: 'America/Los_Angeles',
  MST: 'America/Denver',
  MDT: 'America/Denver',
  CST: 'America/Chicago',
  CDT: 'America/Chicago',
  EST: 'America/New_York',
  EDT: 'America/New_York',
  AST: 'America/Halifax',
  ADT: 'America/Halifax',
  NST: 'America/St_Johns',
  NDT: 'America/St_Johns',
};

const PLACE: readonly (readonly [RegExp, string])[] = [
  [/\bhawaii\b/i, 'Pacific/Honolulu'],
  [/\bhonolulu\b/i, 'Pacific/Honolulu'],
  [/\bwaimanalo\b/i, 'Pacific/Honolulu'],
  [/\bwaikiki\b/i, 'Pacific/Honolulu'],
  [/\boahu\b/i, 'Pacific/Honolulu'],
  [/\bmaui\b/i, 'Pacific/Honolulu'],
  [/\bkauai\b/i, 'Pacific/Honolulu'],
  [/\bhilo\b/i, 'Pacific/Honolulu'],
  [/\balaska\b/i, 'America/Anchorage'],
  [/\banchorage\b/i, 'America/Anchorage'],
];

/**
 * One zone the email named, or null. Two different zones is not a guess. A 2-letter
 * code counts only as an address ("Waimanalo, HI"), and only HI and AK, which are
 * not English words. "estimated" is not EST.
 */
export function venueZoneFrom(text: string): string | null {
  const zones = new Set<string>();
  for (const match of text.matchAll(
    /\b(HST|HDT|AKST|AKDT|PST|PDT|MST|MDT|CST|CDT|EST|EDT|AST|ADT|NST|NDT)\b/gi,
  )) {
    const zone = ABBREV[match[1]?.toUpperCase() ?? ''];
    if (zone) zones.add(zone);
  }
  for (const [pattern, zone] of PLACE) {
    if (pattern.test(text)) zones.add(zone);
  }
  for (const match of text.matchAll(/,\s*(HI|AK)\b/g)) {
    zones.add(match[1] === 'HI' ? 'Pacific/Honolulu' : 'America/Anchorage');
  }
  if (/\b(?:967\d{2}|968\d{2})\b/.test(text)) zones.add('Pacific/Honolulu');
  if (zones.size !== 1) return null;
  return [...zones][0] ?? null;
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
