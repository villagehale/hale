import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { estimateCostUsd } from './cost.js';
import { SONNET_MODEL, pickLane } from './model.js';
import { loadSkill, parseSkill } from './skill.js';

const SKILL = `---
name: ask-hale
whenToUse: A parent asks a parenting question.
task: converse
tools:
  - get_child_profile
  - search_memory
---

# Ask Hale

You answer parenting questions.
`;

describe('parseSkill', () => {
  it('parses frontmatter into typed meta + body instructions', () => {
    const skill = parseSkill(SKILL);
    expect(skill.meta).toEqual({
      name: 'ask-hale',
      whenToUse: 'A parent asks a parenting question.',
      task: 'converse',
      tools: ['get_child_profile', 'search_memory'],
    });
    expect(skill.instructions).toBe('# Ask Hale\n\nYou answer parenting questions.');
  });

  it('parses a flow-style tools array', () => {
    const raw = `---
name: t
whenToUse: x
task: classify
tools: [a, b, c]
---
body
`;
    expect(parseSkill(raw).meta.tools).toEqual(['a', 'b', 'c']);
  });

  it('rejects a task that is not a known AgentTask', () => {
    const raw = SKILL.replace('task: converse', 'task: judge');
    expect(() => parseSkill(raw)).toThrow(/not a known AgentTask/);
  });

  it('rejects a file with no frontmatter', () => {
    expect(() => parseSkill('# Just a body, no frontmatter')).toThrow(/frontmatter/);
  });

  it('rejects an empty instructions body', () => {
    const raw = `---
name: t
whenToUse: x
task: classify
tools: []
---
`;
    expect(() => parseSkill(raw)).toThrow(/empty instructions/);
  });

  it('rejects a non-string scalar field given as a list', () => {
    const raw = `---
name:
  - a
whenToUse: x
task: classify
tools: []
---
body
`;
    expect(() => parseSkill(raw)).toThrow(/'name' must be a string/);
  });
});

describe('loadSkill', () => {
  it('loads the bundled reminder skill by bare name', async () => {
    const skill = await loadSkill('reminder');
    expect(skill.meta.name).toBe('reminder');
    expect(skill.meta.task).toBe('draft');
    expect(skill.meta.tools).toEqual([]);
    expect(skill.instructions.length).toBeGreaterThan(0);
  });

  /** Two more bundled skills, on two other task tiers — `task` is what `pickModel`
   * reads, so a skill whose tier does not survive the parse is one that silently runs on
   * the wrong model. It named find-activities and log-care until those were deleted as
   * dead (skill audit #9/#10); these are the live skills on the same two tiers. */
  it('parses the task tier of skills that are not converse', async () => {
    const search = await loadSkill('parse-village-search');
    expect(search.meta.task).toBe('discover');
    const classify = await loadSkill('classify-event');
    expect(classify.meta.task).toBe('classify');
  });
});

/**
 * The capability table is a PARTIAL — one file both the coach skills and the lane
 * classifier pull in, so "what Hale does" has a single owner (VIL-295). These are the
 * mechanics of that seam: resolution happens at load, an unknown partial is loud, and a
 * marker left in a skill nobody wired is never shipped to a model as literal braces.
 */
describe('loadSkill partials', () => {
  it('substitutes an include marker with the partial body', async () => {
    const skill = await loadSkill('coach-channel-sms');
    expect(skill.instructions).not.toContain('{{include:');
    expect(skill.instructions).toContain('THE CAPABILITY TABLE');
  });

  it('gives the classifier and the coach byte-identical capability text', async () => {
    const coach = await loadSkill('coach-channel-sms');
    const lane = await loadSkill('inbound-lane');
    const table = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'capability-table.md'),
      'utf8',
    );

    for (const skill of [coach, lane]) {
      expect(skill.instructions).toContain(table.trim());
    }
  });

  it('throws on a marker naming a partial that does not exist', () => {
    const raw = SKILL.replace('# Ask Hale', '{{include:no-such-partial}}');
    expect(() => parseSkill(raw)).toThrow(/unresolved include/);
  });
});

describe('takeover parent copy', () => {
  it('keeps the takeover text to two bubbles and off "my browser"', async () => {
    const skill = await loadSkill('signup-takeover-notice');
    const voiceAt = skill.instructions.indexOf('Several bubbles in a row is right');
    const capAt = skill.instructions.lastIndexOf('At most two short bubbles');
    expect(voiceAt).toBeGreaterThan(-1);
    expect(capAt).toBeGreaterThan(voiceAt);
    expect(skill.instructions).toContain('Never say "my browser"');
    expect(skill.instructions).toContain('facts.takeover.minutes');
    expect(skill.instructions).not.toContain('12 minutes');
    expect(skill.instructions).not.toContain("opens Hale's browser");
  });

  it('tells a timeout in the first person', async () => {
    const skill = await loadSkill('signup-plan-reply');
    expect(skill.instructions).toContain('I ran out of time');
    expect(skill.instructions).not.toContain('Hale ran out of time before it finished');
    expect(skill.instructions).toContain('Never write that Hale ran out of time');
  });
});

describe('said-line writer tier', () => {
  it('runs on Sonnet 5.5 with thinking off (Barton, 2026-10-27)', async () => {
    const skill = await loadSkill('said-line');
    const lane = pickLane(skill.meta.task);
    expect(lane.model).toBe(SONNET_MODEL);
    expect(SONNET_MODEL).toBe('claude-sonnet-5-5');
    expect(lane.thinking).toBe('between_tools');
  });

  it('is priced at Sonnet 5.5 list rates, so the spend cap never sees it as free', () => {
    const cost = estimateCostUsd(SONNET_MODEL, {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });
    expect(cost).toBeCloseTo(12, 6);
  });
});
