import { describe, expect, it } from 'vitest';
import {
  AGENT_TASKS,
  type AgentTask,
  CRISIS_LINE_MODEL,
  DEEPSEEK_MODEL,
  GEMINI_HYDROGEN_MODEL,
  HAIKU_MODEL,
  JUDGE_MODEL,
  type LaneConfig,
  OPUS_MODEL,
  SONNET_MODEL,
  crisisLineLane,
  geminiHydrogenLane,
  isAgentTask,
  laneRequestFields,
  pickLane,
  pickModel,
  structuredToolChoice,
  withoutThinking,
} from './model.js';

describe('pickModel', () => {
  it.each<[AgentTask, string]>([
    ['classify', SONNET_MODEL],
    ['simple-lookup', HAIKU_MODEL],
    ['converse', SONNET_MODEL],
    ['draft', SONNET_MODEL],
    ['review', SONNET_MODEL],
    ['infer', SONNET_MODEL],
    ['discover', SONNET_MODEL],
    ['high-stakes-judgment', OPUS_MODEL],
    ['plan', OPUS_MODEL],
    ['triage', HAIKU_MODEL],
    ['extract', SONNET_MODEL],
    ['acknowledge', HAIKU_MODEL],
    ['screen', HAIKU_MODEL],
    ['answer', HAIKU_MODEL],
    ['speak', HAIKU_MODEL],
  ])('maps %s → %s', (task, expected) => {
    expect(pickModel(task)).toBe(expected);
  });

  it('pins the model ids to the Bedrock keys, the eval judge included', () => {
    expect(HAIKU_MODEL).toBe('claude-haiku-4-5');
    expect(SONNET_MODEL).toBe('claude-sonnet-4-6');
    expect(OPUS_MODEL).toBe('claude-opus-4-6');
    expect(JUDGE_MODEL).toBe('claude-opus-4-6');
    expect(CRISIS_LINE_MODEL).toBe(SONNET_MODEL);
    expect(DEEPSEEK_MODEL).toBe('deepseek/deepseek-v4.1-flash');
    expect(GEMINI_HYDROGEN_MODEL).toBe('gemini-4-hydrogen');
  });

  it('runs every lane on a Bedrock-routable tier', () => {
    const served = new Set([HAIKU_MODEL, SONNET_MODEL, OPUS_MODEL]);
    expect(AGENT_TASKS.filter((t) => !served.has(pickModel(t)))).toEqual([]);
  });

  it('throws on an unknown task', () => {
    expect(() => pickModel('nope' as AgentTask)).toThrow(/unknown task/);
  });
});

describe('laneRequestFields', () => {
  it('sends the crisis writer as Sonnet 4.6 with thinking off and no effort field', () => {
    expect(crisisLineLane()).toEqual({
      model: CRISIS_LINE_MODEL,
      thinking: 'disabled',
      effort: 'low',
      line: 'crisis',
    });
    expect(laneRequestFields(crisisLineLane())).toEqual({
      model: 'claude-sonnet-4-6',
      thinking: { type: 'disabled' },
    });
    expect(withoutThinking(crisisLineLane())).toBeNull();
  });

  it('sends Gemini 4 hydrogen with thinking off and no effort field', () => {
    expect(geminiHydrogenLane()).toEqual({
      model: GEMINI_HYDROGEN_MODEL,
      thinking: 'disabled',
      effort: 'low',
    });
    expect(laneRequestFields(geminiHydrogenLane())).toEqual({
      model: GEMINI_HYDROGEN_MODEL,
      thinking: { type: 'disabled' },
    });
    expect(withoutThinking(geminiHydrogenLane())).toBeNull();
  });

  it('disables Gateway reasoning, requires ZDR, and omits Claude effort', () => {
    expect(laneRequestFields({ model: DEEPSEEK_MODEL, thinking: 'disabled' })).toEqual({
      model: DEEPSEEK_MODEL,
      thinking: { type: 'disabled' },
      providerOptions: { gateway: { zeroDataRetention: true } },
    });
  });

  it.each<[AgentTask, string]>([
    ['simple-lookup', 'low'],
    ['triage', 'low'],
    ['screen', 'medium'],
    ['acknowledge', 'medium'],
    ['answer', 'medium'],
  ])('sends the %s Haiku lane with thinking off and no effort field', (task, _effort) => {
    // Haiku 4.5 400s on adaptive thinking and on output_config.effort. The lane
    // table still records the effort the task wanted; the wire does not send it.
    const lane = pickLane(task);
    expect('effort' in lane ? lane.effort : undefined).toBe(_effort);
    expect(laneRequestFields(pickLane(task))).toEqual({
      model: HAIKU_MODEL,
      thinking: { type: 'disabled' },
    });
  });

  it('keeps thinking off on the phone-call lane, where time to first token is the call', () => {
    expect(laneRequestFields(pickLane('speak'))).toEqual({
      model: HAIKU_MODEL,
      thinking: { type: 'disabled' },
    });
  });

  it('sends draft and infer thinking-off as disabled, the shape Sonnet 4.6 accepts', () => {
    for (const task of ['draft', 'infer'] as AgentTask[]) {
      expect(laneRequestFields(pickLane(task))).toEqual({
        model: SONNET_MODEL,
        thinking: { type: 'disabled' },
        output_config: { effort: 'high' },
      });
    }
  });

  it('pins the per-lane effort of the reasoning lanes', () => {
    const effortOf = (task: AgentTask) => laneRequestFields(pickLane(task)).output_config?.effort;
    expect(effortOf('converse')).toBe('high');
    expect(effortOf('discover')).toBe('medium');
    // xhigh is a 400 on Opus 4.6. The lane still asks for it; the wire sends high.
    const judgment = pickLane('high-stakes-judgment');
    expect('effort' in judgment ? judgment.effort : undefined).toBe('xhigh');
    expect(effortOf('high-stakes-judgment')).toBe('high');
    // The plan a parent is waiting on: Opus at `high` (Barton, 2026-10-11).
    expect(effortOf('plan')).toBe('high');
    expect(effortOf('classify')).toBe('high');
    expect(effortOf('extract')).toBe('high');
    expect(effortOf('review')).toBe('high');
  });

  it('never sends a thinking shape or effort the lane model rejects', () => {
    // between_tools and xhigh are 400s on Sonnet 4.6 and Opus 4.6. Haiku 4.5
    // also 400s on adaptive thinking and on any effort field.
    for (const task of AGENT_TASKS) {
      const { model, thinking, output_config } = laneRequestFields(pickLane(task));
      expect(thinking?.type).not.toBe('between_tools');
      expect(output_config?.effort).not.toBe('xhigh');
      if (model === HAIKU_MODEL) {
        expect(thinking).toEqual({ type: 'disabled' });
        expect(output_config).toBeUndefined();
      }
    }
  });

  it('makes between_tools on Opus a type error', () => {
    // @ts-expect-error — between_tools is a 400 on Opus 4.6.
    const lane: LaneConfig = { model: OPUS_MODEL, thinking: 'between_tools', effort: 'low' };
    expect(lane.model).toBe(OPUS_MODEL);
  });
});

describe('structuredToolChoice', () => {
  it('forces the tool only where the model accepts it', () => {
    expect(structuredToolChoice(HAIKU_MODEL, 'x')).toEqual({ type: 'tool', name: 'x' });
    expect(structuredToolChoice(SONNET_MODEL, 'x')).toEqual({
      type: 'auto',
      disable_parallel_tool_use: true,
    });
    expect(structuredToolChoice(OPUS_MODEL, 'x')).toEqual({
      type: 'auto',
      disable_parallel_tool_use: true,
    });
    expect(structuredToolChoice(GEMINI_HYDROGEN_MODEL, 'x')).toEqual({
      type: 'auto',
      disable_parallel_tool_use: true,
    });
  });
});

describe('withoutThinking', () => {
  it('turns Sonnet thinking off with between_tools, keeping the effort', () => {
    expect(withoutThinking(pickLane('converse'))).toEqual({
      model: SONNET_MODEL,
      thinking: 'between_tools',
      effort: 'high',
    });
    expect(withoutThinking(pickLane('discover'))).toEqual({
      model: SONNET_MODEL,
      thinking: 'between_tools',
      effort: 'medium',
    });
  });

  it('turns Haiku thinking off with disabled, clamping xhigh to high', () => {
    expect(withoutThinking({ model: HAIKU_MODEL, thinking: 'adaptive', effort: 'xhigh' })).toEqual({
      model: HAIKU_MODEL,
      thinking: 'disabled',
      effort: 'high',
    });
  });

  it('drops Opus 5.5 to low effort, since it cannot turn thinking off', () => {
    expect(withoutThinking(pickLane('high-stakes-judgment'))).toEqual({
      model: OPUS_MODEL,
      thinking: 'adaptive',
      effort: 'low',
    });
    expect(withoutThinking({ model: OPUS_MODEL, thinking: 'adaptive', effort: 'low' })).toBeNull();
  });

  it('turns an adaptive Haiku lane off at the same effort', () => {
    expect(withoutThinking(pickLane('answer'))).toEqual({
      model: HAIKU_MODEL,
      thinking: 'disabled',
      effort: 'medium',
    });
  });

  it.each<AgentTask>(['draft', 'infer', 'speak'])('has no less-thinking form for %s', (task) => {
    expect(withoutThinking(pickLane(task))).toBeNull();
  });
});

describe('isAgentTask', () => {
  it('accepts known tasks and rejects typos', () => {
    expect(isAgentTask('converse')).toBe(true);
    expect(isAgentTask('high-stakes-judgment')).toBe(true);
    expect(isAgentTask('Converse')).toBe(false);
    expect(isAgentTask('judge')).toBe(false);
  });
});
