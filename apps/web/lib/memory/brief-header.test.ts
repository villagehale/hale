import { describe, expect, it } from 'vitest';
import { memoryBriefAsOfLine, memoryBriefHeader } from './brief';

describe('memoryBriefHeader', () => {
  it('keeps the clock off the header so a later turn does not rewrite the brief body', () => {
    const header = memoryBriefHeader({
      status: 'ok',
      timeZone: 'America/Toronto',
      digest: 'fresh',
      factsAsOf: new Date('2026-12-01T12:00:00.000Z'),
    });
    expect(header).toBe(
      'memory_brief status=ok tz=America/Toronto digest=fresh facts_as_of=2026-12-01T12:00:00.000Z',
    );
    expect(memoryBriefAsOfLine(new Date('2026-12-22T17:10:00.000Z'))).toBe(
      'as_of=2026-12-22T17:10:00.000Z',
    );
  });

  it('still starts with memory_brief status=empty so the workstream rewrite can lift it', () => {
    const header = memoryBriefHeader({
      status: 'empty',
      timeZone: 'UTC',
      digest: 'unavailable',
      factsAsOf: null,
    });
    expect(header.startsWith('memory_brief status=empty')).toBe(true);
  });
});
