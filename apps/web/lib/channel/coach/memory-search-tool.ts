import { type RegisteredTool, type Skill, defineTool } from '@hale/agent';
import type { Database } from '@hale/db';
import { isEnabled } from '@hale/flags';
import { z } from 'zod';
import { searchFamilyMemory } from '~/lib/memory/search';

/** The read-only SMS memory search. Registered only while the flag is on. */
export const MEMORY_SEARCH_TOOL = 'search_memory';

export function coachMemorySearchEnabled(familyId?: string): boolean {
  return isEnabled('coach-memory-search', familyId);
}

export function searchMemoryTool(input: {
  database: Database;
  familyId: string;
  parentUserId: string;
  now: Date;
}): RegisteredTool {
  return defineTool({
    name: MEMORY_SEARCH_TOOL,
    description:
      "Read this family's stored facts, digests, episodes, and the conversation this parent may see. Writes nothing. Pass a short query for what the reply needs. An empty result means Hale does not have that memory.",
    inputSchema: z.object({
      query: z.string().min(1).max(200),
    }),
    monetary: false,
    touchesChildContent: false,
    handler: async ({ query }) =>
      searchFamilyMemory(input.database, {
        familyId: input.familyId,
        parentUserId: input.parentUserId,
        now: input.now,
        query,
      }),
  });
}

/** Both or neither: the listed name and the loaded addendum. Null leaves the skill as it is. */
export function augmentCoachSkillForMemorySearch(skill: Skill, addendum: Skill | null): Skill {
  if (addendum === null || skill.meta.tools.includes(MEMORY_SEARCH_TOOL)) return skill;
  return {
    ...skill,
    meta: { ...skill.meta, tools: [...skill.meta.tools, MEMORY_SEARCH_TOOL] },
    instructions: `${skill.instructions}\n\n${addendum.instructions}`,
  };
}
