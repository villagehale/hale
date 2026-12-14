import { describe, expect, it, vi } from 'vitest';
import { nextModelAttempt, noteTurnStage, watchDatabase, withTurnTiming } from './turn-timing';

describe('sms turn timing', () => {
  it('writes one line for the turn, with each awaited read and write', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const rows = [{ id: 1 }];
    const inserted = { id: 2 };
    const db = watchDatabase({
      select: () => ({
        from: () => ({
          where: () => Promise.resolve(rows),
        }),
      }),
      insert: () => ({
        values: () => Promise.resolve(inserted),
      }),
      label: 'kept',
    });

    const result = await withTurnTiming('intake', async () => {
      noteTurnStage({
        stage: 'model',
        ms: 12.4,
        lane: 'gemini-4-hydrogen',
        model: 'gemini-4-hydrogen',
        attempt: nextModelAttempt(),
        prompt: 'full',
        outcome: 'ok',
      });
      noteTurnStage({
        stage: 'guard',
        ms: 0,
        verdict: 'refused',
        reason: 'question',
        judgedAs: 'names',
        prompt: 'full',
      });
      const read = await db.select().from().where();
      const wrote = await db.insert().values();
      return { read, wrote, label: db.label };
    });

    expect(result.read).toEqual(rows);
    expect(result.wrote).toEqual(inserted);
    expect(result.label).toBe('kept');
    const line = info.mock.calls.find((call) => call[1] === 'sms-turn-timing');
    expect(line).toBeTruthy();
    const payload = line?.[0] as { kind: string; stages: { stage: string; ms: number }[] };
    expect(payload.kind).toBe('intake');
    expect(payload.stages.map((stage) => stage.stage)).toEqual([
      'model',
      'guard',
      'db.read',
      'db.write',
    ]);
    expect(payload.stages[0]).toMatchObject({ attempt: 1, ms: 12, prompt: 'full' });
    expect(payload.stages[1]).toMatchObject({
      verdict: 'refused',
      reason: 'question',
      judgedAs: 'names',
    });
    expect(payload.stages[2]?.ms).toBeGreaterThanOrEqual(0);
    expect(payload.stages[3]?.ms).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(payload)).not.toMatch(/Toronto|swim/);
    info.mockRestore();
  });

  it('does not time a query that is outside a turn', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const db = watchDatabase({
      select: () => Promise.resolve(['row']),
    });
    await expect(db.select()).resolves.toEqual(['row']);
    expect(info).not.toHaveBeenCalled();
    expect(nextModelAttempt()).toBe(0);
    info.mockRestore();
  });
});
