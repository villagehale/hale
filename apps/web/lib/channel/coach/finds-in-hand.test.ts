import { defineTool, invokeTool } from '@hale/agent';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FIND_BEFORE_PROMISE } from '~/lib/channel/reconcile/finds-in-hand';
import {
  emptyFindHandoff,
  findActivitiesReturnedAgeFit,
  householdRadarChildren,
  picksFitHousehold,
  villageReturnedAgeFit,
  wrapFindHandoffTools,
} from './finds-in-hand';

const NOW = new Date('2026-12-23T12:00:00.000Z');
const THREE = householdRadarChildren(
  [{ name: 'Zoe', gender: 'girl', dateOfBirth: '2023-12-23' }],
  NOW,
);

describe('age fit of finds already in hand', () => {
  it('keeps a pick whose ages include a 3-year-old', () => {
    expect(picksFitHousehold([{ name: 'Leisure Skate', ageFit: 'ages 1 to 5' }], THREE)).toBe(true);
  });

  it('drops a camp whose ages start at 6', () => {
    expect(picksFitHousehold([{ name: 'Dance Basics', ageFit: 'ages 6-13' }], THREE)).toBe(false);
  });
});

describe('wrapFindHandoffTools', () => {
  const guard = { async writeAudit() {} };

  function tools(state = emptyFindHandoff()) {
    const find = defineTool({
      name: 'find_activities',
      description: 'x',
      inputSchema: z.object({ subject: z.string() }),
      monetary: false,
      touchesChildContent: false,
      handler: async () => ({
        found: true as const,
        picks: [{ name: 'Dance: Creative Movement', ageFit: 'ages 3-6' }],
      }),
    });
    const village = defineTool({
      name: 'search_village',
      description: 'x',
      inputSchema: z.object({}),
      monetary: false,
      touchesChildContent: false,
      handler: async () => ({
        candidates: [{ title: 'CampTO Plus Dance Basics', summary: 'ages 6-13 — March 2027' }],
      }),
    });
    const promise = defineTool({
      name: 'promise_activity_followup',
      description: 'x',
      inputSchema: z.object({ subject: z.string() }),
      monetary: false,
      touchesChildContent: false,
      registersOnly: true,
      handler: async () => ({ promised: true as const }),
    });
    return {
      state,
      wrapped: wrapFindHandoffTools([find, village, promise], state, {
        findTurn: true,
        children: THREE,
      }),
    };
  }

  it('refuses a follow-up promise until find_activities has run when village picks miss the age', async () => {
    const { wrapped, state } = tools();
    const village = wrapped.find((tool) => tool.name === 'search_village');
    const promise = wrapped.find((tool) => tool.name === 'promise_activity_followup');
    if (!village || !promise) throw new Error('tools missing');
    await invokeTool(village, {}, { familyId: 'f', actor: 'p' }, guard);
    expect(villageReturnedAgeFit(state, THREE)).toBe(false);
    await expect(
      invokeTool(promise, { subject: 'ballet' }, { familyId: 'f', actor: 'p' }, guard),
    ).rejects.toThrow(FIND_BEFORE_PROMISE);
    expect(state.findActivitiesRan).toBe(false);
  });

  it('accepts the promise after find_activities has run', async () => {
    const { wrapped, state } = tools();
    const find = wrapped.find((tool) => tool.name === 'find_activities');
    const promise = wrapped.find((tool) => tool.name === 'promise_activity_followup');
    if (!find || !promise) throw new Error('tools missing');
    await invokeTool(find, { subject: 'ballet' }, { familyId: 'f', actor: 'p' }, guard);
    expect(state.findActivitiesRan).toBe(true);
    expect(findActivitiesReturnedAgeFit(state, THREE)).toBe(true);
    await expect(
      invokeTool(promise, { subject: 'ballet' }, { familyId: 'f', actor: 'p' }, guard),
    ).resolves.toEqual({ promised: true });
  });

  it('accepts the promise when village already returned a class that fits the age', async () => {
    const state = emptyFindHandoff();
    const village = defineTool({
      name: 'search_village',
      description: 'x',
      inputSchema: z.object({}),
      monetary: false,
      touchesChildContent: false,
      handler: async () => ({
        candidates: [{ title: 'Dance: Creative Movement', summary: 'ages 3-6 — Sundays 10am' }],
      }),
    });
    const promise = defineTool({
      name: 'promise_activity_followup',
      description: 'x',
      inputSchema: z.object({ subject: z.string() }),
      monetary: false,
      touchesChildContent: false,
      handler: async () => ({ promised: true as const }),
    });
    const wrapped = wrapFindHandoffTools([village, promise], state, {
      findTurn: true,
      children: THREE,
    });
    const search = wrapped.find((tool) => tool.name === 'search_village');
    const follow = wrapped.find((tool) => tool.name === 'promise_activity_followup');
    if (!search || !follow) throw new Error('tools missing');
    await invokeTool(search, {}, { familyId: 'f', actor: 'p' }, guard);
    expect(villageReturnedAgeFit(state, THREE)).toBe(true);
    await expect(
      invokeTool(follow, { subject: 'ballet' }, { familyId: 'f', actor: 'p' }, guard),
    ).resolves.toEqual({ promised: true });
  });

  it('leaves the promise alone when the turn is not a find', async () => {
    const state = emptyFindHandoff();
    const promise = defineTool({
      name: 'promise_activity_followup',
      description: 'x',
      inputSchema: z.object({ subject: z.string() }),
      monetary: false,
      touchesChildContent: false,
      handler: async () => ({ promised: true as const }),
    });
    const [wrapped] = wrapFindHandoffTools([promise], state, {
      findTurn: false,
      children: THREE,
    });
    if (!wrapped) throw new Error('tool missing');
    await expect(
      invokeTool(wrapped, { subject: 'ballet' }, { familyId: 'f', actor: 'p' }, guard),
    ).resolves.toEqual({ promised: true });
  });
});
