import type { RegisteredTool } from '@hale/agent';
import { ageInMonths } from '@hale/types';
import { fitsHouseholdAges } from '~/lib/channel/intake/pick-fit';
import { FIND_BEFORE_PROMISE } from '~/lib/channel/reconcile/finds-in-hand';
import type { ReplyChild } from './reply';

export interface AgeFitPick {
  name: string;
  ageFit: string;
}

export interface FindHandoffState {
  findActivitiesRan: boolean;
  findPicks: AgeFitPick[];
  villagePicks: AgeFitPick[];
}

export function emptyFindHandoff(): FindHandoffState {
  return { findActivitiesRan: false, findPicks: [], villagePicks: [] };
}

export function householdRadarChildren(
  children: readonly ReplyChild[],
  now: Date,
): Array<{ ageMonths: number; dobPrecision: 'exact' }> {
  return children.flatMap((child) => {
    if (!child.dateOfBirth) return [];
    return [{ ageMonths: ageInMonths(child.dateOfBirth, now), dobPrecision: 'exact' as const }];
  });
}

/** True when at least one pick fits a child, using the same age read as find_activities. */
export function picksFitHousehold(
  picks: readonly AgeFitPick[],
  children: readonly { ageMonths: number; dobPrecision: 'exact' }[],
): boolean {
  if (picks.length === 0) return false;
  if (children.length === 0) return true;
  return picks.some((pick) => fitsHouseholdAges({ ageFit: pick.ageFit }, children));
}

export function findActivitiesReturnedAgeFit(
  state: FindHandoffState,
  children: readonly { ageMonths: number; dobPrecision: 'exact' }[],
): boolean {
  return picksFitHousehold(state.findPicks, children);
}

export function villageReturnedAgeFit(
  state: FindHandoffState,
  children: readonly { ageMonths: number; dobPrecision: 'exact' }[],
): boolean {
  return picksFitHousehold(state.villagePicks, children);
}

export function noteFindActivitiesResult(state: FindHandoffState, result: unknown): void {
  state.findActivitiesRan = true;
  if (!result || typeof result !== 'object') return;
  const row = result as { found?: unknown; picks?: unknown };
  if (row.found !== true || !Array.isArray(row.picks)) return;
  for (const pick of row.picks) {
    if (!pick || typeof pick !== 'object') continue;
    const item = pick as { name?: unknown; title?: unknown; ageFit?: unknown };
    const name =
      typeof item.name === 'string' ? item.name : typeof item.title === 'string' ? item.title : '';
    if (name === '') continue;
    state.findPicks.push({
      name,
      ageFit: typeof item.ageFit === 'string' ? item.ageFit : '',
    });
  }
}

export function noteVillageResult(state: FindHandoffState, result: unknown): void {
  if (!result || typeof result !== 'object') return;
  const row = result as { candidates?: unknown };
  if (!Array.isArray(row.candidates)) return;
  for (const candidate of row.candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const item = candidate as { title?: unknown; ageFit?: unknown; summary?: unknown };
    if (typeof item.title !== 'string' || item.title === '') continue;
    const ageFit =
      typeof item.ageFit === 'string'
        ? item.ageFit
        : typeof item.summary === 'string'
          ? ageFitFromSummary(item.summary)
          : '';
    state.villagePicks.push({ name: item.title, ageFit });
  }
}

/**
 * search_village puts ageFit first in `summary`, joined with ` — `. A resume
 * cache hit has that summary and no separate ageFit field. An unread first
 * segment is kept by fitsHouseholdAges, the same as an unread label.
 */
function ageFitFromSummary(summary: string): string {
  const cut = summary.indexOf(' — ');
  return cut === -1 ? summary : summary.slice(0, cut);
}

export function wrapFindHandoffTools(
  tools: RegisteredTool[],
  state: FindHandoffState,
  input: {
    findTurn: boolean;
    children: readonly { ageMonths: number; dobPrecision: 'exact' }[];
  },
): RegisteredTool[] {
  return tools.map((tool) => {
    if (tool.name === 'find_activities') {
      return {
        ...tool,
        handler: async (args, ctx) => {
          const result = await tool.handler(args, ctx);
          noteFindActivitiesResult(state, result);
          return result;
        },
      };
    }
    if (tool.name === 'search_village') {
      return {
        ...tool,
        handler: async (args, ctx) => {
          const result = await tool.handler(args, ctx);
          noteVillageResult(state, result);
          return result;
        },
      };
    }
    if (tool.name === 'promise_activity_followup') {
      return {
        ...tool,
        handler: async (args, ctx) => {
          if (
            input.findTurn &&
            !state.findActivitiesRan &&
            !villageReturnedAgeFit(state, input.children)
          ) {
            throw new Error(FIND_BEFORE_PROMISE);
          }
          return tool.handler(args, ctx);
        },
      };
    }
    return tool;
  });
}
