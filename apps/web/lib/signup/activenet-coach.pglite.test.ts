import { type RunAgentArgs, invokeTool } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findReplyNotJudged } from '~/lib/channel/coach/find-reasoning-judge';
import { type ChannelCoachPorts, channelCoachRuntime } from '~/lib/channel/coach/runtime';
import type { ChannelTurn } from '~/lib/channel/router/coach-runtime';
import { loadCronSkill } from '~/lib/cron/skill';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { type ActiveNetFetch, readActiveNetActivity } from './activenet-detail';
import { OFFER_SIGNUP_TOOL, offerSignupTool } from './offer-tool';
import { echoOfferWriter } from './test-models';

/**
 * A parent pastes an ActiveNet activity page. The coach calls `offer_signup`
 * without inventing sessions. The page's REST documents fill the offer.
 * The model's choice of tool is the capability eval's job (rule #8). This
 * scripts that call and asserts the read and the row.
 */

const NOW = new Date('2026-12-13T08:07:00.000Z');
const PAGE = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/207168';
const ASKS = `Can you sign Leo up for this? ${PAGE}`;

const DETAIL = {
  body: {
    detail: {
      activity_name: 'Clinic: Soccer',
      first_date: '2027-03-17',
      last_date: '2027-03-31',
      space_status: '7 openings remaining',
      age_min_year: 6,
      age_min_month: 0,
      age_min_week: 0,
      age_max_year: 9,
      age_max_month: 0,
      age_max_week: 0,
      age_description: 'Age at least 6 yrs but less than 9 yrs',
      withdrawal_policy:
        'All withdrawals will have a $14.13 administration fee and will be prorated from the date of the request per person, per activity.',
    },
  },
};
const DATES = {
  body: {
    meeting_and_registration_dates: {
      activity_patterns: [
        {
          beginning_date: '2027-03-17',
          ending_date: '2027-03-31',
          pattern_dates: [{ weekdays: 'Wed', starting_time: '16:30:00', ending_time: '17:30:00' }],
        },
      ],
      enrollment_datetimes: [{ first_daytime_internet: '2026-12-09 07:00:00' }],
    },
  },
};
const PRICE = { body: { estimateprice: { estimate_price: '$22.08', free: false } } };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function soccerFetch(): { fetchPage: ActiveNetFetch; urls: string[] } {
  const urls: string[] = [];
  const fetchPage: ActiveNetFetch = async (url) => {
    urls.push(url);
    if (url.includes('/meetingandregistrationdates/')) return jsonResponse(DATES);
    if (url.includes('/estimateprice/')) return jsonResponse(PRICE);
    if (url.includes('/rest/activity/detail/')) return jsonResponse(DETAIL);
    return jsonResponse('missing', 404);
  };
  return { fetchPage, urls };
}

describe('a pasted ActiveNet link through the coach', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.close();
  });
  beforeEach(() => {
    vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads the activity and the offer states the price from the documents', async () => {
    vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
    vi.stubEnv('REGISTRATION_PLAN_RUN_ENABLED', 'true');
    const seeded = await seedFamily(db.database, 'ActiveNet Coach');
    const childId = await seedChild(db.database, seeded.familyId, 'Leo', 84, undefined, NOW);
    await db.database
      .update(schema.children)
      .set({ dateOfBirth: '2020-09-20' })
      .where(eq(schema.children.id, childId));
    const { fetchPage, urls } = soccerFetch();
    const pageUrls: string[] = [];
    const addendum = await loadCronSkill('coach-signup-offer');
    const seen: RunAgentArgs[] = [];
    const ports: ChannelCoachPorts = {
      loadSkill: async () => ({
        ...addendum,
        meta: { ...addendum.meta, tools: [OFFER_SIGNUP_TOOL] },
      }),
      loadTranscript: async () => [],
      loadContext: async (input) =>
        ({
          question: input.question,
          transcript: input.transcript,
          memoryFacts: [],
          location: { city: null, province: null, country: 'Canada' },
        }) as never,
      loadChildren: async () => [],
      loadRegistrationWindows: async () => [],
      loadHealthPlace: async () => null,
      buildTools: (
        _turn,
        _onDraft,
        _onOffer,
        _onShare,
        _onPromise,
        _onWatch,
        _offered,
        _onGmail,
        _onUndo,
        _country,
        onSignupOffer,
      ) => [
        offerSignupTool({
          database: db.database,
          familyId: seeded.familyId,
          parentUserId: seeded.parentUserId,
          now: NOW,
          parentWords: ASKS,
          optOutUnread: false,
          audience: 'direct',
          linksThisTurn: () => [],
          writer: echoOfferWriter(),
          planWriter: {
            write: async (facts) => {
              const unread = facts.terms?.unread ?? [];
              if (unread.includes('page')) {
                return "I couldn't read the page details, including the price, refund policy, age fit, or whether a prerequisite is needed, so I'll stop at checkout so you can finish.";
              }
              const name = facts.childFirstName ?? 'Leo';
              const cents = facts.terms?.rates?.[0]?.cents;
              const price = cents === undefined ? '' : `$${(cents / 100).toFixed(2)}`;
              const session = facts.sessions[0]?.label ?? '';
              const refund = facts.terms?.refund
                ? 'Withdrawals are prorated from the date you ask, less a fee.'
                : '';
              const age =
                facts.terms?.ageFit === 'in_band'
                  ? `${name} fits the ages.`
                  : unread.includes('age')
                    ? "I couldn't confirm the age fit, so I'll stop at checkout so you can finish."
                    : '';
              const required = facts.terms?.prerequisite.required;
              const prerequisite =
                required === 'no'
                  ? "There's no prerequisite."
                  : required === 'yes'
                    ? "This class needs something first, so I'll stop at checkout so you can finish."
                    : unread.includes('prerequisite')
                      ? "I couldn't confirm whether a prerequisite is needed, so I'll stop at checkout so you can finish."
                      : '';
              const lines = [
                `Clinic: Soccer for ${name} is open now: ${session}. ${price}.`,
                refund,
                age,
                prerequisite,
              ];
              return lines.filter((line) => line.trim()).join(' ');
            },
          },
          termsDeps: {
            fetchBody: async (url) => {
              pageUrls.push(url);
              if (!url.includes('locale=')) {
                return { outcome: 'redirected', location: `${PAGE}?locale=en-US` };
              }
              return {
                outcome: 'fetched',
                body: Buffer.from(
                  '<html><head><title>Toronto Registration and Booking</title></head></html>',
                ),
              };
            },
            activeNetFetch: fetchPage,
            preflightReader: {
              read: async () => {
                throw new Error('the shell is not a page read');
              },
            },
          },
          onRecorded: onSignupOffer,
          readActiveNetDetail: (pageUrl) => readActiveNetActivity(pageUrl, fetchPage),
        }),
      ],
      nearbySaid: async () => null,
      guardDeps: { writeAudit: async () => {} },
      client: () => ({ messages: {} }) as never,
      readFindTurn: async () => ({ findTurn: false, reason: 'not_find' }),
      judgeFindReply: findReplyNotJudged,
      runAgent: async (args) => {
        seen.push(args);
        const tool = args.tools.find((item) => item.name === OFFER_SIGNUP_TOOL);
        if (!tool) throw new Error('offer_signup was not on the turn');
        await invokeTool(
          tool,
          {
            child: 'Leo',
            activity: 'this',
            source: 'chat',
            registrationUrl: PAGE,
            evidence: 'Can you sign Leo up for this?',
            approvedPriceCents: null,
          },
          args.toolContext,
          args.guardDeps,
        );
        return {
          answer: 'Want me to sign Leo up?',
          steps: 2,
          hitMaxSteps: false,
          truncatedRetries: 0,
          truncated: false,
          usage: {
            promptTokens: 10,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
            completionTokens: 10,
          },
        };
      },
      recordRun: async () => {},
      now: () => NOW,
    };

    const turn: ChannelTurn = {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      conversationId: '33333333-3333-4333-8333-333333333333',
      body: ASKS,
      now: NOW,
      standingQuestions: [],
      audience: 'direct',
    };
    const result = await channelCoachRuntime(ports).respond(turn, []);

    expect(seen[0]?.skill.instructions).toContain('activecommunities.com');
    expect(seen[0]?.skill.instructions).toContain('omit `sessions`');
    expect(urls.some((url) => url.endsWith('/rest/activity/detail/207168?locale=en-US'))).toBe(
      true,
    );
    expect(result.signupOffers).toHaveLength(1);
    const offer = result.signupOffers?.[0];
    expect(offer?.text).toContain('$22.08');
    expect(offer?.text).toContain('Wed 4:30-5:30pm, Mar 17-31');
    expect(offer?.text).toContain('prorated');
    expect(offer?.text).toContain('Leo fits the ages.');
    expect(offer?.text).toContain("There's no prerequisite.");
    expect(offer?.text).not.toMatch(/couldn't read the page details/i);
    expect(offer?.text).not.toMatch(/Hale (?:will|could)/);
    expect(pageUrls).toEqual([PAGE, `${PAGE}?locale=en-US`]);
    const rows = await db.database
      .select({
        id: schema.authorizedSignupOffers.id,
        activityLabel: schema.authorizedSignupOffers.activityLabel,
        sessions: schema.authorizedSignupOffers.sessions,
        approvedPriceCents: schema.authorizedSignupOffers.approvedPriceCents,
        registrationUrl: schema.authorizedSignupOffers.registrationUrl,
      })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.activityLabel).toBe('Clinic: Soccer');
    expect(rows[0]?.approvedPriceCents).toBeNull();
    expect(rows[0]?.registrationUrl).toBe(PAGE);
    expect(rows[0]?.sessions[0]).toMatchObject({
      label: 'Wed 4:30-5:30pm, Mar 17-31',
      full: false,
      priceCents: null,
    });
    const offerId = rows[0]?.id;
    if (!offerId) throw new Error('offer row missing');
    const [terms] = await db.database
      .select({ shown: schema.authorizedSignupTerms.shown })
      .from(schema.authorizedSignupTerms)
      .where(eq(schema.authorizedSignupTerms.offerId, offerId));
    expect(terms?.shown.read).toBe('page_text');
    expect(terms?.shown.age.fit).toBe('in_band');
    expect(terms?.shown.prerequisite).toEqual({ required: 'no', quote: null });
    expect(terms?.shown.sessions[0]?.rates).toEqual([{ rate: 'flat', cents: 2208 }]);
    expect(terms?.shown.refund?.quote).toContain('prorated');
  });

  it.each([
    ['2022-01-01', 'ActiveNet Too Young'],
    ['2016-01-01', 'ActiveNet Too Old'],
  ])(
    'does not offer a signup when the child born %s is outside the ages',
    async (dateOfBirth, family) => {
      vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', 'true');
      vi.stubEnv('REGISTRATION_PLAN_RUN_ENABLED', 'true');
      const seeded = await seedFamily(db.database, family);
      const childId = await seedChild(db.database, seeded.familyId, 'Leo', 48, undefined, NOW);
      await db.database
        .update(schema.children)
        .set({ dateOfBirth })
        .where(eq(schema.children.id, childId));
      const { fetchPage } = soccerFetch();
      const result = (await invokeTool(
        offerSignupTool({
          database: db.database,
          familyId: seeded.familyId,
          parentUserId: seeded.parentUserId,
          now: NOW,
          parentWords: ASKS,
          optOutUnread: false,
          audience: 'direct',
          linksThisTurn: () => [],
          writer: echoOfferWriter(),
          planWriter: {
            write: async () => {
              throw new Error('an age that does not fit is not an offer');
            },
          },
          termsDeps: {
            fetchBody: async () => ({
              outcome: 'fetched',
              body: Buffer.from('<html><head><title>Toronto</title></head></html>'),
            }),
            activeNetFetch: fetchPage,
            preflightReader: {
              read: async () => {
                throw new Error('the shell is not a page read');
              },
            },
          },
          onRecorded: () => {},
          readActiveNetDetail: (pageUrl) => readActiveNetActivity(pageUrl, fetchPage),
        }),
        {
          child: 'Leo',
          activity: 'this',
          source: 'chat',
          registrationUrl: PAGE,
          evidence: 'Can you sign Leo up for this?',
          approvedPriceCents: null,
        },
        { familyId: seeded.familyId, actor: seeded.parentUserId },
        { writeAudit: async () => {} },
      )) as { recorded: boolean; reason?: string };

      expect(result).toMatchObject({ recorded: false, reason: 'age_outside_band' });
      const rows = await db.database
        .select({ id: schema.authorizedSignupOffers.id })
        .from(schema.authorizedSignupOffers)
        .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));
      expect(rows).toEqual([]);
    },
  );

  it('records nothing when the activity page does not load, even if the model invented sessions', async () => {
    const seeded = await seedFamily(db.database, 'ActiveNet Unread');
    await seedChild(db.database, seeded.familyId, 'Leo', 96, undefined, NOW);
    const result = (await invokeTool(
      offerSignupTool({
        database: db.database,
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        now: NOW,
        parentWords: ASKS,
        optOutUnread: false,
        audience: 'direct',
        linksThisTurn: () => [],
        writer: echoOfferWriter(),
        onRecorded: () => {},
        readActiveNetDetail: async () => null,
      }),
      {
        child: 'Leo',
        activity: 'Clinic: Soccer',
        source: 'chat',
        registrationUrl: PAGE,
        evidence: 'Can you sign Leo up for this?',
        approvedPriceCents: 1,
        sessions: [
          {
            id: 'invented',
            label: 'Invented Tuesday',
            startsAt: '2027-03-16T16:30:00.000Z',
            endsAt: '2027-03-16T17:30:00.000Z',
            full: false,
            priceCents: 1,
          },
        ],
      },
      { familyId: seeded.familyId, actor: seeded.parentUserId },
      { writeAudit: async () => {} },
    )) as { recorded: boolean; reason?: string };

    expect(result).toEqual({ recorded: false, reason: 'page_unread' });
    const rows = await db.database
      .select({ id: schema.authorizedSignupOffers.id })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));
    expect(rows).toEqual([]);
  });

  it('still requires sessions for a page that is not ActiveNet', async () => {
    const seeded = await seedFamily(db.database, 'Not ActiveNet');
    await seedChild(db.database, seeded.familyId, 'Leo', 96, undefined, NOW);
    const href = 'https://harbor-rec.example/register';
    let reads = 0;
    const result = (await invokeTool(
      offerSignupTool({
        database: db.database,
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        now: NOW,
        parentWords: `Can you sign Leo up for this? ${href}`,
        optOutUnread: false,
        audience: 'direct',
        linksThisTurn: () => [],
        writer: echoOfferWriter(),
        onRecorded: () => {},
        readActiveNetDetail: async () => {
          reads += 1;
          return null;
        },
      }),
      {
        child: 'Leo',
        activity: 'Parent and Tot Swim',
        source: 'chat',
        registrationUrl: href,
        evidence: 'Can you sign Leo up for this?',
        approvedPriceCents: null,
      },
      { familyId: seeded.familyId, actor: seeded.parentUserId },
      { writeAudit: async () => {} },
    )) as { recorded: boolean; reason?: string };

    expect(result).toEqual({ recorded: false, reason: 'sessions' });
    expect(reads).toBe(0);
  });
});
