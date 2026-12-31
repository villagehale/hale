import { describe, expect, it } from 'vitest';
import { MEMORY_BRIEF_CHAR_BUDGET, renderMemoryBrief } from './brief';

const NOW = new Date('2026-09-23T06:48:00.000Z');

const base = {
  now: NOW,
  timeZone: 'America/Toronto',
  teenChildIds: new Set<string>(),
  workstreams: [] as { kind: string; topic: string | null; dueAt: Date }[],
  dayDigest: null,
  weekDigest: null,
  expectedDay: '2026-09-22',
  expectedWeek: '2026-09-21',
};

function lastingPreference(
  index: number,
  extra: Partial<{
    factType: string;
    factKey: string;
    factValue: unknown;
    childId: string | null;
    sourceEventId: string | null;
    memoryKind: string;
    expiresAt: Date | null;
  }> = {},
) {
  return {
    factType: index % 2 === 0 ? 'preference' : 'routine',
    factKey: `saved_pref_${index}`,
    factValue: `saved value ${index}`,
    confidence: 1,
    validFrom: NOW,
    childId: null,
    memoryKind: 'lasting',
    memorySource: 'parent_message',
    ...extra,
  };
}

function askedPreference(
  index: number,
  extra: Partial<{ factKey: string; factValue: unknown }> = {},
) {
  return {
    factType: 'preference',
    factKey: extra.factKey ?? `asked_pref_${index}`,
    factValue: extra.factValue ?? {
      summary: `asked value ${index}`,
      disposition: 'asked',
      memoryClass: 'curiosity',
    },
    confidence: 0.9,
    validFrom: NOW,
    childId: null,
    memoryKind: 'one_off',
    memorySource: 'inferred',
  };
}

describe('memory brief saved preferences', () => {
  it('includes every eligible preference and routine when there are more than four', () => {
    const facts = Array.from({ length: 7 }, (_, index) => lastingPreference(index + 1));
    const brief = renderMemoryBrief({ ...base, facts });

    for (let index = 1; index <= 7; index += 1) {
      expect(brief.text).toContain(`saved_pref_${index}`);
      expect(brief.text).toContain(`saved value ${index}`);
    }
  });

  it('includes asked preferences that the passing cap would otherwise drop', () => {
    const facts = Array.from({ length: 6 }, (_, index) => askedPreference(index + 1));
    const brief = renderMemoryBrief({ ...base, facts });

    expect(brief.text).toContain('passing:');
    for (let index = 1; index <= 6; index += 1) {
      expect(brief.text).toContain(`asked_pref_${index}`);
    }
    expect(brief.text).not.toContain('preferences:');
  });

  it('keeps an asked preference when the rendered brief exceeds the character budget', () => {
    const long = 'x'.repeat(72);
    const facts = [
      ...Array.from({ length: 8 }, (_, index) => lastingPreference(index + 1, { factValue: long })),
      ...Array.from({ length: 4 }, (_, index) => ({
        factType: 'logistic',
        factKey: `life_${index + 1}`,
        factValue: long,
        confidence: 1,
        validFrom: NOW,
        childId: null,
      })),
      askedPreference(1, {
        factKey: 'asked_budget',
        factValue: {
          summary: 'asked budget preference',
          disposition: 'asked',
          memoryClass: 'curiosity',
        },
      }),
    ];
    const brief = renderMemoryBrief({
      ...base,
      facts,
      workstreams: [{ kind: 'first_find', topic: null, dueAt: NOW }],
      dayDigest: {
        grain: 'day',
        periodStart: '2026-09-22',
        generatedAt: NOW,
        line: 'day digest '.repeat(20),
      },
    });

    expect(brief.text.length).toBeGreaterThan(MEMORY_BRIEF_CHAR_BUDGET);
    expect(brief.text).toContain('asked_budget');
    expect(brief.text).toContain('asked budget preference');
    expect(brief.text).toContain('saved_pref_8');
  });

  it('keeps privacy filters for teen, receipt, colon, source-event, and expired facts', () => {
    const brief = renderMemoryBrief({
      ...base,
      teenChildIds: new Set(['teen-1']),
      facts: [
        lastingPreference(1),
        lastingPreference(2),
        lastingPreference(3),
        lastingPreference(4),
        lastingPreference(5),
        lastingPreference(6, { factKey: 'teen_pref', childId: 'teen-1', factValue: 'TEEN_SECRET' }),
        lastingPreference(7, {
          factKey: 'health_checkpoint:18mo',
          factValue: 'RECEIPT_SECRET',
        }),
        lastingPreference(8, { factKey: 'action_override:email_reply', factValue: 'COLON_SECRET' }),
        lastingPreference(9, {
          factKey: 'seen_in_email',
          factValue: 'EVENT_SECRET',
          sourceEventId: '44444444-4444-4444-8444-444444444444',
        }),
        lastingPreference(10, {
          factKey: 'expired_pref',
          factValue: 'EXPIRED_SECRET',
          memoryKind: 'temporary',
          expiresAt: new Date('2026-09-01T00:00:00.000Z'),
        }),
        askedPreference(1, { factKey: 'asked_keep' }),
      ],
    });

    expect(brief.text).toContain('saved_pref_5');
    expect(brief.text).toContain('asked_keep');
    expect(brief.text).not.toContain('TEEN_SECRET');
    expect(brief.text).not.toContain('teen_pref');
    expect(brief.text).not.toContain('RECEIPT_SECRET');
    expect(brief.text).not.toContain('health_checkpoint');
    expect(brief.text).not.toContain('COLON_SECRET');
    expect(brief.text).not.toContain('action_override');
    expect(brief.text).not.toContain('EVENT_SECRET');
    expect(brief.text).not.toContain('seen_in_email');
    expect(brief.text).not.toContain('EXPIRED_SECRET');
    expect(brief.text).not.toContain('expired_pref');
  });
});

describe('memory brief medical recall', () => {
  const allergy = {
    factType: 'medical',
    factKey: 'peanut_allergy',
    factValue: {
      summary:
        'Maya has a peanut allergy and cannot have peanut butter, peanut oil, or foods processed on shared peanut equipment',
    },
    confidence: 0.95,
    validFrom: NOW,
    childId: null,
    memoryKind: 'lasting',
    memorySource: 'parent_message',
  };

  it('includes a 1:1 medical value in full, even when it is longer than the summary clip', () => {
    const brief = renderMemoryBrief({
      ...base,
      facts: [allergy],
      includeMedicalValues: true,
    });
    expect(brief.text).toContain('peanut_allergy');
    expect(brief.text).toContain(
      'Maya has a peanut allergy and cannot have peanut butter, peanut oil, or foods processed on shared peanut equipment',
    );
    expect(brief.text).not.toContain('medical_on_file=');
  });

  it('keeps medical values off a group brief', () => {
    const brief = renderMemoryBrief({ ...base, facts: [allergy] });
    expect(brief.text).toContain('medical_on_file=1');
    expect(brief.text).not.toContain('peanut allergy');
  });
});
