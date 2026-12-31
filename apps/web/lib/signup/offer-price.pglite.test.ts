import { invokeTool } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { type ActiveNetFetch, readActiveNetActivity } from './activenet-detail';
import { offerSignupTool } from './offer-tool';
import type { PlanReplyFacts } from './plan/writer';
import type { PreflightReader } from './terms/read-page';

/**
 * Prod 2026-12-31: the offer tool recorded 6372 cents for City of Toronto Young
 * Artist, and the parent text said the price could not be found. The terms ask
 * re-reads the page and drops the tool price. A Toronto shell can print the
 * $54.90 non-resident surcharge, which is not this activity's fee.
 */

const NOW = new Date('2026-12-31T17:35:00.000Z');
const DETAIL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/219213';
const CATALOG =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/young-artist/219213?locale=en-US';
const SURCHARGE =
  'Anyone living outside of the city of Toronto who enrolls in an activity will pay a $54.90 non-resident surcharge for each activity at checkout.';
/** The Toronto shell prints the surcharge. This fixture does not carry a redux marker. */
const SHELL = `<html><head><title>Toronto Registration and Booking</title></head><body>Toronto Registration and Booking. ${SURCHARGE}</body></html>`;
const SESSION = {
  id: '219213-sat-0930',
  label: 'Sat 9:30-10:30am',
  startsAt: '2027-01-09T14:30:00.000Z',
  endsAt: '2027-01-09T15:30:00.000Z',
  full: false,
  priceCents: 6372,
};
const EMPTY_READ = {
  refund_quote: null,
  prerequisite_quote: null,
  prerequisite: 'none_stated' as const,
  age_band_quote: null,
  prices: [],
  tax_quote: null,
  tax: 'unknown' as const,
  currency_quote: null,
  currency: null,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function restFetch(price: unknown): ActiveNetFetch {
  return async (url) => {
    if (url.includes('/estimateprice/')) return jsonResponse(price);
    if (url.includes('/meetingandregistrationdates/')) {
      return jsonResponse({
        body: {
          meeting_and_registration_dates: {
            activity_patterns: [
              {
                beginning_date: '2027-01-09',
                ending_date: '2027-03-13',
                pattern_dates: [
                  { weekdays: 'Sat', starting_time: '09:30:00', ending_time: '10:30:00' },
                ],
              },
            ],
          },
        },
      });
    }
    if (url.includes('/rest/activity/detail/')) {
      return jsonResponse({
        body: {
          detail: {
            activity_id: 219213,
            activity_name: 'Young Artist',
            first_date: '2027-01-09',
            last_date: '2027-03-13',
            space_status: '7 openings remaining',
            age_min_year: 6,
            age_min_month: 0,
            age_max_year: 12,
            age_max_month: 0,
            age_description: 'Age at least 6 yrs but less than 13 yrs',
            prerequisite: 'not required',
          },
        },
      });
    }
    return jsonResponse('missing', 404);
  };
}

describe('Young Artist offer states a trusted price', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.close();
  });
  beforeEach(() => {
    vi.stubEnv('AUTHORIZED_SIGNUP_ENABLED', 'on');
    vi.stubEnv('REGISTRATION_PLAN_RUN_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
    vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function offer(input: {
    url: string;
    html?: string;
    restPrice?: unknown;
    sessions?: (typeof SESSION)[];
    approvedPriceCents?: number | null;
    reader?: PreflightReader;
    termsRestPrice?: unknown;
  }) {
    const seeded = await seedFamily(db.database);
    const childId = await seedChild(db.database, seeded.familyId, 'Ada', 90, undefined, NOW);
    await db.database
      .update(schema.children)
      .set({ dateOfBirth: '2018-06-15' })
      .where(eq(schema.children.id, childId));
    const written: PlanReplyFacts[] = [];
    const toolPrice =
      input.restPrice ?? { body: { estimateprice: { estimate_price: '$63.72', free: false } } };
    const fetchPage = restFetch(toolPrice);
    const termsFetch = restFetch(input.termsRestPrice ?? toolPrice);
    const parentWords = `Can you sign Ada up for Young Artist? ${input.url}`;
    const result = (await invokeTool(
      offerSignupTool({
        database: db.database,
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        now: NOW,
        parentWords,
        optOutUnread: false,
        audience: 'direct',
        linksThisTurn: () => [{ title: 'Young Artist', url: input.url }],
        planWriter: {
          write: async (facts) => {
            written.push(facts);
            return 'offer text';
          },
        },
        termsDeps: {
          fetchBody: async () => ({
            outcome: 'fetched',
            body: Buffer.from(input.html ?? SHELL),
          }),
          activeNetFetch: termsFetch,
          preflightReader: input.reader ?? { read: async () => EMPTY_READ },
        },
        readActiveNetDetail: (pageUrl) => readActiveNetActivity(pageUrl, fetchPage),
        onRecorded: () => {},
      }),
      {
        child: 'Ada',
        activity: 'Young Artist',
        source: 'chat',
        registrationUrl: input.url,
        evidence: 'Can you sign Ada up for Young Artist?',
        sessions: input.sessions,
        approvedPriceCents: input.approvedPriceCents ?? null,
      },
      { familyId: seeded.familyId, actor: seeded.parentUserId },
      { writeAudit: async () => {} },
    )) as { recorded: boolean; text?: string };
    return { result, written };
  }

  it('puts the tool price on the writer facts when the Toronto shell prints the surcharge', async () => {
    const { result, written } = await offer({ url: DETAIL });
    expect(result.recorded).toBe(true);
    expect(written[0]?.terms?.rates).toEqual([{ rate: 'flat', cents: 6372 }]);
    expect(written[0]?.terms?.unread).not.toContain('price');
  });

  it('puts the tool price on the writer facts for the catalog Young Artist page', async () => {
    const { result, written } = await offer({
      url: CATALOG,
      sessions: [SESSION],
      approvedPriceCents: 6372,
    });
    expect(result.recorded).toBe(true);
    expect(written[0]?.terms?.rates).toEqual([{ rate: 'flat', cents: 6372 }]);
    expect(written[0]?.terms?.unread).not.toContain('price');
  });

  it('puts the tool price on the writer facts when the terms REST read misses the fee', async () => {
    const { result, written } = await offer({
      url: DETAIL,
      termsRestPrice: { body: {} },
    });
    expect(result.recorded).toBe(true);
    expect(written[0]?.terms?.rates).toEqual([{ rate: 'flat', cents: 6372 }]);
    expect(written[0]?.terms?.unread).not.toContain('price');
  });
});
