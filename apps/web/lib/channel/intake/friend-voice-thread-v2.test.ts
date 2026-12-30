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
  friendReplySchemaForTurn,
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
  vi.stubEnv('INTAKE_APPEND_PROMPT_ENABLED', undefined);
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
    const schema = onboardingReplyToolSchema({ step: 'email' }) as unknown as {
      properties: {
        children: { items: { properties: Record<string, unknown> } };
      } & Record<string, unknown>;
    };
    for (const field of ['activities', 'activitiesNone', 'connectGoogle', 'googleLater']) {
      expect(schema.properties).not.toHaveProperty(field);
    }
    expect(schema.properties.children.items.properties).not.toHaveProperty('theirs');
    expect(schema.properties.children.items.properties).not.toHaveProperty('corrects');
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

  it('tells the model to put a newly named child of theirs in children', async () => {
    lit();
    const addendum = (await loadCronSkill('onboarding-friend-thread-v2')).instructions;
    expect(addendum).toMatch(/another of their children/i);
    expect(addendum).toMatch(/put that child in `children`/i);
    expect(addendum).toMatch(/later mention of that same child/i);
    expect(addendum).toMatch(/only this family's own children/i);
    expect(addendum).toMatch(/once each/i);
    expect(addendum).toMatch(/`theirs` true/i);
    const schema = onboardingReplyToolSchema({ step: 'activities' }) as unknown as {
      properties: {
        children: { items: { properties: { theirs?: { description?: string } } } };
      };
    };
    expect(schema.properties.children.items.properties.theirs?.description).toMatch(
      /this family's own children/i,
    );
  });

  it('tells the model to restate the earlier activity on a cheaper or Sunday refinement', async () => {
    lit();
    const addendum = (await loadCronSkill('onboarding-friend-thread-v2')).instructions;
    expect(addendum).toMatch(/anything cheaper/i);
    expect(addendum).toMatch(/what about Sunday/i);
    expect(addendum).toMatch(/set `findKeywords` again/i);
    const schema = (await friendReplySchemaForTurn({ step: 'activities' })) as unknown as {
      properties: {
        findKeywords?: { description?: string };
        findAsk?: { description?: string };
        findDay?: unknown;
        findTimeOfDay?: unknown;
        findMaxPrice?: unknown;
      };
    };
    expect(schema.properties.findKeywords?.description).toMatch(/anything cheaper/i);
    expect(schema.properties.findKeywords?.description).toMatch(/what about Sunday/i);
    expect(schema.properties.findAsk?.description).toMatch(/anything cheaper/i);
    expect(addendum).toMatch(/follow-up that adjusts one limit/i);
    expect(addendum).toMatch(/stand-alone request that restates the limits/i);
    expect(schema.properties.findDay).toBeTruthy();
    expect(schema.properties.findTimeOfDay).toBeTruthy();
    expect(schema.properties.findMaxPrice).toBeTruthy();
  });

  it('puts the due-date fact on the compose context only after the model captured expecting', () => {
    lit();
    const open = blank({
      step: 'place',
      parentWords: "Hasn't come yet",
      checklist: LIT_CHECKLIST,
    });
    const waiting = friendVoiceContext(open) as { facts: { expecting?: string } };
    const captured = friendVoiceContext({ ...open, expecting: true }) as {
      facts: { expecting?: string };
    };
    expect(waiting.facts.expecting).toBeUndefined();
    expect(captured.facts.expecting).toMatch(/due date/);
    expect(captured.facts.expecting).toMatch(/before the city/);
    expect(captured.facts.expecting).toMatch(/wins on this turn/);
    expect(captured.facts.expecting).toMatch(/placeLabel is empty/);
  });

  it('keeps the neighbourhood the model set for a find', () => {
    lit();
    const schema = onboardingReplyToolSchema({ step: 'activities' });
    expect(schema.properties).toHaveProperty('findArea');
    const composed = parseReplyTool({
      reply: 'Looking in the east end.',
      asks: true,
      parentQuestion: false,
      connectorsOffered: [],
      joinPointer: null,
      claimsSaved: false,
      findAsk: 'dance',
      findArea: 'east end',
    });
    expect(acceptOnboardingCapture(composed.capture).findArea).toBe('east end');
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

  it('accepts four short bubbles and refuses five, or a bubble over 80', () => {
    lit();
    const four = [
      'Google shares the whole inbox and calendar.',
      'Hale keeps only what is about the kids.',
      'Want me to watch Gmail and the calendar?',
      'Google shows an unverified app screen. Tap Advanced, then continue.',
    ];
    expect(four.every((bubble) => bubble.length <= 80)).toBe(true);
    expect(
      judgeFriendReply(four.join('\n\n'), ask, {
        linkFollows: true,
        offered: [...BOTH],
        parentAsked: true,
        questionAnswer: 'Google shares the whole inbox and calendar.',
      }),
    ).toEqual({ ok: true });
    const five = [...four, 'You can disconnect any time.'];
    expect(
      judgeFriendReply(five.join('\n\n'), ask, { linkFollows: true, offered: [...BOTH] }),
    ).toMatchObject({ ok: false, reason: 'topic', detail: 'too_many_bubbles' });
    const long = `${"Want me to watch your Gmail and calendar for the kids' stuff?".padEnd(81, '.')}\n\nGoogle shows an unverified app screen. Tap Advanced, then continue.`;
    expect(judgeFriendReply(long, ask, { linkFollows: true, offered: [...BOTH] })).toMatchObject({
      ok: false,
      reason: 'topic',
      detail: 'bubble_length',
    });
  });

  it('does not refuse a bubble longer than about two short lines', () => {
    lit();
    const long = `${"Want me to watch your Gmail and calendar for the kids' stuff?".padEnd(81, '.')}\n\nGoogle shows an unverified app screen. Tap Advanced, then continue.`;
    expect(
      judgeFriendReply(long, ask, { linkFollows: true, offered: [...BOTH], lengthSettled: true }),
    ).toEqual({
      ok: true,
    });
    const settled = settleLitWalkReply(
      "I can't start one, and a group doesn't bring them in. Want to send the join link from your Family page?",
    );
    expect(settled.settled).toBe(true);
    expect(settled.text.split('\n\n').every((bubble) => bubble.length <= 120)).toBe(true);
    const pause = settleLitWalkReply(
      'Which reminders would you like for Maya: the Saturday swim or the Tuesday story time?',
    );
    expect(pause.settled).toBe(true);
    expect(pause.text.split('\n\n').every((bubble) => bubble.length <= 120)).toBe(true);
    expect(pause.text).toContain('Saturday swim');
    expect(pause.text).toContain('Maya:');
    const whole =
      'This sentence has no pause at all and it keeps going until it is clearly longer than eighty characters.';
    expect(whole.length).toBeGreaterThan(80);
    const words = settleLitWalkReply(whole);
    expect(words.settled).toBe(true);
    expect(words.text).toBe(whole);
    const nested =
      "Si vous pensez à vous faire du mal, vous pouvez appeler ou texter le 988 à tout moment (Ligne d'aide 9-8-8 en cas de crise suicidaire au Canada, en français ou en anglais, ou la 988 Suicide & Crisis Lifeline aux États-Unis).";
    const kept = settleLitWalkReply(nested);
    expect(kept.text.replace(/\s+/g, ' ').trim()).toBe(nested);
    expect(kept.text.split('\n\n').every((bubble) => bubble.length <= 120)).toBe(true);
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
    const paused =
      'Google shares it all; I only keep kid stuff, never send or edit, disconnect anytime.';
    expect(paused.length).toBeGreaterThan(80);
    const pausedBubbles = settleLitWalkReply(paused).text.split('\n\n');
    expect(pausedBubbles.every((bubble) => bubble.length <= 80)).toBe(true);
    expect(pausedBubbles.every((bubble) => !bubble.endsWith(','))).toBe(true);
    expect(pausedBubbles.join(' ')).toBe(paused);
    const venue =
      'Adapted Making Music is at Agincourt Cmty Rec Centre on Saturday, and the page says it is for ages three to five.';
    expect(venue.length).toBeGreaterThan(80);
    const settled = settleLitWalkReply(venue);
    const bubbles = settled.text.split('\n\n');
    expect(bubbles.every((bubble) => bubble.length <= 120)).toBe(true);
    expect(bubbles.some((bubble) => bubble.includes('Agincourt Cmty Rec Centre'))).toBe(true);
    expect(bubbles.every((bubble) => !bubble.endsWith(','))).toBe(true);
    expect(settled.text.replace(/\s+/g, ' ').trim()).toBe(venue);
  });

  it('keeps a bubble that ends without a period separate from the next bubble', () => {
    lit();
    const line =
      '{"name":"Young Artist","ageFit":"Age at least 6 yrs but less than 13 yrs","when":"Saturdays 9:30 AM - 10:30 AM","venue":"Jenner Jean-Marie Community Centre","price":"$63.72","openings":7,"misses":["price"],"ref":"link-3a0041"}';
    const reply =
      'Nothing fits under $20 for Saturday mornings in the east end.\n\nClosest is Young Artist at Jenner Jean-Marie, Sat 9:30-10:30 AM, $63.72 [link-3a0041]\n\nWould another day or a higher budget work for Ada?';
    const middle = reply.split('\n\n')[1] ?? '';
    expect(middle.length).toBeGreaterThan(80);
    expect(middle.endsWith('.')).toBe(false);
    const settled = settleLitWalkReply(reply);
    expect(settled.settled).toBe(true);
    expect(settled.text).not.toMatch(/\[link-3a0041\] Would/u);
    const bubbles = settled.text.split('\n\n');
    expect(bubbles.some((bubble) => bubble.startsWith('Would another day'))).toBe(true);
    expect(bubbles.every((bubble) => bubble.length <= 120)).toBe(true);
    const retry =
      'Nothing came up under $20 for Saturday mornings in the east end.\n\nClosest is Young Artist at Jenner Jean-Marie, Sat 9:30–10:30 AM, $63.72 [link-3a0041]\n\nWant to look at another day or a higher budget?';
    const settledRetry = settleLitWalkReply(retry);
    expect(settledRetry.text).not.toMatch(/\[link-3a0041\] Want/u);
    expect(settledRetry.text.split('\n\n').some((bubble) => bubble.startsWith('Want to look'))).toBe(
      true,
    );
    const find = blank({
      step: 'activities',
      parentWords:
        "Can you find a Saturday morning class for Ada, my 7-year-old, under $20? Just looking, don't sign her up.",
      children: [{ name: 'Ada', ageMonths: 84 }],
      ageMonths: [84],
      agesLabel: 'Ada, 7',
      placeLabel: 'Toronto',
      findLines: [line],
      search: { ran: true, empty: true },
    });
    expect(
      judgeFriendReply(settled.text, find, {
        lengthSettled: true,
        parentAsked: true,
        saysNothing: true,
        asksHalePrice: false,
      }),
    ).toEqual({ ok: true });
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
    const splitAnswer =
      'Google shares the whole inbox, but Hale only keeps kids\' stuff.\n\nDisconnect anytime.\n\nWant me to watch Gmail and the calendar?';
    const wholeAnswer =
      'Google shares the whole inbox, but Hale only keeps kids\' stuff. Disconnect anytime.';
    expect(splitAnswer.split('\n\n')[0]?.includes(wholeAnswer)).toBe(false);
    expect(
      judgeFriendReply(splitAnswer, asked, {
        linkAbove: true,
        parentAsked: true,
        offered: [...BOTH],
        questionAnswer: wholeAnswer,
      }),
    ).toEqual({ ok: true });
    const longAnswer =
      'Google shares your whole inbox and calendar. Hale keeps only what is about the kids.';
    expect(longAnswer.length).toBeGreaterThan(80);
    const settledAnswer = settleLitWalkReply(
      `${longAnswer}\n\nWant me to watch Gmail and the calendar?`,
    );
    expect(settledAnswer.settled).toBe(true);
    expect(settledAnswer.text.split('\n\n')[0]?.includes(longAnswer)).toBe(false);
    expect(settledAnswer.text.split('\n\n').every((bubble) => bubble.length <= 120)).toBe(true);
    expect(settledAnswer.text.split('\n\n').every((bubble) => !bubble.endsWith(','))).toBe(true);
    expect(
      judgeFriendReply(settledAnswer.text, asked, {
        linkAbove: true,
        parentAsked: true,
        offered: [...BOTH],
        questionAnswer: longAnswer,
      }),
    ).toEqual({ ok: true });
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
        );
        const pages: string[] = [];
        const spoken = await speakFriend(composer, turn, {
          linkAbove: true,
          page: async (text) => {
            pages.push(text);
          },
        });
        expect(sent).toHaveLength(3);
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
      );
      const spoken = await speakFriend(composer, turn, linkOut);
      expect(steps).toEqual(['google', 'google', 'google']);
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
    const { steps, composer } = scripted(none, none, none, none, none);
    const spoken = await speakFriend(composer, turn, {
      ...linkOut,
      page: async (text) => {
        pages.push(text);
      },
    });
    expect(steps).toEqual(['google', 'schedule', 'schedule', 'schedule', 'schedule']);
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
      const bad = draft('One.\n\nTwo.\n\nThree.\n\nFour.\n\nWhich reminders?', {});
      const { steps, composer } = scripted(bad, bad, bad);
      const spoken = await speakFriend(composer, schedule, {
        page: pageOncePerDay(undefined, 'family-schedule'),
      });
      expect(steps).toEqual(['schedule', 'schedule', 'schedule']);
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

describe('lit: a class price, a last-ditch draft, and an activities retry', () => {
  const campLine = JSON.stringify({
    name: 'Winter STEM Camp',
    when: 'December 21 to 24',
    price: '$619.05',
  });

  beforeEach(() => {
    lit();
  });

  it('sends a class price from the find, and does not treat it as Hale price', () => {
    const asked = blank({
      step: 'activities',
      parentWords: 'How much do they cost?',
      findLines: [campLine],
      checklist: LIT_CHECKLIST,
    });
    expect(
      judgeFriendReply('Winter STEM Camp is $619.05.', asked, {
        parentAsked: true,
        questionAnswer: 'Winter STEM Camp is $619.05.',
      }),
    ).toEqual({ ok: true });
    expect(
      judgeFriendReply('Winter STEM Camp is $619.05.', asked, {
        parentAsked: true,
        questionAnswer: 'Winter STEM Camp is $619.05.',
        asksHalePrice: false,
      }),
    ).toEqual({ ok: true });
  });

  it('asks again when an unpriced find answer has no next step', () => {
    const asked = blank({
      step: 'activities',
      parentWords: 'How much do they cost?',
      findLines: [
        JSON.stringify({
          name: 'Summer Science Camps',
          when: 'Summer 2027',
          ref: 'link-abc123',
        }),
      ],
      checklist: LIT_CHECKLIST,
    });
    expect(
      judgeFriendReply('Summer Science Camps have no price listed yet.', asked, {
        parentAsked: true,
        questionAnswer: 'Summer Science Camps have no price listed yet.',
        asksHalePrice: false,
      }),
    ).toMatchObject({ ok: false, reason: 'question', detail: 'unpriced_next' });
    expect(
      judgeFriendReply('No app needed. We can keep talking over text.', asked, {
        parentAsked: true,
        questionAnswer: 'No app needed. We can keep talking over text.',
        asksHalePrice: false,
      }),
    ).toEqual({ ok: true });
    expect(
      judgeFriendReply(
        "Prices aren't listed yet for those 2027 camps.\n\nWant another July camp?",
        asked,
        {
          parentAsked: true,
          questionAnswer: "Prices aren't listed yet for those 2027 camps.",
          asksHalePrice: false,
        },
      ),
    ).toEqual({ ok: true });
    expect(
      judgeFriendReply('Summer Science Camps have no price listed yet. [link-abc123]', asked, {
        parentAsked: true,
        questionAnswer: 'Summer Science Camps have no price listed yet.',
        asksHalePrice: false,
      }),
    ).toMatchObject({ ok: false, reason: 'question', detail: 'unpriced_next' });
    expect(
      judgeFriendReply(
        'Summer Science Camps have no price listed yet.\n\nhttps://www.scienceworld.ca/summer-camps/',
        asked,
        {
          parentAsked: true,
          questionAnswer: 'Summer Science Camps have no price listed yet.',
          asksHalePrice: false,
          link: 'https://www.scienceworld.ca/summer-camps/',
        },
      ),
    ).toEqual({ ok: true });
    expect(
      judgeFriendReply('Summer Science Camps have no price listed yet.', asked, {
        parentAsked: true,
        questionAnswer: 'Summer Science Camps have no price listed yet.',
        asksHalePrice: false,
        lastDitch: true,
      }),
    ).toMatchObject({ ok: false, reason: 'question', detail: 'unpriced_next' });
  });

  it('still points Hale price at the site when the model says they asked that', () => {
    const asked = blank({
      step: 'activities',
      parentWords: 'How much does Hale cost?',
      checklist: LIT_CHECKLIST,
    });
    expect(
      judgeFriendReply('Hale is free for now.', asked, {
        parentAsked: true,
        questionAnswer: 'Hale is free for now.',
        asksHalePrice: true,
      }),
    ).toMatchObject({ ok: false, reason: 'identity', detail: 'price' });
    expect(
      judgeFriendReply('villagehale.com has the details, including price.', asked, {
        parentAsked: true,
        questionAnswer: 'villagehale.com has the details, including price.',
        asksHalePrice: true,
      }),
    ).toEqual({ ok: true });
  });

  it('sends a last-ditch draft that no longer asks a question', () => {
    lit();
    vi.stubEnv(FRIEND_VOICE_MODEL_FIELDS_ENABLED_ENV, 'true');
    const asked = blank({
      step: 'activities',
      parentWords: 'How much do they cost?',
      findLines: [campLine],
      checklist: LIT_CHECKLIST,
    });
    const fields = {
      asksCount: 0,
      asksName: false,
      speaksAsParent: false,
      questionBeforeList: false,
    };
    expect(judgeFriendReply('Winter STEM Camp is $619.05.', asked, fields)).toMatchObject({
      ok: false,
      reason: 'question',
    });
    expect(
      judgeFriendReply('Winter STEM Camp is $619.05.', asked, { ...fields, lastDitch: true }),
    ).toEqual({ ok: true });
  });

  it('does not append the activities question on an activities_again retry', async () => {
    const seen: string[] = [];
    const composer = {
      async compose(input: FriendVoiceInput) {
        seen.push(input.retry?.problem ?? '');
        if (!input.retry) {
          return {
            reply: 'What activities do they already do?',
            capture: {},
            asks: true,
            asksActivities: true,
            parentQuestion: false,
            connectorsOffered: [],
            joinPointer: null,
            claimsSaved: false,
          } satisfies FriendComposed;
        }
        return {
          reply: 'Winter STEM Camp is $619.05.\n\nWant that one?',
          capture: {},
          asks: true,
          asksActivities: false,
          parentQuestion: true,
          questionAnswer: 'Winter STEM Camp is $619.05.',
          connectorsOffered: [],
          joinPointer: null,
          claimsSaved: false,
        } satisfies FriendComposed;
      },
    };
    const spoken = await speakFriend(
      composer,
      blank({
        step: 'activities',
        parentWords: 'How much do they cost?',
        findLines: [campLine],
        recentTurns: [
          {
            role: 'hale',
            body: 'What do the kids already do?',
            asksActivities: true,
          },
        ],
        checklist: LIT_CHECKLIST,
      }),
      { page: async () => undefined },
    );
    expect(seen[1]).toContain('You already asked what activities');
    expect(seen[1]).not.toContain('ask what the kids already do');
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toContain('$619.05');
  });

  it('sends the last stripped draft when every try asks activities again', async () => {
    vi.stubEnv(FRIEND_VOICE_MODEL_FIELDS_ENABLED_ENV, 'true');
    const composer = {
      async compose() {
        return {
          reply: 'Winter STEM Camp is $619.05. What activities do they already do?',
          capture: {},
          asks: true,
          asksActivities: true,
          parentQuestion: true,
          questionAnswer: 'Winter STEM Camp is $619.05.',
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
        } satisfies FriendComposed;
      },
    };
    const spoken = await speakFriend(
      composer,
      blank({
        step: 'activities',
        parentWords: 'How much do they cost?',
        findLines: [campLine],
        recentTurns: [
          {
            role: 'hale',
            body: 'What do the kids already do?',
            asksActivities: true,
          },
        ],
        checklist: LIT_CHECKLIST,
      }),
      { page: async () => undefined },
    );
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toContain('$619.05');
    expect(spoken.body).not.toMatch(/What activities/);
  });
});

describe('a new question after a Google decline, and a last-ditch class ref', () => {
  const indoorLine = JSON.stringify({
    name: 'Tiny Gym',
    when: 'weekday mornings',
    ref: 'link-e7af1b',
  });
  const answered = 'Tiny Gym is indoors on weekday mornings.';
  const nextAsk = 'Want reminders for that one?';

  beforeEach(() => {
    lit();
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
  });

  it('accepts an answer and one next question after Google was declined', async () => {
    const asked = blank({
      step: 'activities',
      parentWords: 'Anything for rainy days indoors?',
      holdOffers: true,
      closed: ['google'],
      findLines: [indoorLine],
      checklist: { ...LIT_CHECKLIST, google: true },
    });
    expect(
      judgeFriendReply(`${answered}\n\n${nextAsk}`, asked, {
        closedThis: true,
        parentAsked: false,
        questionAnswer: answered,
        asksHalePrice: false,
      }),
    ).toEqual({ ok: true });

    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: `${answered}\n\n${nextAsk}`,
            asks: true,
            parentQuestion: false,
            questionAnswer: answered,
            privacyScript: false,
            droppedAsk: false,
            tooLong: false,
            closedAgain: false,
            capture: { connectGoogle: false },
            connectorsOffered: [],
          };
        },
      },
      asked,
      { page: async () => undefined },
    );
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toContain('Tiny Gym');
    expect(spoken.body).toContain('Want reminders for that one?');
  });

  it('still lets the Google decline itself ask nothing', () => {
    const declined = blank({
      step: 'google',
      parentWords: "No, that's okay for now.",
      lastAsk: 'google',
      checklist: LIT_CHECKLIST,
    });
    expect(
      judgeFriendReply('No problem, we can leave Google for now.', declined, {
        closedThis: true,
        parentAsked: false,
        offered: [],
      }),
    ).toEqual({ ok: true });
    expect(
      judgeFriendReply(`No problem, we can leave Google for now.\n\n${nextAsk}`, declined, {
        closedThis: true,
        parentAsked: false,
        offered: [],
      }),
    ).toMatchObject({ ok: false, reason: 'question', detail: 'asks_nothing' });
  });

  it('accepts a last-ditch draft that cites a class ref and has no https yet', () => {
    const asked = blank({
      step: 'activities',
      parentWords: 'Anything for rainy days indoors?',
      findLines: [indoorLine],
      checklist: LIT_CHECKLIST,
    });
    const stripped = `${answered} [link-e7af1b]`;
    expect(
      judgeFriendReply(stripped, asked, {
        parentAsked: true,
        questionAnswer: answered,
        asksHalePrice: false,
      }),
    ).toMatchObject({ ok: false, reason: 'question', detail: 'unpriced_next' });
    expect(
      judgeFriendReply(stripped, asked, {
        parentAsked: true,
        questionAnswer: answered,
        asksHalePrice: false,
        lastDitch: true,
      }),
    ).toEqual({ ok: true });
    expect(
      judgeFriendReply(answered, asked, {
        parentAsked: true,
        questionAnswer: answered,
        asksHalePrice: false,
        lastDitch: true,
      }),
    ).toMatchObject({ ok: false, reason: 'question', detail: 'unpriced_next' });
  });
});
