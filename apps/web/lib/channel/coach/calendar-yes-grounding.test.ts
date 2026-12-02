import type { RunAgentArgs, Skill } from '@hale/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelTurn } from '~/lib/channel/router/coach-runtime';
import {
  CONNECT_CALENDAR_BY_TEXTING,
  type CalendarYesRead,
  calendarConnection,
  calendarYesFact,
} from './calendar-yes-grounding';
import { findReplyNotJudged } from './find-reasoning-judge';
import { type ChannelCoachPorts, channelCoachRuntime } from './runtime';

/**
 * VIL-889 · the yes path is told the truth before it writes.
 *
 * What is asserted is the fact handed to the model, and that it is absent when
 * inbound photo dates are dark. The reply a parent reads is still the model's.
 * These tests do not script that sentence (rule #8).
 */

const FAMILY = '11111111-1111-4111-8111-111111111111';
const PARENT = '22222222-2222-4222-8222-222222222222';
const CONVERSATION = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-02T00:48:24.000Z');

const SKILL: Skill = {
  meta: { name: 'coach-channel-sms', whenToUse: 'x', task: 'converse', tools: [] },
  instructions: 'be terse',
};

const NOT_CONNECTED = {
  written: false,
  calendar: 'not_connected',
  connectByTexting: CONNECT_CALENDAR_BY_TEXTING,
} as const;

function turn(audience: ChannelTurn['audience'] = 'direct'): ChannelTurn {
  return {
    familyId: FAMILY,
    parentUserId: PARENT,
    conversationId: CONVERSATION,
    body: 'yes',
    now: NOW,
    standingQuestions: ['add to your calendar'],
    audience,
  };
}

function ports(overrides: Partial<ChannelCoachPorts> = {}) {
  const base: ChannelCoachPorts = {
    loadSkill: async () => SKILL,
    loadTranscript: async () => [
      { role: 'assistant', content: 'Add the library special Wednesday?' },
    ],
    loadContext: async () =>
      ({
        memoryFacts: [],
        location: { city: null, province: null, country: 'Canada' },
      }) as never,
    loadChildren: async () => [],
    loadRegistrationWindows: async () => [],
    loadHealthPlace: async () => null,
    buildTools: () => [],
    nearbySaid: async () => null,
    guardDeps: { async writeAudit() {} },
    client: () => ({ messages: {} }) as never,
    readFindTurn: async () => ({ findTurn: false, reason: 'not_find' }),
    judgeFindReply: findReplyNotJudged,
    runAgent: async () => ({
      answer: 'Nothing is on a calendar yet.',
      steps: 1,
      hitMaxSteps: false,
      truncatedRetries: 0,
      truncated: false,
      usage: { promptTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 0, completionTokens: 1 },
    }),
    recordRun: async () => {},
    now: () => NOW,
    ...overrides,
  };
  return base;
}

function promptOf(args: RunAgentArgs): string {
  return [args.skill.instructions, ...(args.systemExtras ?? [])].join('\n\n');
}

describe('calendarYesFact', () => {
  it('with no private draft, there is nothing to tell the model', () => {
    expect(calendarYesFact({ privateDraftedAdds: 0, calendar: 'not_connected' })).toBeNull();
  });

  it('a drafted add and no calendar says nothing is written and a calendar can be connected', () => {
    expect(calendarYesFact({ privateDraftedAdds: 1, calendar: 'not_connected' })).toEqual(
      NOT_CONNECTED,
    );
  });

  it('a drafted add on a connected calendar is still unwritten, and does not offer a connect', () => {
    expect(calendarYesFact({ privateDraftedAdds: 2, calendar: 'connected' })).toEqual({
      written: false,
      calendar: 'connected',
    });
    expect(calendarYesFact({ privateDraftedAdds: 1, calendar: 'paused' })).toEqual({
      written: false,
      calendar: 'paused',
    });
  });

  it('reads a calendar the same way the week does', () => {
    expect(calendarConnection([])).toBe('not_connected');
    expect(calendarConnection(['revoked', 'expired', 'connecting'])).toBe('not_connected');
    expect(calendarConnection(['error'])).toBe('paused');
    expect(calendarConnection(['error', 'active'])).toBe('connected');
  });
});

describe('the yes path tells the model before it writes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('with photo dates dark, the turn is not read and the prompt is unchanged', async () => {
    const loadCalendarYesGrounding = vi.fn(async (): Promise<CalendarYesRead> => {
      throw new Error('dark turns do not read this');
    });
    let seen: RunAgentArgs | undefined;
    await channelCoachRuntime(
      ports({
        photoDatesEnabled: () => false,
        loadCalendarYesGrounding,
        runAgent: async (args) => {
          seen = args;
          return ports().runAgent(args);
        },
      }),
    ).respond(turn(), []);

    expect(loadCalendarYesGrounding).not.toHaveBeenCalled();
    expect(seen?.context).not.toHaveProperty('calendarYes');
    expect(promptOf(seen as RunAgentArgs)).not.toContain('calendarYes');
  });

  it('with photo dates lit and no calendar, the first prompt carries the unwritten fact and the connect path', async () => {
    let seen: RunAgentArgs | undefined;
    await channelCoachRuntime(
      ports({
        photoDatesEnabled: () => true,
        loadCalendarYesGrounding: async () => ({ status: 'grounded', fact: NOT_CONNECTED }),
        runAgent: async (args) => {
          seen = args;
          return ports().runAgent(args);
        },
      }),
    ).respond(turn(), []);

    expect(seen?.context).toEqual(expect.objectContaining({ calendarYes: NOT_CONNECTED }));
    const prompt = promptOf(seen as RunAgentArgs);
    expect(prompt).toContain('`calendarYes`');
    expect(prompt).toContain('nothing is on a calendar yet');
    expect(prompt).toContain('Never say the occasion is scheduled');
  });

  it('with photo dates lit and a connected calendar, the fact says the add is still unwritten and offers no connect', async () => {
    let seen: RunAgentArgs | undefined;
    const fact = { written: false as const, calendar: 'connected' as const };
    await channelCoachRuntime(
      ports({
        photoDatesEnabled: () => true,
        loadCalendarYesGrounding: async () => ({ status: 'grounded', fact }),
        runAgent: async (args) => {
          seen = args;
          return ports().runAgent(args);
        },
      }),
    ).respond(turn(), []);

    expect(seen?.context).toEqual(expect.objectContaining({ calendarYes: fact }));
    expect(seen?.context).not.toHaveProperty('calendarYes.connectByTexting');
  });

  it('with photo dates lit and no drafted add, the key and the addendum stay off', async () => {
    let seen: RunAgentArgs | undefined;
    await channelCoachRuntime(
      ports({
        photoDatesEnabled: () => true,
        loadCalendarYesGrounding: async () => ({ status: 'none' }),
        runAgent: async (args) => {
          seen = args;
          return ports().runAgent(args);
        },
      }),
    ).respond(turn(), []);

    expect(seen?.context).not.toHaveProperty('calendarYes');
    expect(promptOf(seen as RunAgentArgs)).not.toContain('`calendarYes`');
  });

  it('a group turn is not told one parent calendar, even with the flag on', async () => {
    const loadCalendarYesGrounding = vi.fn(
      async (): Promise<CalendarYesRead> => ({
        status: 'grounded',
        fact: NOT_CONNECTED,
      }),
    );
    let seen: RunAgentArgs | undefined;
    await channelCoachRuntime(
      ports({
        photoDatesEnabled: () => true,
        loadCalendarYesGrounding,
        runAgent: async (args) => {
          seen = args;
          return ports().runAgent(args);
        },
      }),
    ).respond(turn('group'), []);

    expect(loadCalendarYesGrounding).not.toHaveBeenCalled();
    expect(seen?.context).not.toHaveProperty('calendarYes');
  });

  it('a failed read is named and is not treated as no draft waiting', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let seen: RunAgentArgs | undefined;
    await channelCoachRuntime(
      ports({
        photoDatesEnabled: () => true,
        loadCalendarYesGrounding: async () => ({
          status: 'unavailable',
          fault: 'QueryTimeoutError',
        }),
        runAgent: async (args) => {
          seen = args;
          return ports().runAgent(args);
        },
      }),
    ).respond(turn(), []);

    expect(seen?.context).not.toHaveProperty('calendarYes');
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ fault: 'QueryTimeoutError', reason: 'unavailable' }),
      'coach: calendar yes state unread',
    );
  });

  it('a missing reader, with the flag on, is named not_configured', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    await channelCoachRuntime(
      ports({
        photoDatesEnabled: () => true,
      }),
    ).respond(turn(), []);

    expect(info).toHaveBeenCalledWith(
      { reason: 'not_configured' },
      'coach: calendar yes state unread',
    );
  });
});
