import type { RegisteredTool, Skill } from '@hale/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelTurn } from '~/lib/channel/router/coach-runtime';
import { findReplyNotJudged } from './find-reasoning-judge';
import { groupScopedContext, groupScopedTools } from './group-privacy-scope';
import { type ChannelCoachPorts, channelCoachRuntime } from './runtime';

const NOW = new Date('2026-10-25T16:00:00.000Z');
const SECRET_FACT = 'Maya sees Dr. Patel about anxiety on Thursdays';
const INBOX_LINE = 'Re: Invoice #4411 from Little Fins Swim';

const PRIVATE_CONTEXT = {
  question: 'hale when is swim this week?',
  transcript: [{ role: 'user' as const, content: 'hale when is swim this week?' }],
  children: [{ id: 'c1', stage: 'school_age', name: 'Maya', ageMonths: 96, teenRedacted: false }],
  memoryFacts: [
    {
      childId: 'c1',
      factType: 'health',
      factKey: 'therapy',
      factValue: SECRET_FACT,
      confidence: 1,
    },
  ],
  recentEpisodes: [
    { childId: null, occurredAt: NOW.toISOString(), episodeType: 'email', summary: INBOX_LINE },
  ],
  memoryBrief: {
    status: 'ready',
    text: `${SECRET_FACT}. ${INBOX_LINE}`,
    asOf: null,
    digestFreshness: 'fresh',
  },
  sourceNote: { eyebrow: 'Email', body: INBOX_LINE, when: 'today' },
  location: { city: null, province: null, country: 'Canada' },
};

afterEach(() => vi.unstubAllEnvs());

describe('VIL-439 group privacy scope', () => {
  it('drops memory, inbox-derived episodes, the brief, the source note and provider watch', () => {
    const scoped = groupScopedContext({
      ...PRIVATE_CONTEXT,
      providerWatch: [{ provider: 'x' }],
      registrationDistrict: { district: 'Toronto and East York' },
      knownFinds: [
        { title: 'Gymnastics - Beginner', ref: 'link-4ea57c', providerItemId: '205038' },
      ],
    } as never) as Record<string, unknown>;
    const text = JSON.stringify(scoped);
    expect(text).not.toContain(SECRET_FACT);
    expect(text).not.toContain(INBOX_LINE);
    expect(scoped).not.toHaveProperty('providerWatch');
    expect(scoped).not.toHaveProperty('registrationDistrict');
    expect(scoped).not.toHaveProperty('knownFinds');
    expect(text).not.toContain('Toronto and East York');
    expect(text).not.toContain('205038');
    expect(scoped.sourceNote).toBeNull();
    // What the group already shares stays: this chat and the kids it talks about.
    expect(text).toContain('hale when is swim this week?');
    expect(text).toContain('Maya');
  });

  it('gives a group turn only the name off a contact card, never its numbers or email', () => {
    const scoped = groupScopedContext({
      ...PRIVATE_CONTEXT,
      arrivedContacts: [
        {
          name: 'Jane Smith',
          phones: [{ number: '+14165550100', e164: '+14165550100', label: 'cell' }],
          emails: [{ address: 'jane@example.com', label: null }],
          org: 'Riverside',
          place: 'Toronto, ON',
        },
      ],
    } as never) as Record<string, unknown>;
    expect(scoped.arrivedContacts).toEqual([{ name: 'Jane Smith' }]);
    expect((scoped.arrivedContacts as unknown[])[0]).not.toHaveProperty('phones');
    expect(scoped.arrivedContactsGroupNameOnly).toBe(true);
    const text = JSON.stringify(scoped);
    expect(text).not.toContain('5550100');
    expect(text).not.toContain('jane@example.com');
    expect(text).not.toContain('Riverside');
  });

  it('leaves a 1:1-shaped context without contacts unchanged in shape', () => {
    const scoped = groupScopedContext(PRIVATE_CONTEXT as never) as Record<string, unknown>;
    expect(scoped).not.toHaveProperty('arrivedContacts');
  });

  describe('in the runtime', () => {
    const SKILL: Skill = {
      meta: { name: 'coach-channel-sms', whenToUse: 'x', task: 'converse', tools: [] },
      instructions: 'be terse',
    };
    function turn(audience: 'group' | 'direct'): ChannelTurn {
      return {
        familyId: '11111111-1111-4111-8111-111111111111',
        parentUserId: '22222222-2222-4222-8222-222222222222',
        conversationId: '33333333-3333-4333-8333-333333333333',
        body: PRIVATE_CONTEXT.question,
        now: NOW,
        standingQuestions: [],
        audience,
      };
    }
    function ports(seen: string[]): ChannelCoachPorts {
      return {
        loadSkill: async () => SKILL,
        loadTranscript: async () => PRIVATE_CONTEXT.transcript,
        loadContext: async () => PRIVATE_CONTEXT as never,
        loadChildren: async () => [],
        loadRegistrationWindows: async () => [],
        loadHealthPlace: async () => null,
        buildTools: () => [] as RegisteredTool[],
        nearbySaid: async () => null,
        guardDeps: { async writeAudit() {} },
        client: () => ({ messages: {} }) as never,
        readFindTurn: async () => ({ findTurn: false, reason: 'not_find' }),
        judgeFindReply: findReplyNotJudged,
        runAgent: async (args) => {
          seen.push(JSON.stringify(args.context));
          return {
            answer: 'Swim is Tuesday at 4:30.',
            steps: 1,
            hitMaxSteps: false,
            truncatedRetries: 0,
            truncated: false,
            usage: {
              promptTokens: 1,
              cacheCreationTokens: 0,
              cacheReadTokens: 0,
              completionTokens: 1,
            },
          };
        },
        recordRun: async () => {},
        now: () => NOW,
      };
    }

    it('a group turn never hands private context to the model, with no flag set', async () => {
      const seen: string[] = [];
      await channelCoachRuntime(ports(seen)).respond(turn('group'), []);
      expect(seen[0]).not.toContain(SECRET_FACT);
      expect(seen[0]).not.toContain(INBOX_LINE);
    });

    it('a 1:1 turn is untouched', async () => {
      const seen: string[] = [];
      await channelCoachRuntime(ports(seen)).respond(turn('direct'), []);
      expect(seen[0]).toContain(SECRET_FACT);
    });

    it('a group turn gets no registration windows; a 1:1 turn keeps them', async () => {
      const WINDOW = {
        town: 'Riverside',
        programs: 'Winter swim lessons',
        opensFor: 'Dec 1, 7:00 a.m.',
        residentsFirst: false,
        generalOpens: null,
        ageApproximate: false,
        watching: false,
      };
      const contexts = async (audience: 'group' | 'direct') => {
        const seen: string[] = [];
        await channelCoachRuntime({
          ...ports(seen),
          loadRegistrationWindows: async () => [WINDOW] as never,
        }).respond(turn(audience), []);
        return JSON.parse(seen[0] as string) as { registrationWindows: unknown[] };
      };
      expect((await contexts('group')).registrationWindows).toEqual([]);
      // Positive control: the same window reaches the parent's own 1:1 turn.
      expect((await contexts('direct')).registrationWindows).toEqual([WINDOW]);
    });

    it('every group flag off: a group turn is still scoped', async () => {
      for (const flag of [
        'GROUP_PRIVACY_SCOPE_ENABLED',
        'LINQ_GROUP_ONBOARDING_V2_ENABLED',
        'LINQ_GROUP_TURN_AI_ENABLED',
      ]) {
        vi.stubEnv(flag, '');
      }
      const seen: string[] = [];
      await channelCoachRuntime(ports(seen)).respond(turn('group'), []);
      expect(seen[0]).not.toContain(SECRET_FACT);
      expect(seen[0]).not.toContain(INBOX_LINE);
    });
  });
});

describe('VIL-439 2/2 busy-only week in a group', () => {
  const WEEK = {
    weekStart: '2026-10-26',
    events: [
      { kind: 'event', eventId: 'e1', what: 'Maya swim', when: 'Tue 4:30pm', where: 'Y' },
      {
        kind: 'calendar',
        what: 'Maya therapy - Dr. Patel',
        when: 'Thu 3pm',
        until: 'Thu 4pm',
        allDay: false,
      },
      { kind: 'busy', when: 'Fri 9am', until: 'Fri 10am', allDay: false },
    ],
    mail: {
      sync: 'connected',
      note: null,
      processedCount: 41,
      since: '2026-09-01',
      items: [{ kind: 'activity', what: 'Invoice from Little Fins', when: 'Sat', where: null }],
    },
  };

  it('turns connected-calendar titles into busy blocks and drops mail items', async () => {
    const { groupSafeWeek } = await import('./group-privacy-scope');
    const safe = groupSafeWeek(WEEK);
    const text = JSON.stringify(safe);
    expect(text).not.toContain('Dr. Patel');
    expect(text).not.toContain('Little Fins');
    expect(safe.events[1]).toEqual({
      kind: 'busy',
      when: 'Thu 3pm',
      until: 'Thu 4pm',
      allDay: false,
    });
    // The household's own plan stays, and the model still knows mail is connected.
    expect(text).toContain('Maya swim');
    expect(safe.mail.sync).toBe('connected');
  });

  it('wraps only lookup_week', async () => {
    const { groupScopedTools } = await import('./group-privacy-scope');
    const other = { name: 'propose_calendar_add', handler: async () => 'untouched' };
    const week = { name: 'lookup_week', handler: async () => WEEK };
    const [wrappedWeek, wrappedOther] = groupScopedTools([week, other]);
    expect(wrappedOther).toBe(other);
    expect(JSON.stringify(await wrappedWeek?.handler())).not.toContain('Dr. Patel');
  });
});

describe('VIL-439 review: group tools and group history', () => {
  it('a group tool set has no inbox, memory, 1:1 history or Gmail tools', async () => {
    const { groupScopedTools, GROUP_WITHHELD_TOOLS } = await import('./group-privacy-scope');
    const names = [
      'lookup_week',
      'propose_calendar_add',
      'prepare_gmail_draft',
      'read_recent_memory',
      'read_recent_conversations',
      'search_memory',
      'list_watch_targets',
      'search_village',
    ];
    const tools = names.map((name) => ({
      name,
      handler: async () => ({ events: [], mail: { items: [] } }),
    }));
    const kept = groupScopedTools(tools).map((tool) => tool.name);
    expect(kept).toEqual(['lookup_week', 'propose_calendar_add', 'search_village']);
    for (const name of kept) expect(GROUP_WITHHELD_TOOLS.has(name)).toBe(false);
  });

  it('a group turn reads only that group thread, never a parent 1:1 thread', async () => {
    const { channelThreadNoteKey, channelGroupNoteKey, channelSmsNoteKey } = await import(
      '~/lib/coach/note-key'
    );
    const parentUserId = '22222222-2222-4222-8222-222222222222';
    expect(
      channelThreadNoteKey({ inGroup: true, channel: 'imessage', chatId: 'chat-g', parentUserId }),
    ).toBe(channelGroupNoteKey('chat-g'));
    expect(
      channelThreadNoteKey({ inGroup: false, channel: 'imessage', chatId: 'chat-g', parentUserId }),
    ).toBe(channelSmsNoteKey(parentUserId));
    // No chat id, or not iMessage: refused, never the sender's 1:1 thread.
    expect(
      channelThreadNoteKey({ inGroup: true, channel: 'imessage', chatId: null, parentUserId }),
    ).toBeNull();
    expect(
      channelThreadNoteKey({ inGroup: true, channel: 'sms', chatId: 'chat-g', parentUserId }),
    ).toBeNull();
    expect(
      channelThreadNoteKey({ inGroup: false, channel: 'sms', chatId: null, parentUserId }),
    ).toBe(channelSmsNoteKey(parentUserId));
  });

  it('the runtime hands a group turn the scoped tool list, with no flag set', async () => {
    const seenTools: string[][] = [];
    const tools = ['lookup_week', 'prepare_gmail_draft', 'read_recent_memory'].map((name) => ({
      name,
      handler: async () => ({ events: [], mail: { items: [] } }),
    }));
    await channelCoachRuntime({
      loadSkill: async () => ({
        meta: { name: 'coach-channel-sms', whenToUse: 'x', task: 'converse', tools: [] },
        instructions: 'x',
      }),
      loadTranscript: async () => [],
      loadContext: async () => PRIVATE_CONTEXT as never,
      loadChildren: async () => [],
      loadRegistrationWindows: async () => [],
      loadHealthPlace: async () => null,
      buildTools: () => tools as never,
      nearbySaid: async () => null,
      guardDeps: { async writeAudit() {} },
      client: () => ({ messages: {} }) as never,
      readFindTurn: async () => ({ findTurn: false, reason: 'not_find' }),
      judgeFindReply: findReplyNotJudged,
      runAgent: async (args) => {
        seenTools.push(args.tools.map((t) => t.name));
        return {
          answer: 'ok.',
          steps: 1,
          hitMaxSteps: false,
          truncatedRetries: 0,
          truncated: false,
          usage: {
            promptTokens: 1,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
            completionTokens: 1,
          },
        };
      },
      recordRun: async () => {},
      now: () => NOW,
    }).respond(
      {
        familyId: '11111111-1111-4111-8111-111111111111',
        parentUserId: '22222222-2222-4222-8222-222222222222',
        conversationId: '33333333-3333-4333-8333-333333333333',
        body: 'hale?',
        now: NOW,
        standingQuestions: [],
        audience: 'group',
      },
      [],
    );
    expect(seenTools[0]).toEqual(['lookup_week']);
  });
});

describe('groupScopedTools find_activities (VIL-518)', () => {
  it('strips the private family slice from a group find', async () => {
    const tool = {
      name: 'find_activities',
      handler: async () => ({ found: true, picks: [], family: { preferences: [{ key: 'x' }] } }),
    };
    const [scoped] = groupScopedTools([tool]);
    const result = (await scoped!.handler()) as Record<string, unknown>;
    expect(result).toEqual({ found: true, picks: [] });
    expect('family' in result).toBe(false);
  });
});
