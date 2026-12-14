import type { Skill } from '@hale/agent';

/**
 * The skill handed to a run, with its tool list cut to the tools that run
 * registered. A listed tool that was not registered makes runAgent throw
 * (`skill lists tool not present`) and the parent gets no reply. The fast
 * reply registers none, so its skill lists none. The instructions stay.
 */
export function skillForRegisteredTools(skill: Skill, tools: readonly { name: string }[]): Skill {
  const names = new Set(tools.map((tool) => tool.name));
  const listed = skill.meta.tools.filter((name) => names.has(name));
  if (
    listed.length === skill.meta.tools.length &&
    listed.every((name, index) => name === skill.meta.tools[index])
  ) {
    return skill;
  }
  return { ...skill, meta: { ...skill.meta, tools: listed } };
}
