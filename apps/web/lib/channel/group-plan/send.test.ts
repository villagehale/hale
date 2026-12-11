import type { AgentClient } from '@hale/agent';
import type { Database } from '@hale/db';
import type { CalendarInviteReport, CalendarInviteRequest } from '@hale/worker/executor';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeGroupPlanReport } from './report';
import {
  type GroupPlan,
  type GroupPlanReportPorts,
  productionGroupPlanReportPorts,
  reportGroupPlan,
  withGroupPlanReport,
} from './send';

vi.mock('~/lib/cron/skill', () => ({
  loadCronSkill: vi.fn(async () => {
    throw new Error('skill file missing');
  }),
}));

/**
 * VIL-443 (T17) 2/2 — the decorator on the executor's invite port. Every way it ends is a
 * named outcome; a group plan never also gets the 1:1 links; nothing canned is ever sent.
 * The composer is a port here, so no model runs (rule #8: the skill is judged in the eval).
 */

const REQUEST: CalendarInviteRequest = { familyId: 'f1', familyEventId: 'e1', method: 'REQUEST' };
const LINK = 'https://app.villagehale.com/api/ics/event/e1.c2ln';
const PLAN: GroupPlan = {
  familyId: 'f1',
  familyEventId: 'e1',
  placedByActionId: 'a1',
  chatId: 'chat-1',
  contentClass: 'event_logistics',
  gateUserId: 'u-ana',
  change: 'added',
  dedupeKey: 'group_plan_calendar:e1:1',
  event: {
    title: 'Swim lesson',
    starts: 'Sat, Nov 7, 10:00 AM',
    ends: '11:00 AM',
    where: 'Riverside Y, 120 Main St, Toronto',
  },
  members: [
    { userId: 'u-ana', firstName: 'Ana' },
    { userId: 'u-sam', firstName: 'Sam' },
  ],
  reachedUserIds: ['u-ana'],
  language: 'en',
};
const MESSAGES = [
  'Swim is set for Saturday, 10 to 11, at the Riverside Y, 120 Main St.',
  `It is on Ana's calendar. Sam, add it here: ${LINK}`,
];

function ports(overrides: Partial<GroupPlanReportPorts> = {}): GroupPlanReportPorts {
  return {
    enabled: () => true,
    loadPlan: vi.fn(async () => PLAN),
    audience: vi.fn(async () => ({ allowed: true, reason: 'in_scope' }) as const),
    alreadySent: vi.fn(async () => false),
    gate: vi.fn(async () => ({ allowed: true, optOut: 'short' }) as const),
    mintLink: vi.fn(async () => LINK),
    compose: vi.fn(async () => MESSAGES),
    send: vi.fn(async () => 'sent' as const),
    unsent: vi.fn(async () => {}),
    hold: vi.fn(async () => {}),
    ...overrides,
  };
}

function innerSender() {
  return {
    send: vi.fn(async (): Promise<CalendarInviteReport> => ({ status: 'reported', parents: [] })),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('VIL-443 withGroupPlanReport', () => {
  it('is today’s 1:1 invite when the flag is off, without reading anything', async () => {
    const inner = innerSender();
    const p = ports({ enabled: () => false });
    expect(await withGroupPlanReport(inner, p).send(REQUEST)).toEqual({
      status: 'reported',
      parents: [],
    });
    expect(inner.send).toHaveBeenCalledWith(REQUEST);
    expect(p.loadPlan).not.toHaveBeenCalled();
  });

  it('is today’s 1:1 invite for a placement that is not a group plan', async () => {
    const inner = innerSender();
    const p = ports({ loadPlan: vi.fn(async () => null) });
    await withGroupPlanReport(inner, p).send(REQUEST);
    expect(inner.send).toHaveBeenCalledWith(REQUEST);
    expect(p.compose).not.toHaveBeenCalled();
  });

  it('reports a group plan to the group instead of 1:1, never both', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const inner = innerSender();
    const p = ports();
    expect(await withGroupPlanReport(inner, p).send(REQUEST)).toEqual({
      status: 'group_reported',
      outcome: 'sent',
    });
    expect(inner.send).not.toHaveBeenCalled();
    expect(p.audience).toHaveBeenCalledWith('chat-1', 'event_logistics');
    expect(p.send).toHaveBeenCalledWith(PLAN, MESSAGES, 'short');
  });

  for (const reason of [
    'group_roles_unconfirmed',
    'group_audience_empty',
    'group_audience_refused',
    'not_migrated',
  ] as const) {
    it(`gives its parents their own invites when the group may not hear it (${reason})`, async () => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      const inner = innerSender();
      const p = ports({ audience: vi.fn(async () => ({ allowed: false, reason }) as const) });
      expect(await withGroupPlanReport(inner, p).send(REQUEST)).toEqual({
        status: 'reported',
        parents: [],
        groupNotTold: `audience:${reason}`,
      });
      expect(inner.send).toHaveBeenCalledWith(REQUEST);
      expect(p.alreadySent).not.toHaveBeenCalled();
      expect(p.compose).not.toHaveBeenCalled();
      expect(p.send).not.toHaveBeenCalled();
    });
  }

  it('holds a night’s text for the group’s morning, and texts no parent 1:1 tonight', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const inner = innerSender();
    const p = ports({
      gate: vi.fn(async () => ({ allowed: false, reason: 'quiet_hours' }) as const),
    });
    expect(await withGroupPlanReport(inner, p).send(REQUEST)).toEqual({
      status: 'group_reported',
      outcome: 'held:quiet_hours',
    });
    expect(p.hold).toHaveBeenCalledWith(PLAN);
    expect(inner.send).not.toHaveBeenCalled();
    expect(p.compose).not.toHaveBeenCalled();
    expect(p.send).not.toHaveBeenCalled();
  });

  it('names a night hold it could not record, and texts no parent 1:1 tonight', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const inner = innerSender();
    const p = ports({
      gate: vi.fn(async () => ({ allowed: false, reason: 'quiet_hours' }) as const),
      hold: vi.fn(async () => Promise.reject(new Error('db'))),
    });
    expect(await withGroupPlanReport(inner, p).send(REQUEST)).toEqual({
      status: 'errored',
      message: 'group_plan_hold_unrecorded',
    });
    expect(inner.send).not.toHaveBeenCalled();
  });

  for (const reason of ['not_enrolled', 'opt_out_unread', 'no_watch_consent'] as const) {
    it(`gives its parents their own invites when the group text is held (${reason})`, async () => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      const inner = innerSender();
      const p = ports({ gate: vi.fn(async () => ({ allowed: false, reason }) as const) });
      expect(await withGroupPlanReport(inner, p).send(REQUEST)).toEqual({
        status: 'reported',
        parents: [],
        groupNotTold: `held:${reason}`,
      });
      expect(inner.send).toHaveBeenCalledWith(REQUEST);
      expect(p.send).not.toHaveBeenCalled();
      expect(p.hold).not.toHaveBeenCalled();
    });
  }

  it('gives its parents their own invites when the group text did not land', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const inner = innerSender();
    const p = ports({ send: vi.fn(async () => 'send_failed' as const) });
    expect(await withGroupPlanReport(inner, p).send(REQUEST)).toEqual({
      status: 'reported',
      parents: [],
      groupNotTold: 'send_failed',
    });
    expect(inner.send).toHaveBeenCalledWith(REQUEST);
  });

  it('sends nothing anywhere when the text cannot be written: no fallback for words', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const inner = innerSender();
    const p = ports({ compose: vi.fn(async () => null) });
    expect(await withGroupPlanReport(inner, p).send(REQUEST)).toEqual({
      status: 'group_reported',
      outcome: 'unwritten',
    });
    expect(inner.send).not.toHaveBeenCalled();
    expect(p.send).not.toHaveBeenCalled();
  });

  it('passes the parents’ sender report through when it is not a parents’ list', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const inner = {
      send: vi.fn(
        async (): Promise<CalendarInviteReport> => ({ status: 'errored', message: 'dispatch' }),
      ),
    };
    const p = ports({
      gate: vi.fn(async () => ({ allowed: false, reason: 'not_enrolled' }) as const),
    });
    expect(await withGroupPlanReport(inner, p).send(REQUEST)).toEqual({
      status: 'errored',
      message: 'dispatch',
    });
  });

  it('names an unreadable audience and sends nothing anywhere', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const inner = innerSender();
    const p = ports({ audience: vi.fn(async () => Promise.reject(new Error('db'))) });
    expect(await withGroupPlanReport(inner, p).send(REQUEST)).toEqual({
      status: 'errored',
      message: 'group_plan_unreadable',
    });
    expect(inner.send).not.toHaveBeenCalled();
    expect(p.send).not.toHaveBeenCalled();
  });

  it('names an unreadable placement and sends nothing anywhere', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const inner = innerSender();
    const p = ports({ loadPlan: vi.fn(async () => Promise.reject(new Error('db'))) });
    expect(await withGroupPlanReport(inner, p).send(REQUEST)).toEqual({
      status: 'errored',
      message: 'group_plan_unreadable',
    });
    expect(inner.send).not.toHaveBeenCalled();
    expect(p.send).not.toHaveBeenCalled();
  });
});

describe('VIL-443 reportGroupPlan', () => {
  it('hands the composer whose calendar it reached, who it is not on yet, and the link', async () => {
    const p = ports();
    expect(await reportGroupPlan(PLAN, p)).toBe('sent');
    expect(p.mintLink).toHaveBeenCalledWith('f1', 'e1');
    expect(p.compose).toHaveBeenCalledWith({
      change: 'added',
      event: PLAN.event,
      onCalendarOf: ['Ana'],
      notYet: ['Sam'],
      othersNotYet: 0,
      everyone: false,
      link: LINK,
      language: 'en',
    });
  });

  it('never sends twice for one revision', async () => {
    const p = ports({ alreadySent: vi.fn(async () => true) });
    expect(await reportGroupPlan(PLAN, p)).toBe('already_sent');
    expect(p.gate).not.toHaveBeenCalled();
    expect(p.compose).not.toHaveBeenCalled();
    expect(p.send).not.toHaveBeenCalled();
  });

  for (const reason of ['not_enrolled', 'quiet_hours', 'opt_out_unread'] as const) {
    it(`holds on ${reason}, before minting, composing or sending`, async () => {
      const p = ports({ gate: vi.fn(async () => ({ allowed: false, reason }) as const) });
      expect(await reportGroupPlan(PLAN, p)).toBe(`held:${reason}`);
      expect(p.mintLink).not.toHaveBeenCalled();
      expect(p.compose).not.toHaveBeenCalled();
      expect(p.send).not.toHaveBeenCalled();
    });
  }

  it('gates the primary parent at the injected clock', async () => {
    const now = new Date('2026-11-06T15:00:00.000Z');
    const p = ports({ now: () => now });
    await reportGroupPlan(PLAN, p);
    expect(p.gate).toHaveBeenCalledWith('f1', 'u-ana', now);
  });

  it('carries no link on a cancel and mints none', async () => {
    const off = ['Saturday swim is off.', 'If you added it, you can take it off your calendar.'];
    const p = ports({ compose: vi.fn(async () => off) });
    await reportGroupPlan({ ...PLAN, change: 'cancelled' }, p);
    expect(p.mintLink).not.toHaveBeenCalled();
    expect(p.compose).toHaveBeenCalledWith(
      expect.objectContaining({ change: 'cancelled', link: null, onCalendarOf: [], notYet: [] }),
    );
    expect(p.send).toHaveBeenCalledWith({ ...PLAN, change: 'cancelled' }, off, 'short');
  });

  it('sends nothing canned when the text cannot be written, and records it', async () => {
    for (const composed of [null, []]) {
      const p = ports({ compose: vi.fn(async () => composed) });
      expect(await reportGroupPlan(PLAN, p)).toBe('unwritten');
      expect(p.unsent).toHaveBeenCalledWith(PLAN);
      expect(p.send).not.toHaveBeenCalled();
    }
  });

  it('names a send that did not land', async () => {
    const p = ports({ send: vi.fn(async () => 'send_failed' as const) });
    expect(await reportGroupPlan(PLAN, p)).toBe('send_failed');
  });

  it('swallows a throw as a named outcome', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const p = ports({ mintLink: vi.fn(async () => Promise.reject(new Error('token'))) });
    expect(await reportGroupPlan(PLAN, p)).toBe('errored');
    expect(p.send).not.toHaveBeenCalled();
  });
});

describe('VIL-443 production ports', () => {
  it('reads nothing and leaves the 1:1 invite alone while the flag is off', async () => {
    vi.stubEnv('GROUP_PLAN_CALENDAR_REPORT_ENABLED', '');
    const inner = innerSender();
    const sender = withGroupPlanReport(inner, productionGroupPlanReportPorts({} as Database));
    expect(await sender.send(REQUEST)).toEqual({ status: 'reported', parents: [] });
    expect(inner.send).toHaveBeenCalledWith(REQUEST);
  });
});

describe('VIL-719 a group text the composer could not write', () => {
  function quietLogs() {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
  }

  it('policy on: a skill that will not load is unwritten, so #ops is paged and nothing goes out', async () => {
    vi.stubEnv('ASK_POLICY_TIERS_ENABLED', 'true');
    quietLogs();
    const inner = innerSender();
    const p = ports({ compose: (input) => composeGroupPlanReport({} as AgentClient, input) });
    expect(await withGroupPlanReport(inner, p).send(REQUEST)).toEqual({
      status: 'group_reported',
      outcome: 'unwritten',
    });
    expect(p.unsent).toHaveBeenCalledTimes(1);
    expect(p.unsent).toHaveBeenCalledWith(PLAN);
    expect(p.send).not.toHaveBeenCalled();
    expect(inner.send).not.toHaveBeenCalled();
  });

  it('policy on: a model client that cannot be built is unwritten too', async () => {
    vi.stubEnv('ASK_POLICY_TIERS_ENABLED', 'true');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', '');
    quietLogs();
    const p = ports({ compose: productionGroupPlanReportPorts({} as Database).compose });
    expect(await reportGroupPlan(PLAN, p)).toBe('unwritten');
    expect(p.unsent).toHaveBeenCalledWith(PLAN);
    expect(p.send).not.toHaveBeenCalled();
  });

  it('policy off: the same failure stays a named error and pages no one, as today', async () => {
    vi.stubEnv('ASK_POLICY_TIERS_ENABLED', 'false');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', '');
    quietLogs();
    const p = ports({ compose: productionGroupPlanReportPorts({} as Database).compose });
    expect(await reportGroupPlan(PLAN, p)).toBe('errored');
    expect(p.unsent).not.toHaveBeenCalled();
    expect(p.send).not.toHaveBeenCalled();
  });
});
