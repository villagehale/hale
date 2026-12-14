import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FRIEND_ATTEMPT_TIMEOUT_MS,
  FriendAttemptTimeout,
  OPENING_ATTEMPT_TIMEOUT_MS,
  type FriendVoiceInput,
  PLACE_ATTEMPT_TIMEOUT_MS,
  attemptAllowanceMs,
  friendAttemptBudget,
  friendComposePrompt,
  friendVoiceSystem,
  katWalkProblem,
  onboardingReplySchemaForTurn,
  speakFriend,
} from './friend-voice';
import { EMPTY_ONBOARDING_CAPTURE } from './onboarding-turn';
import { applyModelAnswer, draftAnswerProblem } from './parent-answer';
import { intakePageTraffic, unsentPageText } from './unsent-page';

beforeEach(() => {
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', undefined);
  vi.stubEnv('FRIEND_VOICE_KEEP_ANSWERING_ENABLED', 'false');
  vi.stubEnv('INTAKE_KAT_WALK_ENABLED', undefined);
  vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', undefined);
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'false');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function blank(over: Partial<FriendVoiceInput> & Pick<FriendVoiceInput, 'step'>): FriendVoiceInput {
  return {
    language: 'en',
    address: 'tu',
    introduce: false,
    parentWords: 'hi',
    recentTurns: [],
    placeLabel: null,
    agesLabel: null,
    ageMonths: [],
    findLines: [],
    listKind: 'none',
    activity: null,
    day: null,
    parentName: null,
    ...over,
  };
}

const NAMES = {
  postal: true,
  kids: false,
  ages: false,
  name: true,
  gmail: false,
  calendar: false,
  schedule: true,
  coparent: true,
} as const;

const AGES = { ...NAMES, kids: true, name: false };

const SWIM_LINE = 'Swim at the rec centre (ages 3-5) - Saturday 10:00';
const STORY_LINE = 'Story time at the library (all ages) - Tuesday 10:30';
const OPENER = 'I looked near you for what fits a 4-year-old.';
const SWIM_BUBBLE = 'Swim at the rec centre on Saturday at 10:00, made for ages 3-5.';
const STORY_BUBBLE = 'Story time at the library, Tuesday at 10:30, any age is welcome.';

function mapInput(): FriendVoiceInput {
  return blank({
    step: 'find_show',
    parentWords: "she's 4",
    placeLabel: 'M5V',
    ageMonths: [48],
    findLines: [SWIM_LINE, STORY_LINE],
    findGroups: [
      { category: 'swimming', lines: [SWIM_LINE] },
      { category: 'parent_baby', lines: [STORY_LINE] },
    ],
  });
}

describe('a line over 160 characters', () => {
  it('stays too long when one token cannot split, and splits when the sentences fit in three', () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const input = blank({ step: 'kids_names', parentWords: 'hi' });
    expect(katWalkProblem(input, { reply: 'x'.repeat(161), asks: false })).toBe('too_long');
    const long = `${'A'.repeat(90)}. ${'B'.repeat(90)}.`;
    expect(long.length).toBeGreaterThan(160);
    expect(katWalkProblem(input, { reply: long, asks: false })).toBeNull();
  });

  it('does not refuse length while the walk is off', () => {
    const input = blank({ step: 'kids_names', parentWords: 'hi' });
    expect(katWalkProblem(input, { reply: 'x'.repeat(161), asks: false })).toBeNull();
  });
});

describe('speakFriend sends a usable reply', () => {
  for (const walk of [false, true]) {
    const label = walk ? 'walk on' : 'walk off';

    it(`sends a splittable opener that runs past 160, then would have had no group lead (${label})`, async () => {
      if (walk) vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
      const first =
        'I looked near you for what fits the kids this week, and these are the programs the city pages listed for their ages before the week fills up.';
      const second =
        'I will tell you what turned up once I have read the lines and kept only the times and ages those lines actually say.';
      const opener = `${first} ${second}`;
      expect(first.length).toBeLessThanOrEqual(160);
      expect(second.length).toBeLessThanOrEqual(160);
      expect(opener.length).toBeGreaterThan(160);
      const prompts: string[] = [];
      const spoken = await speakFriend(
        {
          async compose(_input, options) {
            prompts.push(options?.prompt ?? 'full');
            if (prompts.length > 1) return { reply: first, groupLeads: null };
            return { reply: opener, groupLeads: [SWIM_BUBBLE, STORY_BUBBLE] };
          },
        },
        mapInput(),
        { page: async () => undefined },
      );
      expect(prompts).toEqual(['full']);
      expect(spoken.source).not.toBe('unsent');
      expect(spoken.body.length).toBeGreaterThan(0);
      expect(spoken.body).toContain('Saturday');
    });

    it(`keeps the clean sentence of a lead that also invents a time (${label})`, async () => {
      if (walk) vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
      const mixed =
        'Swim at the rec centre on Tuesday at 10:30. Swim at the rec centre on Saturday at 10:00, for ages 3-5.';
      const prompts: string[] = [];
      const spoken = await speakFriend(
        {
          async compose(_input, options) {
            prompts.push(options?.prompt ?? 'full');
            return { reply: OPENER, groupLeads: [mixed, STORY_BUBBLE] };
          },
        },
        mapInput(),
        { page: async () => undefined },
      );
      expect(prompts).toEqual(['full']);
      expect(spoken.source).not.toBe('unsent');
      expect(spoken.body).toContain('Saturday');
      expect(spoken.body).not.toContain('on Tuesday');
    });

    it(`sends nothing when a lead is only an invented sentence (${label})`, async () => {
      if (walk) vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
      const prompts: string[] = [];
      const spoken = await speakFriend(
        {
          async compose(_input, options) {
            prompts.push(options?.prompt ?? 'full');
            return {
              reply: OPENER,
              groupLeads: ['Swim at the rec centre on Tuesday at 10:30.', STORY_BUBBLE],
            };
          },
        },
        mapInput(),
        { page: async () => undefined },
      );
      expect(prompts).toEqual(['full', 'short', 'short', 'short']);
      expect(spoken).toMatchObject({ source: 'unsent', body: '' });
    });

    it(`drops a registration claim and sends the rest without another compose (${label})`, async () => {
      if (walk) vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
      const prompts: string[] = [];
      const spoken = await speakFriend(
        {
          async compose(_input, options) {
            prompts.push(options?.prompt ?? 'full');
            return { reply: 'Happy to help. You are registered. What are their names?' };
          },
        },
        blank({ step: 'kids_names', parentWords: 'hi' }),
        { page: async () => undefined },
      );
      expect(prompts).toEqual(['full']);
      expect(spoken.source).not.toBe('unsent');
      expect(spoken.body).not.toMatch(/registered/i);
      expect(spoken.body).toMatch(/names\?/i);
    });

    it(`turns a literal backslash-n into a real line break (${label})`, async () => {
      if (walk) vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
      const spoken = await speakFriend(
        {
          async compose() {
            return { reply: "Glad you wrote.\\nWhat are the kids' names?" };
          },
        },
        blank({ step: 'kids_names', parentWords: 'hi' }),
        { page: async () => undefined },
      );
      expect(spoken.body).toContain('\n');
      expect(spoken.body).not.toContain('\\n');
      expect(spoken.source).not.toBe('unsent');
    });

    it(`continues after a place timeout without the place (${label})`, async () => {
      if (walk) vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
      const calls: FriendVoiceInput[] = [];
      const spoken = await speakFriend(
        {
          async compose(input) {
            calls.push(input);
            if (!input.placeSkipped) throw new FriendAttemptTimeout();
            return { reply: "I can look for swimming. What are the kids' names?" };
          },
        },
        blank({ step: 'place', parentWords: 'Do you have swimming near you?' }),
        { page: async () => undefined },
      );
      expect(calls).toHaveLength(2);
      expect(calls[1]?.placeSkipped).toBe(true);
      expect(spoken.source).not.toBe('unsent');
      expect(spoken.body).toMatch(/swimming/i);
      expect(spoken.body).not.toMatch(/postal|zip/i);
    });
  }

  it('shares one attempt budget and sends a guard-clean draft already in hand', async () => {
    expect(attemptAllowanceMs(0, FRIEND_ATTEMPT_TIMEOUT_MS)).toBe(0);
    expect(attemptAllowanceMs(3_000, 8_000)).toBe(3_000);
    expect(attemptAllowanceMs(FRIEND_ATTEMPT_TIMEOUT_MS, FRIEND_ATTEMPT_TIMEOUT_MS)).toBe(
      FRIEND_ATTEMPT_TIMEOUT_MS,
    );
    const listing = blank({
      step: 'activities',
      parentWords: 'swim lessons',
      findLines: ['Tot Swim'],
      search: { ran: true, empty: false },
    });
    const kept = await speakFriend(
      {
        async compose() {
          return { reply: 'Tot Swim is on.\n\nWhich of these works?' };
        },
      },
      listing,
      { page: async () => undefined },
    );
    const pages: string[] = [];
    const spoken = await speakFriend(
      {
        async compose() {
          return { reply: 'What are the kids names? And how old are they?' };
        },
      },
      listing,
      {
        page: async (text) => {
          pages.push(text);
        },
        fallbackDraft: kept,
      },
    );
    expect(spoken.body).toBe(kept.body);
    expect(spoken.body).toContain('Tot Swim');
    expect(spoken.source).not.toBe('unsent');
    expect(pages).toEqual([]);
  });

  it('sends a guard-clean reply when every earlier compose fails and nothing is in hand', async () => {
    const pages: string[] = [];
    const spoken = await speakFriend(
      {
        async compose(_input, options) {
          if (options?.fast) return { reply: "What are the kids' names?" };
          if (options?.prompt === 'short') throw new FriendAttemptTimeout();
          return { reply: 'How old are the kids? And what are their names?' };
        },
      },
      blank({
        step: 'kids_names',
        parentWords: "we're also expecting another baby in March",
      }),
      {
        page: async (text) => {
          pages.push(text);
        },
      },
    );
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toMatch(/names/i);
    expect(spoken.body).not.toMatch(/And what are their names/i);
    expect(pages).toEqual([]);
  });

  it.each(['turn', 'place', 'opening'] as const)(
    'sends a guard-clean reply when every compose is refused (%s) and nothing is kept',
    async (shape) => {
      const place = shape === 'place';
      const clean = place ? 'Which city should I look in?' : "What are the kids' names?";
      const refused = 'How old are the kids? And what are their names?';
      const pages: string[] = [];
      const spoken = await speakFriend(
        {
          async compose(input) {
            const problem = input.retry?.problem ?? '';
            if (problem.includes('The last draft was not sent')) return { reply: clean };
            return { reply: refused };
          },
        },
        blank({
          step: place ? 'place' : 'kids_names',
          parentWords: "we're also expecting another baby in March",
        }),
        {
          page: async (text) => {
            pages.push(text);
          },
          ...(shape === 'opening' ? { attemptTimeoutMs: OPENING_ATTEMPT_TIMEOUT_MS } : {}),
        },
      );
      expect(spoken.source).not.toBe('unsent');
      expect(spoken.body).toBe(clean);
      expect(spoken.body).not.toMatch(/How old/);
      expect(pages).toEqual([]);
    },
  );

  it('does not run the fast pass beside the main compose', async () => {
    vi.useFakeTimers();
    try {
      let inFlight = 0;
      let maxInFlight = 0;
      let started = 0;
      const spoken = speakFriend(
        {
          async compose(_input, options) {
            started += 1;
            const first = started === 1;
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            try {
              if (first) {
                await new Promise<void>((resolve, reject) => {
                  const timer = setTimeout(resolve, 6_000);
                  const abort = () => {
                    clearTimeout(timer);
                    reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                  };
                  if (options?.signal?.aborted) {
                    abort();
                    return;
                  }
                  options?.signal?.addEventListener('abort', abort, { once: true });
                });
              }
            } finally {
              inFlight -= 1;
            }
            if (options?.fast || !first) return { reply: "What are the kids' names?" };
            return { reply: 'How old are the kids? And what are their names?' };
          },
        },
        blank({ step: 'kids_names', parentWords: 'hi' }),
        { page: async () => undefined },
      );
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await spoken;
      expect(maxInFlight).toBe(1);
      expect(result.source).not.toBe('unsent');
      expect(result.body).toMatch(/names/i);
      expect(result.body).not.toMatch(/How old/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not send a kept name ask on a listing turn', async () => {
    const kept = await speakFriend(
      {
        async compose() {
          return { reply: 'Swim lessons, nice!\n\nWhat should I call you?' };
        },
      },
      blank({ step: 'names', parentWords: 'swim lessons' }),
      { page: async () => undefined },
    );
    expect(kept.body).toMatch(/call you/i);
    const pages: string[] = [];
    const spoken = await speakFriend(
      {
        async compose(_input, options) {
          if (options?.fast) return { reply: 'Tot Swim is on.\n\nWhich of these works?' };
          throw new FriendAttemptTimeout();
        },
      },
      blank({
        step: 'activities',
        parentWords: 'swim lessons',
        findLines: ['{"name":"Tot Swim"}'],
        search: { ran: true, empty: false },
      }),
      {
        page: async (text) => {
          pages.push(text);
        },
        fallbackDraft: kept,
      },
    );
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toContain('Tot Swim');
    expect(spoken.body).toMatch(/Which of these works\?/);
    expect(spoken.body).not.toMatch(/call you/i);
    expect(pages).toEqual([]);
  });

  it('a hedge sends the short reply and does not start the full compose', async () => {
    const seen: string[] = [];
    const started = performance.now();
    const spoken = await speakFriend(
      {
        async compose(_input, options) {
          const kind = options?.prompt ?? 'full';
          seen.push(kind);
          if (kind === 'full') {
            return await new Promise(() => {});
          }
          return { reply: "What are the kids' names?" };
        },
      },
      blank({ step: 'kids_names', parentWords: 'Toronto, 3' }),
      { page: async () => undefined, hedge: true },
    );
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(seen).toEqual(['short']);
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toMatch(/names/i);
  });

  it('a listing hedges with the short prompt, and a stored map on a later ask does not', async () => {
    const seen: string[] = [];
    const compose = async (_input: FriendVoiceInput, options?: { prompt?: 'full' | 'short' }) => {
      seen.push(options?.prompt ?? 'full');
      return { reply: "What are the kids' names?" };
    };
    const started = performance.now();
    const spoken = await speakFriend(
      { compose },
      blank({
        step: 'activities',
        parentWords: 'swim lessons',
        findLines: ['Tot Swim'],
      }),
      { page: async () => undefined, hedge: true },
    );
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(seen).toEqual(['short']);
    expect(spoken.body).toMatch(/names/i);
    expect(spoken.source).not.toBe('unsent');

    seen.length = 0;
    const later = await speakFriend(
      {
        async compose(_input, options) {
          seen.push(options?.prompt ?? 'full');
          return { reply: 'What should I call you?' };
        },
      },
      blank({
        step: 'names',
        parentWords: 'can you add my husband Sam to this too?',
        findLines: ['Tot Swim'],
      }),
      { page: async () => undefined, hedge: true },
    );
    expect(seen).toEqual(['full']);
    expect(later.source).not.toBe('unsent');
  });

  it('a hedge does not send a short draft the guard refused', async () => {
    const refused = 'What are the kids names? And how old are they?';
    const seen: string[] = [];
    const spoken = await speakFriend(
      {
        async compose(input, options) {
          const kind = input.retry ? 'rewrite' : (options?.prompt ?? 'full');
          seen.push(kind);
          if (kind === 'full') return await new Promise(() => {});
          if (kind === 'short') return { reply: refused };
          return { reply: "What are the kids' names?" };
        },
      },
      blank({ step: 'kids_names', parentWords: 'Toronto, 3' }),
      { page: async () => undefined, hedge: true },
    );
    expect(seen).toEqual(['short', 'rewrite']);
    expect(spoken.body).toMatch(/names/i);
    expect(spoken.body).not.toMatch(/how old/i);
    expect(spoken.source).not.toBe('unsent');
  });

  it('a refused short compose is rewritten without starting the full prompt', async () => {
    const started = performance.now();
    const seen: string[] = [];
    const spoken = await speakFriend(
      {
        async compose(input, options) {
          const kind = input.retry ? 'rewrite' : (options?.prompt ?? 'full');
          seen.push(kind);
          if (kind === 'full') return await new Promise(() => {});
          if (kind === 'short') return { reply: 'What are the kids names? And how old are they?' };
          return { reply: "What are the kids' names?" };
        },
      },
      blank({ step: 'ages', parentWords: 'Toronto, 3' }),
      { page: async () => undefined, hedge: true },
    );
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(seen).toEqual(['short', 'rewrite']);
    expect(spoken.body).toMatch(/names/i);
    expect(spoken.body).not.toMatch(/how old/i);
    expect(spoken.source).not.toBe('unsent');
  });

  it('does not hedge a step that is not an intake age or a listing', async () => {
    const seen: string[] = [];
    const spoken = await speakFriend(
      {
        async compose(_input, options) {
          seen.push(options?.prompt ?? 'full');
          return { reply: 'Got it.' };
        },
      },
      blank({ step: 'ack', parentWords: 'thanks' }),
      { page: async () => undefined, hedge: true },
    );
    expect(seen).toEqual(['full']);
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toMatch(/Got it/);
  });

  it('a timeout is one faster model pass, not four hangs', async () => {
    vi.stubEnv('FRIEND_VOICE_KEEP_ANSWERING_ENABLED', 'true');
    const seen: string[] = [];
    const spoken = await speakFriend(
      {
        async compose(_input, options) {
          seen.push(options?.fast ? 'fast' : (options?.prompt ?? 'full'));
          if (!options?.fast) throw new FriendAttemptTimeout();
          return { reply: "What are the kids' names?" };
        },
      },
      blank({ step: 'kids_names', parentWords: 'ok no thanks' }),
      { page: async () => undefined },
    );
    expect(seen).toEqual(['full', 'fast']);
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toMatch(/names/i);
  });

  it('still sends the long opener when keep-answering is on', async () => {
    vi.stubEnv('FRIEND_VOICE_KEEP_ANSWERING_ENABLED', 'true');
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const first =
      'I looked near you for what fits the kids this week, and these are the programs the city pages listed for their ages before the week fills up.';
    const second =
      'I will tell you what turned up once I have read the lines and kept only the times and ages those lines actually say.';
    const prompts: string[] = [];
    const spoken = await speakFriend(
      {
        async compose(_input, options) {
          prompts.push(options?.prompt ?? 'full');
          if (prompts.length > 1) return { reply: first, groupLeads: null };
          return { reply: `${first} ${second}`, groupLeads: [SWIM_BUBBLE, STORY_BUBBLE] };
        },
      },
      mapInput(),
      { page: async () => undefined },
    );
    expect(prompts).toEqual(['full']);
    expect(spoken.source).not.toBe('unsent');
  });
});

describe('place attempt budget', () => {
  it('gives the place about 20s, and an explicit timeout wins', () => {
    expect(PLACE_ATTEMPT_TIMEOUT_MS).toBe(20_000);
    expect(friendAttemptBudget(blank({ step: 'place' }))).toBe(20_000);
    expect(friendAttemptBudget(blank({ step: 'place' }), { attemptTimeoutMs: 1_000 })).toBe(1_000);
    expect(friendAttemptBudget(blank({ step: 'ages' }))).toBe(FRIEND_ATTEMPT_TIMEOUT_MS);
    expect(friendAttemptBudget(blank({ step: 'place', placeSkipped: true }))).toBe(
      FRIEND_ATTEMPT_TIMEOUT_MS,
    );
  });
});

describe('names and an expecting parent', () => {
  const empty = { ...EMPTY_ONBOARDING_CAPTURE, parentName: 'True', scheduleAdds: [] };

  it('keeps the name and the due date the model returned, and drops a day that is not real', () => {
    const named = applyModelAnswer(empty, { childName: 'True' });
    expect(named.parentName).toBe('True');
    expect(named.children).toEqual([{ name: 'True', ageMonths: null, agePrecision: null }]);
    const misfiled = applyModelAnswer(empty, { childName: 'True', parentNameMisfiled: true });
    expect(misfiled.parentName).toBeNull();
    expect(misfiled.children[0]?.name).toBe('True');
    expect(named.children[0]?.dateOfBirth).toBeUndefined();
    const due = applyModelAnswer(empty, {
      childName: 'True',
      expecting: true,
      dueDate: '2026-03-03',
    });
    expect(due.expecting).toBe(true);
    expect(due.dueDate).toBe('2026-03-03');
    expect(due.children[0]?.dueDate).toBe('2026-03-03');
    expect(due.children[0]?.dateOfBirth).toBeUndefined();
    const invented = applyModelAnswer(empty, { expecting: true, dueDate: '2026-02-31' });
    expect(invented.expecting).toBe(true);
    expect(invented.dueDate).toBeUndefined();
    expect(applyModelAnswer(empty, {}).expecting).toBeUndefined();
    expect(draftAnswerProblem({ arguedName: true })).toBe('argued_name');
    expect(draftAnswerProblem({ reasked: true })).toBe('reasked');
    expect(draftAnswerProblem({ expecting: true, stillAsksAge: true })).toBe('expecting_age');
    expect(draftAnswerProblem({ expecting: true })).toBeNull();
  });

  it('keeps the name True when the draft says it is not a name', async () => {
    const spoken = await speakFriend(
      {
        async compose(_input, options) {
          if (options?.prompt === 'short') {
            return {
              reply: 'True. How old is True?',
              childName: 'True',
              arguedName: false,
              parentNameMisfiled: true,
              capture: { parentName: 'True', children: [] },
            };
          }
          return {
            reply: "That doesn't look like a first name. What are their names?",
            arguedName: true,
            childName: 'True',
            parentNameMisfiled: true,
            capture: { parentName: 'True', children: [] },
          };
        },
      },
      blank({ step: 'kids_names', parentWords: 'True', checklist: NAMES }),
      { page: async () => undefined },
    );
    expect(spoken.source).toBe('retry');
    expect(spoken.body).toMatch(/True/);
    expect(spoken.body).not.toMatch(/not a name|doesn't look like/i);
    expect(spoken.capture.children.some((child) => child.name === 'True')).toBe(true);
    expect(spoken.capture.parentName).toBeNull();
  });

  it('sends a reply when every retry flags the name', async () => {
    const pages: string[] = [];
    let calls = 0;
    const spoken = await speakFriend(
      {
        async compose() {
          calls += 1;
          if (calls < 3) {
            return {
              reply: "That doesn't look like a first name.",
              arguedName: true,
              childName: 'True',
            };
          }
          return {
            reply: 'True. How old is True?',
            arguedName: true,
            childName: 'True',
          };
        },
      },
      blank({ step: 'kids_names', parentWords: 'True', checklist: NAMES }),
      {
        page: async () => {
          pages.push('paged');
        },
      },
    );
    expect(calls).toBe(3);
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toMatch(/How old is True/);
    expect(spoken.body).not.toMatch(/doesn't look like/i);
    expect(pages).toEqual([]);
  });

  it('drops the sentence the model marked and still sends when every retry flags the name', async () => {
    const pages: string[] = [];
    let calls = 0;
    const spoken = await speakFriend(
      {
        async compose() {
          calls += 1;
          return {
            reply: "That doesn't look like a first name. How old is True?",
            arguedName: true,
            childName: 'True',
            nameArgument: "That doesn't look like a first name.",
          };
        },
      },
      blank({ step: 'kids_names', parentWords: 'True', checklist: NAMES }),
      {
        page: async () => {
          pages.push('paged');
        },
      },
    );
    expect(calls).toBe(2);
    expect(spoken.source).toBe('retry');
    expect(spoken.body).toMatch(/How old is True/);
    expect(spoken.body).not.toMatch(/doesn't look like/i);
    expect(pages).toEqual([]);
  });

  it("keeps a parent who shares their child's name", async () => {
    const stored = applyModelAnswer(
      { ...EMPTY_ONBOARDING_CAPTURE, parentName: 'Sam' },
      { childName: 'Sam' },
    );
    expect(stored.parentName).toBe('Sam');
    expect(stored.children).toEqual([{ name: 'Sam', ageMonths: null, agePrecision: null }]);
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: 'Sam. How old is Sam?',
            childName: 'Sam',
            parentNameMisfiled: false,
            capture: { parentName: 'Sam', children: [] },
          };
        },
      },
      blank({
        step: 'kids_names',
        parentWords: 'Sam',
        parentName: 'Sam',
        checklist: NAMES,
      }),
    );
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.capture.parentName).toBe('Sam');
    expect(spoken.capture.children.some((child) => child.name === 'Sam')).toBe(true);
  });

  it('keeps a childName the draft returns when children is empty', async () => {
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: 'true. How old is true?',
            childName: 'true',
            capture: { children: [] },
          };
        },
      },
      blank({ step: 'ages', parentWords: 'My kid first name is true', checklist: AGES }),
      { page: async () => undefined },
    );
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.capture.children.some((child) => child.name === 'true')).toBe(true);
  });

  it('does not say got it and then ask the same names question', async () => {
    const spoken = await speakFriend(
      {
        async compose(_input, options) {
          if (options?.prompt === 'short')
            return { reply: 'True. How old is True?', reasked: false };
          return { reply: 'Got it, thanks. What are their names?', reasked: true };
        },
      },
      blank({ step: 'kids_names', parentWords: 'True', checklist: NAMES }),
      { page: async () => undefined },
    );
    expect(spoken.source).toBe('retry');
    expect(spoken.body).toMatch(/How old is True/);
    expect(spoken.body).not.toMatch(/what are their names/i);
  });

  it('treats an expecting draft as the ages answer and does not ask the age again', async () => {
    const spoken = await speakFriend(
      {
        async compose(_input, options) {
          if (options?.prompt === 'short') {
            return {
              reply:
                "That's lovely. Are you looking for an older sibling, a prenatal class, or nothing yet?",
              expecting: true,
              ageGiven: true,
              stillAsksAge: false,
            };
          }
          return {
            reply: 'No problem, take your time. How old is True?',
            expecting: true,
            ageGiven: true,
            stillAsksAge: true,
          };
        },
      },
      blank({
        step: 'ages',
        parentWords: "Hasn't come yet",
        children: [{ name: 'True', ageMonths: null }],
        checklist: AGES,
      }),
      { page: async () => undefined },
    );
    expect(spoken.source).toBe('retry');
    expect(spoken.body).not.toMatch(/how old/i);
    expect(spoken.body).toMatch(/prenatal|sibling|nothing/i);
    expect(spoken.capture.expecting).toBe(true);
    expect(spoken.capture.ageGiven).toBe(true);
    expect(spoken.capture.dueDate ?? null).toBeNull();
  });

  it('does not send an age question when every draft still asks it', async () => {
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: 'How old is the baby?',
            expecting: true,
            ageGiven: true,
            stillAsksAge: true,
          };
        },
      },
      blank({ step: 'place', parentWords: "Hasn't come yet" }),
      { page: async () => undefined },
    );
    expect(spoken.source).toBe('unsent');
    expect(spoken.body).toBe('');
    expect(spoken.capture.expecting).toBe(true);
    expect(spoken.capture.ageGiven).toBe(true);
    expect(spoken.capture.children.some((child) => child.dateOfBirth)).toBe(false);
  });

  it('does not send a reply that says a name is not a name', async () => {
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: 'True is not a name.',
            arguedName: true,
            nameArgument: 'True is not a name.',
            childName: 'True',
          };
        },
      },
      blank({ step: 'kids_names', parentWords: 'True' }),
      { page: async () => undefined },
    );
    expect(spoken.source).toBe('unsent');
    expect(spoken.body).not.toMatch(/not a name/i);
    expect(spoken.capture.children.some((child) => child.name === 'True')).toBe(true);
  });

  it('does not send a denial of signup, and keeps the signup ask', async () => {
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: "I can't open links from here, and I don't do sign-ups.",
            deniesCapability: true,
            signupAsk: true,
          };
        },
      },
      blank({ step: 'activities', parentWords: '请给孩子报名' }),
      { page: async () => undefined },
    );
    expect(spoken.source).toBe('unsent');
    expect(spoken.body).toBe('');
    expect(spoken.signupAsk).toBe(true);
  });

  it('saves the due date the model returned, and not a birth date', async () => {
    const spoken = await speakFriend(
      {
        async compose(_input, options) {
          if (options?.prompt === 'short') {
            return {
              reply: 'March, how lovely. Are you looking for a prenatal class, or nothing yet?',
              expecting: true,
              dueDate: '2026-03-03',
              ageGiven: true,
              stillAsksAge: false,
              capture: { children: [{ name: 'True', ageMonths: null }] },
            };
          }
          return {
            reply: 'No problem. How old is True?',
            expecting: true,
            dueDate: '2026-03-03',
            stillAsksAge: true,
            capture: { children: [{ name: 'True', ageMonths: null }] },
          };
        },
      },
      blank({
        step: 'ages',
        parentWords: 'due March 3',
        now: new Date('2026-01-15T15:00:00.000Z'),
        timeZone: 'America/Toronto',
        children: [{ name: 'True', ageMonths: null }],
        checklist: AGES,
      }),
      { page: async () => undefined },
    );
    expect(spoken.source).toBe('retry');
    expect(spoken.body).not.toMatch(/how old/i);
    expect(spoken.capture.expecting).toBe(true);
    expect(spoken.capture.dueDate).toBe('2026-03-03');
    expect(spoken.capture.children.some((child) => child.dueDate === '2026-03-03')).toBe(true);
    expect(spoken.capture.children.some((child) => child.dateOfBirth === '2026-03-03')).toBe(false);
  });

  it('asks the model for the fields on a dark names turn, and leaves a recorded prompt alone', async () => {
    const ages = await friendVoiceSystem({ step: 'ages' }, false);
    const question = await friendVoiceSystem(
      { step: 'ages', parentWords: 'what kind of things do you find for them?' },
      false,
    );
    expect(question.system).toBe(ages.system);
    expect(ages.system).not.toContain('prenatal');
    const ack = await friendVoiceSystem({ step: 'ack' }, false);
    expect(ack.system).not.toContain('prenatal');
    const live = await friendComposePrompt({ step: 'ages' }, false);
    expect(live.system).toContain('prenatal');
    const liveAck = await friendComposePrompt({ step: 'ack' }, false);
    expect(liveAck.system.startsWith(ack.system)).toBe(true);
    expect(liveAck.system).toContain('signupAsk');
    const place = await friendVoiceSystem({ step: 'place' }, false);
    const livePlace = await friendComposePrompt({ step: 'place' }, false);
    expect(place.system).not.toContain('signupAsk');
    expect(livePlace.system).toContain('expecting');
    expect(livePlace.system).toContain('signupAsk');
    const dark = await onboardingReplySchemaForTurn({ step: 'ages' });
    expect(dark.properties).toHaveProperty('dueDate');
    expect(dark.properties).toHaveProperty('childName');
    expect(dark.properties).toHaveProperty('ageGiven');
    expect(dark.properties).toHaveProperty('nameArgument');
    expect(dark.properties).toHaveProperty('parentNameMisfiled');
    expect(dark.required).toEqual(
      expect.arrayContaining(['expecting', 'arguedName', 'reasked', 'parentNameMisfiled']),
    );
    const other = await onboardingReplySchemaForTurn({ step: 'ack' });
    expect(other.properties).not.toHaveProperty('dueDate');
    expect(other.properties).not.toHaveProperty('nameArgument');
    expect(other.properties).not.toHaveProperty('parentNameMisfiled');
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', 'true');
    const lit = await onboardingReplySchemaForTurn({ step: 'ages' });
    expect(lit.properties).not.toHaveProperty('dueDate');
    expect(lit.properties).not.toHaveProperty('nameArgument');
    expect(lit.properties).not.toHaveProperty('parentNameMisfiled');
    expect(lit.properties).toHaveProperty('expecting');
    const litPrompt = await friendComposePrompt({ step: 'kids_names', parentWords: 'True' }, false);
    expect(litPrompt.system).toContain('expecting');
    expect(litPrompt.system).toContain('signupAsk');
  });
});

describe('unsent page trace', () => {
  const familyId = '11111111-1111-1111-1111-111111111111';
  const sessionId = '22222222-2222-2222-2222-222222222222';

  it('adds a family hash and a short session id, and never a phone', () => {
    const text = unsentPageText('ages', 'voice_unavailable', { familyId, sessionId });
    expect(text).toMatch(
      /^onboarding friend voice unsent step=ages reason=voice_unavailable family=[0-9a-f]+ session=22222222$/,
    );
    expect(text).not.toMatch(/\+\d/);
    expect(intakePageTraffic()).toBe('live');
    expect(intakePageTraffic({ providerMessageId: 'hale-prod-gate-abc' })).toBe('text-gate');
    expect(intakePageTraffic({ phoneE164: '+14375550100' })).toBe('canary');
    expect(intakePageTraffic({ phoneE164: '+14375550142' })).toBe('probe');
  });

  it('pages a real family with the trace and not the phone', async () => {
    const pages: string[] = [];
    const spoken = await speakFriend(undefined, blank({ step: 'ages', parentWords: 'hi' }), {
      page: async (text) => {
        pages.push(text);
      },
      pageTrace: { familyId, sessionId },
    });
    expect(spoken.fallback).toBe('voice_unavailable');
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatch(/family=[0-9a-f]+/);
    expect(pages[0]).toContain('session=22222222');
    expect(pages[0]).not.toMatch(/\+\d/);
    expect(pages[0]).toContain('onboarding friend voice unsent step=ages reason=voice_unavailable');
  });

  for (const [traffic, trace] of [
    ['canary', { phoneE164: '+14375550100', sessionId }],
    [
      'text-gate',
      { phoneE164: '+14375550100', providerMessageId: 'hale-prod-gate-abc', sessionId },
    ],
    ['probe', { phoneE164: '+14375550142', sessionId }],
  ] as const) {
    it(`does not page #ops for ${traffic} traffic`, async () => {
      const pages: string[] = [];
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      await speakFriend(undefined, blank({ step: 'ages', parentWords: 'hi' }), {
        page: async (text) => {
          pages.push(text);
        },
        pageTrace: trace,
      });
      expect(pages).toEqual([]);
      expect(info.mock.calls.map((call) => String(call.at(-1))).join('\n')).toContain(
        `traffic=${traffic}`,
      );
    });
  }
});
