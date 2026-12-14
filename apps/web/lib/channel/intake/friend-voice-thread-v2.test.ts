import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import type { AgentClient } from '@hale/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GOOGLE_UNVERIFIED_APP_FACT } from '~/lib/channel/connect/text-connect';
import { loadCronSkill } from '~/lib/cron/skill';
import {
  type FriendComposed,
  type FriendVoiceInput,
  OPENING_ATTEMPT_TIMEOUT_MS,
  createFriendVoiceComposer,
  friendComposePrompt,
  friendFactSlots,
  friendVoiceContext,
  friendVoiceSystem,
  intakeVoiceModel,
  judgeFriendReply,
  katWalkProblem,
  onboardingReplyToolSchema,
  openingAttemptTimeoutMs,
  pageOncePerDay,
  parseReplyTool,
  readOnboardingFindCue,
  retryProblem,
  settleLitWalkReply,
  speakFriend,
  splitFindShowText,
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

describe('the find cue', () => {
  function cueClient(input: Record<string, unknown>): AgentClient {
    const next = async () => ({
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: 'text', text: JSON.stringify(input) }],
    });
    return {
      messages: {
        create: next,
        stream: () => ({ finalMessage: next }),
      },
    } as unknown as AgentClient;
  }

  it('returns catalog words, and nothing when the message names no activity', async () => {
    const swim = await readOnboardingFindCue(
      cueClient({ findAsk: 'swim', findKeywords: ['swimming'], findWindow: null }),
      'swim lessons',
    );
    expect(swim).toEqual({
      findAsk: 'swim',
      findKeywords: ['swim', 'swimming'],
      findWindow: null,
    });
    const baby = await readOnboardingFindCue(
      cueClient({ findAsk: null, findKeywords: [], findWindow: null }),
      "we're also expecting another baby in March",
    );
    expect(baby).toBeNull();
  });

  it('returns null when the read does not finish', async () => {
    expect(await readOnboardingFindCue(null, 'swim lessons')).toBeNull();
    const broken = {
      messages: {
        create: async () => {
          throw new Error('down');
        },
        stream: () => ({
          finalMessage: async () => {
            throw new Error('down');
          },
        }),
      },
    } as unknown as AgentClient;
    expect(await readOnboardingFindCue(broken, 'swim lessons')).toBeNull();
  });
});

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
    const named =
      'Adapted Ultra Swim - Advanced, Sun 9:15 AM at the pool, and there is room for a six-year-old.';
    expect(named.length).toBeGreaterThan(80);
    const nameBubbles = settleLitWalkReply(named).text.split('\n\n');
    expect(nameBubbles.every((bubble) => bubble.length <= 80)).toBe(true);
    expect(nameBubbles.some((bubble) => bubble.includes('Adapted Ultra Swim - Advanced'))).toBe(
      true,
    );
    expect(nameBubbles.some((bubble) => bubble.endsWith('Swim -'))).toBe(false);
    const place =
      'Adapted Ultra Swim runs Wed 4:15-4:45 PM, Agincourt Community Centre, and there is room this month for them.';
    expect(place.length).toBeGreaterThan(80);
    const placeBubbles = settleLitWalkReply(place).text.split('\n\n');
    expect(placeBubbles.every((bubble) => bubble.length <= 80)).toBe(true);
    expect(placeBubbles.join(' ')).toContain('4:15-4:45 PM, Agincourt');
    expect(placeBubbles.some((bubble) => bubble.startsWith('Agincourt'))).toBe(false);
    const broken =
      'Adapted Ultra Swim -\n\nAdvanced, Sun 9:15 AM at the community pool for a six-year-old this weekend.';
    const reflowed = settleLitWalkReply(broken, true).text;
    expect(reflowed).toContain('Adapted Ultra Swim - Advanced');
    expect(reflowed.split('\n\n').some((bubble) => bubble.endsWith('Swim -'))).toBe(false);
    const found = splitFindShowText(broken);
    expect(found.some((bubble) => bubble.includes('Adapted Ultra Swim - Advanced'))).toBe(true);
    expect(found.some((bubble) => bubble.endsWith('Swim -'))).toBe(false);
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
    const composer = {
      async compose(input: FriendVoiceInput) {
        steps.push(input.step);
        checklists.push(input.checklist);
        const next = drafts.shift();
        if (!next) throw new Error('no draft left');
        return next;
      },
    };
    return { steps, checklists, composer };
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
    '%s: markup, then a retry that asks nothing: nothing goes out and #ops is paged once',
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
          { ...fields, parentQuestion: false },
          { ...fields, parentQuestion: false },
        );
        const pages: string[] = [];
        const spoken = await speakFriend(composer, turn, {
          linkAbove: true,
          page: async (text) => {
            pages.push(text);
          },
        });
        expect(sent).toHaveLength(5);
        expect(spoken).toMatchObject({ source: 'unsent', body: '' });
        expect(pages).toEqual(['onboarding friend voice unsent step=google reason=unusable']);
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

  it('dark: after a refused later the retry is written from the Google step and held to it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { steps, composer } = scripted(
        draft(ASKS_NONE, { googleLater: true }),
        draft(ASK_ONE, {}),
        draft(ASK_ONE, {}),
        draft(ASK_ONE, {}),
        draft(ASK_ONE, {}),
      );
      const spoken = await speakFriend(composer, turn, linkOut);
      expect(steps).toEqual(['google', 'google', 'google', 'google', 'google']);
      expect(error.mock.calls).toContainEqual([
        { reason: 'topic', step: 'google', judgedAs: 'google', prompt: 'short' },
        'onboarding-friend: unusable reply',
      ]);
      expect(spoken.source).toBe('unsent');
      expect(spoken.capture.googleLater).not.toBe(true);
    } finally {
      error.mockRestore();
    }
  });

  it('lit: a listing bubble that can break at a clause is sent without a second compose', async () => {
    const first =
      'Tot Swim is the class I would look at first, and there is still room if you want it for them.';
    expect(first.length).toBeGreaterThan(80);
    const reply = `${first}\n\nWhich of these works?`;
    const seen: FriendVoiceInput[] = [];
    const composer = {
      async compose(input: FriendVoiceInput) {
        seen.push(input);
        return draft(reply, {});
      },
    };
    const spoken = await speakFriend(
      composer,
      blank({
        step: 'activities',
        parentWords: 'swim lessons',
        findLines: ['{"name":"Tot Swim"}'],
        search: { ran: true, empty: false },
      }),
      { page: async () => undefined },
    );
    expect(seen).toHaveLength(1);
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toContain('Tot Swim');
    const bubbles = spoken.body.split('\n\n').map((bubble) => bubble.trim());
    expect(bubbles.length).toBeGreaterThan(1);
    expect(bubbles.every((bubble) => bubble.length <= 80)).toBe(true);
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

  it('lit keep-answering: four unusable drafts still send nothing and page once', async () => {
    vi.stubEnv(GOOGLE_DECLINE_KEPT_ENABLED_ENV, 'true');
    vi.stubEnv(FRIEND_VOICE_KEEP_ANSWERING_ENABLED_ENV, 'true');
    const pages: string[] = [];
    const none = draft(ASKS_NONE, { googleLater: true });
    const { steps, composer } = scripted(none, none, none, none, none, none, none);
    const spoken = await speakFriend(composer, turn, {
      ...linkOut,
      page: async (text) => {
        pages.push(text);
      },
    });
    expect(steps).toEqual([
      'google',
      'schedule',
      'schedule',
      'schedule',
      'schedule',
      'schedule',
      'schedule',
    ]);
    expect(spoken).toMatchObject({ source: 'unsent', body: '' });
    expect(spoken.capture.googleLater).toBe(true);
    expect(pages).toEqual(['onboarding friend voice unsent step=google reason=unusable']);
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

  it('schedule refusals that never pass page #ops, including from preview', async () => {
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
      const { steps, composer } = scripted(bad, bad, bad, bad, bad);
      const spoken = await speakFriend(composer, schedule, {
        page: pageOncePerDay(undefined, 'family-schedule'),
      });
      expect(steps).toEqual(['schedule', 'schedule', 'schedule', 'schedule', 'schedule']);
      expect(spoken).toMatchObject({ source: 'unsent', body: '' });
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toContain('step=schedule');
      expect(bodies[0]).toContain('reason=unusable');
    } finally {
      vi.unstubAllGlobals();
    }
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

describe('a listing walk', () => {
  const checklist: OnboardingChecklist = {
    postal: true,
    kids: true,
    ages: true,
    name: true,
    activities: false,
    google: false,
    gmail: false,
    calendar: false,
    schedule: false,
    coparent: false,
  };
  const line = '{"name":"Tot Swim"}';

  it('judges the listing on the first try, not as a Gmail ask', async () => {
    lit();
    vi.stubEnv(FRIEND_VOICE_MODEL_FIELDS_ENABLED_ENV, 'true');
    const seen: string[] = [];
    const spoken = await speakFriend(
      {
        async compose(_input, options) {
          seen.push(options?.prompt ?? 'full');
          return {
            reply: 'Tot Swim is on.\n\nWhich of these works?',
            capture: { activities: [{ child: null, activity: 'swim', when: null }] },
            asks: true,
            parentQuestion: false,
            connectorsOffered: [],
            joinPointer: null,
            claimsSaved: false,
            asksCount: 1,
            asksName: false,
            speaksAsParent: false,
            joinInProse: false,
            messageIsYes: false,
            messageOnlyName: null,
            questionBeforeList: false,
          };
        },
      },
      blank({
        step: 'activities',
        parentWords: 'swim lessons',
        parentName: 'Sam',
        checklist,
        findLines: [line],
        search: { ran: true, empty: false },
      }),
      { page: async () => undefined, hedge: true },
    );
    expect(seen).toEqual(['short']);
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toContain('Tot Swim');
    const problem = retryProblem(
      'topic',
      undefined,
      blank({
        step: 'activities',
        findLines: [line],
        search: { ran: true, empty: false },
      }),
    );
    expect(problem).toContain('one question about the listing');
    expect(problem).not.toMatch(/asks to connect their Gmail/);
  });

  it('tells the short prompt to stay on the listing', async () => {
    lit();
    const listing = blank({
      step: 'activities',
      findLines: [line],
      checklist,
      search: { ran: true, empty: false },
    });
    const built = await friendComposePrompt(listing, true);
    expect(built.system).toContain("one question about the listing, not the parent's name");
    expect(built.system).toContain('asksName` is false');
    const ctx = friendVoiceContext(listing) as { next?: string | null; alsoOpen?: string | null };
    if ('next' in ctx) expect(ctx.next).toBeNull();
    if ('alsoOpen' in ctx) expect(ctx.alsoOpen).toBeNull();
    const open = friendVoiceContext(blank({ step: 'activities', findLines: [], checklist })) as {
      next?: string | null;
      alsoOpen?: string | null;
    };
    expect(open.next === 'google' || open.alsoOpen === 'google').toBe(true);
  });

  it('labels the model the intake client calls', () => {
    expect(intakeVoiceModel()).toBe('gemini-4-hydrogen');
    vi.stubEnv('MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT', 'gemini:gemini-3.8-flash');
    expect(intakeVoiceModel()).toBe('gemini-4-hydrogen');
    expect(intakeVoiceModel()).not.toBe('gemini-3.8-flash');
  });
});
