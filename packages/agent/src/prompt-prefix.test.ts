import { describe, expect, it } from 'vitest';
import {
  canonicalAgentContextJson,
  canonicalEvalUserContent,
  orderAgentContext,
  serializeAgentContext,
  serializeFriendVoiceContext,
} from './prompt-prefix.js';

function brief(nowIso: string) {
  return {
    status: 'ok',
    text: `memory_brief status=ok tz=America/Toronto digest=fresh facts_as_of=2026-12-01T12:00:00.000Z\npreferences: outdoor play\nas_of=${nowIso}`,
    asOf: nowIso,
    digestFreshness: 'fresh',
  };
}

function coachTurn(input: {
  nowIso: string;
  question: string;
  transcript: { role: string; content: string }[];
  localTime: string;
}) {
  // Production insertion order today: loadAgentContext, then the SMS runtime spread.
  return {
    parentName: 'Sam',
    location: { city: 'Toronto', province: 'ON', country: 'CA' },
    planTier: 'free',
    children: [{ id: 'c1', stage: 'preschool', name: 'Leo', ageMonths: 48, teenRedacted: false }],
    focusedChild: null,
    stages: ['preschool'],
    memoryFacts: [
      {
        childId: 'c1',
        factType: 'preference',
        factKey: 'play',
        factValue: 'outdoor',
        confidence: 0.9,
      },
    ],
    memoryBrief: brief(input.nowIso),
    recentEpisodes: [],
    transcript: input.transcript,
    transcriptSummary: null,
    question: input.question,
    intent: null,
    sourceNote: null,
    channel: 'sms',
    nowIso: input.nowIso,
    localNow: {
      date: '2026-12-22',
      weekday: 'Tuesday',
      time: input.localTime,
      timeZone: 'America/Toronto',
    },
    standingQuestions: [],
    registrationWindows: [],
    helpLines: { nurse: '811' },
  };
}

function firstDiff(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    if (a[i] !== b[i]) return i;
  }
  return a.length === b.length ? -1 : n;
}

describe('serializeAgentContext', () => {
  it('keeps the same facts the model was already told', () => {
    const context = coachTurn({
      nowIso: '2026-12-22T17:10:00.000Z',
      question: 'Any swim this weekend?',
      transcript: [{ role: 'user', content: 'Any swim this weekend?' }],
      localTime: '12:10',
    });
    expect(JSON.parse(serializeAgentContext(context))).toEqual(context);
    expect(orderAgentContext(context)).toEqual(context);
  });

  it('leaves a non-family context in its original key order', () => {
    const context = { question: 'is my baby on track?', childId: 'kid-1' };
    expect(serializeAgentContext(context)).toBe(JSON.stringify(context));
  });

  it('shares a prefix through the transcript when only the clock and latest message change', () => {
    const transcript = [
      { role: 'user', content: 'Any swim this weekend?' },
      { role: 'assistant', content: 'City swim still has Saturday spots.' },
    ];
    const first = serializeAgentContext(
      coachTurn({
        nowIso: '2026-12-22T17:10:00.000Z',
        question: 'Any swim this weekend?',
        transcript,
        localTime: '12:10',
      }),
    );
    const second = serializeAgentContext(
      coachTurn({
        nowIso: '2026-12-22T17:25:00.000Z',
        question: 'Book Saturday morning if you can.',
        transcript: [...transcript, { role: 'user', content: 'Book Saturday morning if you can.' }],
        localTime: '12:25',
      }),
    );
    const diffAt = firstDiff(first, second);
    expect(diffAt).toBeGreaterThan(first.indexOf('"transcript"'));
    expect(first.slice(0, diffAt)).toContain('City swim still has Saturday spots.');
    expect(first.indexOf('"memoryBrief"')).toBeGreaterThan(first.indexOf('"transcript"'));
    expect(first.indexOf('"nowIso"')).toBeGreaterThan(first.indexOf('"helpLines"'));
    expect(first.indexOf('"question"')).toBeGreaterThan(first.indexOf('"nowIso"'));
    expect(first.indexOf('"localNow"')).toBeGreaterThan(first.indexOf('"helpLines"'));
  });

  it('puts memoryBrief.asOf after the brief text', () => {
    const json = serializeAgentContext(
      coachTurn({
        nowIso: '2026-12-22T17:10:00.000Z',
        question: 'Any swim this weekend?',
        transcript: [],
        localTime: '12:10',
      }),
    );
    const briefJson = json.slice(json.indexOf('"memoryBrief"'), json.indexOf('"question"'));
    expect(briefJson.indexOf('"asOf"')).toBeGreaterThan(briefJson.indexOf('"text"'));
  });

  it('canonical eval JSON keeps the builder insertion order', () => {
    const context = coachTurn({
      nowIso: '2026-12-22T17:10:00.000Z',
      question: 'Any swim this weekend?',
      transcript: [{ role: 'user', content: 'Any swim this weekend?' }],
      localTime: '12:10',
    });
    expect(canonicalAgentContextJson(context)).toBe(JSON.stringify(context));
    expect(canonicalAgentContextJson(context)).not.toBe(serializeAgentContext(context));
  });
});

describe('serializeFriendVoiceContext', () => {
  it('puts recentTurns ahead of parentWords without dropping facts', () => {
    const context = {
      step: 'help',
      parentWords: 'what can you do?',
      recentTurns: [{ role: 'hale', body: 'Hi, I am Hale.' }],
      facts: {
        scheduled: [],
        today: { date: '2026-12-22', label: 'Tuesday' },
      },
    };
    const json = serializeFriendVoiceContext(context);
    expect(JSON.parse(json)).toEqual(context);
    expect(json.indexOf('"recentTurns"')).toBeLessThan(json.indexOf('"parentWords"'));
    expect(json.indexOf('"scheduled"')).toBeLessThan(json.indexOf('"today"'));
    expect(json.indexOf('"facts"')).toBeLessThan(json.indexOf('"step"'));
  });

  it('keeps a shared prefix when only the onboarding step changes', () => {
    const shared = {
      languageHint: null,
      introduce: false,
      parentWords: 'M5V 2T6',
      recentTurns: [{ role: 'hale', body: 'What is your postal code?' }],
      order: ['postal', 'kids', 'ages'],
      facts: {
        placeLabel: 'M5V',
        scheduled: [],
        today: { date: '2026-12-22', label: 'Tuesday' },
      },
    };
    const first = serializeFriendVoiceContext({
      ...shared,
      step: 'place',
      known: { postal: false, kids: false, ages: false },
      missing: ['postal', 'kids', 'ages'],
      answering: 'postal',
    });
    const second = serializeFriendVoiceContext({
      ...shared,
      step: 'ages',
      known: { postal: true, kids: true, ages: false },
      missing: ['ages'],
      answering: 'ages',
    });
    const diffAt = firstDiff(first, second);
    expect(diffAt).toBeGreaterThan(first.indexOf('"facts"'));
    expect(first.slice(0, diffAt)).toContain('"placeLabel":"M5V"');
    expect(first.indexOf('"step"')).toBeGreaterThan(first.indexOf('"facts"'));
    expect(first.indexOf('"known"')).toBeGreaterThan(first.indexOf('"step"'));
    expect(first.indexOf('"answering"')).toBeGreaterThan(first.indexOf('"missing"'));
    expect(JSON.parse(first)).toMatchObject({ step: 'place', answering: 'postal' });
    expect(JSON.parse(second)).toMatchObject({ step: 'ages', answering: 'ages' });
  });

  it('hashes Gemini field order as the recorded insertion order', () => {
    const recorded = JSON.stringify({
      step: 'help',
      parentWords: 'what can you do?',
      recentTurns: [{ role: 'hale', body: 'Hi, I am Hale.' }],
      facts: {
        today: { date: '2026-12-22', label: 'Tuesday' },
        scheduled: [],
      },
    });
    const geminiOrder = serializeFriendVoiceContext(JSON.parse(recorded));
    expect(geminiOrder).not.toBe(recorded);
    expect(canonicalEvalUserContent(geminiOrder)).toBe(recorded);
    expect(canonicalEvalUserContent(recorded)).toBe(recorded);
  });
});
