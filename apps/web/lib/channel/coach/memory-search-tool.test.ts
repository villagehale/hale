import { isEnabled } from '@hale/flags';
import { describe, expect, it } from 'vitest';
import { loadCronSkill } from '~/lib/cron/skill';
import {
  MEMORY_SEARCH_TOOL,
  augmentCoachSkillForMemorySearch,
  coachMemorySearchEnabled,
  searchMemoryTool,
} from './memory-search-tool';
import { buildChannelCoachTools } from './tools';

const BASE = {
  familyId: 'f',
  familyCountry: 'CA' as const,
  reader: {} as never,
  draftPort: {} as never,
  villageTool: null,
  activity: null,
  spots: null,
  now: new Date('2026-12-22T16:00:00.000Z'),
};

describe('coach memory search tool', () => {
  it('is absent from the default SMS tool set', () => {
    const names = buildChannelCoachTools(BASE).map((tool) => tool.name);
    expect(names).not.toContain(MEMORY_SEARCH_TOOL);
  });

  it('registers a read-only search when the ports are wired', () => {
    const tool = searchMemoryTool({
      database: {} as never,
      familyId: 'f',
      parentUserId: 'p',
      now: BASE.now,
    });
    expect(tool.name).toBe(MEMORY_SEARCH_TOOL);
    expect(tool.touchesChildContent).toBe(false);
    const names = buildChannelCoachTools({
      ...BASE,
      memorySearch: { database: {} as never, parentUserId: 'p' },
    }).map((row) => row.name);
    expect(names).toContain(MEMORY_SEARCH_TOOL);
  });

  it('adds the tool to the skill only when the addendum is loaded', async () => {
    const skill = await loadCronSkill('coach-channel-sms');
    expect(skill.meta.tools).not.toContain(MEMORY_SEARCH_TOOL);
    expect(skill.instructions.replace(/\s+/g, ' ')).toContain(
      'This surface has no memory-search tool',
    );
    const addendum = await loadCronSkill('coach-memory-search');
    const lit = augmentCoachSkillForMemorySearch(skill, addendum);
    expect(lit.meta.tools).toContain(MEMORY_SEARCH_TOOL);
    expect(lit.instructions).toContain('search_memory');
    expect(lit.instructions.startsWith(`${skill.instructions}\n\n`)).toBe(true);
    expect(lit.instructions.slice(skill.instructions.length + 2)).toBe(addendum.instructions);
    expect(augmentCoachSkillForMemorySearch(skill, null)).toBe(skill);
  });

  it('stays off unless the flag is exactly true', () => {
    expect(isEnabled('coach-memory-search', undefined, {})).toBe(false);
    expect(
      isEnabled('coach-memory-search', undefined, { COACH_MEMORY_SEARCH_ENABLED: 'true' }),
    ).toBe(true);
    expect(
      isEnabled('coach-memory-search', undefined, { COACH_MEMORY_SEARCH_ENABLED: 'true\n' }),
    ).toBe(false);
    expect(coachMemorySearchEnabled).toBeTypeOf('function');
  });
});
