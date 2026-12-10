/**
 * VIL-877a · public ActiveNet homes, read only. These are fixture inputs for the
 * loopback portal. They are not an allowlist and nothing in the product switches
 * on the town name. The town a run pays is the first path segment of the approved
 * registration URL.
 *
 * Toronto: https://anc.ca.apm.activecommunities.com/toronto/home
 * Denver: https://anc.apm.activecommunities.com/denver/home
 * Newport Beach's public path is /cnbreg/, not /newportbeach/.
 *
 * The activity numbers are fixture data shaped from the public enroll steps
 * (sign in, search by name or activity number, enroll, participant, cart, waiver,
 * pay). They are not live barcodes. The cart hold was not on those public pages,
 * so a fixture says how long, and the page shows it only when one was set.
 */
export interface ActiveNetActivity {
  name: string;
  /** The portal's activity number. Search accepts this or the name. */
  number: string;
  /** The fee the activity page states, in cents. The cart may add a surcharge. */
  priceCents: number;
  date: string;
  time: string;
  startsAt: string;
  endsAt: string;
}

export interface ActiveNetFixture {
  id: 'toronto' | 'denver' | 'newport';
  label: string;
  /**
   * The organization the login page names. The host is the platform, so it is
   * not this. Toronto's is the name the recreation catalog already prints.
   */
  orgName: string;
  host: string;
  /** First path segment of the public home. */
  segment: string;
  currency: 'cad' | 'usd';
  postalCode: string;
  timeZone: string;
  activity: ActiveNetActivity;
}

const SESSION_DATE = '2027-01-09';

export const TORONTO: ActiveNetFixture = {
  id: 'toronto',
  label: 'Toronto',
  orgName: 'City of Toronto',
  host: 'anc.ca.apm.activecommunities.com',
  segment: 'toronto',
  currency: 'cad',
  postalCode: 'M5V 2T6',
  timeZone: 'America/Toronto',
  activity: {
    name: 'Parent and Tot Swim',
    number: '88421',
    priceCents: 4800,
    date: SESSION_DATE,
    time: '09:00',
    startsAt: `${SESSION_DATE}T09:00:00`,
    endsAt: `${SESSION_DATE}T09:45:00`,
  },
};

export const DENVER: ActiveNetFixture = {
  id: 'denver',
  label: 'Denver',
  orgName: 'Denver',
  host: 'anc.apm.activecommunities.com',
  segment: 'denver',
  currency: 'usd',
  postalCode: '80202',
  timeZone: 'America/Denver',
  activity: {
    name: 'Tiny Tots Swim',
    number: '44110',
    priceCents: 3600,
    date: SESSION_DATE,
    time: '09:00',
    startsAt: `${SESSION_DATE}T09:00:00`,
    endsAt: `${SESSION_DATE}T09:45:00`,
  },
};

export const NEWPORT: ActiveNetFixture = {
  id: 'newport',
  label: 'Newport Beach',
  orgName: 'Newport Beach',
  host: 'anc.apm.activecommunities.com',
  segment: 'cnbreg',
  currency: 'usd',
  postalCode: '92663',
  timeZone: 'America/Los_Angeles',
  activity: {
    name: 'Beach Tots',
    number: '22018',
    priceCents: 4200,
    date: SESSION_DATE,
    time: '09:00',
    startsAt: `${SESSION_DATE}T09:00:00`,
    endsAt: `${SESSION_DATE}T09:45:00`,
  },
};

export const ACTIVE_NET_FIXTURES = [TORONTO, DENVER, NEWPORT] as const;

export function fixtureById(id: ActiveNetFixture['id']): ActiveNetFixture {
  const found = ACTIVE_NET_FIXTURES.find((item) => item.id === id);
  if (!found) throw new Error(`no ActiveNet fixture ${id}`);
  return found;
}

export function registrationUrl(fixture: ActiveNetFixture): string {
  return `https://${fixture.host}/${fixture.segment}/activity/search/detail/${fixture.activity.number}`;
}

export function checkoutUrl(fixture: ActiveNetFixture): string {
  return `https://${fixture.host}/${fixture.segment}/checkout`;
}

/** The fee sentence the activity page prints, and the preflight quote must repeat. */
export function priceQuote(fixture: ActiveNetFixture): string {
  const code = fixture.currency.toUpperCase();
  return `${code} ${(fixture.activity.priceCents / 100).toFixed(2)}`;
}

export const TAX_QUOTE = 'Tax included';
export const AGE_QUOTE = 'Ages 1 to 5 years';
