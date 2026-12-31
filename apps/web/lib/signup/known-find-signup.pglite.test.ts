import { type RunAgentArgs, invokeTool } from '@hale/agent';
import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { linkRef } from '~/lib/channel/coach/activity-links';
import { findReplyNotJudged } from '~/lib/channel/coach/find-reasoning-judge';
import { loadKnownFinds } from '~/lib/channel/coach/known-finds';
import { type ChannelCoachPorts, channelCoachRuntime } from '~/lib/channel/coach/runtime';
import { createSession, saveSession } from '~/lib/channel/intake/session';
import type { ChannelTurn } from '~/lib/channel/router/coach-runtime';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { OFFER_SIGNUP_TOOL, offerSignupTool } from './offer-tool';
import { echoOfferWriter } from './test-models';

/**
 * VIL-977 item c. Intake found ActiveNet item 205038 and stored its catalog page.
 * After intake closed, the parent named that item and did not paste a link.
 * offer_signup must record from the held find ref. On old main the tool returns
 * url_not_this_turn, because linksThisTurn is empty and a ref is not a URL.
 */

const NOW = new Date('2026-12-30T13:27:09.000Z');
const PHONE = '+14375551230';
const CATALOG =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/gymnastics---beginner/205038?locale=en-US';
const DETAIL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/205038';
const PARENT =
  "Can you sign Ada up for City of Toronto's Gymnastics - Beginner class (item 205038, Tuesdays 6:45-7:45 PM starting Jan 5)?";

const FACTS = {
  name: 'Gymnastics - Beginner',
  sessions: [
    {
      id: '205038-tue-1845',
      label: 'Tue 6:45-7:45pm, Jan 5-Mar 2',
      startsAt: '2027-01-05T23:45:00.000Z',
      endsAt: '2027-01-06T00:45:00.000Z',
      full: false,
      priceCents: 6210,
    },
  ],
  priceCents: 6210,
  opensAt: null,
};

describe('a class Hale already found, named later without a pasted link', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.close();
  });
  beforeEach(() => {
    vi.stubEnv('REGISTRATION_PREFLIGHT_ENABLED', '');
    vi.stubEnv('COACH_KNOWN_FIND_SIGNUP_ENABLED', 'true');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function familyWithIntakeFind() {
    const seeded = await seedFamily(db.database);
    await seedChild(db.database, seeded.familyId, 'Ada', 78, undefined, NOW);
    const session = await createSession(db.database, {
      phoneE164: PHONE,
      state: 'awaiting_cold_start',
      sourceCode: null,
    });
    await saveSession(
      db.database,
      session,
      {
        familyId: seeded.familyId,
        userId: seeded.parentUserId,
        state: 'complete',
        closedAt: NOW,
        firstTouch: {
          language: 'en',
          place: null,
          locationRequest: null,
          coldStart: {
            step: 'follow',
            group: false,
            findBody: '',
            activity: 'gymnastics',
            day: 'tuesday',
            nameLineSent: true,
            signupDateKnown: false,
            signupAsked: true,
            calendarAsked: true,
            emailAsked: true,
            schoolMentioned: false,
            findPages: [
              {
                ref: linkRef(CATALOG),
                url: CATALOG,
                title: 'Gymnastics - Beginner',
              },
            ],
          },
        },
      },
      NOW,
    );
    return seeded;
  }

  it('loads the closed intake find with its provider item id', async () => {
    const seeded = await familyWithIntakeFind();
    const finds = await loadKnownFinds(db.database, seeded.familyId);
    expect(finds).toEqual([
      {
        title: 'Gymnastics - Beginner',
        url: CATALOG,
        ref: linkRef(CATALOG),
        providerItemId: '205038',
      },
    ]);
  });

  it('records the signup offer from the held find ref when the parent named the item', async () => {
    const seeded = await familyWithIntakeFind();
    const finds = await loadKnownFinds(db.database, seeded.familyId);
    const result = (await invokeTool(
      offerSignupTool({
        database: db.database,
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        now: NOW,
        parentWords: PARENT,
        optOutUnread: false,
        audience: 'direct',
        linksThisTurn: () => finds.map((find) => ({ title: find.title, url: find.url })),
        knownFindSignup: true,
        writer: echoOfferWriter(),
        readActiveNetDetail: async (pageUrl) => {
          expect(pageUrl).toBe(DETAIL);
          return FACTS;
        },
        onRecorded: () => {},
      }),
      {
        child: 'Ada',
        activity: 'Gymnastics - Beginner',
        source: 'chat',
        registrationUrl: linkRef(CATALOG),
        evidence: 'Gymnastics - Beginner',
        approvedPriceCents: null,
      },
      { familyId: seeded.familyId, actor: seeded.parentUserId },
      { writeAudit: async () => {} },
    )) as { recorded: boolean; reason?: string };

    expect(result).toMatchObject({ recorded: true });
    const rows = await db.database
      .select({
        activityLabel: schema.authorizedSignupOffers.activityLabel,
        registrationUrl: schema.authorizedSignupOffers.registrationUrl,
      })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));
    expect(rows).toEqual([{ activityLabel: 'Gymnastics - Beginner', registrationUrl: DETAIL }]);
  });

  it('records the same offer when the tool is handed the provider item id', async () => {
    const seeded = await familyWithIntakeFind();
    const finds = await loadKnownFinds(db.database, seeded.familyId);
    const result = (await invokeTool(
      offerSignupTool({
        database: db.database,
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        now: NOW,
        parentWords: PARENT,
        optOutUnread: false,
        audience: 'direct',
        linksThisTurn: () => finds.map((find) => ({ title: find.title, url: find.url })),
        knownFindSignup: true,
        writer: echoOfferWriter(),
        readActiveNetDetail: async () => FACTS,
        onRecorded: () => {},
      }),
      {
        child: 'Ada',
        activity: 'Gymnastics - Beginner',
        source: 'chat',
        registrationUrl: '205038',
        evidence: 'Gymnastics - Beginner',
        approvedPriceCents: null,
      },
      { familyId: seeded.familyId, actor: seeded.parentUserId },
      { writeAudit: async () => {} },
    )) as { recorded: boolean };
    expect(result.recorded).toBe(true);
  });

  it('still refuses a find ref while the known-find flag is off', async () => {
    vi.stubEnv('COACH_KNOWN_FIND_SIGNUP_ENABLED', '');
    const seeded = await familyWithIntakeFind();
    const result = (await invokeTool(
      offerSignupTool({
        database: db.database,
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        now: NOW,
        parentWords: PARENT,
        optOutUnread: false,
        audience: 'direct',
        linksThisTurn: () => [],
        writer: echoOfferWriter(),
        onRecorded: () => {},
      }),
      {
        child: 'Ada',
        activity: 'Gymnastics - Beginner',
        source: 'chat',
        registrationUrl: linkRef(CATALOG),
        evidence: 'Gymnastics - Beginner',
        approvedPriceCents: null,
      },
      { familyId: seeded.familyId, actor: seeded.parentUserId },
      { writeAudit: async () => {} },
    )) as { recorded: boolean; reason?: string };
    expect(result).toEqual({ recorded: false, reason: 'url_not_this_turn' });
  });

  it('puts the held find in coach context without the URL, and records signup from that ref', async () => {
    const seeded = await familyWithIntakeFind();
    const seen: RunAgentArgs[] = [];
    const ports: ChannelCoachPorts = {
      loadSkill: async () => ({
        meta: { name: 'coach-channel-sms', whenToUse: 'x', task: 'converse', tools: [] },
        instructions: 'be terse',
      }),
      loadTranscript: async () => [],
      loadContext: async (input) =>
        ({
          question: input.question,
          transcript: input.transcript,
          memoryFacts: [],
          location: { city: 'Toronto', province: 'ON', country: 'Canada' },
        }) as never,
      loadChildren: async () => [],
      loadRegistrationWindows: async () => [],
      loadHealthPlace: async () => null,
      loadKnownFinds: (familyId) => loadKnownFinds(db.database, familyId),
      buildTools: (turn, _d, _o, _s, _p, _w, _offered, _g, _u, _c, onSignupOffer) => [
        offerSignupTool({
          database: db.database,
          familyId: seeded.familyId,
          parentUserId: seeded.parentUserId,
          now: NOW,
          parentWords: PARENT,
          optOutUnread: false,
          audience: 'direct',
          linksThisTurn: () =>
            (turn.knownFinds ?? []).map((find) => ({ title: find.title, url: find.url })),
          knownFindSignup: turn.knownFindSignup === true,
          writer: echoOfferWriter(),
          readActiveNetDetail: async () => FACTS,
          onRecorded: onSignupOffer,
        }),
      ],
      nearbySaid: async () => null,
      guardDeps: { writeAudit: async () => {} },
      client: () => ({ messages: {} }) as never,
      readFindTurn: async () => ({ findTurn: false, reason: 'not_find' }),
      judgeFindReply: findReplyNotJudged,
      runAgent: async (args) => {
        seen.push(args);
        const known = (args.context as { knownFinds?: { ref: string }[] }).knownFinds;
        const tool = args.tools.find((item) => item.name === OFFER_SIGNUP_TOOL);
        if (!tool) throw new Error('offer_signup was not on the turn');
        await invokeTool(
          tool,
          {
            child: 'Ada',
            activity: 'Gymnastics - Beginner',
            source: 'chat',
            registrationUrl: known?.[0]?.ref ?? '',
            evidence: 'Gymnastics - Beginner',
            approvedPriceCents: null,
          },
          args.toolContext,
          args.guardDeps,
        );
        return {
          answer: 'Want me to sign Ada up?',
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
      body: PARENT,
      now: NOW,
      standingQuestions: [],
      audience: 'direct',
    };
    const result = await channelCoachRuntime(ports).respond(turn, []);
    expect(seen).toHaveLength(1);
    const known = (
      seen[0]?.context as { knownFinds?: { title: string; ref: string; providerItemId?: string }[] }
    ).knownFinds;
    expect(known).toEqual([
      {
        title: 'Gymnastics - Beginner',
        ref: linkRef(CATALOG),
        providerItemId: '205038',
      },
    ]);
    expect(JSON.stringify(known)).not.toContain('https://');
    expect((seen[0]?.systemExtras ?? []).join('\n')).toContain('knownFinds');
    expect(result.signupOffers).toHaveLength(1);
    const rows = await db.database
      .select({ registrationUrl: schema.authorizedSignupOffers.registrationUrl })
      .from(schema.authorizedSignupOffers)
      .where(eq(schema.authorizedSignupOffers.familyId, seeded.familyId));
    expect(rows).toEqual([{ registrationUrl: DETAIL }]);
  });

  it('keeps prior finds out of coach context while the flag is off', async () => {
    vi.stubEnv('COACH_KNOWN_FIND_SIGNUP_ENABLED', '');
    const seeded = await familyWithIntakeFind();
    const seen: RunAgentArgs[] = [];
    const ports: ChannelCoachPorts = {
      loadSkill: async () => ({
        meta: { name: 'coach-channel-sms', whenToUse: 'x', task: 'converse', tools: [] },
        instructions: 'be terse',
      }),
      loadTranscript: async () => [],
      loadContext: async (input) =>
        ({
          question: input.question,
          transcript: input.transcript,
          memoryFacts: [],
          location: { city: 'Toronto', province: 'ON', country: 'Canada' },
        }) as never,
      loadChildren: async () => [],
      loadRegistrationWindows: async () => [],
      loadHealthPlace: async () => null,
      loadKnownFinds: (familyId) => loadKnownFinds(db.database, familyId),
      buildTools: () => [],
      nearbySaid: async () => null,
      guardDeps: { writeAudit: async () => {} },
      client: () => ({ messages: {} }) as never,
      readFindTurn: async () => ({ findTurn: false, reason: 'not_find' }),
      judgeFindReply: findReplyNotJudged,
      runAgent: async (args) => {
        seen.push(args);
        return {
          answer: 'Which class?',
          steps: 1,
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
    await channelCoachRuntime(ports).respond(
      {
        familyId: seeded.familyId,
        parentUserId: seeded.parentUserId,
        conversationId: '33333333-3333-4333-8333-333333333333',
        body: PARENT,
        now: NOW,
        standingQuestions: [],
        audience: 'direct',
      },
      [],
    );
    expect(seen[0]?.context).not.toHaveProperty('knownFinds');
    expect((seen[0]?.systemExtras ?? []).join('\n')).not.toContain('knownFinds');
  });
});
