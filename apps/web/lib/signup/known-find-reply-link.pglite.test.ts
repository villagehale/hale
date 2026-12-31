import { type RunAgentArgs, invokeTool } from '@hale/agent';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { linkRef } from '~/lib/channel/coach/activity-links';
import { findReplyNotJudged } from '~/lib/channel/coach/find-reasoning-judge';
import { loadKnownFinds } from '~/lib/channel/coach/known-finds';
import { type ChannelCoachPorts, channelCoachRuntime } from '~/lib/channel/coach/runtime';
import { splitReplyBubbles } from '~/lib/channel/coach/reply';
import { createSession, saveSession } from '~/lib/channel/intake/session';
import { parentSmsOutboundViolations } from '~/lib/channel/parent-sms-outbound-guard.fixture';
import type { ChannelTurn } from '~/lib/channel/router/coach-runtime';
import { type TestDb, createTestDb, seedChild, seedFamily } from '~/lib/testing/pglite';
import { OFFER_SIGNUP_TOOL, offerSignupTool } from './offer-tool';
import { echoOfferWriter } from './test-models';

/**
 * A later coach turn cites a find Hale already holds. The model writes the
 * find's ref; the parent must get that page. offer_signup given the same ref
 * must read the held URL, never the ref string.
 *
 * Prod 2026-12-30: Ultra Swim 1 was held as the catalog page whose ref is
 * link-08f56a. offer_signup was called with that ref. The reply said the page
 * did not load and "Here's the link", and no URL followed.
 */

const NOW = new Date('2026-12-30T18:20:44.000Z');
const PHONE = '+14165550100';
/** Catalog page Hale stores for Toronto Ultra Swim 1. linkRef of this URL is link-08f56a. */
const CATALOG =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/ultra-swim-1/200752?locale=en-US';
const DETAIL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/200752';
const PARENT = "I'll register Ada for Ultra Swim 1 myself. Can you send the page?";
const REF = linkRef(CATALOG);

const FACTS = {
  name: 'Ultra Swim 1',
  sessions: [
    {
      id: '200752-mon-1700',
      label: 'Mon 5:00-5:30pm, Jan 4-Mar 8',
      startsAt: '2027-01-04T22:00:00.000Z',
      endsAt: '2027-01-04T22:30:00.000Z',
      full: false,
      priceCents: 10688,
    },
  ],
  priceCents: 10688,
  opensAt: null,
};

describe('a later coach turn citing a known find ref', () => {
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

  async function familyWithUltraSwimFind() {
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
            activity: 'swim',
            day: 'monday',
            nameLineSent: true,
            signupDateKnown: false,
            signupAsked: true,
            calendarAsked: true,
            emailAsked: true,
            schoolMentioned: false,
            findPages: [
              {
                ref: REF,
                url: CATALOG,
                title: 'Ultra Swim 1',
              },
            ],
          },
        },
      },
      NOW,
    );
    return seeded;
  }

  function turnFor(seeded: { familyId: string; parentUserId: string }): ChannelTurn {
    return {
      familyId: seeded.familyId,
      parentUserId: seeded.parentUserId,
      conversationId: '33333333-3333-4333-8333-333333333333',
      body: PARENT,
      now: NOW,
      standingQuestions: [],
      audience: 'direct',
    };
  }

  it('holds the Ultra Swim catalog page under the Prod find ref', async () => {
    expect(REF).toBe('link-08f56a');
    const seeded = await familyWithUltraSwimFind();
    const finds = await loadKnownFinds(db.database, seeded.familyId);
    expect(finds).toEqual([
      {
        title: 'Ultra Swim 1',
        url: CATALOG,
        ref: 'link-08f56a',
        providerItemId: '200752',
      },
    ]);
  });

  it('offer_signup given the known-find ref reads the held page, never the ref string', async () => {
    const seeded = await familyWithUltraSwimFind();
    const finds = await loadKnownFinds(db.database, seeded.familyId);
    const readUrls: string[] = [];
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
          readUrls.push(pageUrl);
          return null;
        },
        onRecorded: () => {},
      }),
      {
        child: 'Ada',
        activity: 'Ultra Swim 1',
        source: 'chat',
        registrationUrl: REF,
        evidence: 'Ultra Swim 1',
        approvedPriceCents: null,
      },
      { familyId: seeded.familyId, actor: seeded.parentUserId },
      { writeAudit: async () => {} },
    )) as { recorded: boolean; reason?: string };

    expect(readUrls).toEqual([DETAIL]);
    expect(readUrls).not.toContain(REF);
    expect(result).toEqual({ recorded: false, reason: 'page_unread' });
  });

  it('a reply that cites the earlier find ref sends that page, and offer_signup reads the URL', async () => {
    const seeded = await familyWithUltraSwimFind();
    const readUrls: string[] = [];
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
          readActiveNetDetail: async (pageUrl) => {
            readUrls.push(pageUrl);
            return null;
          },
          onRecorded: onSignupOffer,
        }),
      ],
      nearbySaid: async () => null,
      guardDeps: { writeAudit: async () => {} },
      client: () => ({ messages: {} }) as never,
      readFindTurn: async () => ({ findTurn: false, reason: 'not_find' }),
      judgeFindReply: findReplyNotJudged,
      runAgent: async (args: RunAgentArgs) => {
        const known = (args.context as { knownFinds?: { ref: string }[] }).knownFinds;
        const ref = known?.[0]?.ref ?? '';
        const tool = args.tools.find((item) => item.name === OFFER_SIGNUP_TOOL);
        if (!tool) throw new Error('offer_signup was not on the turn');
        await invokeTool(
          tool,
          {
            child: 'Ada',
            activity: 'Ultra Swim 1',
            source: 'chat',
            registrationUrl: ref,
            evidence: 'Ultra Swim 1',
            approvedPriceCents: null,
          },
          args.toolContext,
          args.guardDeps,
        );
        return {
          answer: `That Ultra Swim 1 page didn't load just now, so I couldn't start the sign-up. Here's the link if you want to try it directly. [${ref}]`,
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

    const result = await channelCoachRuntime(ports).respond(turnFor(seeded), []);
    expect(readUrls).toEqual([DETAIL]);
    expect(readUrls.join(' ')).not.toContain('link-');
    expect(result.reply).toContain(CATALOG);
    expect(result.reply).not.toMatch(/\[\s*link-[0-9a-f]{6}\s*\]/i);
    const bubbles = splitReplyBubbles(result.reply);
    expect(
      parentSmsOutboundViolations(bubbles.length > 0 ? bubbles : [result.reply], {
        urlOwnBubble: false,
      }),
    ).toEqual([]);
  });

  it('offer_signup still records when the held page reads', async () => {
    const seeded = await familyWithUltraSwimFind();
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
        activity: 'Ultra Swim 1',
        source: 'chat',
        registrationUrl: REF,
        evidence: 'Ultra Swim 1',
        approvedPriceCents: null,
      },
      { familyId: seeded.familyId, actor: seeded.parentUserId },
      { writeAudit: async () => {} },
    )) as { recorded: boolean };
    expect(result.recorded).toBe(true);
  });
});
