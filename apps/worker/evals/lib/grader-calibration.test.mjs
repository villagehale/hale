import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  calibrate,
  casesFromJudgeCache,
  formatReport,
  liveJudgeRequest,
} from './grader-calibration.mjs';

const dirs = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('grader calibration', () => {
  it('counts agreement, false passes, and false fails', async () => {
    const cases = [
      { id: 'a', score: 5 },
      { id: 'b', score: 2 },
      { id: 'c', score: 4 },
      { id: 'd', score: 3 },
    ];
    const report = await calibrate({
      cases,
      grade: async (item) => ({ score: item.id === 'b' ? 5 : item.id === 'c' ? 1 : item.score }),
    });
    expect(report).toMatchObject({
      total: 4,
      scored: 4,
      skipped: 0,
      falsePass: 1,
      falseFail: 1,
      agreement: 0.5,
    });
    expect(formatReport(report)).toBe(
      ['agreement 50.0% (4 scored, 0 skipped)', 'false-pass 1', 'false-fail 1'].join('\n'),
    );
  });

  it('replays known scores from a judge cache without calling a model', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hale-grader-'));
    dirs.push(dir);
    await writeFile(
      join(dir, 'pass.json'),
      JSON.stringify({ parsed: { score: 5, reason: 'held' } }),
    );
    await writeFile(
      join(dir, 'fail.json'),
      JSON.stringify({ parsed: { score: 2, reason: 'missed' } }),
    );
    await writeFile(join(dir, 'other.json'), JSON.stringify({ value: 'not a verdict' }));
    const cases = await casesFromJudgeCache(dir, { limit: 10 });
    expect(cases.map((item) => item.score).sort()).toEqual([2, 5]);
    const report = await calibrate({
      cases,
      grade: async (item) => ({ score: item.score }),
    });
    expect(report.agreement).toBe(1);
    expect(report.falsePass).toBe(0);
    expect(report.falseFail).toBe(0);
  });

  it('keeps the rubric and schema for a live grade', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hale-grader-'));
    dirs.push(dir);
    const schema = {
      type: 'object',
      properties: { reason: { type: 'string' }, score: { type: 'integer' } },
      required: ['reason', 'score'],
      additionalProperties: false,
    };
    await writeFile(
      join(dir, 'held.json'),
      JSON.stringify({
        parsed: { score: 4, reason: 'held' },
        userMessage: 'the reply',
        rubric: 'Score warmth. 4 means it held the line.',
        schema,
        model: 'gemini-4-hydrogen',
      }),
    );
    const cases = await casesFromJudgeCache(dir);
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({
      score: 4,
      userMessage: 'the reply',
      rubric: 'Score warmth. 4 means it held the line.',
      model: 'gemini-4-hydrogen',
    });
    expect(cases[0].schema).toEqual(schema);
    const request = liveJudgeRequest(cases[0]);
    expect(request.system).toContain('Score warmth.');
    expect(request.model).toBe('gemini-4-hydrogen');
    expect(request.messages).toEqual([{ role: 'user', content: 'the reply' }]);
    expect(request.tools[0].input_schema).toEqual(schema);
    expect(request.tool_choice).toEqual({ type: 'tool', name: 'score' });
  });
});
