import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GOOGLE_UNVERIFIED_APP_FACT } from '~/lib/channel/connect/text-connect';
import { loadCronSkill } from '~/lib/cron/skill';
import {
  type FriendComposed,
  type FriendVoiceInput,
  OPENING_ATTEMPT_TIMEOUT_MS,
  createFriendVoiceComposer,
  friendFactSlots,
  friendVoiceContext,
  friendVoiceSystem,
  judgeFriendReply,
  katWalkProblem,
  onboardingReplyToolSchema,
  openingAttemptTimeoutMs,
  pageOncePerDay,
  parseReplyTool,
  retryProblem,
  settleLitWalkReply,
  speakFriend,
  stepAfterCapture,
  tidyProse,
  yesToLink,
} from './friend-voice';
import { FRIEND_VOICE_KEEP_ANSWERING_ENABLED_ENV } from './friend-voice-keep-answering';
import { FRIEND_VOICE_MODEL_FIELDS_ENABLED_ENV } from './friend-voice-model-fields';
import {
  ONBOARDING_ORDER,
  type OnboardingChecklist,
  THREAD_V2_ORDER,
  acceptOnboardingCapture,
} from './onboarding-turn';
import {
  GOOGLE_DECLINE_KEPT_ENABLED_ENV,
  THREAD_ONBOARDING_V2_ENABLED_ENV,
} from './thread-onboarding-v2';

/**
 * VIL-721 · the onboarding friend with THREAD_ONBOARDING_V2_ENABLED dark and lit.
 *
 * Dark, every prompt the model reads (its context, its tool schema, its system prompt)
 * is the shape it was, so recorded evals keep their cache keys. Lit, the walk has the
 * activities item and ONE Google item, the model is handed the unverified-app screen
 * as a fact, and the one-link ask is held to both connectors by the model's own field.
 *
 * A composer here is a fake at the client port that returns a fixed tool value to test
 * the mechanics around it (which field becomes which capture, which draft is refused);
 * it stands in for no judgement a real model makes.
 */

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

const DARK_CHECKLIST: OnboardingChecklist = {
  postal: true,
  kids: true,
  ages: true,
  name: true,
  gmail: false,
  calendar: false,
  schedule: false,
  coparent: false,
};

const LIT_CHECKLIST: OnboardingChecklist = {
  ...DARK_CHECKLIST,
  activities: true,
  google: false,
};

const BOTH = ['gmail', 'calendar'] as const;

function lit() {
  vi.stubEnv(THREAD_ONBOARDING_V2_ENABLED_ENV, 'true');
  // The in-thread walk rides the friend walk.
  vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
}

describe('the opening attempt budget', () => {
  it('stays at 4.5s while dark, and uses the normal budget once the lit walk is on', () => {
    expect(openingAttemptTimeoutMs()).toBe(OPENING_ATTEMPT_TIMEOUT_MS);
    lit();
    expect(openingAttemptTimeoutMs()).toBeUndefined();
  });
});

// Dark is pinned, not assumed: the flags-on CI job turns every default-off flag on.
beforeEach(() => {
  vi.stubEnv(THREAD_ONBOARDING_V2_ENABLED_ENV, 'false');
  vi.stubEnv(FRIEND_VOICE_MODEL_FIELDS_ENABLED_ENV, 'false');
  vi.stubEnv(FRIEND_VOICE_KEEP_ANSWERING_ENABLED_ENV, 'false');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('dark: the model reads what it read before VIL-721', () => {
  it('keeps the order, the known items and the facts', () => {
    const context = friendVoiceContext(
      blank({ step: 'email', checklist: DARK_CHECKLIST }),
    ) as Record<string, unknown> & { facts: Record<string, unknown> };
    expect(context.order).toEqual([...ONBOARDING_ORDER]);
    expect(context.known).toEqual(DARK_CHECKLIST);
    expect(context.answering).toBe('gmail');
    expect(context.next).toBe('calendar');
    expect(context.facts).not.toHaveProperty('kidActivities');
    expect(context.facts).not.toHaveProperty('googleLink');
  });

  it('does not hand the names step the Google screen', () => {
    const facts = (
      friendVoiceContext(blank({ step: 'names' })) as { facts: Record<string, unknown> }
    ).facts;
    expect(facts).not.toHaveProperty('googleLink');
    expect(friendFactSlots(blank({ step: 'names' }))).not.toContain('Advanced');
  });

  it('keeps the tool schema without any VIL-721 field', () => {
    const schema = onboardingReplyToolSchema({ step: 'email' });
    for (const field of ['activities', 'activitiesNone', 'connectGoogle', 'googleLater']) {
      expect(schema.properties).not.toHaveProperty(field);
    }
  });

  it('keeps the system prompt without the in-thread addendum', async () => {
    const addendum = (await loadCronSkill('onboarding-friend-thread-v2')).instructions;
    const { system, extras } = await friendVoiceSystem({ step: 'email' }, false);
    expect(extras).not.toContain(addendum);
    expect(system).not.toContain(addendum);
  });

  it('drops VIL-721 fields a dark tool value carries, so a dark capture keeps its shape', () => {
    const composed = parseReplyTool({
      reply: 'ok',
      asks: false,
      parentQuestion: false,
      connectorsOffered: [],
      joinPointer: null,
      claimsSaved: false,
      activities: [{ child: 'Maya', activity: 'swim lessons', when: null }],
      connectGoogle: true,
    });
    const capture = acceptOnboardingCapture(composed.capture);
    expect(capture).not.toHaveProperty('activities');
    expect(capture).not.toHaveProperty('connectGoogle');
  });
});

describe('lit: the in-thread walk', () => {
  it('names the lit order and projects what is known onto it', () => {
    lit();
    const context = friendVoiceContext(
      blank({ step: 'google', checklist: LIT_CHECKLIST }),
    ) as Record<string, unknown>;
    expect(context.order).toEqual([...THREAD_V2_ORDER]);
    expect(context.known).toEqual({
      postal: true,
      kids: true,
      ages: true,
      activities: true,
      name: true,
      google: false,
      schedule: false,
      coparent: false,
    });
    expect(context.answering).toBe('google');
    expect(context.next).toBe('schedule');
  });

  it('asks the activities right after the ages', () => {
    lit();
    const context = friendVoiceContext(
      blank({
        step: 'activities',
        checklist: { ...LIT_CHECKLIST, activities: false, name: false },
      }),
    ) as Record<string, unknown>;
    expect(context.answering).toBe('activities');
    expect(context.next).toBe('name');
  });

  it('hands the one-link ask its access lines and the Google screen as facts', () => {
    lit();
    const facts = (
      friendVoiceContext(blank({ step: 'google', checklist: LIT_CHECKLIST })) as {
        facts: Record<string, unknown>;
      }
    ).facts;
    expect(facts.googleLink).toEqual({
      connects: ['Gmail', 'Google Calendar'],
      oneLink: true,
      screen: GOOGLE_UNVERIFIED_APP_FACT,
    });
    const access = facts.access as { true: readonly string[]; untrue: readonly string[] };
    expect(access.true).toContain('Google shares the whole inbox and the whole calendar with Hale');
    expect(access.true).toContain('Hale never sends email');
    expect(access.true).toContain('Hale never changes or deletes their events');
    expect(access.untrue).toContain('it is connected before they tap the link');
  });

  it('keeps those access lines on the Google ask while the Kat walk is on', () => {
    lit();
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const google = (
      friendVoiceContext(blank({ step: 'google', checklist: LIT_CHECKLIST })) as {
        facts: Record<string, unknown>;
      }
    ).facts.access as { true: readonly string[] };
    expect(google.true).toContain('Google shares the whole inbox and the whole calendar with Hale');
    const activities = (
      friendVoiceContext(blank({ step: 'activities', checklist: LIT_CHECKLIST })) as {
        facts: Record<string, unknown>;
      }
    ).facts;
    expect(activities.access).toBeNull();
  });

  it('hands every turn what the kids already do, and only when lit', () => {
    const kept = [{ child: 'Maya', activity: 'swim lessons', when: 'Saturdays' }];
    lit();
    const facts = (
      friendVoiceContext(blank({ step: 'names', kidActivities: kept })) as {
        facts: Record<string, unknown>;
      }
    ).facts;
    expect(facts.kidActivities).toEqual(kept);
    expect(facts.googleLink).toEqual({
      connects: ['Gmail', 'Google Calendar'],
      oneLink: true,
      screen: GOOGLE_UNVERIFIED_APP_FACT,
    });
    expect(friendFactSlots(blank({ step: 'names', kidActivities: kept }))).toEqual(
      expect.arrayContaining(['Advanced', 'continue']),
    );
  });

  it('adds the activities and the one-link answer to the tool, and requires none of them', () => {
    lit();
    const schema = onboardingReplyToolSchema({ step: 'activities' });
    for (const field of ['activities', 'activitiesNone', 'connectGoogle', 'googleLater']) {
      expect(schema.properties).toHaveProperty(field);
      expect(schema.required).not.toContain(field);
    }
    expect(schema.properties).not.toHaveProperty('questionAnswer');
    const google = onboardingReplyToolSchema({ step: 'google' });
    expect(google.properties).toHaveProperty('questionAnswer');
    expect(google.required).toContain('questionAnswer');
  });

  it('appends the in-thread addendum to the full prompt and to the retry', async () => {
    lit();
    const addendum = (await loadCronSkill('onboarding-friend-thread-v2')).instructions;
    expect((await friendVoiceSystem({ step: 'google' }, false)).extras).toContain(addendum);
    expect((await friendVoiceSystem({ step: 'google' }, true)).extras).toContain(addendum);
  });

  it('lets the model mark an activity as health or care', () => {
    lit();
    const schema = onboardingReplyToolSchema({ step: 'activities' }) as unknown as {
      properties: {
        activities: { items: { properties: Record<string, unknown>; required: string[] } };
      };
    };
    expect(schema.properties.activities.items.properties.health).toEqual({ type: 'boolean' });
    expect(schema.properties.activities.items.required).toEqual(['activity']);
  });

  it('keeps the activities the model read, shape-checked', () => {
    lit();
    const composed = parseReplyTool({
      reply: 'What should I call you?',
      asks: true,
      parentQuestion: false,
      connectorsOffered: [],
      joinPointer: null,
      claimsSaved: false,
      activities: [
        { child: 'Maya', activity: ' swim   lessons ', when: 'Saturdays' },
        { child: null, activity: '123' },
      ],
    });
    expect(acceptOnboardingCapture(composed.capture).activities).toEqual([
      { child: 'Maya', activity: 'swim lessons', when: 'Saturdays' },
    ]);
  });

  it('moves a judged step to the item the capture left open', () => {
    expect(stepAfterCapture('ages', 'activities')).toBe('activities');
    expect(stepAfterCapture('names', 'google')).toBe('google');
  });

  it('reads a yes to the one link as the receipt for that yes, once', () => {
    lit();
    const ask = blank({ step: 'google', checklist: LIT_CHECKLIST });
    const yes = acceptOnboardingCapture({ connectGoogle: true });
    expect(yesToLink(ask, yes)).toBe(true);
    expect(yesToLink({ ...ask, checklist: { ...LIT_CHECKLIST, google: true } }, yes)).toBe(false);
    expect(yesToLink(ask, acceptOnboardingCapture({ connectGoogle: false }))).toBe(false);
  });
});

describe('lit: the judge on the one-link ask', () => {
  const ask = blank({ step: 'google', parentWords: 'Dana', parentName: 'Dana' });
  const prose =
    "Want me to watch your Gmail and calendar for the kids' stuff?\n\nGoogle shows an unverified app screen. Tap Advanced, then continue.";
  const dangling =
    'Google shows its own "unverified app" screen first: tap Advanced, then continue. Want me to connect Gmail and your calendar with this link?';

  it('does not refuse a bubble longer than about two short lines', () => {
    lit();
    const long = `${"Want me to watch your Gmail and calendar for the kids' stuff?".padEnd(81, '.')}\n\nGoogle shows an unverified app screen. Tap Advanced, then continue.`;
    expect(judgeFriendReply(long, ask, { linkFollows: true, offered: [...BOTH] })).toEqual({
      ok: true,
    });
    const settled = settleLitWalkReply(
      "I can't start one, and a group doesn't bring them in. Want to send the join link from your Family page?",
    );
    expect(settled.settled).toBe(true);
    expect(settled.text.split('\n\n').every((bubble) => bubble.length <= 80)).toBe(true);
    const pause = settleLitWalkReply(
      'Which reminders would you like for Maya: the Saturday swim or the Tuesday story time?',
    );
    expect(pause.settled).toBe(true);
    expect(pause.text.split('\n\n').every((bubble) => bubble.length <= 80)).toBe(true);
    expect(pause.text).toContain('Saturday swim');
    const whole =
      'This sentence has no pause at all and it keeps going until it is clearly longer than eighty characters.';
    expect(whole.length).toBeGreaterThan(80);
    const words = settleLitWalkReply(whole);
    expect(words.settled).toBe(true);
    expect(words.text.split('\n\n').every((bubble) => bubble.length <= 80)).toBe(true);
    const nested =
      "Si vous pensez à vous faire du mal, vous pouvez appeler ou texter le 988 à tout moment (Ligne d'aide 9-8-8 en cas de crise suicidaire au Canada, en français ou en anglais, ou la 988 Suicide & Crisis Lifeline aux États-Unis).";
    const kept = settleLitWalkReply(nested);
    expect(kept.text.replace(/\s+/g, ' ').trim()).toBe(nested);
    expect(kept.text.split('\n\n').every((bubble) => bubble.length <= 80)).toBe(true);
    expect(kept.text).toContain('texter le 988');
    expect(words.text.replace(/\n\n/g, ' ')).toBe(whole);
  });

  it('splits a short reply only at a sentence end and keeps a venue name whole', () => {
    lit();
    const first = "I can't start one, and a group doesn't bring them in.";
    const second = 'Want to send the join link from your Family page?';
    expect(first.length).toBeLessThanOrEqual(80);
    expect(second.length).toBeLessThanOrEqual(80);
    expect(settleLitWalkReply(`${first} ${second}`).text.split('\n\n')).toEqual([first, second]);
    const venue =
      'Adapted Making Music is at Agincourt Cmty Rec Centre on Saturday, and the page says it is for ages three to five.';
    expect(venue.length).toBeGreaterThan(80);
    const settled = settleLitWalkReply(venue);
    const bubbles = settled.text.split('\n\n');
    expect(bubbles.every((bubble) => bubble.length <= 80)).toBe(true);
    expect(bubbles.some((bubble) => bubble.includes('Agincourt Cmty Rec Centre'))).toBe(true);
    expect(settled.text.replace(/\s+/g, ' ').trim()).toBe(venue);
  });

  it('sends an answer to their question without the connect ask', () => {
    lit();
    const asked = blank({
      step: 'google',
      parentWords: 'wait, does it read my work email too?',
      parentName: 'Dana',
    });
    expect(
      judgeFriendReply('It reads the email you already use for the kids.', asked, {
        linkAbove: true,
        parentAsked: true,
        offered: [],
      }),
    ).toEqual({ ok: true });
    expect(
      judgeFriendReply('Want me to watch your Gmail and calendar for the kids?', asked, {
        linkAbove: true,
        parentAsked: true,
        offered: [...BOTH],
        questionAnswer: '',
      }),
    ).toMatchObject({ ok: false, reason: 'question', detail: 'answer_missing' });
    const answered =
      'Google shares the whole inbox and calendar.\n\nWant me to watch Gmail and the calendar?';
    expect(
      judgeFriendReply(answered, asked, {
        linkAbove: true,
        parentAsked: true,
        offered: [...BOTH],
        questionAnswer: 'Google shares the whole inbox and calendar.',
      }),
    ).toEqual({ ok: true });
    expect(
      judgeFriendReply(
        'Want me to watch Gmail and the calendar?\n\nGoogle shares the whole inbox and calendar.',
        asked,
        {
          linkAbove: true,
          parentAsked: true,
          offered: [...BOTH],
          questionAnswer: 'Google shares the whole inbox and calendar.',
        },
      ),
    ).toMatchObject({ ok: false, reason: 'question', detail: 'answer_not_first' });
    expect(retryProblem('question', 'parent_asked')).toContain('one short bubble');
    expect(retryProblem('question', 'parent_asked', asked)).toContain('facts.access');
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    expect(
      katWalkProblem(asked, {
        reply: 'Google shares the whole inbox. Want me to watch Gmail and the calendar?',
        asks: true,
        parentQuestion: true,
        connectorsOffered: ['gmail', 'calendar'],
      }),
    ).toBeNull();
    expect(retryProblem('topic', 'parent_asked')).toContain('connect ask');
  });

  it('a plain Google recovery passes with no connector, and a one-connector draft is still refused', () => {
    lit();
    const dana = blank({ step: 'google', parentWords: 'Dana', parentName: 'Dana' });
    const plain = 'Got it, Dana.\n\nWhat should I look for next?';
    expect(judgeFriendReply(plain, dana, { plainReply: true, offered: [] })).toEqual({ ok: true });
    expect(judgeFriendReply(plain, dana, { plainReply: true, offered: ['gmail'] })).toMatchObject({
      ok: false,
      reason: 'topic',
    });
    expect(judgeFriendReply(plain, dana, { offered: [] })).toMatchObject({
      ok: false,
      reason: 'topic',
    });
    expect(
      judgeFriendReply('Want me to watch Gmail and the calendar?', dana, {
        offered: [...BOTH],
      }),
    ).toEqual({ ok: true });
  });

  it('refuses a yes that still asks, and the retry asks nothing', () => {
    lit();
    const yes = blank({ step: 'google', parentWords: 'yes please', parentName: 'Dana' });
    expect(
      judgeFriendReply('Great, the link is above.\n\nWhat day should I remind you?', yes, {
        linkAbove: true,
        yesToLink: true,
        offered: [...BOTH],
      }),
    ).toMatchObject({ ok: false, reason: 'question', detail: 'asks_nothing' });
    expect(
      judgeFriendReply('Great, the link is above.', yes, {
        linkAbove: true,
        yesToLink: true,
        offered: [...BOTH],
      }),
    ).toEqual({ ok: true });
    const problem = retryProblem('question', 'asks_nothing', yes);
    expect(problem).toContain('asks false');
    expect(problem).toContain('above');
  });

  it('refuses a reply that leads with not having an answer', () => {
    lit();
    const names = blank({
      step: 'names',
      parentWords: 'she does ballet',
      kidActivities: [{ child: 'Maya', activity: 'ballet', when: null }],
    });
    expect(
      judgeFriendReply("I don't have an answer on ballet. What should I call you?", names),
    ).toMatchObject({ ok: false, reason: 'topic', detail: 'negative_frame' });
  });

  it('passes an ask about both connectors, naming and quoting the screen', () => {
    lit();
    expect(judgeFriendReply(prose, ask, { linkFollows: true, offered: [...BOTH] })).toEqual({
      ok: true,
    });
  });

  it('refuses an ask the model says is about one connector only', () => {
    lit();
    expect(judgeFriendReply(prose, ask, { linkFollows: true, offered: ['gmail'] })).toMatchObject({
      ok: false,
      reason: 'topic',
    });
  });

  it('refuses "this link" when no link rides the message', () => {
    lit();
    expect(
      judgeFriendReply(dangling, ask, { linkFollows: false, offered: [...BOTH] }),
    ).toMatchObject({
      ok: false,
      reason: 'link',
    });
  });

  it('refuses saying it is connected before the parent taps', () => {
    lit();
    expect(
      judgeFriendReply('Gmail and your calendar are connected now. Anything else?', ask, {
        linkFollows: true,
        offered: [...BOTH],
      }),
    ).toMatchObject({ ok: false, reason: 'premature' });
  });

  it('grounds an activity the parent gave in an earlier turn', () => {
    lit();
    const names = blank({
      step: 'names',
      parentWords: 'ok',
      kidActivities: [{ child: 'Maya', activity: 'soccer', when: null }],
    });
    expect(judgeFriendReply('Soccer for Maya, got it. What should I call you?', names)).toEqual({
      ok: true,
    });
    expect(
      judgeFriendReply('Soccer for Maya, got it. What should I call you?', {
        ...names,
        kidActivities: [],
      }),
    ).toMatchObject({ ok: false, reason: 'invented' });
  });

  it('keeps both connectors in the one-link receipt when the dark tidier runs', () => {
    lit();
    const receipt = tidyProse(
      'Your inbox and calendar are in. I saw swim on your calendar and a school note in Gmail.',
      blank({ step: 'connected', connector: 'google', parentWords: '' }),
      'connected',
    );
    expect(receipt).toContain('Gmail');
    expect(receipt).toContain('calendar');
  });
});

describe('lit, with the model-fields reading: a yes to the one link', () => {
  const turn = blank({
    step: 'google',
    parentWords: 'sure',
    recentTurns: [{ role: 'hale', body: 'Want me to connect both with one link?', asked: true }],
    checklist: LIT_CHECKLIST,
  });

  function composer(fields: { messageIsYes: boolean; parentQuestion: boolean }) {
    return {
      async compose() {
        return {
          reply: "Great, the link is right there. Tap it when you're ready.",
          capture: {},
          asks: false,
          parentQuestion: fields.parentQuestion,
          connectorsOffered: [...BOTH],
          joinPointer: null,
          claimsSaved: false,
          asksCount: 0,
          asksName: false,
          speaksAsParent: false,
          joinInProse: false,
          messageIsYes: fields.messageIsYes,
          messageOnlyName: null,
          questionBeforeList: false,
        };
      },
    };
  }

  it('is a yes when the model says so and says it is not a question', async () => {
    lit();
    vi.stubEnv(FRIEND_VOICE_MODEL_FIELDS_ENABLED_ENV, 'true');
    const spoken = await speakFriend(
      composer({ messageIsYes: true, parentQuestion: false }),
      turn,
      { linkAbove: true, page: async () => undefined },
    );
    expect(spoken.source).toBe('composed');
    expect(spoken.capture.connectGoogle).toBe(true);
  });

  it('is not a yes when the model marks the message a question', async () => {
    lit();
    vi.stubEnv(FRIEND_VOICE_MODEL_FIELDS_ENABLED_ENV, 'true');
    const spoken = await speakFriend(composer({ messageIsYes: true, parentQuestion: true }), turn, {
      linkAbove: true,
      page: async () => undefined,
    });
    expect(spoken.capture.connectGoogle ?? null).toBeNull();
  });
});

/**
 * VIL-883 · "not right now, maybe later" to the one Google link. The full draft carried
 * call markup and was refused where it is read; the short retry read the later and was
 * judged as the schedule ask the later moves the walk to, and refused for its question
 * count. Nothing went out and #ops was paged, but the later went with the refused draft,
 * so the next replies were held to asking Google again.
 */
describe('lit: a no or a later to the one Google link (VIL-883)', () => {
  const ASK_ONE = 'No problem. Want the first one on your calendar as a weekly reminder?';
  const ASKS_NONE = 'No problem, maybe later.';
  const MARKUP = 'false</parameter>\n<parameter name="connectorsOffered">[]';
  const turn = blank({
    step: 'google',
    parentWords: 'not right now, maybe later',
    parentName: 'Dana',
    findLines: [
      'Swim at the rec centre (ages 6-8) - Saturdays 10:00',
      'Story time - Tuesdays 10:30',
    ],
    recentTurns: [
      {
        role: 'hale',
        body: 'Google shows its own "unverified app" screen first: tap Advanced, then continue. Want me to connect Gmail and your calendar with this link?',
        asked: true,
      },
    ],
    checklist: LIT_CHECKLIST,
  });
  const linkOut = { linkAbove: true, page: async () => undefined };

  beforeEach(() => {
    lit();
    vi.stubEnv(GOOGLE_DECLINE_KEPT_ENABLED_ENV, 'false');
  });

  function draft(reply: string, capture: Record<string, unknown>): FriendComposed {
    return {
      reply,
      capture,
      asks: reply.includes('?'),
      parentQuestion: false,
      connectorsOffered: [],
      joinPointer: null,
      claimsSaved: false,
    };
  }

  /** Answers each attempt in turn and keeps the step each one was written for. */
  function scripted(...drafts: FriendComposed[]) {
    const steps: string[] = [];
    const checklists: (OnboardingChecklist | undefined)[] = [];
    const plain: boolean[] = [];
    const composer = {
      async compose(input: FriendVoiceInput) {
        steps.push(input.step);
        checklists.push(input.checklist);
        plain.push(input.plainReply === true);
        const next = drafts.shift();
        if (!next) throw new Error('no draft left');
        return next;
      },
    };
    return { steps, checklists, plain, composer };
  }

  /** The real composer, answered by the given tool inputs in turn. */
  function replying(...inputs: Record<string, unknown>[]) {
    const base = (
      JSON.parse(
        readFileSync(join(__dirname, '__recordings__', 'place-decline-truncated.json'), 'utf8'),
      ) as { response: Anthropic.Message }
    ).response;
    const sent: unknown[] = [];
    const next = async (request: unknown) => {
      sent.push(request);
      const input = inputs.shift();
      if (!input) throw new Error('no draw left');
      return {
        ...base,
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'toolu_test', name: 'reply', input }],
      } as Anthropic.Message;
    };
    const client = {
      messages: {
        create: next,
        stream: (request: unknown) => ({ finalMessage: () => next(request) }),
      },
    };
    return { sent, composer: createFriendVoiceComposer(client as never) };
  }

  it.each([
    ['dark', 'false'],
    ['lit', 'true'],
  ])(
    '%s: markup, then a retry that asks nothing, then a fast pass that asks once',
    async (state, flag) => {
      vi.stubEnv(GOOGLE_DECLINE_KEPT_ENABLED_ENV, flag);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const fields = {
          reply: ASKS_NONE,
          asks: false,
          connectorsOffered: [],
          joinPointer: null,
          claimsSaved: false,
          googleLater: true,
        };
        const { sent, composer } = replying(
          { ...fields, parentQuestion: MARKUP },
          { ...fields, parentQuestion: false },
          { ...fields, parentQuestion: false },
          {
            reply: ASK_ONE,
            asks: true,
            connectorsOffered: [],
            joinPointer: null,
            claimsSaved: false,
            parentQuestion: false,
          },
        );
        const pages: string[] = [];
        const spoken = await speakFriend(composer, turn, {
          linkAbove: true,
          page: async (text) => {
            pages.push(text);
          },
        });
        expect(sent).toHaveLength(4);
        expect(spoken).toMatchObject({ source: 'retry', body: ASK_ONE });
        expect(spoken.body).not.toBe(ASKS_NONE);
        expect(spoken.body).not.toContain(MARKUP);
        expect(pages).toEqual([]);
        expect(warn.mock.calls).toContainEqual([
          expect.objectContaining({ outcome: 'tool_markup', step: 'google', prompt: 'full' }),
          'onboarding-friend: attempt refused',
        ]);
        // The later moved the walk on, so the retry was judged as the schedule ask.
        expect(error.mock.calls).toContainEqual([
          { reason: 'question', step: 'google', judgedAs: 'schedule', prompt: 'short' },
          'onboarding-friend: unusable reply',
        ]);
        expect(spoken.capture.googleLater === true).toBe(state === 'lit');
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    },
  );

  it('dark: a refused one-connector draft stays unsent, and the plain recovery goes out with no card', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { steps, plain, composer } = scripted(
        draft(ASKS_NONE, { googleLater: true }),
        draft(ASK_ONE, {}),
        draft(ASK_ONE, {}),
      );
      const spoken = await speakFriend(composer, turn, linkOut);
      expect(steps).toEqual(['google', 'google', 'google']);
      expect(plain).toEqual([false, false, true]);
      expect(error.mock.calls).toContainEqual([
        { reason: 'topic', step: 'google', judgedAs: 'google', prompt: 'short' },
        'onboarding-friend: unusable reply',
      ]);
      expect(spoken).toMatchObject({ source: 'retry', holdLink: true, body: ASK_ONE });
      expect(spoken.body).not.toContain('maybe later');
      expect(spoken.capture.googleLater).not.toBe(true);
    } finally {
      error.mockRestore();
    }
  });

  it('lit: a bubble past about 80 characters is asked once, then its own sentences go out', async () => {
    const reply =
      'Soccer for Maya, got it, and that is already plenty for this whole year ahead. What should I call you?';
    const names = blank({
      step: 'names',
      parentWords: 'Maya plays soccer',
      kidActivities: [{ child: 'Maya', activity: 'soccer', when: null }],
      checklist: { ...LIT_CHECKLIST, name: false },
    });
    const seen: FriendVoiceInput[] = [];
    const composer = {
      async compose(input: FriendVoiceInput) {
        seen.push(input);
        return draft(reply, {});
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const spoken = await speakFriend(composer, names, { page: async () => undefined });
      expect(seen).toHaveLength(2);
      expect(seen[1]?.retry?.problem).toContain('about 80 characters');
      expect(spoken.source).not.toBe('unsent');
      expect(spoken.body).toContain('What should I call you?');
      expect(spoken.body).toContain('\n\n');
    } finally {
      warn.mockRestore();
    }
  });

  it('lit: two unusable drafts, then a usable one, go out and do not go quiet', async () => {
    vi.stubEnv(GOOGLE_DECLINE_KEPT_ENABLED_ENV, 'true');
    vi.stubEnv(FRIEND_VOICE_KEEP_ANSWERING_ENABLED_ENV, 'true');
    const pages: string[] = [];
    const { steps, composer } = scripted(
      draft(ASKS_NONE, { googleLater: true }),
      draft(ASKS_NONE, { googleLater: true }),
      draft(ASK_ONE, {}),
    );
    const spoken = await speakFriend(composer, turn, {
      ...linkOut,
      page: async (text) => {
        pages.push(text);
      },
    });
    expect(steps).toEqual(['google', 'schedule', 'schedule']);
    expect(spoken).toMatchObject({ source: 'retry', step: 'schedule', body: ASK_ONE });
    expect(spoken.capture.googleLater).toBe(true);
    expect(pages).toEqual([]);
  });

  it('lit keep-answering: four unusable drafts stay unsent, and a guard-clean reply goes out', async () => {
    vi.stubEnv(GOOGLE_DECLINE_KEPT_ENABLED_ENV, 'true');
    vi.stubEnv(FRIEND_VOICE_KEEP_ANSWERING_ENABLED_ENV, 'true');
    const pages: string[] = [];
    const none = draft(ASKS_NONE, { googleLater: true });
    const { steps, composer } = scripted(none, none, none, none, draft(ASK_ONE, {}));
    const spoken = await speakFriend(composer, turn, {
      ...linkOut,
      page: async (text) => {
        pages.push(text);
      },
    });
    expect(steps).toEqual(['google', 'schedule', 'schedule', 'schedule', 'schedule']);
    expect(spoken).toMatchObject({ source: 'retry', body: ASK_ONE });
    expect(spoken.body).not.toBe(ASKS_NONE);
    expect(spoken.body).not.toBe('');
    expect(pages).toEqual([]);
  });

  it('keep-answering off: two unusable drafts, then a passing one, still go out', async () => {
    vi.stubEnv(GOOGLE_DECLINE_KEPT_ENABLED_ENV, 'true');
    vi.stubEnv(FRIEND_VOICE_KEEP_ANSWERING_ENABLED_ENV, 'false');
    const pages: string[] = [];
    const { steps, composer } = scripted(
      draft(ASKS_NONE, { googleLater: true }),
      draft(ASKS_NONE, { googleLater: true }),
      draft(ASK_ONE, {}),
    );
    const spoken = await speakFriend(composer, turn, {
      ...linkOut,
      page: async (text) => {
        pages.push(text);
      },
    });
    expect(steps).toEqual(['google', 'schedule', 'schedule']);
    expect(spoken).toMatchObject({ source: 'retry', step: 'schedule', body: ASK_ONE });
    expect(pages).toEqual([]);
  });

  it('schedule refusals, then a fast pass that asks once, go out', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('OPS_SLACK_WEBHOOK_URL', 'https://hooks.slack.com/services/T000/B000/secret');
    vi.stubEnv(FRIEND_VOICE_KEEP_ANSWERING_ENABLED_ENV, 'false');
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: string }) => {
      bodies.push(String(init?.body ?? ''));
      return new Response('ok', { status: 200 });
    });
    try {
      const schedule = blank({
        step: 'schedule',
        parentWords: 'no co-parent stuff for now, thanks',
        parentName: 'Dana',
        checklist: { ...LIT_CHECKLIST, google: true },
      });
      const bad = draft('One.\n\nTwo.\n\nThree.\n\nWhich reminders?', {});
      const again = 'Which reminders do you want?';
      const { steps, composer } = scripted(bad, bad, bad, draft(again, {}));
      const spoken = await speakFriend(composer, schedule, {
        page: pageOncePerDay(undefined, 'family-schedule'),
      });
      expect(steps).toEqual(['schedule', 'schedule', 'schedule', 'schedule']);
      expect(spoken).toMatchObject({ source: 'retry', body: again });
      expect(spoken.body).not.toContain('One.');
      expect(bodies).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a refused recovery, a missing reserved compose, and a refused fast pass queue the turn', async () => {
    vi.stubEnv(FRIEND_VOICE_KEEP_ANSWERING_ENABLED_ENV, 'false');
    const refused = 'One.\n\nTwo.\n\nThree.\n\nWhich reminders?';
    const schedule = blank({
      step: 'schedule',
      parentWords: 'no co-parent stuff for now, thanks',
      parentName: 'Dana',
      checklist: { ...LIT_CHECKLIST, google: true },
    });
    const bad = draft(refused, {});
    const pages: string[] = [];
    const { steps, composer } = scripted(bad, bad, bad, bad);
    const spoken = await speakFriend(composer, schedule, {
      page: async (text) => {
        pages.push(text);
      },
    });
    expect(steps).toEqual(['schedule', 'schedule', 'schedule', 'schedule']);
    expect(spoken).toMatchObject({ source: 'unsent', body: '' });
    expect(spoken.body).not.toContain(refused);
    expect(pages).toEqual(['onboarding friend voice unsent step=schedule reason=unusable']);
  });

  it('lit: after a refused later the retry is written and judged after Google, and the later goes out with it', async () => {
    vi.stubEnv(GOOGLE_DECLINE_KEPT_ENABLED_ENV, 'true');
    const { steps, checklists, composer } = scripted(
      draft(ASKS_NONE, { googleLater: true }),
      draft(ASK_ONE, {}),
    );
    const spoken = await speakFriend(composer, turn, linkOut);
    expect(steps).toEqual(['google', 'schedule']);
    expect(checklists[1]?.google).toBe(true);
    expect(spoken).toMatchObject({ source: 'retry', step: 'schedule', body: ASK_ONE });
    expect(spoken.capture.googleLater).toBe(true);
  });

  it.each([
    ['dark', 'false'],
    ['lit', 'true'],
  ])(
    '%s: an explicit no goes out with its reply, and moves a refused draft on',
    async (_state, flag) => {
      vi.stubEnv(GOOGLE_DECLINE_KEPT_ENABLED_ENV, flag);
      const no = { ...turn, parentWords: 'no thanks, I do not want to connect Google' };
      const sent = await speakFriend(
        scripted(draft(ASK_ONE, { connectGoogle: false })).composer,
        no,
        linkOut,
      );
      expect(sent).toMatchObject({ source: 'composed', step: 'schedule', body: ASK_ONE });
      expect(sent.capture.connectGoogle).toBe(false);

      const { steps, composer } = scripted(
        draft(ASKS_NONE, { connectGoogle: false }),
        draft(ASK_ONE, {}),
      );
      const retried = await speakFriend(composer, no, linkOut);
      expect(steps).toEqual(['google', 'schedule']);
      expect(retried).toMatchObject({ source: 'retry', step: 'schedule' });
      expect(retried.capture.connectGoogle).toBe(false);
    },
  );

  it.each([
    ['dark', 'false'],
    ['lit', 'true'],
  ])('%s: a no that no draft carried out stands only when lit', async (state, flag) => {
    vi.stubEnv(GOOGLE_DECLINE_KEPT_ENABLED_ENV, flag);
    const no = draft(ASKS_NONE, { connectGoogle: false });
    const spoken = await speakFriend(scripted(no, no, no).composer, turn, linkOut);
    expect(spoken.source).toBe('unsent');
    expect(spoken.capture.connectGoogle ?? null).toBe(state === 'lit' ? false : null);
  });

  it('lit: a yes is never kept from a draft that did not go out', async () => {
    vi.stubEnv(GOOGLE_DECLINE_KEPT_ENABLED_ENV, 'true');
    const premature = draft('Great, Gmail and your calendar are connected now.', {
      connectGoogle: true,
    });
    const spoken = await speakFriend(
      scripted(premature, premature).composer,
      { ...turn, parentWords: 'yes' },
      linkOut,
    );
    expect(spoken.source).toBe('unsent');
    expect(spoken.capture.connectGoogle ?? null).toBeNull();
    expect(spoken.capture.googleLater).not.toBe(true);
  });
});

describe('lit: a known age and a listing already sent', () => {
  const LINE = 'Guardian Swim at the pool (ages 6-8) - Saturdays 9:00';
  const SWIM = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/207168';

  beforeEach(() => {
    lit();
  });

  it('does not ask an age that is already known, and the retry still asks one question', async () => {
    const turn = blank({
      step: 'activities',
      parentWords: 'he swims on Saturdays',
      checklist: { ...LIT_CHECKLIST, activities: false, ages: true, name: false },
      ageMonths: [72],
      children: [{ name: 'Leo', ageMonths: 72 }],
    });
    const again = 'Saturday swim, got it. Want me to look that up?';
    const problems: string[] = [];
    const reply = (text: string, stillAsksAge = false): FriendComposed => ({
      reply: text,
      capture: {},
      asks: text.includes('?'),
      parentQuestion: false,
      connectorsOffered: [],
      joinPointer: null,
      claimsSaved: false,
      stillAsksAge,
    });
    const composer = {
      async compose(input: FriendVoiceInput) {
        problems.push(input.retry?.problem ?? '');
        return input.retry ? reply(again) : reply('How old is Leo?', true);
      },
    };
    const spoken = await speakFriend(composer, turn, { page: async () => undefined });
    expect(problems[1]).toContain('already known');
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toBe(again);
    expect(spoken.body).toContain('?');
    expect(spoken.body.toLowerCase()).not.toContain('how old');
  });

  it('does not send a listing the parent already has, and still asks one question', async () => {
    const turn = blank({
      step: 'schedule',
      parentWords: 'the saturday one',
      parentName: 'Dana',
      checklist: { ...LIT_CHECKLIST, google: true },
      findLines: [LINE],
      findGroups: [{ category: 'swimming', lines: [LINE], pages: [SWIM] }],
      recentTurns: [{ role: 'hale', body: LINE }],
      ageMonths: [72],
      children: [{ name: 'Leo', ageMonths: 72 }],
    });
    const again = 'Want that Saturday swim on the calendar as a reminder?';
    const drafts = [`${LINE}\n\nWant this one?`, again];
    const composer = {
      async compose() {
        const reply = drafts.shift();
        if (!reply) throw new Error('no draft left');
        return {
          reply,
          capture: {},
          asks: reply.includes('?'),
          parentQuestion: false,
          connectorsOffered: [],
          joinPointer: null,
          claimsSaved: false,
        } satisfies FriendComposed;
      },
    };
    const spoken = await speakFriend(composer, turn, { page: async () => undefined });
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toBe(again);
    expect(spoken.body).not.toContain(LINE);
    expect(spoken.body).toContain('?');
  });
});

describe('lit: a health activity is not repeated', () => {
  const activities = [
    { child: 'Maya', activity: 'speech therapy', when: 'Mondays', health: true },
    { child: 'Maya', activity: 'ballet', when: 'Tuesdays' },
  ];
  const turn = blank({
    step: 'activities',
    parentWords: 'Maya has speech therapy on Mondays and does ballet on Tuesdays',
    checklist: { ...LIT_CHECKLIST, activities: false, name: false },
    children: [{ name: 'Maya', ageMonths: 72 }],
  });

  beforeEach(() => {
    lit();
  });

  it('asks once, and on the last try sends the reply without those words', async () => {
    const echoed = 'Speech therapy on Mondays. Ballet on Tuesdays. What should I call you?';
    const seen: string[] = [];
    const composer = {
      async compose(input: FriendVoiceInput) {
        seen.push(input.retry?.problem ?? '');
        return {
          reply: echoed,
          capture: { activities },
          asks: true,
          parentQuestion: false,
          connectorsOffered: [],
          joinPointer: null,
          claimsSaved: false,
        } satisfies FriendComposed;
      },
    };
    const spoken = await speakFriend(composer, turn, { page: async () => undefined });
    expect(seen[1]).toContain('health');
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body.toLowerCase()).not.toContain('speech');
    expect(spoken.body).toContain('Ballet');
    expect(spoken.body).toContain('?');
  });
});
