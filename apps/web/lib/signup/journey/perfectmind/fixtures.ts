/**
 * VIL-877 · harness pages shaped from public PerfectMind documents.
 * Not a registry and not parent copy. Production signup never imports this file.
 * The open seat on a class whose public page was closed is the harness, not a claim
 * that the live class is open. Issaquah is not a fixture: a public page said staff
 * review the account, and that behavior is a variant any tenant can show.
 */

export interface PortalPrice {
  name: string;
  cents: number;
  /** The page's own tax words. `Tax Included` binds no extra tax. */
  tax: 'No Tax' | 'Tax Included';
}

export interface PortalFixture {
  host: string;
  /** A leading all-digit tenant. Null when the platform root is the prefix. */
  tenant: string | null;
  section: 'Clients' | 'Contacts';
  landing: 'Class' | 'CoursesLandingPage';
  idParam: 'classId' | 'courseId';
  courseGuid: string;
  courseCode: string;
  widgetId: string;
  occurrenceDate: string | null;
  name: string;
  place: string;
  address: string;
  phone: string;
  postal: string;
  timeZone: string;
  currency: 'cad' | 'usd';
  childMonths: number;
  sessionStart: string;
  sessionEnd: string;
  sessionDate: string;
  sessionTime: string;
  minAge: number | null;
  maxAge: number | null;
  spots: number;
  prices: readonly PortalPrice[];
}

/** The vendor's public widget id, printed on every activity list. Not a secret. */
const WIDGET = '15f6af07-39c5-473e-b053-96653f77a406';

/**
 * Town of Milton, the Canadian proof. Public class page, read 2026-12:
 * Stick 'N Puck Family (10+ years), Sat 05/12/2026 17:15–18:05, Ice - Rink C,
 * Milton Sports Centre, 605 Santa Maria Blvd, Milton L9T 6J5, (905) 864-4132,
 * 19 spots, barcode 00136212. One fee is bound: Drop-in ages 6–12, $7.54, tax included.
 * Other public rates stay off the model so the page binds that one figure.
 */
export const MILTON: PortalFixture = {
  host: 'townofmilton.perfectmind.com',
  tenant: '23453',
  section: 'Clients',
  landing: 'Class',
  idParam: 'classId',
  courseGuid: 'ee095190-84e9-4974-aa0a-461986343b61',
  courseCode: '00136212',
  widgetId: WIDGET,
  occurrenceDate: '20261205',
  name: "Stick 'N Puck Family (10+ years)",
  place: 'Ice - Rink C, Milton Sports Centre',
  address: '605 Santa Maria Blvd, Milton L9T 6J5',
  phone: '(905) 864-4132',
  postal: 'L9T 6J5',
  timeZone: 'America/Toronto',
  currency: 'cad',
  childMonths: 126,
  sessionStart: '2026-12-05T17:15:00',
  sessionEnd: '2026-12-05T18:05:00',
  sessionDate: '2026-12-05',
  sessionTime: '17:15',
  minAge: 10,
  maxAge: null,
  spots: 19,
  prices: [{ name: 'Drop-in ages 6–12', cents: 754, tax: 'Tax Included' }],
};

/**
 * Calvert County, Maryland, the US proof. Public course page, read 2026-12:
 * Yin Yoga and Sound Bath Meditation, course 132508-A1, 9/29/24 1:00–2:00 pm,
 * age 16 to 99, registration closed, Registration Fee $25.00 No Tax and a required
 * Administration Fee $6.00 No Tax, Southern Community Center, 20 Appeal Lane, Lusby 20657,
 * (410) 535-7080. Two fees are not one rate, so the bound amount stays unstated.
 * The harness date is a later meeting of the same class. The live page was closed.
 */
export const CALVERT: PortalFixture = {
  host: 'calvertcounty.perfectmind.com',
  tenant: null,
  section: 'Contacts',
  landing: 'CoursesLandingPage',
  idParam: 'courseId',
  courseGuid: '28862518-59b8-4ca9-912f-0c43f546a214',
  courseCode: '132508-A1',
  widgetId: WIDGET,
  occurrenceDate: null,
  name: 'Yin Yoga and Sound Bath Meditation',
  place: 'Southern Community Center',
  address: '20 Appeal Lane, Lusby 20657',
  phone: '(410) 535-7080',
  postal: '20657',
  timeZone: 'America/New_York',
  currency: 'usd',
  childMonths: 192,
  sessionStart: '2027-09-29T13:00:00',
  sessionEnd: '2027-09-29T14:00:00',
  sessionDate: '2027-09-29',
  sessionTime: '13:00',
  minAge: 16,
  maxAge: 99,
  spots: 12,
  prices: [
    { name: 'Registration Fee', cents: 2500, tax: 'No Tax' },
    { name: 'Administration Fee', cents: 600, tax: 'No Tax' },
  ],
};

/**
 * Pearland, Texas, the alternate US path. Public course page, read 2026-12:
 * Float 'N Flick, course 00001723, 3/05/22 6:00–8:00 pm, registration closed,
 * Recreation Center & Natatorium, 4141 Bailey Road, Pearland 77584, 281-412-8900.
 * The public page printed no fee and no age, so the fixture invents neither.
 * The harness date is a later meeting. The live page was closed.
 */
export const PEARLAND: PortalFixture = {
  host: 'pearlandparksandrec.perfectmind.com',
  tenant: '25216',
  section: 'Clients',
  landing: 'CoursesLandingPage',
  idParam: 'courseId',
  courseGuid: 'aad3e801-fddd-4757-95ab-f5b101d47af6',
  courseCode: '00001723',
  widgetId: WIDGET,
  occurrenceDate: null,
  name: "Float 'N Flick",
  place: 'Recreation Center & Natatorium',
  address: '4141 Bailey Road, Pearland 77584',
  phone: '281-412-8900',
  postal: '77584',
  timeZone: 'America/Chicago',
  currency: 'usd',
  childMonths: 36,
  sessionStart: '2027-03-05T18:00:00',
  sessionEnd: '2027-03-05T20:00:00',
  sessionDate: '2027-03-05',
  sessionTime: '18:00',
  minAge: null,
  maxAge: null,
  spots: 8,
  prices: [],
};
