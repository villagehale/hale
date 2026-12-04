import { namesAny } from '@hale/types';
import type { OfficialSite } from './city/official-site';
import { stripHtml } from './fetch';
import type { LiveRegistrationDate, LiveRegistrationReading } from './live-reading';
import { type RegistrationPageFetch, registrationPageUrl } from './page';
import type { SeasonRegistrationWindow } from './verify-window';

/**
 * VIL-944 · a PerfectMind town prints its season's registration mornings on the
 * sign-in page, as a public JSON document that page loads. The dates are not in
 * the first HTML byte, and the host is not the town's own site, so the official-
 * site filter drops it and the model search never gets there.
 *
 * The host map below is the zone of those naive clocks (the page names no zone).
 * It is not a list of dates, and it is not `SPOT_PORTAL_HOSTS`: that registry is
 * the course-page promise, and its host set is pinned. A host with no entry is
 * unread. The mornings themselves are whatever the page prints that day.
 */

/** Vendor asset host. A logo there is not a town's registration portal. */
const PORTAL_ASSET_HOSTS = new Set(['content.perfectmind.com']);

/**
 * Zone of the clocks on that host's login-content page, where the page itself
 * names none. Milton's page, read 2026-12-04, prints "7:00am" and no zone word;
 * Milton, Ontario is America/Toronto. An absent host is not guessed.
 */
const PORTAL_CLOCK_ZONE: Readonly<Record<string, string>> = {
  'townofmilton.perfectmind.com': 'America/Toronto',
};

const LOGIN_CONTENT_PATH = '/socialsite/memberregistration/getloginpagecustomcontent';

/** How many tenant portals one official page may point at. A bound, not a city list. */
const MAX_PORTAL_HOSTS = 2;
/** How many same-site pages to open when the homepage itself has no portal link. */
const MAX_FOLLOW_PAGES = 2;

const WEEKDAYS: Readonly<Record<string, number>> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

const MONTHS: Readonly<Record<string, number>> = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
};

const CLOCK = String.raw`(\d{1,2}):(\d{2})\s*(a\.?\s*m\.?|p\.?\s*m\.?)`;
const NAMED_DAY = String.raw`([A-Za-z]+)\s+(\d{1,2})\s+\(([A-Za-z]+)\)`;
const OPENS = new RegExp(
  String.raw`registration opens at\s+${CLOCK}\s+on\s+${NAMED_DAY}\s+for residents\s*\|\s*${NAMED_DAY}\s+for non-residents`,
  'i',
);
const VIEWING = new RegExp(
  String.raw`online viewing begins at\s+${CLOCK}\s+on\s+${NAMED_DAY}`,
  'i',
);
const SEASON_HEADING = /\b(20\d{2})\s+(winter|spring|summer|fall|autumn)\b/gi;

export interface PortalScheduleContext {
  sourceUrl: string;
  checkedAt: Date;
  host: string;
  cycleLabel: string;
  /** The days this season registers in. Null when the caller has no season window:
   * a yearless date is then not pinned. */
  season: SeasonRegistrationWindow | null;
}

function tenantHost(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host.endsWith('.perfectmind.com') || host === 'perfectmind.com') return null;
  if (PORTAL_ASSET_HOSTS.has(host)) return null;
  return host;
}

/** The sign-in page's custom content. Dates are read from this response, not from a catalog. */
function loginScheduleUrl(host: string): string {
  return `https://${host}/SocialSite/MemberRegistration/GetLoginPageCustomContent?locationId=`;
}

export function isPortalLoginScheduleUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    tenantHost(url.hostname) !== null &&
    url.pathname.replace(/\/+$/, '').toLowerCase() === LOGIN_CONTENT_PATH
  );
}

function portalClockZone(host: string): string | null {
  return PORTAL_CLOCK_ZONE[host.toLowerCase().replace(/\.$/, '')] ?? null;
}

const SEASONS = ['winter', 'spring', 'summer', 'fall', 'autumn'] as const;

/**
 * Season and year in the cycle the parent asked about. The season is a whole
 * word through {@link namesAny}, the one matcher, so this file does not split
 * the label the way that matcher does. The first season word in the label wins.
 */
function askedCycle(cycleLabel: string): { season: string; year: string } | null {
  const words = cycleLabel.split(/[^A-Za-z0-9]+/).filter((word) => word.length > 0);
  const season = words.find((word) => namesAny(word, SEASONS));
  const year = words.find((word) => /^20\d{2}$/.test(word));
  if (!season || !year) return null;
  const name = season.toLowerCase();
  return { season: name === 'autumn' ? 'fall' : name, year };
}

function wallClock(hourText: string, minuteText: string, mer: string): string | null {
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  if (hour < 1 || hour > 12 || minute > 59) return null;
  let h = hour % 12;
  if (/^p/i.test(mer)) h += 12;
  return `${String(h).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** The one year in the season window whose calendar day is that weekday. A date that
 * has already opened still counts: the page printed it, and the parent asked what it
 * was. Two years that both fit is not a date. */
function pinPrintedDay(
  monthName: string,
  dayText: string,
  weekdayName: string,
  season: SeasonRegistrationWindow,
): string | null {
  const month = MONTHS[monthName.toLowerCase()];
  const weekday = WEEKDAYS[weekdayName.toLowerCase()];
  const day = Number(dayText);
  if (month === undefined || weekday === undefined || !Number.isInteger(day)) return null;
  const fromYear = Number(season.from.slice(0, 4));
  const throughYear = Number(season.through.slice(0, 4));
  const fits: string[] = [];
  for (let year = fromYear; year <= throughYear; year += 1) {
    const at = new Date(Date.UTC(year, month - 1, day));
    if (
      at.getUTCFullYear() !== year ||
      at.getUTCMonth() !== month - 1 ||
      at.getUTCDate() !== day ||
      at.getUTCDay() !== weekday
    ) {
      continue;
    }
    const iso = at.toISOString().slice(0, 10);
    if (iso >= season.from && iso <= season.through) fits.push(iso);
  }
  return fits.length === 1 ? (fits[0] ?? null) : null;
}

interface PrintedDay {
  month: string;
  day: string;
  weekday: string;
  phrase: string;
}

function printedDay(month: string, day: string, weekday: string): PrintedDay {
  return { month, day, weekday, phrase: `${month} ${day} (${weekday})` };
}

function sectionFor(
  text: string,
  cycle: { season: string; year: string },
): { section: string; headingFound: boolean } | null {
  const headings: Array<{ index: number; year: string; season: string }> = [];
  for (const match of text.matchAll(new RegExp(SEASON_HEADING.source, 'gi'))) {
    if (match.index === undefined || !match[1] || !match[2]) continue;
    const name = match[2].toLowerCase();
    headings.push({
      index: match.index,
      year: match[1],
      season: name === 'autumn' ? 'fall' : name,
    });
  }
  const own = headings.find(
    (heading) => heading.year === cycle.year && heading.season === cycle.season,
  );
  if (!own) return { section: '', headingFound: false };
  const next = headings.find((heading) => heading.index > own.index);
  return {
    section: text.slice(own.index, next?.index ?? text.length),
    headingFound: true,
  };
}

/**
 * The login-content document, read deterministically. The model is not asked.
 * A date is kept only when its weekday pins one day inside the season window and
 * that day is still in the bytes.
 */
export function readPortalLoginSchedule(
  raw: string,
  context: PortalScheduleContext,
): LiveRegistrationReading {
  const base = {
    sourceUrl: context.sourceUrl,
    checkedAt: context.checkedAt,
    reader: 'perfectmind' as const,
  };
  const unverified = (
    reason:
      | 'unknown_time_zone'
      | 'no_dates_for_cycle'
      | 'incomplete_date'
      | 'invalid_date'
      | 'uncorroborated',
  ): LiveRegistrationReading => ({
    ...base,
    status: 'unverified',
    reason,
    partialDates: [],
  });

  let custom: string;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('customContentElementContent' in parsed)
    ) {
      return { ...base, status: 'unreadable', reason: 'bad_model' };
    }
    const content = parsed.customContentElementContent;
    if (typeof content !== 'string') return { ...base, status: 'unreadable', reason: 'bad_model' };
    custom = content;
  } catch {
    return { ...base, status: 'unreadable', reason: 'no_model' };
  }

  const timeZone = portalClockZone(context.host);
  if (timeZone === null) return unverified('unknown_time_zone');

  const cycle = askedCycle(context.cycleLabel);
  if (!cycle) return unverified('no_dates_for_cycle');
  const text = stripHtml(custom);
  const found = sectionFor(text, cycle);
  if (!found?.headingFound) return unverified('no_dates_for_cycle');
  const { section } = found;
  const opens = OPENS.exec(section);
  if (!opens) return unverified('no_dates_for_cycle');
  if (!context.season) return unverified('incomplete_date');

  const clock = wallClock(opens[1] ?? '', opens[2] ?? '', opens[3] ?? '');
  const resident = printedDay(opens[4] ?? '', opens[5] ?? '', opens[6] ?? '');
  const general = printedDay(opens[7] ?? '', opens[8] ?? '', opens[9] ?? '');
  const sentence = opens[0];
  if (
    clock === null ||
    !sentence ||
    !text.includes(sentence) ||
    !raw.includes(resident.phrase) ||
    !raw.includes(general.phrase) ||
    !raw.includes(`${opens[1]}:${opens[2]}`)
  ) {
    return unverified('uncorroborated');
  }

  const residentDate = pinPrintedDay(
    resident.month,
    resident.day,
    resident.weekday,
    context.season,
  );
  const generalDate = pinPrintedDay(general.month, general.day, general.weekday, context.season);
  if (residentDate === null || generalDate === null) return unverified('invalid_date');

  const dates: LiveRegistrationDate[] = [];
  const viewing = VIEWING.exec(section);
  if (viewing?.[0] && raw.includes(`${viewing[4]} ${viewing[5]} (${viewing[6]})`)) {
    const previewClock = wallClock(viewing[1] ?? '', viewing[2] ?? '', viewing[3] ?? '');
    const previewDate =
      context.season &&
      pinPrintedDay(viewing[4] ?? '', viewing[5] ?? '', viewing[6] ?? '', context.season);
    if (previewClock !== null && previewDate) {
      dates.push({
        kind: 'preview',
        date: previewDate,
        time: previewClock,
        evidence: [viewing[0]],
        yearFrom: 'printed_weekday',
      });
    }
  }
  dates.push(
    {
      kind: 'resident_open',
      date: residentDate,
      time: clock,
      evidence: [sentence],
      yearFrom: 'printed_weekday',
    },
    {
      kind: 'general_open',
      date: generalDate,
      time: clock,
      evidence: [sentence],
      yearFrom: 'printed_weekday',
    },
  );

  const program = section.split(/\s+(?=online\s+viewing\b|registration\s+opens\b)/i)[0]?.trim();
  const programOnPage =
    program && program.length <= 80 && raw.includes(program) ? program : undefined;

  return {
    ...base,
    status: 'verified',
    timeZone,
    dates,
    partialDates: [],
    ...(programOnPage ? { programOnPage } : {}),
  };
}

function bareHost(host: string): string {
  const name = host.toLowerCase().replace(/\.$/, '');
  return name.startsWith('www.') ? name.slice(4) : name;
}

function sameSite(host: string, siteHost: string): boolean {
  const a = bareHost(host);
  const b = bareHost(siteHost);
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

function pageNamesCity(html: string, city: string): boolean {
  const name = city
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  if (name === '') return false;
  const text = ` ${stripHtml(html)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  return text.includes(` ${name} `);
}

function links(html: string, base: string): string[] {
  const out: string[] = [];
  for (const match of html.matchAll(/href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const raw = (match[1] ?? match[2] ?? '').replace(/&amp;/gi, '&').trim();
    if (raw === '' || raw.startsWith('#') || raw.toLowerCase().startsWith('mailto:')) continue;
    let url: URL;
    try {
      url = new URL(raw, base);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:') continue;
    out.push(url.href);
  }
  return out;
}

function tenantHosts(html: string, base: string): string[] {
  const hosts: string[] = [];
  for (const href of links(html, base)) {
    let host: string | null;
    try {
      host = tenantHost(new URL(href).hostname);
    } catch {
      host = null;
    }
    if (host === null || hosts.includes(host)) continue;
    hosts.push(host);
    if (hosts.length === MAX_PORTAL_HOSTS) break;
  }
  return hosts;
}

function followUpPages(html: string, pageUrl: string, siteHost: string): string[] {
  const pages: string[] = [];
  let here: URL;
  try {
    here = new URL(pageUrl);
  } catch {
    return pages;
  }
  for (const href of links(html, pageUrl)) {
    const url = new URL(href);
    if (!sameSite(url.hostname, siteHost)) continue;
    if (url.pathname.toLowerCase().endsWith('.pdf')) continue;
    if (!/registration|recreation|explore-play/i.test(url.pathname)) continue;
    if (url.hostname === here.hostname && url.pathname === here.pathname) continue;
    if (pages.includes(url.href)) continue;
    pages.push(url.href);
    if (pages.length === MAX_FOLLOW_PAGES) break;
  }
  return pages;
}

function httpsPage(website: string): string | null {
  let url: URL;
  try {
    url = new URL(website);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.protocol = 'https:';
  url.username = '';
  url.password = '';
  const check = registrationPageUrl(url.toString());
  return check.outcome === 'allowed' ? check.url : null;
}

async function readHtml(
  fetchBody: (url: string) => Promise<RegistrationPageFetch>,
  url: string,
  siteHost: string,
): Promise<{ html: string; url: string } | null> {
  const first = await fetchBody(url);
  if (first.outcome === 'redirected') {
    const next = registrationPageUrl(first.location, url);
    if (next.outcome !== 'allowed') return null;
    let host: string;
    try {
      host = new URL(next.url).hostname;
    } catch {
      return null;
    }
    if (!sameSite(host, siteHost)) return null;
    const again = await fetchBody(next.url);
    if (again.outcome !== 'fetched') return null;
    return { html: Buffer.from(again.body).toString('utf8'), url: next.url };
  }
  if (first.outcome !== 'fetched') return null;
  return { html: Buffer.from(first.body).toString('utf8'), url };
}

/**
 * Portal login-content URLs linked from the city's own site. The homepage must
 * name the city (so a stray official-website value is not followed), and the
 * link must be on that page or on one registration page it links. Nothing here
 * is a date.
 */
export async function discoverRegistrationPortals(
  fetchBody: (url: string) => Promise<RegistrationPageFetch>,
  site: Extract<OfficialSite, { status: 'found' }>,
  city: string,
): Promise<string[]> {
  const home = httpsPage(site.website);
  if (home === null) return [];
  const first = await readHtml(fetchBody, home, site.host);
  if (first === null || !pageNamesCity(first.html, city)) return [];
  const direct = tenantHosts(first.html, first.url);
  if (direct.length > 0) return direct.map(loginScheduleUrl);
  const hosts: string[] = [];
  for (const page of followUpPages(first.html, first.url, site.host)) {
    const read = await readHtml(fetchBody, page, site.host);
    if (read === null) continue;
    for (const host of tenantHosts(read.html, read.url)) {
      if (!hosts.includes(host)) hosts.push(host);
      if (hosts.length === MAX_PORTAL_HOSTS) break;
    }
    if (hosts.length === MAX_PORTAL_HOSTS) break;
  }
  return hosts.map(loginScheduleUrl);
}
