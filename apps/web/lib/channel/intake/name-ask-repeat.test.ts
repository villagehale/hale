import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createFriendVoiceComposer,
  replyWithoutRepeatedKidsNameAsk,
  speakFriend,
  type FriendTurn,
  type FriendVoiceInput,
} from './friend-voice';

/**
 * Stored Dec 25 intake replies. The composer returns those Hale lines and makes
 * no model call. The child's name question was its own bubble beside the class
 * lines. A repeat must leave the class lines and the link, and must not send
 * the name question again.
 */

const NAME_ASK = "What's your son's name?";

const FIRST_LINK =
  'https://www.toronto.ca/explore-enjoy/parks-recreation/program-activities/sports/drop-in-sports-map/';
const DRUM_LINK =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/making-music/215455?locale=en-US';
const CLOSER_LINK =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/making-music/214445?locale=en-US';
const THURSDAY_LINK =
  'https://ca.apm.activecommunities.com/toronto/Activity_Search/making-music-with-caregiver/217881?locale=en-US';

const FIRST_REPLY = [
  'Leisure Skate at Downsview Arena is on Sundays 3:30-5:00 PM.',
  'All ages, Dec 27 to Jan 3.',
  NAME_ASK,
  FIRST_LINK,
].join('\n\n');

const DRUM_REPLY = [
  'Closest to drums is Making Music at Beaches Rec Centre.',
  'Saturdays 9:30–10:30 AM, Jan 9 to Mar 6, $63.72 (ages 3–5).',
  NAME_ASK,
  DRUM_LINK,
].join('\n\n');

const CLOSER_REPLY = [
  'Making Music at Parkway Forest Cmty Centre is closer.',
  'Saturdays 1:00–1:30 PM, Jan 9 to Mar 6, $63.72 (ages 3–5).',
  NAME_ASK,
  CLOSER_LINK,
].join('\n\n');

const THURSDAY_REPLY = [
  'Making Music with Caregiver at Mitchell Field Cmty Centre.',
  'Thursdays 4:45–5:15 PM, Jan 7 to Mar 4, $63.72 (ages 4–5).',
  'Does a late afternoon Thursday work better?',
  THURSDAY_LINK,
].join('\n\n');

const YES_REPLY = [
  'Glad Thursday afternoon works! There are 3 spots left in that one.',
  NAME_ASK,
].join('\n\n');

const CHECKLIST = {
  postal: true,
  kids: true,
  ages: true,
  name: false,
  gmail: false,
  calendar: false,
  activities: true,
  schedule: false,
  coparent: false,
  google: false,
};

beforeEach(() => {
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
  vi.stubEnv('FRIEND_VOICE_KEEP_ANSWERING_ENABLED', 'false');
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'false');
  vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'false');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function turn(
  over: Partial<FriendVoiceInput> & Pick<FriendVoiceInput, 'parentWords'>,
): FriendVoiceInput {
  return {
    step: 'names',
    language: 'en',
    address: 'tu',
    introduce: false,
    recentTurns: [],
    placeLabel: 'Toronto',
    agesLabel: '5',
    ageMonths: [60],
    findLines: [],
    listKind: 'none',
    activity: null,
    day: null,
    parentName: null,
    checklist: CHECKLIST,
    ...over,
  };
}

async function speakStored(
  reply: string,
  input: FriendVoiceInput,
  asksKidsName: boolean,
): Promise<{ calls: number; spoken: Awaited<ReturnType<typeof speakFriend>> }> {
  let calls = 0;
  const spoken = await speakFriend(
    {
      async compose() {
        calls += 1;
        return { reply, asks: true, asksKidsName, wantsLinks: false };
      },
    },
    input,
    { page: async () => {} },
  );
  return { calls, spoken };
}

function priorAsk(): FriendTurn[] {
  return [{ role: 'hale', body: FIRST_REPLY, asksKidsName: true }];
}

it('keeps the first stored name ask', async () => {
  const { calls, spoken } = await speakStored(
    FIRST_REPLY,
    turn({
      parentWords: 'Toronto 5 years old boy',
      findLines: [
        'Leisure Skate at Downsview Arena is on Sundays 3:30-5:00 PM.',
        'All ages, Dec 27 to Jan 3.',
        FIRST_LINK,
      ],
      findGroups: [{ category: 'skate', lines: ['Leisure Skate'], pages: [FIRST_LINK] }],
    }),
    true,
  );
  expect(calls).toBe(1);
  expect(spoken.source).toBe('composed');
  expect(spoken.prose).toContain(NAME_ASK);
  expect(spoken.prose).toContain('Leisure Skate at Downsview Arena');
  expect(spoken.bubbles.join('\n')).toContain(FIRST_LINK);
});

it('drops only the repeated stored name question and keeps the class reply', async () => {
  const cases = [
    {
      at: '1:00',
      parentWords: 'Looking for drum lessons',
      reply: DRUM_REPLY,
      lines: [
        'Closest to drums is Making Music at Beaches Rec Centre.',
        'Saturdays 9:30–10:30 AM, Jan 9 to Mar 6, $63.72 (ages 3–5).',
        DRUM_LINK,
      ],
      link: DRUM_LINK,
      keep: ['Making Music at Beaches Rec Centre', 'Saturdays 9:30'],
    },
    {
      at: '1:01',
      parentWords: 'Too far within 15min of Yorkmills & Bayview',
      reply: CLOSER_REPLY,
      lines: [
        'Making Music at Parkway Forest Cmty Centre is closer.',
        'Saturdays 1:00–1:30 PM, Jan 9 to Mar 6, $63.72 (ages 3–5).',
        CLOSER_LINK,
      ],
      link: CLOSER_LINK,
      keep: ['Parkway Forest Cmty Centre', 'Saturdays 1:00'],
    },
    {
      at: '1:03',
      parentWords: 'Yes',
      reply: YES_REPLY,
      lines: ['Glad Thursday afternoon works! There are 3 spots left in that one.'],
      link: null,
      keep: ['Glad Thursday afternoon works', '3 spots left'],
    },
  ] as const;

  const proof: unknown[] = [];
  for (const row of cases) {
    for (const asksKidsName of [true, false]) {
      const { calls, spoken } = await speakStored(
        row.reply,
        turn({
          parentWords: row.parentWords,
          recentTurns: priorAsk(),
          kidsNameAsked: true,
          findAsk: 'drum',
          findLines: [...row.lines],
          findGroups: row.link
            ? [{ category: 'music', lines: [...row.keep], pages: [row.link] }]
            : undefined,
        }),
        asksKidsName,
      );
      const bubbles = spoken.prose
        .split(/\n\s*\n/)
        .map((bubble) => bubble.trim())
        .filter((bubble) => bubble.length > 0);
      proof.push({
        at: row.at,
        asksKidsName,
        calls,
        source: spoken.source,
        fallback: spoken.fallback,
        bubbles,
      });
      expect(calls).toBeGreaterThan(0);
      expect(spoken.source).not.toBe('unsent');
      expect(spoken.prose).not.toContain(NAME_ASK);
      expect(bubbles.join('\n')).not.toContain(NAME_ASK);
      for (const line of row.keep) expect(spoken.prose).toContain(line);
      if (row.link) expect(bubbles.join('\n')).toContain(row.link);
    }
  }
  console.info(JSON.stringify({ liveModelCalls: 0, proof }, null, 2));
});

it('keeps a different question when the repeated name question comes out', async () => {
  const reply = [
    'Making Music at Beaches Rec Centre.',
    'Does Saturday morning work?',
    NAME_ASK,
    DRUM_LINK,
  ].join('\n\n');
  const { spoken } = await speakStored(
    reply,
    turn({
      parentWords: 'Looking for drum lessons',
      recentTurns: priorAsk(),
      kidsNameAsked: true,
      findLines: ['Making Music at Beaches Rec Centre.', 'Does Saturday morning work?', DRUM_LINK],
      findGroups: [{ category: 'music', lines: ['Making Music'], pages: [DRUM_LINK] }],
    }),
    true,
  );
  expect(spoken.source).not.toBe('unsent');
  expect(spoken.prose).toContain('Does Saturday morning work?');
  expect(spoken.prose).toContain('Making Music at Beaches Rec Centre');
  expect(spoken.prose).not.toContain(NAME_ASK);
  expect(spoken.bubbles.join('\n')).toContain(DRUM_LINK);
});

it('keeps the stored Thursday question that is not the name ask', async () => {
  const { spoken } = await speakStored(
    THURSDAY_REPLY,
    turn({
      parentWords: 'No terrible time in the middle of the day',
      recentTurns: priorAsk(),
      kidsNameAsked: true,
      findLines: [
        'Making Music with Caregiver at Mitchell Field Cmty Centre.',
        'Thursdays 4:45–5:15 PM, Jan 7 to Mar 4, $63.72 (ages 4–5).',
        THURSDAY_LINK,
      ],
      findGroups: [
        { category: 'music', lines: ['Making Music with Caregiver'], pages: [THURSDAY_LINK] },
      ],
    }),
    false,
  );
  expect(spoken.source).not.toBe('unsent');
  expect(spoken.prose).toContain('Does a late afternoon Thursday work better?');
  expect(spoken.prose).toContain('Mitchell Field Cmty Centre');
  expect(spoken.bubbles.join('\n')).toContain(THURSDAY_LINK);
});

const CONTINUATION = 'There are 3 spots left in that one. Does that still work?';

it('retries a draft that is only the repeated name question and sends the continuation', async () => {
  let calls = 0;
  const problems: Array<string | null> = [];
  const spoken = await speakFriend(
    {
      async compose(input) {
        calls += 1;
        problems.push(input.retry?.problem ?? null);
        if (calls < 3)
          return { reply: NAME_ASK, asks: true, asksKidsName: true, wantsLinks: false };
        return { reply: CONTINUATION, asks: true, asksKidsName: false, wantsLinks: false };
      },
    },
    turn({
      parentWords: 'Yes',
      recentTurns: priorAsk(),
      kidsNameAsked: true,
    }),
    { page: async () => {} },
  );
  expect(calls).toBeGreaterThan(2);
  expect(problems.some((problem) => problem?.includes('Do not ask it again'))).toBe(true);
  expect(spoken.source).not.toBe('unsent');
  expect(spoken.prose).toContain('There are 3 spots left in that one');
  expect(spoken.prose).toContain('Does that still work?');
  expect(spoken.prose).not.toContain(NAME_ASK);
  expect(spoken.bubbles.join('\n')).not.toContain(NAME_ASK);
});

it('does not drop a different single question from the remainder', () => {
  const reply = [
    'Making Music at Beaches Rec Centre.',
    'Does Saturday morning work?',
    DRUM_LINK,
  ].join('\n\n');
  expect(replyWithoutRepeatedKidsNameAsk(reply, priorAsk(), true)).toContain(
    'Does Saturday morning work?',
  );
  expect(replyWithoutRepeatedKidsNameAsk('Does that time work?', priorAsk(), true)).toBe(
    'Does that time work?',
  );
});

it('keeps a different single question even when the draft sets asksKidsName', async () => {
  const reply = ['Making Music at Beaches Rec Centre.', 'Does Saturday morning work?'].join('\n\n');
  const { spoken } = await speakStored(
    reply,
    turn({
      parentWords: 'Looking for drum lessons',
      recentTurns: priorAsk(),
      kidsNameAsked: true,
      findLines: ['Making Music at Beaches Rec Centre.', 'Does Saturday morning work?'],
      findGroups: [{ category: 'music', lines: ['Making Music'], pages: [] }],
    }),
    true,
  );
  expect(spoken.source).not.toBe('unsent');
  expect(spoken.prose).toContain('Does Saturday morning work?');
  expect(spoken.prose).toContain('Making Music at Beaches Rec Centre');
  expect(spoken.prose).not.toContain(NAME_ASK);
});

it('sends a different single question that is the whole draft', async () => {
  const { spoken } = await speakStored(
    'Does that time work?',
    turn({
      parentWords: 'Looking for drum lessons',
      recentTurns: priorAsk(),
      kidsNameAsked: true,
    }),
    true,
  );
  expect(spoken.source).not.toBe('unsent');
  expect(spoken.prose).toContain('Does that time work?');
  expect(spoken.prose).not.toContain(NAME_ASK);
});

it('retries again when the first rewrite is still only the repeated name question', async () => {
  let calls = 0;
  const spoken = await speakFriend(
    {
      async compose() {
        calls += 1;
        if (calls < 4)
          return { reply: NAME_ASK, asks: true, asksKidsName: true, wantsLinks: false };
        return { reply: CONTINUATION, asks: true, asksKidsName: false, wantsLinks: false };
      },
    },
    turn({
      parentWords: 'Yes',
      recentTurns: priorAsk(),
      kidsNameAsked: true,
    }),
    { page: async () => {} },
  );
  expect(calls).toBeGreaterThan(3);
  expect(spoken.source).not.toBe('unsent');
  expect(spoken.prose).toContain('There are 3 spots left in that one');
  expect(spoken.prose).toContain('Does that still work?');
  expect(spoken.prose).not.toContain(NAME_ASK);
});

it('sends the other model continuation when every bounded retry is only the repeated name question', async () => {
  let calls = 0;
  let fallbackCalls = 0;
  const spoken = await speakFriend(
    {
      async compose(_input, options) {
        calls += 1;
        if (options?.fallback) {
          fallbackCalls += 1;
          return { reply: CONTINUATION, asks: true, asksKidsName: false, wantsLinks: false };
        }
        return { reply: NAME_ASK, asks: true, asksKidsName: true, wantsLinks: false };
      },
    },
    turn({
      parentWords: 'Yes',
      recentTurns: priorAsk(),
      kidsNameAsked: true,
    }),
    { page: async () => {} },
  );
  expect(fallbackCalls).toBe(1);
  expect(calls).toBeGreaterThan(2);
  expect(spoken.source).not.toBe('unsent');
  expect(spoken.prose).toContain('There are 3 spots left in that one');
  expect(spoken.prose).toContain('Does that still work?');
  expect(spoken.prose).not.toContain(NAME_ASK);
  expect(spoken.bubbles.join('\n')).not.toContain(NAME_ASK);
  expect(spoken.body).not.toContain(NAME_ASK);
});

it('asks the fallback client after every bounded retry is only the repeated name question', async () => {
  const fake = (reply: string, asksKidsName: boolean) => {
    let calls = 0;
    const response = {
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: 'test',
      content: [
        {
          type: 'tool_use',
          id: 'toolu_test',
          name: 'reply',
          input: { reply, asks: true, asksKidsName, wantsLinks: false },
        },
      ],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 8, output_tokens: 8 },
    };
    const next = async () => {
      calls += 1;
      return response;
    };
    return {
      calls: () => calls,
      client: {
        messages: { create: next, stream: () => ({ finalMessage: next }) },
      },
    };
  };
  const primary = fake(NAME_ASK, true);
  const other = fake(CONTINUATION, false);
  const spoken = await speakFriend(
    createFriendVoiceComposer(primary.client as never, other.client as never),
    turn({
      parentWords: 'Yes',
      recentTurns: priorAsk(),
      kidsNameAsked: true,
    }),
    { page: async () => {} },
  );
  expect(primary.calls()).toBeGreaterThan(2);
  expect(other.calls()).toBe(1);
  expect(spoken.source).not.toBe('unsent');
  expect(spoken.prose).toContain('There are 3 spots left in that one');
  expect(spoken.prose).toContain('Does that still work?');
  expect(spoken.prose).not.toContain(NAME_ASK);
});

it('sends the extra model continuation when the last other model also returns only the repeated name question', async () => {
  let calls = 0;
  let fallbackCalls = 0;
  const problems: Array<string | null> = [];
  const spoken = await speakFriend(
    {
      async compose(input, options) {
        calls += 1;
        problems.push(input.retry?.problem ?? null);
        if (options?.fallback) {
          fallbackCalls += 1;
          if (fallbackCalls === 1) {
            return { reply: NAME_ASK, asks: true, asksKidsName: true, wantsLinks: false };
          }
          return { reply: CONTINUATION, asks: true, asksKidsName: false, wantsLinks: false };
        }
        return { reply: NAME_ASK, asks: true, asksKidsName: true, wantsLinks: false };
      },
    },
    turn({
      parentWords: 'Yes',
      recentTurns: priorAsk(),
      kidsNameAsked: true,
    }),
    { page: async () => {} },
  );
  expect(fallbackCalls).toBe(2);
  expect(calls).toBeGreaterThan(3);
  expect(
    problems.some(
      (problem) =>
        problem?.includes("parent's latest message still needs an answer") &&
        problem.includes("child's name") &&
        problem.includes('continue the conversation'),
    ),
  ).toBe(true);
  expect(spoken.source).not.toBe('unsent');
  expect(spoken.prose).toContain('There are 3 spots left in that one');
  expect(spoken.prose).toContain('Does that still work?');
  expect(spoken.prose).not.toContain(NAME_ASK);
  expect(spoken.bubbles.join('\n')).not.toContain(NAME_ASK);
  expect(spoken.body).not.toContain(NAME_ASK);
});

it('reports when the last other model also returns only the repeated name question', async () => {
  const errors: unknown[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
    errors.push(args);
  });
  try {
    let calls = 0;
    let fallbackCalls = 0;
    const spoken = await speakFriend(
      {
        async compose(_input, options) {
          calls += 1;
          if (options?.fallback) fallbackCalls += 1;
          return { reply: NAME_ASK, asks: true, asksKidsName: true, wantsLinks: false };
        },
      },
      turn({
        parentWords: 'Yes',
        recentTurns: priorAsk(),
        kidsNameAsked: true,
      }),
      { page: async () => {} },
    );
    expect(fallbackCalls).toBe(2);
    expect(calls).toBeGreaterThan(3);
    expect(calls).toBeLessThanOrEqual(8);
    expect(spoken.prose).not.toContain(NAME_ASK);
    expect(spoken.bubbles.join('\n')).not.toContain(NAME_ASK);
    expect(spoken.body).not.toContain(NAME_ASK);
    expect(JSON.stringify(errors)).toMatch(
      /extra attempt also returned only the repeated child-name question/,
    );
  } finally {
    spy.mockRestore();
  }
});
