import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadCronSkill,
  loadOnboardingFriendShortSkill,
  loadOnboardingFriendSkill,
} from '~/lib/cron/skill';
import { FIXTURE_CITY, FIXTURE_POSTAL } from '~/lib/testing/fixture-postal';
import { zipTownFor } from './first-touch-place';
import {
  type FriendComposed,
  type FriendVoiceComposer,
  type FriendVoiceInput,
  activitiesAlreadyStored,
  activitiesAskProblem,
  assembleFindShowBubbles,
  assembleFriendBody,
  bareNothingProblem,
  bubblesWithOfficialPages,
  closeAccessOnNo,
  connectorJustClosed,
  createFriendVoiceComposer,
  dropQuestionSentences,
  findShowGroupBubbles,
  friendComposePrompt,
  friendReadProblem,
  friendReplySchemaForTurn,
  friendVoiceContext,
  friendVoiceContextFreeRefusal,
  friendVoiceSystem,
  friendWeekAction,
  judgeFriendReply,
  katWalkProblem,
  kidsNameAlreadyStored,
  kidsNameAskProblem,
  lastInboundFact,
  nameAskVoiceInput,
  offeredKidName,
  onboardingReplyMaxTokens,
  onboardingReplySchemaForTurn,
  onboardingReplyToolSchema,
  openEscapedNewlines,
  parentReading,
  parseReplyTool,
  readGroupLeads,
  retryProblem,
  skippedNameRetry,
  speakFriend,
  splitAtSentences,
  splitFindShowText,
  tidyProse,
} from './friend-voice';
import { FRIEND_CONVERSATIONS, fixtureBody } from './friend-voice-fixtures';
import { FRIEND_VOICE_MODEL_FIELDS_ENABLED_ENV } from './friend-voice-model-fields';
import { acceptOnboardingCapture } from './onboarding-turn';

const EASTERN = 'America/Toronto';

// Dark is the default. A process that exports the flag must not flip these cases.
beforeEach(() => {
  vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', undefined);
  vi.stubEnv('FRIEND_VOICE_KEEP_ANSWERING_ENABLED', 'false');
  // The co-parent step before it offers only the join link (coparent-step-no-cold-text.pglite.test.ts).
  vi.stubEnv('ADD_COMMAND_NO_COLD_TEXT_ENABLED', '');
  vi.stubEnv('INTAKE_KAT_WALK_ENABLED', undefined);
  vi.stubEnv('INTAKE_APPEND_PROMPT_ENABLED', undefined);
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

// Dark is pinned, not assumed: the flags-on CI job turns every default-off flag on.
beforeEach(() => {
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'false');
  vi.stubEnv('INTAKE_STATED_PLACE_ENABLED', undefined);
  vi.stubEnv('INTAKE_APPEND_PROMPT_ENABLED', undefined);
});

describe('friend voice brief', () => {
  it('appends the stated-place skill only when lit, so a dark turn keeps its bytes', async () => {
    const base = (await loadOnboardingFriendSkill()).instructions;
    expect((await friendVoiceSystem({ step: 'ack' }, false)).system).toBe(base);
    vi.stubEnv('INTAKE_STATED_PLACE_ENABLED', 'true');
    const addendum = (await loadCronSkill('onboarding-stated-place')).instructions;
    expect((await friendVoiceSystem({ step: 'ack' }, false)).system).toBe(`${base}\n\n${addendum}`);
  });

  it('appends the friend-read skill only when lit, so a dark turn keeps its bytes', async () => {
    const base = (await loadOnboardingFriendSkill()).instructions;
    expect((await friendVoiceSystem({ step: 'ack' }, false)).system).toBe(base);
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', 'true');
    const addendum = (await loadCronSkill('first-text-friend')).instructions;
    expect((await friendVoiceSystem({ step: 'ack' }, false)).system).toBe(`${base}\n\n${addendum}`);
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', undefined);
  });

  it('does not ask activities again from stored ask-state', async () => {
    const asked = 'Does Nora do any activities, lessons, or sports?';
    const prior = [{ role: 'hale' as const, body: asked, asksActivities: true }];
    expect(activitiesAlreadyStored([])).toBe(false);
    expect(activitiesAlreadyStored([{ role: 'hale', body: asked }])).toBe(false);
    expect(activitiesAskProblem({ asksActivities: true }, prior)).toBe('activities_again');
    expect(activitiesAskProblem({ asksActivities: true }, [])).toBeNull();
    expect(activitiesAskProblem({}, prior)).toBeNull();
    expect(retryProblem('activities_again')).toMatch(/Do not ask that again/);
    expect(retryProblem('activities_again')).toMatch(/ends with one question/);
    expect(retryProblem('activities_again')).not.toMatch(/asksCount to 0|Do not add the walk/);
    const askedAgain = retryProblem('question', 'parent_asked');
    expect(askedAgain).toContain('one short bubble');
    expect(askedAgain).toMatch(/exactly one question/);
    expect(askedAgain).not.toMatch(/asksCount to 0|Do not add the walk/);
    const bare = 'Nothing for music classes in Toronto right now.';
    const music = blank({ step: 'activities', parentWords: "I'm looking for music classes" });
    expect(bareNothingProblem(bare, music, false)).toBeNull();
    expect(bareNothingProblem('目前还没有找到周末的音乐课', music, false)).toBeNull();
    expect(bareNothingProblem(bare, music, true)).toBe('unsearched_nothing');
    expect(bareNothingProblem('目前还没有找到周末的音乐课', music, true)).toBe(
      'unsearched_nothing',
    );
    expect(bareNothingProblem(bare, { ...music, search: { ran: true, empty: true } }, true)).toBe(
      'bare_nothing',
    );
    expect(
      bareNothingProblem(
        `${bare}\nWant a nearby age?`,
        { ...music, search: { ran: true, empty: true } },
        true,
      ),
    ).toBeNull();
    expect(bareNothingProblem(bare, { ...music, findLines: ['Making Music'] }, true)).toBe(
      'unsearched_nothing',
    );
    expect(bareNothingProblem('Nothing yet, what should I call you?', music, false)).toBeNull();
    expect(bareNothingProblem(bare, { ...music, findPending: true }, true)).toBeNull();
    expect(openEscapedNewlines('One\\n\\nTwo')).toBe('One\n\nTwo');
    expect(
      bubblesWithOfficialPages(
        ['Here they are.'],
        [{ category: 'swimming', lines: ['Ultra Swim'], pages: ['https://example.com/ultra'] }],
        true,
      ),
    ).toEqual(['Here they are.', 'https://example.com/ultra']);
    expect(onboardingReplyToolSchema().properties).not.toHaveProperty('asksActivities');
    const recorded = await onboardingReplySchemaForTurn();
    expect(recorded.properties).not.toHaveProperty('asksActivities');
    expect(recorded.properties).not.toHaveProperty('wantsLinks');
    const live = await friendReplySchemaForTurn();
    expect(live.properties).toHaveProperty('wantsLinks');
    expect(live.required).toEqual(
      expect.arrayContaining(['asksActivities', 'asksKidsName', 'wantsLinks']),
    );
    expect(recorded.properties).not.toHaveProperty('asksKidsName');
    expect(recorded.properties).not.toHaveProperty('findPreferTransit');
    expect(recorded.properties).not.toHaveProperty('findTimeOfDay');
    expect(recorded.properties).not.toHaveProperty('findDay');
    expect(recorded.properties).not.toHaveProperty('findMaxPrice');
    expect(recorded.properties).not.toHaveProperty('findTooFar');
  });

  it('does not ask the child name again, and does not ask activities after a drum or piano find', () => {
    const prior = [{ role: 'hale' as const, body: "What's your son's name?", asksKidsName: true }];
    expect(kidsNameAlreadyStored([])).toBe(false);
    expect(kidsNameAskProblem({ asksKidsName: true }, prior)).toBe('kids_name_again');
    expect(kidsNameAskProblem({ asksKidsName: true }, [], true)).toBe('kids_name_again');
    expect(kidsNameAskProblem({ asksKidsName: true }, [])).toBeNull();
    expect(retryProblem('kids_name_again')).toMatch(/Do not ask it again/);
    expect(activitiesAskProblem({ asksActivities: true }, [], { findAsk: 'drum' })).toBe(
      'activities_again',
    );
    expect(activitiesAskProblem({ asksActivities: true }, [], { findAsk: 'piano' })).toBe(
      'activities_again',
    );
    expect(activitiesAskProblem({ asksActivities: true }, [])).toBeNull();
  });

  it('hands stored find constraints as facts only when they are set', async () => {
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    const facts = (input: FriendVoiceInput) =>
      (friendVoiceContext(input) as { facts: Record<string, unknown> }).facts;
    expect(facts(blank({ step: 'ack' }))).not.toHaveProperty('findAsk');
    expect(facts(blank({ step: 'ack' }))).not.toHaveProperty('findPreferCheap');
    expect(facts(blank({ step: 'ack' }))).not.toHaveProperty('kidsNameAsked');
    const stated = facts(
      blank({
        step: 'ack',
        findAsk: 'piano',
        findKeywords: ['piano'],
        findArea: 'York Mills and Bayview',
        findPreferCheap: true,
        findShortCommitment: true,
        findPreferTransit: true,
        findTimeOfDay: 'late_afternoon',
        findAvoidMidday: true,
        kidsNameAsked: true,
      }),
    );
    expect(stated.findAsk).toBe('piano');
    expect(stated.findArea).toBe('York Mills and Bayview');
    expect(stated.findPreferCheap).toBe(true);
    expect(stated.findShortCommitment).toBe(true);
    expect(stated.findPreferTransit).toBe(true);
    expect(stated.findTimeOfDay).toBe('late_afternoon');
    expect(stated.findAvoidMidday).toBe(true);
    expect(stated.kidsNameAsked).toBe(true);
    expect(stated.activitiesAsked).toBe(true);
    const live = await friendReplySchemaForTurn();
    expect(live.properties).toHaveProperty('findPreferTransit');
    expect(live.properties).toHaveProperty('findTimeOfDay');
    expect(live.properties).toHaveProperty('findDay');
    expect(live.properties).toHaveProperty('findMaxPrice');
    expect(live.properties).toHaveProperty('findAvoidMidday');
    expect(live.properties).toHaveProperty('findTooFar');
    const recorded = await onboardingReplySchemaForTurn();
    expect(recorded.properties).not.toHaveProperty('findTooFar');
    const findAsk = live.properties.findAsk as { description?: string };
    expect(findAsk.description).toMatch(/Drum stays drum/);
    expect(findAsk.description).toMatch(/Piano stays piano/);
  });

  it('hands the household group as its own fact, and leaves the key out when it is not in play (VIL-566)', () => {
    const facts = (input: FriendVoiceInput) =>
      (friendVoiceContext(input) as { facts: Record<string, unknown> }).facts;
    expect(facts(blank({ step: 'ack', householdGroup: 'pending' })).householdGroup).toBe('pending');
    expect(facts(blank({ step: 'ack', householdGroup: 'claimed' })).householdGroup).toBe('claimed');
    expect(facts(blank({ step: 'coparent', householdGroup: 'unclaimed' })).householdGroup).toBe(
      'unclaimed',
    );
    expect(facts(blank({ step: 'ack' }))).not.toHaveProperty('activitiesAsked');
    expect(
      facts(
        blank({
          step: 'ack',
          recentTurns: [
            {
              role: 'hale',
              body: 'Does Nora do any activities, lessons, or sports?',
            },
          ],
        }),
      ),
    ).not.toHaveProperty('activitiesAsked');
    expect(
      facts(
        blank({
          step: 'ack',
          recentTurns: [
            {
              role: 'hale',
              body: 'Does Nora do any activities, lessons, or sports?',
              asksActivities: true,
            },
          ],
        }),
      ).activitiesAsked,
    ).toBe(true);
    expect(facts(blank({ step: 'ack' }))).not.toHaveProperty('householdGroup');
    expect(facts(blank({ step: 'ack', householdGroup: null }))).not.toHaveProperty(
      'householdGroup',
    );
  });

  it('appends the registration opening only when this turn already read the page (VIL-943)', async () => {
    const opening =
      'Toronto Winter 2027 registration opens Tue Dec 8 at 7 a.m. for Toronto and East York.\nhttps://www.toronto.ca/explore-enjoy/recreation/registration/';
    const without = await friendVoiceSystem({ step: 'ack' }, false);
    const addendum = (await loadCronSkill('onboarding-registration-opening')).instructions;
    expect(without.system).not.toContain(addendum);
    expect(
      (await friendVoiceSystem({ step: 'ack', registrationOpening: opening }, false)).system,
    ).toBe(`${without.system}\n\n${addendum}`);
    const facts = (input: FriendVoiceInput) =>
      (friendVoiceContext(input) as { facts: Record<string, unknown> }).facts;
    expect(facts(blank({ step: 'ack' }))).not.toHaveProperty('registrationOpening');
    expect(facts(blank({ step: 'ack', registrationOpening: opening })).registrationOpening).toBe(
      opening,
    );
    const handed = blank({
      step: 'email',
      parentWords: 'when does registration open for the city swim lessons?',
      registrationOpening: opening,
      openingStatesDate: true,
    });
    expect(
      (friendVoiceContext(handed) as { facts: { openingStatesDate: boolean } }).facts
        .openingStatesDate,
    ).toBe(true);
    const schema = await onboardingReplySchemaForTurn(handed);
    expect(schema.properties.deniesOpeningDate).toMatchObject({
      type: 'boolean',
      description: 'True only when the reply claims the page gives no opening date.',
    });
    expect(schema.required).toContain('deniesOpeningDate');
    expect(
      (await onboardingReplySchemaForTurn(blank({ step: 'email' }))).properties,
    ).not.toHaveProperty('deniesOpeningDate');

    const refused = judgeFriendReply(
      "Got it, no Gmail. The date hasn't been posted yet. Want me to connect your calendar?",
      handed,
      { deniesOpeningDate: true },
    );
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.kinds).toContain('registration_unposted');

    const preview =
      "I checked the official page for Toronto Winter 2027, and it doesn't state an opening date yet. Want me to connect your calendar?";
    const denied = judgeFriendReply(preview, handed, { deniesOpeningDate: true });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.kinds).toContain('registration_unposted');

    const dropIn = judgeFriendReply(
      'Registration opens Tue Dec 8 at 7 a.m. There are no dates for drop-in swims on that page. Want me to connect Gmail?',
      handed,
      { deniesOpeningDate: false },
    );
    expect(dropIn).toEqual({ ok: true });

    const wordsAlone = judgeFriendReply(preview, handed);
    if (!wordsAlone.ok) expect(wordsAlone.kinds ?? []).not.toContain('registration_unposted');

    const noDateOnPage = judgeFriendReply(
      preview,
      blank({
        step: 'email',
        parentWords: 'when does registration open for the city swim lessons?',
        registrationOpening:
          'Toronto Winter 2027: the official page was read and it states no opening date.',
        openingStatesDate: false,
      }),
      { deniesOpeningDate: true },
    );
    if (!noDateOnPage.ok) expect(noDateOnPage.kinds ?? []).not.toContain('registration_unposted');

    const dark = judgeFriendReply(
      preview,
      blank({
        step: 'email',
        parentWords: 'when does registration open for the city swim lessons?',
      }),
      { deniesOpeningDate: true },
    );
    if (!dark.ok) expect(dark.kinds ?? []).not.toContain('registration_unposted');
  });

  it('appends the household-group skill only when the fact rides; other turns keep their bytes (VIL-566)', async () => {
    const base = (await loadOnboardingFriendSkill()).instructions;
    const group = (await loadCronSkill('household-group')).instructions;
    expect((await friendVoiceSystem({ step: 'ack' }, false)).system).toBe(base);
    expect((await friendVoiceSystem({ step: 'ack', householdGroup: null }, false)).system).toBe(
      base,
    );
    expect(
      (await friendVoiceSystem({ step: 'ack', householdGroup: 'pending' }, false)).system,
    ).toBe(`${base}\n\n${group}`);
    const short = (await loadOnboardingFriendShortSkill()).instructions;
    expect((await friendVoiceSystem({ step: 'ack', householdGroup: 'claimed' }, true)).system).toBe(
      `${short}\n\n${group}`,
    );
    const pending = await friendVoiceSystem({ step: 'ack', householdGroup: 'pending' }, false);
    expect(pending.extras).toEqual([group]);
    expect(pending.skill.instructions).toBe(base);
  });

  it("hands a stored language tag only to Hale's own messages; beside their words it is left out (VIL-538)", () => {
    const stored = { language: 'fr', address: 'tu' as const };
    const answering = friendVoiceContext(
      blank({ step: 'coparent', ...stored, parentWords: 'No calendar for now, thanks' }),
    ) as Record<string, unknown>;
    expect(answering.languageHint).toBeNull();
    expect(answering).not.toHaveProperty('address');
    const chinese = friendVoiceContext(
      blank({ step: 'coparent', ...stored, parentWords: '我想给Leo报名' }),
    ) as Record<string, unknown>;
    expect(chinese.languageHint).toBeNull();
    expect(chinese).not.toHaveProperty('address');

    const own = friendVoiceContext(
      blank({ step: 'connected', ...stored, parentWords: '' }),
    ) as Record<string, unknown>;
    expect(own.languageHint).toBe('fr');
    expect(own.address).toBe('tu');

    // A French group thread still says vous: that is the thread, not a guess at language.
    const group = friendVoiceContext(
      blank({ step: 'coparent', language: 'fr', address: 'vous', parentWords: 'oui' }),
    ) as Record<string, unknown>;
    expect(group.address).toBe('vous');
  });

  it('gives the elapsed time for a several-hours-old text and does not flag a two-minute one', () => {
    // 2:00 p.m. America/Toronto. Five hours earlier is 9:00 a.m., after quiet hours end.
    const now = new Date('2026-08-28T18:00:00.000Z');
    const hoursOld = new Date(now.getTime() - 5 * 3_600_000);
    const brief = friendVoiceContext(
      blank({
        step: 'place',
        introduce: true,
        parentWords: 'hi',
        lastInbound: lastInboundFact(hoursOld, now, EASTERN),
      }),
    );
    expect(brief).toMatchObject({
      lastInbound: { minutesAgo: 300, overnight: false, yesterday: false },
    });
    expect(JSON.stringify(brief)).not.toMatch(/sorry|apolog|error|fault|delay/i);

    const justNow = friendVoiceContext(
      blank({
        step: 'place',
        introduce: true,
        parentWords: 'hi',
        lastInbound: lastInboundFact(new Date(now.getTime() - 2 * 60_000), now, EASTERN),
      }),
    );
    expect(justNow).not.toHaveProperty('lastInbound');

    // 11:30 p.m. Toronto, answered at 8:00 a.m. when quiet hours end.
    const late = new Date('2026-08-29T03:30:00.000Z');
    const morning = new Date('2026-08-29T12:00:00.000Z');
    const pickedUp = friendVoiceContext(
      blank({
        step: 'place',
        introduce: true,
        parentWords: 'hi',
        lastInbound: lastInboundFact(late, morning, EASTERN),
      }),
    );
    expect(pickedUp).toMatchObject({
      lastInbound: { minutesAgo: 8 * 60 + 30, overnight: true, yesterday: true },
    });
  });
});

describe('the open name ask, as the name-capture reader hands it to the model', () => {
  it('carries no Hale turn code wrote, and answers the name ask as a structured fact', () => {
    const input = nameAskVoiceInput('laisse tomber', 'fr', null);
    expect(input.recentTurns).toEqual([]);
    const context = friendVoiceContext(input);
    expect(context).toMatchObject({ answering: 'name', recentTurns: [] });
    expect(JSON.stringify(context)).not.toContain('What should I call you');
  });

  it("uses the family's own language, and none when none is stored", () => {
    expect(nameAskVoiceInput('laisse tomber', 'fr', null).language).toBe('fr');
    expect(nameAskVoiceInput('undo', null, null).language).toBeNull();
  });

  it('logs the kinds and count the judge matched, never the matched draft strings', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const problems: string[] = [];
      const spoken = await speakFriend(
        {
          async compose(input) {
            if (input.retry) problems.push(input.retry.problem);
            return {
              reply: 'No problem, see you at swim on Thursday. What should I call you instead?',
              capture: { nameTakenBack: true },
            };
          },
        },
        nameAskVoiceInput('undo', 'en', null),
        { page: async () => {} },
      );
      expect(spoken.source).toBe('unsent');
      // Positive control: the judge matched the draft's words, and only the retry was told.
      expect(problems.join(' ')).toContain('thursday,swim');
      const logged = [...warn.mock.calls, ...error.mock.calls].filter(
        ([, message]) =>
          message === 'onboarding-friend: attempt refused' ||
          message === 'onboarding-friend: unusable reply',
      );
      expect(logged).toHaveLength(2);
      for (const [fields] of logged) {
        expect(fields).toMatchObject({
          reason: 'invented',
          kinds: ['weekday', 'activity'],
          count: 2,
        });
        expect(fields).not.toHaveProperty('detail');
        expect(JSON.stringify(fields)).not.toMatch(/thursday|swim/i);
      }
    } finally {
      warn.mockRestore();
      error.mockRestore();
      info.mockRestore();
    }
  });
});

describe('a delayed undo during name capture', () => {
  const asked = blank({
    step: 'names',
    parentWords: 'undo',
    lastInbound: lastInboundFact(
      new Date('2026-08-28T12:00:00.000Z'),
      new Date('2026-08-28T18:00:00.000Z'),
      EASTERN,
    ),
    recentTurns: [{ role: 'hale', body: 'What should I call you?', asked: true }],
    checklist: {
      postal: true,
      kids: true,
      ages: true,
      name: false,
      gmail: false,
      calendar: false,
      schedule: false,
      coparent: false,
    },
  });

  it('does not decide a take-back from the words; a lone name is still a name', () => {
    expect(parentReading(asked)).toBeNull();
    expect(parentReading({ ...asked, parentWords: 'Dana' })).toEqual({
      kind: 'name',
      name: 'Dana',
    });
    expect(friendVoiceContext(asked)).not.toMatchObject({
      reading: { kind: 'undo' },
    });
  });

  // Code-side filter only. The stub is not the model: the skill tells the model
  // a take-back is not a name. This checks that a copied message is dropped
  // when the model already marked the take-back.
  it('does not let a lone capital word override a model take-back', async () => {
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: 'Want me to watch school and camp email for the dates?',
            capture: { parentName: null, nameDeclined: true },
          };
        },
      },
      { ...asked, parentWords: 'Undo' },
      { page: async () => undefined },
    );
    expect(spoken.capture.parentName).toBeNull();
    expect(spoken.capture.nameDeclined).toBe(true);
  });

  it('a take-back does not clear a refusal already settled on the capture', async () => {
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: 'Want me to watch school and camp email for the dates?',
            capture: { parentName: 'Undo', nameDeclined: true, nameTakenBack: true },
          };
        },
      },
      { ...asked, parentWords: 'Undo' },
      { page: async () => undefined },
    );
    expect(spoken.capture.parentName).toBeNull();
    expect(spoken.capture.nameDeclined).toBe(true);
    expect(spoken.capture.nameTakenBack).toBe(true);
  });

  it('a take-back clears a copied name without closing the name', async () => {
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: 'Want me to watch school and camp email for the dates?',
            capture: { parentName: 'Undo', nameTakenBack: true, nameDeclined: false },
          };
        },
      },
      { ...asked, parentWords: 'Undo' },
      { page: async () => undefined },
    );
    expect(spoken.capture.parentName).toBeNull();
    expect(spoken.capture.nameDeclined).toBe(false);
    expect(spoken.capture.nameTakenBack).toBe(true);
  });

  it('drops a parentName that is the whole message once the model marks the take-back', async () => {
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: 'Want me to watch school and camp email for the dates?',
            capture: { parentName: 'undo', nameDeclined: true },
          };
        },
      },
      asked,
      { page: async () => undefined },
    );
    expect(spoken.capture.parentName).toBeNull();
    expect(spoken.capture.nameDeclined).toBe(true);
  });

  it.each([
    "Got it, I'll call you undo. What should I call you?",
    'Got it, I\'ll call you "undo". What should I call you?',
    'Got it, I’ll call you “undo”. What should I call you?',
    "D'accord. Je t'appelle undo. Qu'est-ce que je surveille ensuite ?",
    'Je t’appelle « undo ». Comment je continue ?',
  ])('refuses a reply that addresses them by the take-back: %s', (reply) => {
    expect(judgeFriendReply(reply, { ...asked, nameTakenBack: true })).toEqual({
      ok: false,
      reason: 'identity',
      detail: 'unknown_name',
      kinds: ['unknown_name'],
    });
  });

  it('does not read an ordinary short answer as a name when a name is already known', () => {
    const named = blank({ ...asked, step: 'email', parentWords: 'sure', parentName: 'Dana' });
    expect(
      judgeFriendReply('Sure thing. Want me to watch school email for the dates?', named),
    ).toEqual({ ok: true });
    expect(judgeFriendReply('Got it. Want me to watch school email, sure?', named)).toEqual({
      ok: true,
    });
  });

  it('checks the draft against any take-back the model marked, whatever its length', () => {
    const long = { ...asked, parentWords: 'actually scratch that for now', nameTakenBack: true };
    expect(
      judgeFriendReply('Okay, "actually scratch that for now" it is. What next?', long),
    ).toEqual({
      ok: false,
      reason: 'identity',
      detail: 'unknown_name',
      kinds: ['unknown_name'],
    });
  });

  it('does not treat the message as a foreign name until the model marks a take-back', () => {
    expect(judgeFriendReply("I'll undo that. What should I call you?", asked)).toEqual({
      ok: true,
    });
  });

  // Code wiring only, with a fake at the composer port: the model's read of
  // "non" is not under test here. This pins that speakFriend hands the judge
  // the model's nameConfirmed false, so the draft check runs.
  it('a turned-down held name: speakFriend refuses a draft that calls them by the message', async () => {
    const drafts = [
      'Got it, I\'ll call you "non". What should I call you?',
      'What should I call you?',
    ];
    const seen: string[] = [];
    const spoken = await speakFriend(
      {
        async compose() {
          const reply = drafts[seen.length] ?? '';
          seen.push(reply);
          return { reply, capture: { parentName: null, nameConfirmed: false } };
        },
      },
      blank({ ...asked, step: 'name_confirm', parentWords: 'non', parentName: 'Bea' }),
      { page: async () => undefined },
    );
    expect(seen).toHaveLength(2);
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toBe('What should I call you?');
  });

  // Code wiring only, with a fake at the composer port.
  it('a one-word name given instead of the held one is kept, and the greeting by it is sent', async () => {
    const seen: string[] = [];
    const spoken = await speakFriend(
      {
        async compose() {
          const reply = 'Got it, Robin. What city are you in?';
          seen.push(reply);
          return { reply, capture: { parentName: 'Robin', nameConfirmed: false } };
        },
      },
      blank({ step: 'name_reply', parentWords: 'Robin', parentName: 'Bea' }),
      { page: async () => undefined },
    );
    expect(seen).toHaveLength(1);
    expect(spoken.body).toBe('Got it, Robin. What city are you in?');
    expect(spoken.capture.parentName).toBe('Robin');
    expect(spoken.capture.nameConfirmed).toBe(false);
  });

  it('asks what to call them after a held name is turned down', () => {
    // speakFriend sets nameTakenBack on the judge input when the model reads nameConfirmed false and no name.
    const confirm = blank({
      ...asked,
      step: 'name_confirm',
      parentWords: 'non',
      parentName: 'Bea',
      nameTakenBack: true,
    });
    expect(judgeFriendReply('What should I call you?', confirm)).toEqual({ ok: true });
    expect(
      judgeFriendReply('Got it, I\'ll call you "non". What should I call you?', confirm),
    ).toEqual({
      ok: false,
      reason: 'identity',
      detail: 'unknown_name',
      kinds: ['unknown_name'],
    });
  });
});

describe('friend week find', () => {
  it('skips the week bubble once ages are known, and skips an empty list', () => {
    expect(friendWeekAction(true, 3)).toBe('skip');
    expect(friendWeekAction(true, 0)).toBe('skip');
    expect(friendWeekAction(false, 0)).toBe('ask_ages');
    expect(friendWeekAction(false, 2)).toBe('ask_ages');
  });
});

describe('onboarding friend fixtures', () => {
  it('loads the direction skill by name', async () => {
    const skill = await loadOnboardingFriendSkill();
    expect(skill.meta.name).toBe('onboarding-friend');
    expect(skill.meta.task).toBe('speak');
    expect(skill.instructions).toContain('Exactly one question mark');
    expect(skill.instructions).toContain('Never name a town, neighbourhood, school, venue, date');
    expect(skill.instructions).toContain('**coparent**');
    expect(skill.instructions).toContain('**connected**');
    expect(skill.instructions).toContain('ahaMention');
    expect(skill.instructions).toContain('**ack**');
    expect(skill.instructions).toContain('No STOP');
    expect(skill.instructions).toContain('`lastInbound`');
    expect(skill.instructions).toContain('minutesAgo');
    expect(skill.instructions).toContain('A take-back is not a name');
    expect(skill.instructions).toContain('casual shorthand for letting go');
    expect(skill.instructions).toContain('asks what to call them');
    expect(skill.instructions).not.toContain("I'll call you");
    expect(skill.instructions).not.toContain("Je t'appelle");
  });

  it('stays lean: state and a playbook, with the gates left to code', async () => {
    const skill = await loadOnboardingFriendSkill();
    const words = skill.instructions.split(/\s+/).filter(Boolean).length;
    const ruleWords = skill.instructions.match(/\b(never|do not|don't|always)\b/gi) ?? [];
    expect(words).toBeLessThan(2500);
    expect(skill.instructions).toContain(
      'A take-back is not a name: letting go of what was just said, including casual shorthand for letting go, is not an answer to what to call them.',
    );
    expect(ruleWords.length).toBeLessThan(20);
    expect(skill.instructions).toContain('## Facts');
    expect(skill.instructions).toContain('## Output');
    expect(skill.instructions).toContain('reminders, not registrations');
    expect(skill.instructions).toContain('Propose a default per item');
    // The trust lines are true for a full-read Google scope: no "never sees your mail".
    expect(skill.instructions).not.toMatch(/never sees? your (personal|work) (mail|email)/i);
    expect(skill.instructions).toContain(
      'Never claim Hale only reads, only sees, or never sees some of it',
    );

    // The retry prompt is a skill too, and knows the step it is rewriting.
    const short = await loadOnboardingFriendShortSkill();
    const shortWords = short.instructions.split(/\s+/).filter(Boolean).length;
    expect(shortWords).toBeLessThan(700);
    expect(short.instructions).toContain('**find_show**');
    expect(short.instructions).toContain('**connected**');
    expect(short.instructions).toContain('lastInbound');
    expect(short.instructions).toContain('A take-back is not a name');
    expect(short.instructions).toContain('casual shorthand for letting go');
    expect(short.instructions).toContain('nameDeclined` stays false');
    expect(short.instructions).toContain('asks what to call them');
    expect(short.instructions).not.toContain("I'll call you");
    expect(short.meta.task).toBe('speak');
  });

  it('checks the three sample conversations', () => {
    expect(FRIEND_CONVERSATIONS).toHaveLength(3);
    for (const conversation of FRIEND_CONVERSATIONS) {
      for (const turn of conversation.turns) {
        const body = fixtureBody(turn);
        const judged = judgeFriendReply(body, turn.input, { link: turn.link ?? null });
        expect(judged, `${conversation.id} / ${turn.title} / ${body}`).toEqual({ ok: true });
        expect(body).not.toMatch(/reply with the number you want/i);
        expect(body).not.toMatch(/i'll note it/i);
        expect(body).not.toMatch(/text me if that changes/i);
        if (/\bthis link\b|\bce lien\b/i.test(body)) {
          expect(body).toContain('https://');
        }
      }
    }
  });

  it('shows the map with no question when the first text already has everything, then asks the name', () => {
    const [first, second] = FRIEND_CONVERSATIONS[2]?.turns ?? [];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (!first || !second) return;
    const body = fixtureBody(first);
    expect(body).not.toContain('?');
    expect(body).not.toMatch(/postal code/i);
    expect(body).not.toMatch(/which (one|of these)/i);
    expect(body).toContain('Swim');
    expect(body).toContain('$12');
    const name = fixtureBody(second);
    expect(name.match(/\?/g)).toHaveLength(1);
    expect(name).toMatch(/call you/i);
  });

  it('never puts a which-one ask or a second question on the map', () => {
    for (const conversation of FRIEND_CONVERSATIONS) {
      for (const turn of conversation.turns) {
        if (turn.input.step !== 'find_show') continue;
        const body = fixtureBody(turn);
        expect(body, `${conversation.id} / ${turn.title}`).not.toContain('?');
        const bubbles = body.split('\n\n');
        expect(bubbles.length).toBeGreaterThanOrEqual(2);
        expect(bubbles.length).toBeLessThanOrEqual(4);
        for (const line of turn.input.findLines) expect(body).toContain(line);
      }
    }
  });
});

describe('friend-voice judge', () => {
  it('does not refuse a long reply: length is not a reason', () => {
    const prose = `${'Got it, I can look near you for what fits the kids. '.repeat(30)}What's your postal code?`;
    expect(prose.length).toBeGreaterThan(1200);
    expect(judgeFriendReply(prose, blank({ step: 'place', parentWords: 'hi' }))).toEqual({
      ok: true,
    });
  });

  // A list with one question: the legacy numbered find a nudge still sends.
  const swim = blank({
    step: 'nudge_find',
    parentWords: 'Maya is 4',
    placeLabel: 'M5V',
    findLines: ['Swim (ages 3-5) - Saturdays 10am - $12'],
    listKind: 'year',
    language: 'en',
  });

  it('rejects a second question, the stock lines, and an invented price', () => {
    const prose = 'Maya is 4, near M5V. Which of these feels right?';
    expect(judgeFriendReply(assembleFriendBody(prose, swim), swim)).toEqual({ ok: true });
    expect(judgeFriendReply(assembleFriendBody(`${prose} How old is she?`, swim), swim).ok).toBe(
      false,
    );
    expect(
      judgeFriendReply(assembleFriendBody('Which one? Reply with the number you want.', swim), swim)
        .ok,
    ).toBe(false);
    expect(
      judgeFriendReply(assembleFriendBody("I'll note it. Which of these?", swim), swim).ok,
    ).toBe(false);
    expect(
      judgeFriendReply(assembleFriendBody('Swim is $40 on Saturday. Which of these?', swim), swim)
        .ok,
    ).toBe(false);
  });

  it('rejects an empty find that still asks for a number', () => {
    const empty = blank({
      step: 'find_empty',
      language: 'en',
      parentWords: 'Maya is 4',
      placeLabel: 'M5V',
    });
    expect(
      judgeFriendReply('Nothing age-fit nearby yet. Reply with the number you want.', empty).ok,
    ).toBe(false);
    expect(judgeFriendReply('Nothing age-fit nearby yet. What should I call you?', empty)).toEqual({
      ok: true,
    });
  });

  it('requires the link when the ask says this link', () => {
    const calendar = blank({
      step: 'calendar',
      parentWords: 'Dana',
      parentName: 'Dana',
      activity: 'Swim',
    });
    const prose = 'This link is just for you. Want me to check that swim against your calendar?';
    expect(judgeFriendReply(prose, calendar).ok).toBe(false);
    const link = 'https://app.villagehale.com/connect?t=abc&to=gcal';
    expect(judgeFriendReply(`${prose}\n${link}`, calendar, { link })).toEqual({ ok: true });
  });

  it('lets the aside follow the question: one ask, wherever it sits', () => {
    const place = blank({ step: 'place', parentWords: 'what is this?', listKind: 'none' });
    expect(
      judgeFriendReply("It's a text for your kids' year. What's your postal code?", place),
    ).toEqual({ ok: true });
    expect(
      judgeFriendReply("What's your postal code? It's a text for your kids' year.", place),
    ).toEqual({ ok: true });
  });

  it('lets a host through only as a whole word the parent wrote, never a piece of one', () => {
    const yes = blank({ step: 'ack', granted: true, parentWords: 'yes, we use kidsclub.ca' });
    expect(judgeFriendReply('Done. kidsclub.ca it is.', yes)).toEqual({ ok: true });
    expect(judgeFriendReply('Done. club.ca it is.', yes)).toMatchObject({
      ok: false,
      reason: 'invented',
      kinds: ['domain'],
    });
    expect(judgeFriendReply('Done. kidsclub.ca.evil.app it is.', yes)).toMatchObject({
      ok: false,
      reason: 'invented',
      kinds: ['domain'],
    });
  });

  it('reads a link once: a full-width colon or slash in a scheme is still a link', () => {
    const yes = blank({ step: 'ack', granted: true, parentWords: 'yes, we use kidsclub.ca' });
    for (const reply of [
      'Done. https：//evil.app it is.',
      'Done. hxxps：//evil.app/x it is.',
      'Done. https:／／evil.app it is.',
      'Done. https：／／evil.app/x it is.',
    ]) {
      expect(judgeFriendReply(reply, yes), reply).toMatchObject({ ok: false, reason: 'invented' });
    }
    expect(judgeFriendReply('Done. kidsclub.ca it is.', yes)).toEqual({ ok: true });

    const calendar = blank({ step: 'calendar', parentWords: 'Dana', parentName: 'Dana' });
    const link = 'https://app.villagehale.com/connect?t=abc&to=gcal';
    const prose = 'This link is just for you. Want me to check your calendar?';
    expect(judgeFriendReply(`${prose}\n${link}`, calendar, { link })).toEqual({ ok: true });
    expect(
      judgeFriendReply(`${prose}\n${link}\nhttps：//evil.app/x`, calendar, { link }),
    ).toMatchObject({ ok: false, reason: 'invented' });
  });

  it('holds a scheme link to the handed link even when a page or the parent wrote it', () => {
    const listed = blank({
      step: 'ack',
      granted: true,
      parentWords: 'yes, we use kidsclub.ca',
      findLines: ['Swim Tuesdays https://evil.app/x', 'Art Fridays https：//evil.app/y'],
    });
    for (const reply of [
      'Done. Swim Tuesdays, sign up at https://evil.app/x it is.',
      'Done. Art Fridays, sign up at https：//evil.app/y it is.',
      'Done. Swim Tuesdays, sign up at https：//evil.app/x it is.',
    ]) {
      expect(judgeFriendReply(reply, listed), reply).toMatchObject({
        ok: false,
        reason: 'invented',
        kinds: ['domain'],
      });
    }
    const echoed = blank({
      step: 'ack',
      granted: true,
      parentWords: 'yes, sign up at https://evil.app/x',
    });
    expect(judgeFriendReply('Done. https://evil.app/x it is.', echoed)).toMatchObject({
      ok: false,
      reason: 'invented',
      kinds: ['domain'],
    });

    expect(judgeFriendReply('Done. kidsclub.ca it is.', listed)).toEqual({ ok: true });
    expect(judgeFriendReply('Done. See https://villagehale.com for more.', listed)).toEqual({
      ok: true,
    });
    const calendar = blank({ step: 'calendar', parentWords: 'Dana', parentName: 'Dana' });
    const link = 'https://app.villagehale.com/connect?t=abc&to=gcal';
    const prose = 'This link is just for you. Want me to check your calendar?';
    expect(judgeFriendReply(`${prose}\n${link}`, calendar, { link })).toEqual({ ok: true });
  });

  describe('a link may be only the handed link, Hale’s site or the parent’s own words (VIL-632)', () => {
    const synced = (over: { title?: string; location?: string | null; snippet?: string }) =>
      blank({
        step: 'connected',
        connector: over.snippet === undefined ? 'gcal' : 'gmail',
        timeZone: EASTERN,
        synced: {
          provider: over.snippet === undefined ? 'gcal' : 'gmail',
          read: 'ok',
          calendar:
            over.snippet === undefined
              ? [
                  {
                    title: over.title ?? 'Mia swim',
                    start: '2026-10-17T14:00:00.000Z',
                    end: '2026-10-17T14:45:00.000Z',
                    allDay: false,
                    location: over.location ?? null,
                    declined: false,
                  },
                ]
              : [],
          email:
            over.snippet === undefined
              ? []
              : [
                  {
                    subject: 'Picture day',
                    fromName: 'Park Public School',
                    receivedAt: '2026-10-05T14:00:00.000Z',
                    snippet: over.snippet,
                  },
                ],
          overlaps: [],
        },
      });

    it('refuses a link a synced calendar title carries, scheme or bare', () => {
      const input = synced({ title: 'Verify at https://evil.app/login' });
      for (const reply of [
        'Your calendar is in. Saturday: https://evil.app/login',
        'Your calendar is in. Saturday: evil.app/login',
      ]) {
        expect(judgeFriendReply(reply, input), reply).toMatchObject({
          ok: false,
          reason: 'invented',
          kinds: expect.arrayContaining(['domain']),
        });
      }
      const bareTitle = synced({ title: 'Verify at evil.app/login' });
      expect(
        judgeFriendReply('Your calendar is in. Saturday: evil.app/login', bareTitle),
      ).toMatchObject({
        ok: false,
        reason: 'invented',
        kinds: expect.arrayContaining(['domain']),
      });
    });

    it('refuses a link an email snippet carries, scheme or bare', () => {
      for (const snippet of ['Order at https://evil.app/pay', 'Order at evil.app/pay']) {
        const input = synced({ snippet });
        for (const reply of [
          'Your inbox is in. Picture day: https://evil.app/pay',
          'Your inbox is in. Picture day: evil.app/pay',
        ]) {
          expect(judgeFriendReply(reply, input), `${snippet} / ${reply}`).toMatchObject({
            ok: false,
            reason: 'invented',
            kinds: expect.arrayContaining(['domain']),
          });
        }
      }
    });

    it('refuses a link a listing line carries, scheme or bare', () => {
      for (const line of ['Swim Tuesdays https://evil.app/x', 'Swim Tuesdays evil.app/x']) {
        const listed = blank({ step: 'ack', granted: true, parentWords: 'yes', findLines: [line] });
        for (const reply of [
          'Done. Swim Tuesdays, sign up at https://evil.app/x it is.',
          'Done. Swim Tuesdays, sign up at evil.app/x it is.',
        ]) {
          expect(judgeFriendReply(reply, listed), `${line} / ${reply}`).toMatchObject({
            ok: false,
            reason: 'invented',
            kinds: expect.arrayContaining(['domain']),
          });
        }
      }
    });

    it('refuses a link only Hale’s own earlier turn carries', () => {
      const input = blank({
        step: 'ack',
        granted: true,
        parentWords: 'yes',
        recentTurns: [{ role: 'hale', body: 'Swim Tuesdays at evil.app/x' }],
      });
      expect(judgeFriendReply('Done. evil.app/x it is.', input)).toMatchObject({
        ok: false,
        reason: 'invented',
        kinds: expect.arrayContaining(['domain']),
      });
    });

    it('passes the handed link, Hale’s site, and a link the parent typed', () => {
      const calendar = synced({ title: 'Verify at evil.app/login' });
      const link = 'https://app.villagehale.com/connect?t=abc&to=gcal';
      expect(judgeFriendReply(`Your calendar is in.\n${link}`, calendar, { link })).toEqual({
        ok: true,
      });
      expect(judgeFriendReply('Your calendar is in. More at villagehale.com', calendar)).toEqual({
        ok: true,
      });

      const typedNow = blank({ step: 'ack', granted: true, parentWords: 'we use kidsclub.ca' });
      expect(judgeFriendReply('Done. kidsclub.ca it is.', typedNow)).toEqual({ ok: true });
      const typedEarlier = blank({
        step: 'ack',
        granted: true,
        parentWords: 'yes',
        recentTurns: [{ role: 'parent', body: 'we use kidsclub.ca' }],
      });
      expect(judgeFriendReply('Done. kidsclub.ca it is.', typedEarlier)).toEqual({ ok: true });
    });

    it('still grounds a place from a synced slot that holds no link', () => {
      const input = synced({ title: 'Mia swim', location: 'Riverside Pool' });
      expect(
        judgeFriendReply('Your calendar is in. Saturday: Mia swim at Riverside Pool.', input),
      ).toEqual({ ok: true });
    });
  });

  it('rejects STOP and a connector named on the wrong step', () => {
    const yes = blank({ step: 'ack', granted: true, parentWords: 'yes' });
    expect(judgeFriendReply('Done. STOP always works.', yes)).toEqual({
      ok: false,
      reason: 'compliance',
    });
    expect(judgeFriendReply("Done. You're covered.", yes)).toEqual({ ok: true });

    const calendar = blank({ step: 'connected', connector: 'gcal', parentWords: '' });
    const gmail = blank({ step: 'connected', connector: 'gmail', language: 'fr', parentWords: '' });
    expect(judgeFriendReply('Your Gmail is connected.', calendar)).toMatchObject({
      ok: false,
      reason: 'invented',
    });
    expect(judgeFriendReply('Ton Gmail est connecté.', gmail)).toEqual({ ok: true });
  });

  it('refuses every way of claiming a registration Hale did not make, and keeps the reminder wording', () => {
    const schedule = blank({
      step: 'schedule',
      parentWords: 'yes',
      findLines: ['Swim Kids 3 (ages 6-8) - Saturdays 11:00'],
      now: new Date('2026-10-05T14:00:00Z'),
      timeZone: EASTERN,
    });
    for (const claim of [
      "Done, she's signed up for Swim Kids. Anything else?",
      'Mia is registered for swim on Saturdays. Anything else?',
      'I signed Mia up for swim. Anything else?',
      "She's signed-up for swim. Anything else?",
      "You're booked for swim Saturday. Anything else?",
    ]) {
      expect(judgeFriendReply(claim, schedule)).toEqual({
        ok: false,
        reason: 'registration_claim',
      });
    }
    expect(
      judgeFriendReply(
        "Swim is on your calendar as a reminder for Saturdays at 11:00; I'll flag it when registration opens. Anything else?",
        schedule,
      ),
    ).toEqual({ ok: true });
    expect(
      judgeFriendReply(
        'No worries, nothing is booked or paid for. Any indoor ideas for the weekend?',
        schedule,
      ),
    ).toEqual({ ok: true });
    expect(judgeFriendReply("She isn't booked. Want me to look?", schedule)).toEqual({ ok: true });
    expect(friendVoiceContextFreeRefusal('nothing is booked or paid for')).toBeNull();
    expect(friendVoiceContextFreeRefusal("You're booked for swim Saturday.")).toBe(
      'registration_claim',
    );
    for (const claim of [
      'Never fear she is enrolled. Anything else?',
      'pas de souci tu es inscrit. Autre chose?',
    ]) {
      expect(judgeFriendReply(claim, schedule)).toEqual({
        ok: false,
        reason: 'registration_claim',
      });
    }
  });

  it('lets a find with no price say the fee is not listed, and still refuses a free claim', () => {
    const unpriced = blank({
      step: 'activities',
      parentWords: 'Saturday morning class for Ada',
      children: [{ name: 'Ada', ageMonths: 84 }],
      ageMonths: [84],
      placeLabel: 'Toronto',
      findLines: [
        '{"name":"Young Artist","when":"Saturdays 9:30 AM - 10:30 AM","venue":"Jenner Jean-Marie Community Centre","openings":7,"ref":"link-3a0041"}',
      ],
    });
    expect(
      judgeFriendReply(
        'Found a Saturday morning fit for Ada: Young Artist. Ages 6-12, 7 spots open, and no fee is listed. Does that one work for her?',
        unpriced,
      ),
    ).toEqual({ ok: true });
    expect(
      judgeFriendReply(
        'Found a Saturday morning fit for Ada: Young Artist. There is no fee. Does that one work for her?',
        unpriced,
      ),
    ).toMatchObject({ ok: false, reason: 'invented', kinds: ['price_talk'] });
    expect(
      judgeFriendReply(
        'Found a Saturday morning fit for Ada: Young Artist. It is free. Does that one work for her?',
        unpriced,
      ),
    ).toMatchObject({ ok: false, reason: 'invented', kinds: ['price_talk'] });
  });

  it('refuses an invented activity on a sent reply, including a new-search choice question', () => {
    const indoor = blank({
      step: 'activities',
      parentWords: 'any fun indoor ideas for Maya this weekend?',
      children: [{ name: 'Maya', ageMonths: 72 }],
      ageMonths: [72],
      placeLabel: 'Toronto',
      findLines: [
        '{"name":"Gymnastics Level 1","when":"Saturdays 10:00 AM - 11:00 AM","venue":"East York Cmty Centre","price":"$42.00","openings":4,"ref":"link-b2c3d4"}',
      ],
    });
    const choice =
      'No worries, nothing is booked or paid for. For indoor weekend ideas in Toronto, is Maya into swim, skate, or arts?';
    expect(
      judgeFriendReply(choice, indoor, {
        findAsk: 'indoor',
        findExclude: ['Gymnastics Level 1'],
      }),
    ).toMatchObject({
      ok: false,
      reason: 'invented',
      kinds: expect.arrayContaining(['activity']),
    });
    expect(judgeFriendReply(choice, indoor)).toMatchObject({
      ok: false,
      reason: 'invented',
      kinds: ['activity'],
    });
    expect(
      judgeFriendReply('For Saturday, want the swim class?', indoor, {
        findAsk: 'indoor',
        findExclude: ['Gymnastics Level 1'],
      }),
    ).toEqual(
      expect.objectContaining({
        ok: false,
        reason: 'invented',
        kinds: expect.arrayContaining(['activity']),
      }),
    );
    expect(
      judgeFriendReply('Want the swim class or not?', indoor, {
        findAsk: 'indoor',
        findExclude: ['Gymnastics Level 1'],
      }),
    ).toEqual(
      expect.objectContaining({
        ok: false,
        reason: 'invented',
        kinds: expect.arrayContaining(['activity']),
      }),
    );
    expect(
      judgeFriendReply('Want to join the swim class on Tuesday?', indoor, {
        findAsk: 'indoor',
        findExclude: ['Gymnastics Level 1'],
      }),
    ).toMatchObject({ ok: false, reason: 'invented' });
    expect(
      judgeFriendReply('Want to join the swim class on Tuesday?', indoor, {
        findAsk: 'indoor',
        findExclude: ['Gymnastics Level 1'],
      }),
    ).toEqual(
      expect.objectContaining({
        kinds: expect.arrayContaining(['activity']),
      }),
    );
    expect(
      judgeFriendReply('I found a swim class on Saturday. Want that one?', indoor, {
        findAsk: 'indoor',
        findExclude: ['Gymnastics Level 1'],
      }),
    ).toMatchObject({ ok: false, reason: 'invented', kinds: ['activity'] });
  });

  it('answers who-is-this in the model voice, but only when the company is named', () => {
    const asked = blank({
      step: 'kids_names',
      placeLabel: 'Burlington',
      parentWords: 'wait who is this? is this free?',
      identityAsked: true,
    });
    expect(
      judgeFriendReply(
        "Fair question. I'm Hale, from Village Hale Technologies (villagehale.com) - I find kids' activities near you and keep the dates straight. Pricing isn't mine to quote; the site has it. Who are the kids?",
        asked,
      ),
    ).toEqual({ ok: true });
    expect(
      judgeFriendReply("I'm Hale, a text helper for parents. Who are the kids?", asked),
    ).toEqual({ ok: false, reason: 'identity' });
    // A fixed-copy shape, with STOP in it, is not what the model writes.
    expect(
      judgeFriendReply(
        'This is Hale from Village Hale Technologies Inc. Reply STOP anytime and we stop. Who are the kids?',
        asked,
      ),
    ).toEqual({ ok: false, reason: 'compliance' });
    // A parent who is not challenging Hale is not made to hear the company name.
    const plain = blank({
      step: 'kids_names',
      placeLabel: FIXTURE_CITY,
      parentWords: FIXTURE_POSTAL,
    });
    expect(judgeFriendReply(`${FIXTURE_CITY}, got it. Who are the kids?`, plain)).toEqual({
      ok: true,
    });
  });

  it('lets a connected reply name one synced title, and nothing the snapshot does not have', () => {
    const synced = {
      provider: 'gcal' as const,
      read: 'ok' as const,
      calendar: [
        {
          title: 'Swim at the rec centre',
          start: '2026-09-12T13:00:00.000Z',
          end: '2026-09-12T14:00:00.000Z',
          allDay: false,
          location: null,
          declined: false,
        },
      ],
      email: [],
      overlaps: [],
    };
    const input = blank({
      step: 'connected',
      connector: 'gcal',
      parentWords: '',
      synced,
      timeZone: EASTERN,
    });
    expect(
      judgeFriendReply('Swim at the rec centre is on your calendar.', input, {
        ahaMention: 'Swim at the rec centre',
      }),
    ).toEqual({ ok: true });
    expect(
      judgeFriendReply('Swim at the rec centre is on your calendar.', input, { ahaMention: null }),
    ).toEqual({ ok: true });
    expect(judgeFriendReply('Your calendar is connected.', input, { ahaMention: null })).toEqual({
      ok: true,
    });
    expect(
      judgeFriendReply('Hockey is on Thursday at 4:00.', input, { ahaMention: 'Hockey' }),
    ).toMatchObject({ ok: false, reason: 'invented' });
  });

  it("says a synced time and today on the family's own clock, not Toronto's", () => {
    // 05:30Z on Nov 10 is 11:30 p.m. Nov 9 in Chicago and already Nov 10 in Toronto.
    const now = new Date('2026-11-10T05:30:00.000Z');
    const synced = {
      provider: 'gcal' as const,
      read: 'ok' as const,
      calendar: [
        {
          title: 'Swim at the rec centre',
          // 9:00 a.m. Chicago (CST, UTC-6); 10:00 a.m. in Toronto.
          start: '2026-11-12T15:00:00.000Z',
          end: '2026-11-12T16:00:00.000Z',
          allDay: false,
          location: null,
          declined: false,
        },
      ],
      email: [],
      overlaps: [],
    };
    const input = blank({
      step: 'connected',
      connector: 'gcal',
      parentWords: '',
      synced,
      now,
      timeZone: 'America/Chicago',
    });
    expect(friendVoiceContext(input)).toMatchObject({
      facts: { today: { date: '2026-11-09' }, synced: { calendar: [{ clock: '9:00' }] } },
    });
    expect(
      judgeFriendReply('Swim at the rec centre is Thursday at 9:00.', input, {
        ahaMention: 'Swim at the rec centre',
      }),
    ).toEqual({ ok: true });
    expect(
      judgeFriendReply('Swim at the rec centre is Thursday at 10:00.', input, {
        ahaMention: 'Swim at the rec centre',
      }),
    ).toMatchObject({ ok: false, reason: 'invented' });
  });
});

describe('speakFriend', () => {
  it('pages and sends nothing when the composer is missing', async () => {
    const input = blank({ step: 'ages', parentWords: 'Maya is 4', placeLabel: 'M5V' });
    const pages: string[] = [];
    const spoken = await speakFriend(undefined, input, {
      page: async (text) => {
        pages.push(text);
      },
    });
    expect(spoken).toMatchObject({ source: 'unsent', body: '', fallback: 'voice_unavailable' });
    expect(pages).toEqual(['onboarding friend voice unsent step=ages reason=voice_unavailable']);
    expect(pages.join(' ')).not.toContain('Maya');
    expect(spoken.body).not.toBe('How old are the kids?');
  });

  it('keeps a composed reply and retries once on a smaller prompt', async () => {
    const input = blank({ step: 'ages', placeLabel: 'M5V', parentWords: 'And' });
    const good = await speakFriend(
      {
        async compose() {
          return { reply: 'How old are your kids?' };
        },
      },
      input,
    );
    expect(good).toMatchObject({ source: 'composed', body: 'How old are your kids?' });

    const prompts: string[] = [];
    const retried = await speakFriend(
      {
        async compose(_input, options) {
          prompts.push(options?.prompt ?? 'full');
          if (options?.prompt === 'short') return { reply: 'How old are your kids?' };
          return { reply: "How old are the kids? I'll note it." };
        },
      },
      input,
    );
    expect(prompts).toEqual(['full', 'short']);
    expect(retried).toMatchObject({ source: 'retry', body: 'How old are your kids?' });
    expect(retried.body).not.toMatch(/i'll note it/i);
  });

  it('does not page when the retry recovers, and marks the recovery', async () => {
    const pages: string[] = [];
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const spoken = await speakFriend(
        {
          async compose(_input, options) {
            if (options?.prompt === 'short') return { reply: 'How old are your kids?' };
            return { reply: "How old are the kids? I'll note it." };
          },
        },
        blank({ step: 'ages', parentWords: 'Maya is 4', placeLabel: 'M5V' }),
        {
          page: async (text) => {
            pages.push(text);
          },
        },
      );
      expect(spoken).toMatchObject({ source: 'retry', body: 'How old are your kids?' });
      expect(pages).toEqual([]);
      const errors = error.mock.calls.map((call) => call.at(-1));
      expect(errors).not.toContain('onboarding-friend: unusable reply');
      expect(errors).not.toContain('onboarding-friend: reply not sent');
      expect(warn.mock.calls.map((call) => call.at(-1))).toContain(
        'onboarding-friend: attempt refused',
      );
      expect(info.mock.calls).toContainEqual([
        { recovered: true, step: 'ages' },
        'onboarding-friend: retry recovered',
      ]);
    } finally {
      info.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it('keeps a long find_show opener and a long map, and does not page', async () => {
    const pages: string[] = [];
    const opener =
      'I looked near you for what fits this week, and these are the ones that came up from the city pages for their ages, the ones worth a look before the week fills up.';
    expect(opener.length).toBeGreaterThan(120);
    const line = 'Swim at the rec centre (ages 3-5) - Saturday morning at the community pool';
    const lines = Array.from({ length: 24 }, () => line);
    const lead = `A calm one for the younger kid, every Saturday morning:\n${lines.join('\n')}`;
    expect(lead.length).toBeGreaterThan(1200);
    const spoken = await speakFriend(
      {
        async compose() {
          return { reply: opener, groupLeads: [lead] };
        },
      },
      blank({
        step: 'find_show',
        parentWords: 'she is 4',
        placeLabel: 'M5V',
        findLines: lines,
        findGroups: [{ category: 'swimming', lines }],
      }),
      {
        page: async (text) => {
          pages.push(text);
        },
      },
    );
    expect(spoken.source).toBe('composed');
    expect(spoken.fallback).toBeNull();
    expect(spoken.bubbles[0]).toBe(opener);
    expect(spoken.bubbles.join('\n').split(line).length - 1).toBe(lines.length);
    for (const bubble of spoken.bubbles.slice(1)) {
      expect(bubble.split('\n').length).toBeLessThanOrEqual(2);
      expect(bubble.length).toBeLessThanOrEqual(80);
    }
    expect(pages).toEqual([]);
    expect(spoken.body).not.toContain('?');
  });

  describe('find_show: every map bubble is one the model wrote (VIL-526)', () => {
    const SWIM_LINE = 'Swim at the rec centre (ages 3-5) - Saturday 10:00';
    const STORY_LINE = 'Story time at the library (all ages) - Tuesday 10:30';
    const OPENER = 'I looked near you for what fits a 4-year-old.';
    const map = blank({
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
    const SWIM_BUBBLE = 'Swim at the rec centre on Saturday at 10:00, made for ages 3-5.';
    const STORY_BUBBLE = 'Story time at the library, Tuesday at 10:30, any age is welcome.';

    async function speakWith(drafts: (prompt: string) => { reply: string; groupLeads?: unknown }) {
      const prompts: string[] = [];
      const retries: (string | undefined)[] = [];
      const spoken = await speakFriend(
        {
          async compose(given, options) {
            const prompt = options?.prompt ?? 'full';
            prompts.push(prompt);
            retries.push(given.retry?.problem);
            return drafts(prompt) as never;
          },
        },
        map,
        { page: async () => {} },
      );
      return { spoken, prompts, retries };
    }

    it('sends the opener and each group bubble as the model wrote it, with no numbers added', async () => {
      const { spoken } = await speakWith(() => ({
        reply: OPENER,
        groupLeads: [SWIM_BUBBLE, STORY_BUBBLE],
      }));
      expect(spoken.source).toBe('composed');
      expect(spoken.bubbles).toEqual([OPENER, SWIM_BUBBLE, STORY_BUBBLE]);
      expect(spoken.body).not.toMatch(/^\d+\.\s/m);
    });

    it('keeps a two-line group bubble, and gives a third line its own bubble', async () => {
      const multiline = 'Two swims this week:\nSaturday at 10:00 at the rec centre\nages 3-5';
      const { spoken } = await speakWith(() => ({
        reply: OPENER,
        groupLeads: [multiline, STORY_BUBBLE],
      }));
      expect(spoken.bubbles[0]).toBe(OPENER);
      expect(spoken.bubbles.at(-1)).toBe(STORY_BUBBLE);
      const middle = spoken.bubbles.slice(1, -1);
      expect(middle.join('\n')).toBe(multiline);
      expect(middle.length).toBeGreaterThan(1);
      for (const bubble of middle) expect(bubble.split('\n').length).toBeLessThanOrEqual(2);
    });

    it('refuses a map the model wrote nothing for one group in, and sends the retry that writes every group', async () => {
      const { spoken, prompts, retries } = await speakWith((prompt) =>
        prompt === 'short'
          ? { reply: OPENER, groupLeads: [SWIM_BUBBLE, STORY_BUBBLE] }
          : { reply: OPENER, groupLeads: ['', STORY_BUBBLE] },
      );
      expect(prompts).toEqual(['full', 'short']);
      expect(retries[1]).toMatch(/one bubble per group/);
      expect(spoken.source).toBe('retry');
      expect(spoken.bubbles).toEqual([OPENER, SWIM_BUBBLE, STORY_BUBBLE]);
    });

    it("sends no short map when every attempt borrows another group's time for one bubble", async () => {
      const borrowed = 'Swim at the rec centre on Tuesday at 10:30, made for ages 3-5.';
      const { spoken, prompts } = await speakWith(() => ({
        reply: OPENER,
        groupLeads: [borrowed, STORY_BUBBLE],
      }));
      expect(prompts).toEqual(['full', 'short']);
      expect(spoken).toMatchObject({ source: 'unsent', body: '', bubbles: [] });
    });

    it('asks again when no group bubble survives, and sends the retry that writes them', async () => {
      const { spoken, prompts, retries } = await speakWith((prompt) =>
        prompt === 'short'
          ? { reply: OPENER, groupLeads: [SWIM_BUBBLE, STORY_BUBBLE] }
          : { reply: OPENER, groupLeads: [] },
      );
      expect(prompts).toEqual(['full', 'short']);
      expect(retries[1]).toMatch(/one bubble per group/);
      expect(spoken.source).toBe('retry');
      expect(spoken.bubbles).toEqual([OPENER, SWIM_BUBBLE, STORY_BUBBLE]);
    });

    it('sends nothing at all when neither attempt writes a group bubble', async () => {
      const { spoken, prompts } = await speakWith(() => ({ reply: OPENER, groupLeads: null }));
      expect(prompts).toEqual(['full', 'short']);
      expect(spoken).toMatchObject({ source: 'unsent', body: '', bubbles: [] });
    });

    it('still drops a group bubble question that names an activity the group does not hold', () => {
      const kept = findShowGroupBubbles(
        [SWIM_BUBBLE, 'Want to join the swim class on Tuesday?'],
        map.findGroups ?? [],
        map,
      );
      expect(kept?.[1] ?? '').not.toMatch(/swim/i);
    });

    it('reads a bubble with line breaks as one bubble, in every shape the model returns', () => {
      const multiline = 'Two swims near you:\nSat 10:00\nSun 9:30';
      expect(readGroupLeads([multiline, 'Story time Tue 10:30'])).toEqual([
        multiline,
        'Story time Tue 10:30',
      ]);
      expect(readGroupLeads('a\nb')).toEqual(['a\nb']);
      expect(readGroupLeads({ swimming: { lead: multiline } })).toEqual([multiline]);
      expect(readGroupLeads(JSON.stringify([multiline, 'Story']))).toEqual([multiline, 'Story']);
      expect(readGroupLeads(null)).toBeNull();
      const escaped = 'Ultra Swim 1\\nLeisure Skate';
      expect(readGroupLeads([escaped])).toEqual(['Ultra Swim 1\nLeisure Skate']);
    });

    it('splits a long find bubble on sentence boundaries and leaves a url bubble whole', () => {
      const lead = [
        'Ultra Swim runs Mondays at five at Agincourt.',
        'Guardian Swim is under six and Nora has aged out.',
        'Leisure skate is Sundays at the arena.',
      ].join('\n');
      const page =
        'https://ca.apm.activecommunities.com/toronto/Activity_Search/ultra-swim-1/200752?locale=en-US';
      const sentence =
        'This one sentence is intentionally past eighty characters so a find bubble still sends it whole.';
      expect(sentence.length).toBeGreaterThan(80);
      expect(page.length).toBeGreaterThan(80);
      const bubbles = assembleFindShowBubbles(
        'Here is what is on.',
        [{ category: 'swimming', lines: ['Ultra Swim'], pages: [page] }],
        [lead],
      );
      const prose = bubbles.filter((bubble) => bubble !== page);
      expect(prose.length).toBeGreaterThan(2);
      for (const bubble of prose) {
        expect(bubble.split('\n').length).toBeLessThanOrEqual(2);
        expect(bubble.length).toBeLessThanOrEqual(80);
      }
      expect(bubbles).toContain(page);
      expect(bubbles.join(' ')).toContain('Ultra Swim runs Mondays');
      expect(bubbles.join(' ')).toContain('Guardian Swim is under six');
      expect(bubbles.join(' ')).toContain('Leisure skate is Sundays');
      expect(splitFindShowText(page)).toEqual([page]);
      expect(splitFindShowText(sentence)).toEqual([sentence]);
    });

    it('places each official page in its own bubble after the group', () => {
      const page =
        'https://ca.apm.activecommunities.com/toronto/Activity_Search/ultra-swim-1/200752';
      expect(
        assembleFindShowBubbles(
          OPENER,
          [{ category: 'swimming', lines: [SWIM_LINE], pages: [page] }],
          [SWIM_BUBBLE],
        ),
      ).toEqual([OPENER, SWIM_BUBBLE, page]);
      expect(
        assembleFindShowBubbles(
          OPENER,
          [{ category: 'swimming', lines: [SWIM_LINE] }],
          [SWIM_BUBBLE],
        ),
      ).toEqual([OPENER, SWIM_BUBBLE]);
    });
  });

  describe('a stop that still asks', () => {
    const later = blank({ step: 'calendar', parentWords: 'later' });
    const CLOSE = 'No worries, I will leave it there.';

    async function speakStop(first: string, second: string, asks?: boolean) {
      const retries: (string | undefined)[] = [];
      const spoken = await speakFriend(
        {
          async compose(given, options) {
            retries.push(given.retry?.problem);
            const retry = options?.prompt === 'short';
            return {
              reply: retry ? second : first,
              ...(asks === undefined || retry ? {} : { asks }),
              capture: { stopAsking: true },
            } as never;
          },
        },
        later,
        { page: async () => {} },
      );
      return { spoken, retries };
    }

    it.each([
      ['a question mark', 'No worries. Want it on your calendar as a weekly reminder?', undefined],
      [
        'a full-width question mark',
        'No worries. Want it on your calendar as a weekly reminder\uFF1F',
        undefined,
      ],
      ['only the asks mark', 'No worries, tell me when you want the calendar.', true],
    ])(
      'asks again when the stop holds %s, and sends the close that asks nothing',
      async (_, draft, asks) => {
        const { spoken, retries } = await speakStop(draft, CLOSE, asks);
        expect(retries[1]).toMatch(/set stopAsking and still asked a question/);
        expect(spoken.source).toBe('retry');
        expect(spoken.body).toBe(CLOSE);
        expect(spoken.capture.stopAsking).toBe(true);
      },
    );

    it('sends nothing and keeps the session open when the retry still asks', async () => {
      const draft = 'No worries. Want it on your calendar as a weekly reminder?';
      const { spoken } = await speakStop(draft, draft);
      expect(spoken).toMatchObject({ source: 'unsent', body: '' });
      expect(spoken.capture.stopAsking).toBe(false);
    });
  });

  it('never sends a reply that confirmed an add code refused; the retry with real adds goes out', async () => {
    const input = blank({
      step: 'schedule',
      parentWords:
        "Put Mia's swim on weekly please. And the library drop-in for Seb, just this Thursday",
      placeLabel: 'Burlington',
      agesLabel: 'Sebastian (1) and Mia (6)',
      ageMonths: [15, 72],
      children: [
        { name: 'Sebastian', ageMonths: 15 },
        { name: 'Mia', ageMonths: 72 },
      ],
      findLines: [
        'Parent and Tot Swim (6-36 months) - Saturdays 10:00',
        'Swim Kids 3 (ages 6-8) - Saturdays 11:00',
        'Family Storytime drop-in (ages 0-5) - Thursdays 10:30',
      ],
      now: new Date('2026-10-05T14:00:00Z'),
      timeZone: EASTERN,
    });
    const seen: Array<{ prompt: string; children: unknown }> = [];
    const spoken = await speakFriend(
      {
        async compose(given, options) {
          seen.push({ prompt: options?.prompt ?? 'full', children: given.children });
          if (options?.prompt === 'short') {
            return {
              reply:
                "Both are on as reminders: Mia's Swim Kids Saturdays at 11:00 weekly, Seb's storytime Thursday at 10:30. Anything else from the list?",
              // Positive control for the save gate: a save this turn really records goes out.
              claimsSaved: true,
              capture: {
                scheduleAdds: [
                  { line: 2, cadence: 'weekly', date: '2026-10-10', time: '11:00' },
                  { line: 3, cadence: 'once', date: '2026-10-08', time: '10:30' },
                ],
              },
            };
          }
          // The full draft confirmed a swim with no settled date and a line off the map.
          return {
            reply: "Done: Mia's swim weekly and Seb's drop-in Thursday, as reminders.",
            capture: {
              scheduleAdds: [
                { line: 2, cadence: 'weekly' },
                { line: 7, cadence: 'once', date: '2026-10-08' },
              ],
            },
          };
        },
      },
      input,
    );
    expect(seen.map((call) => call.prompt)).toEqual(['full', 'short']);
    expect(seen[0]?.children).toEqual(input.children);
    expect(spoken.source).toBe('retry');
    expect(spoken.capture.scheduleAdds.map((add) => add.line)).toEqual([2, 3]);
    expect(spoken.body).toContain('11:00');
  });

  describe('a reply never says something was saved that this turn did not save (VIL-538)', () => {
    const coparent = blank({
      step: 'coparent',
      parentWords:
        "No calendar for now. Just save Mia's carpool, tomorrow Saturday 8am, and tell me what day and time you saved.",
      now: new Date('2026-11-02T03:28:00Z'),
      timeZone: EASTERN,
      checklist: {
        postal: true,
        kids: true,
        ages: true,
        name: true,
        gmail: true,
        calendar: true,
        schedule: true,
        coparent: false,
      },
    });
    const ASK = 'Would a group chat with the other parent help?';
    const refusedDraft = {
      reply: `Saved Mia's carpool for tomorrow, Saturday at 8. ${ASK}`,
      capture: { scheduleAdds: [{ line: 1, cadence: 'once', date: '2026-11-07', time: '08:00' }] },
      claimsSaved: true,
    };

    it('sends nothing when the retry after a refused add still says it was saved', async () => {
      const pages: string[] = [];
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const spoken = await speakFriend(
          {
            async compose(_input, options) {
              if (options?.prompt === 'short') {
                return { reply: `Your carpool request is saved. ${ASK}`, claimsSaved: true };
              }
              return refusedDraft;
            },
          },
          coparent,
          {
            page: async (text) => {
              pages.push(text);
            },
          },
        );
        expect(spoken.source).toBe('unsent');
        expect(spoken.body).toBe('');
        expect(pages).toEqual(['onboarding friend voice unsent step=coparent reason=unusable']);
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    });

    it('sends the retry that says plainly nothing was saved', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      try {
        const spoken = await speakFriend(
          {
            async compose(_input, options) {
              if (options?.prompt === 'short') {
                return {
                  reply: `I can't put the carpool on from here, so it isn't saved. ${ASK}`,
                  claimsSaved: false,
                };
              }
              return refusedDraft;
            },
          },
          coparent,
        );
        expect(spoken.source).toBe('retry');
        expect(spoken.body).toContain("isn't saved");
        expect(spoken.capture.scheduleAdds).toEqual([]);
      } finally {
        warn.mockRestore();
        info.mockRestore();
      }
    });

    it('refuses a first draft that claims a save with no add at all, and retries', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      try {
        const prompts: string[] = [];
        const spoken = await speakFriend(
          {
            async compose(_input, options) {
              prompts.push(options?.prompt ?? 'full');
              if (options?.prompt === 'short') {
                return { reply: `That one isn't on your calendar yet. ${ASK}`, claimsSaved: false };
              }
              return {
                reply: `Bien noté, c'est enregistré pour samedi. ${ASK}`,
                claimsSaved: true,
              };
            },
          },
          coparent,
        );
        expect(prompts).toEqual(['full', 'short']);
        expect(spoken.source).toBe('retry');
        expect(warn.mock.calls).toContainEqual([
          expect.objectContaining({ reason: 'unbacked_save', step: 'coparent' }),
          'onboarding-friend: attempt refused',
        ]);
      } finally {
        warn.mockRestore();
        info.mockRestore();
      }
    });

    it('refuses a promise no onboarding row can back, the same as the send choke point', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      try {
        const prompts: string[] = [];
        const spoken = await speakFriend(
          {
            async compose(_input, options) {
              prompts.push(options?.prompt ?? 'full');
              if (options?.prompt === 'short') return { reply: ASK };
              return { reply: `I'll send an invite to the other parent. ${ASK}` };
            },
          },
          { ...coparent, parentWords: 'maybe' },
        );
        expect(prompts).toEqual(['full', 'short']);
        expect(spoken.body).toBe(ASK);
        expect(warn.mock.calls).toContainEqual([
          expect.objectContaining({ reason: 'unbacked_claim', step: 'coparent' }),
          'onboarding-friend: attempt refused',
        ]);
      } finally {
        warn.mockRestore();
        info.mockRestore();
      }
    });
  });

  it('sends nothing and pages when both attempts fail', async () => {
    const input = blank({ step: 'ages', parentWords: 'secret words', placeLabel: 'M5V' });
    const pages: string[] = [];
    const spoken = await speakFriend(
      {
        async compose() {
          return { reply: "How old are the kids? I'll note it." };
        },
      },
      input,
      {
        page: async (text) => {
          pages.push(text);
        },
        attemptTimeoutMs: 1_000,
      },
    );
    expect(spoken.source).toBe('unsent');
    expect(spoken.body).toBe('');
    expect(pages).toHaveLength(1);
    expect(pages[0]).not.toContain('secret');
    expect(spoken.body).not.toBe('How old are the kids?');
  });

  it('judges a yes to a connector as that connector step: a receipt with no question passes, the next ask does not ride it', async () => {
    const input = blank({
      step: 'calendar',
      parentWords: 'yes',
      checklist: {
        postal: true,
        ages: true,
        name: true,
        kids: true,
        calendar: false,
        gmail: false,
        schedule: false,
        coparent: false,
      },
    });
    const receipt = await speakFriend(
      {
        async compose() {
          return {
            reply: "Great, the link is right there. Tap it and I'll text you what I see.",
            capture: { connectCalendar: true },
          };
        },
      },
      input,
      { page: async () => undefined, linkFollows: true },
    );
    expect(receipt.source).toBe('composed');
    expect(receipt.step).toBe('calendar');
    expect(receipt.capture.connectCalendar).toBe(true);
    expect(receipt.body).not.toContain('?');

    // The model lists Gmail among what this reply offers. The words are not the check.
    const pivot = await speakFriend(
      {
        async compose() {
          return {
            reply: 'Want me to watch Gmail for the dates too?',
            capture: { connectCalendar: true },
            connectorsOffered: ['gmail'],
          };
        },
      },
      input,
      { page: async () => undefined, linkFollows: true },
    );
    expect(pivot.source).toBe('unsent');
    expect(pivot.body).toBe('');
  });

  it('sends nothing when both find_show openers fail, and still pages', async () => {
    const pages: string[] = [];
    const input = blank({
      step: 'find_show',
      parentWords: "she's 4",
      findLines: [
        'Swim at the rec centre (ages 3-5) - Saturday',
        'Story time (all ages) - Tuesday',
      ],
      findGroups: [
        { category: 'swimming', lines: ['Swim at the rec centre (ages 3-5) - Saturday'] },
        { category: 'parent_baby', lines: ['Story time (all ages) - Tuesday'] },
      ],
    });
    const spoken = await speakFriend(
      {
        async compose() {
          throw new Error('model down');
        },
      },
      input,
      { page: async (text) => pages.push(text) },
    );
    expect(spoken).toMatchObject({
      source: 'unsent',
      body: '',
      prose: '',
      bubbles: [],
      fallback: 'model_failed',
    });
    expect(spoken.body).not.toMatch(/^\d+\.\s/m);
    expect(pages).toHaveLength(1);
  });

  it('sends nothing on find_show when the composer is missing', async () => {
    const pages: string[] = [];
    const spoken = await speakFriend(
      undefined,
      blank({
        step: 'find_show',
        parentWords: "she's 4",
        findLines: ['Swim at the rec centre (ages 3-5) - Saturday'],
        findGroups: [
          { category: 'swimming', lines: ['Swim at the rec centre (ages 3-5) - Saturday'] },
        ],
      }),
      {
        page: async (text) => {
          pages.push(text);
        },
      },
    );
    expect(spoken).toMatchObject({
      source: 'unsent',
      body: '',
      bubbles: [],
      fallback: 'voice_unavailable',
    });
    expect(pages).toEqual([
      'onboarding friend voice unsent step=find_show reason=voice_unavailable',
    ]);
  });

  it('judges a wow line on the fact, not the spelling: a weekday from the subject and a clock from the start pass', () => {
    const input = blank({
      step: 'connected',
      connector: 'gmail',
      timeZone: EASTERN,
      synced: {
        provider: 'gmail',
        read: 'ok',
        calendar: [],
        email: [
          {
            subject: 'Picture Day at Park Public School Thu Oct 8',
            fromName: 'Park Public School',
            receivedAt: '2026-10-05T14:00:00.000Z',
            snippet: 'Order forms are due Wednesday.',
          },
        ],
        overlaps: [],
      },
    });
    expect(
      judgeFriendReply(
        'Saw the picture day at Park Public School on Thursday in your inbox. Want a reminder the evening before?',
        input,
        { ahaMention: 'Picture Day at Park Public School Thu Oct 8' },
      ),
    ).toEqual({ ok: false, reason: 'question' });
    expect(
      judgeFriendReply(
        'Saw the picture day at Park Public School on Thursday in your inbox. I can remind you the evening before.',
        input,
        { ahaMention: 'Picture Day at Park Public School Thu Oct 8' },
      ),
    ).toEqual({ ok: true });
    // A weekday the subject does not carry is still invented.
    expect(
      judgeFriendReply(
        'Saw the picture day at Park Public School on Friday in your inbox. I can remind you the evening before.',
        input,
        { ahaMention: 'Picture Day at Park Public School Thu Oct 8' },
      ),
    ).toMatchObject({ ok: false, reason: 'invented' });

    const clash = blank({
      step: 'connected',
      connector: 'gcal',
      timeZone: EASTERN,
      synced: {
        provider: 'gcal',
        read: 'ok',
        calendar: [
          {
            title: 'Mia swim',
            start: '2026-10-17T14:00:00.000Z',
            end: '2026-10-17T14:45:00.000Z',
            allDay: false,
            location: null,
            declined: false,
          },
          {
            title: 'Mia birthday party',
            start: '2026-10-17T14:15:00.000Z',
            end: '2026-10-17T16:00:00.000Z',
            allDay: false,
            location: null,
            declined: false,
          },
        ],
        email: [],
        overlaps: [{ earlier: 'Mia swim', later: 'Mia birthday party' }],
      },
    });
    expect(
      judgeFriendReply(
        "Mia's swim and the Mia birthday party both start around 10:00 on Saturday the 17th, so they clash. I can flag it the evening before.",
        clash,
        { ahaMention: 'Mia swim' },
      ),
    ).toEqual({ ok: true });
  });
});

describe('the co-parent step: their group, or a new one', () => {
  const join = { line: '+1 555-555-0100', phrase: 'this is our year' };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function coparentTurn(parentWords: string, withJoin = true): FriendVoiceInput {
    return blank({
      step: 'coparent',
      parentWords,
      recentTurns: [
        {
          role: 'hale',
          body: 'Want me in your family group, or a new group with the other parent?',
        },
      ],
      coparentJoin: withJoin ? join : null,
      checklist: {
        postal: true,
        kids: true,
        ages: true,
        name: true,
        gmail: true,
        calendar: true,
        schedule: true,
        coparent: false,
      },
    });
  }

  async function read(parentWords: string, capture: Record<string, unknown>, withJoin = true) {
    return speakFriend(
      {
        async compose() {
          return {
            reply: 'Great, the number is below for whenever you want.',
            capture,
            joinPointer: 'below' as const,
          };
        },
      },
      coparentTurn(parentWords, withJoin),
      { page: async () => undefined },
    );
  }

  it('with the flag off, a yes is not their existing group, even when the words name one', async () => {
    vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', '');
    const spoken = await read('yes add you to our group', {
      coparentGroup: true,
      coparentGroupMode: 'existing',
    });
    expect(spoken.capture.coparentGroup).toBe(true);
    expect(spoken.capture.coparentGroupMode).toBeNull();
    const plain = await read('yes', { coparentGroup: true, coparentGroupMode: 'existing' });
    expect(plain.capture.coparentGroupMode).toBeNull();
  });

  it('with the flag on, keeps the model reading and does not default a plain yes', async () => {
    vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'true');
    const existing = await read('yes add you to our group', {
      coparentGroup: true,
      coparentGroupMode: 'new',
    });
    expect(existing.capture.coparentGroupMode).toBe('new');
    const fresh = await read("let's start a new group", {
      coparentGroup: true,
      coparentGroupMode: 'existing',
    });
    expect(fresh.capture.coparentGroupMode).toBe('existing');
    const plain = await read('yes', { coparentGroup: true, coparentGroupMode: null });
    expect(plain.capture.coparentGroup).toBe(true);
    expect(plain.capture.coparentGroupMode).toBeNull();
  });

  it('with the flag on, an existing group this chat cannot hold becomes a new one', async () => {
    vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'true');
    const spoken = await read(
      'add you to our group',
      { coparentGroup: true, coparentGroupMode: 'existing' },
      false,
    );
    expect(spoken.capture.coparentGroupMode).toBe('new');
  });

  it('keeps a no as a no', async () => {
    vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'true');
    const no = await read('no thanks', { coparentGroup: false, coparentGroupMode: 'new' });
    expect(no.capture.coparentGroup).toBe(false);
    expect(no.capture.coparentGroupMode).toBeNull();
  });
});

describe('model fields, not text matches', () => {
  const checklist = {
    postal: true,
    kids: true,
    ages: true,
    name: true,
    gmail: false,
    calendar: false,
    schedule: false,
    coparent: false,
  } as const;

  it('reads a yes only when the previous reply said it asked, in any script', () => {
    const gmail = blank({
      step: 'email',
      parentWords: 'oui',
      checklist: { ...checklist, gmail: false },
      recentTurns: [{ role: 'hale', body: '想连接邮箱吗？', asked: true }],
    });
    expect(parentReading(gmail)).toEqual({ kind: 'yes', item: 'gmail' });
    const punctuation = blank({
      ...gmail,
      recentTurns: [{ role: 'hale', body: 'Want me to watch email?' }],
    });
    expect(parentReading(punctuation)).toBeNull();
    const statement = blank({
      ...gmail,
      parentWords: "d'accord",
      recentTurns: [{ role: 'hale', body: 'The number is ready whenever you are.', asked: true }],
    });
    expect(parentReading(statement)).toEqual({ kind: 'yes', item: 'gmail' });
  });

  it('a question is not a yes when the model says so, including with no Latin question mark', async () => {
    const input = blank({
      step: 'calendar',
      parentWords: '你会读我所有的邮件吗',
      checklist: { ...checklist, gmail: true },
    });
    const asked = await speakFriend(
      {
        async compose() {
          return {
            reply:
              'Google shares the whole calendar, and I keep what is about the kids. Want to connect it?',
            capture: { connectCalendar: true },
            parentQuestion: true,
            asks: true,
          };
        },
      },
      input,
      { page: async () => undefined, linkFollows: true },
    );
    expect(asked.source).toBe('composed');
    expect(asked.capture.connectCalendar).toBeNull();
    expect(asked.asks).toBe(true);

    const rhetorical = await speakFriend(
      {
        async compose() {
          return {
            reply: "Great, the link is right there. Tap it and I'll text you what I see.",
            capture: { connectCalendar: true },
            parentQuestion: false,
          };
        },
      },
      blank({ ...input, parentWords: 'yes?' }),
      { page: async () => undefined, linkFollows: true },
    );
    expect(rhetorical.source).toBe('composed');
    expect(rhetorical.capture.connectCalendar).toBe(true);
  });

  it('the other connector comes from what the model says the reply offers, in English and in Chinese', async () => {
    const input = blank({
      step: 'calendar',
      parentWords: 'calendar',
      checklist: { ...checklist, gmail: true },
    });
    const ask = 'The calendar card is the one to tap. Want gmail as well?';
    const english = await speakFriend(
      {
        async compose() {
          return { reply: ask, connectorsOffered: ['calendar'] };
        },
      },
      input,
      { page: async () => undefined, linkFollows: true },
    );
    expect(english.source).toBe('composed');
    expect(english.body).toContain('gmail');

    const chinese = await speakFriend(
      {
        async compose() {
          return { reply: '也要连邮箱吗？', connectorsOffered: ['calendar', 'gmail'] };
        },
      },
      input,
      { page: async () => undefined, linkFollows: true },
    );
    expect(chinese.source).toBe('unsent');
    expect(chinese.body).toBe('');

    const chineseOk = await speakFriend(
      {
        async compose() {
          return { reply: '也要连邮箱吗？', connectorsOffered: [] };
        },
      },
      input,
      { page: async () => undefined, linkFollows: true },
    );
    expect(chineseOk.source).toBe('composed');
    expect(chineseOk.body).toContain('邮箱');
  });

  it('an email ask that also offers the calendar is not sent under the Gmail link', async () => {
    const input = blank({ step: 'email', parentWords: 'yes sure', checklist });
    const reply = 'Tap the link to connect Gmail. Should I connect your calendar too?';
    const offersBoth = await speakFriend(
      {
        async compose() {
          return { reply, connectorsOffered: ['gmail', 'calendar'] };
        },
      },
      input,
      { page: async () => undefined, linkFollows: true },
    );
    expect(offersBoth.source).toBe('unsent');
    expect(offersBoth.body).toBe('');

    const ownOnly = await speakFriend(
      {
        async compose() {
          return { reply, connectorsOffered: ['gmail'] };
        },
      },
      input,
      { page: async () => undefined, linkFollows: true },
    );
    expect(ownOnly.source).toBe('composed');
  });

  it('a co-parent yes points at the number only when joinPointer says so', async () => {
    // The group flag's dark claim: the number and phrase go under every yes. Lit, see
    // "does not point at a number below when code puts none there".
    vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', '');
    const input = blank({
      step: 'coparent',
      parentWords: 'oui',
      checklist: { ...checklist, gmail: true, calendar: true, schedule: true, coparent: false },
      coparentJoin: { line: '+1 555-555-0100', phrase: 'this is our year' },
      recentTurns: [{ role: 'hale', body: 'On fait un groupe ?', asked: true }],
    });
    const pointed = await speakFriend(
      {
        async compose() {
          return {
            reply: 'Le numéro est juste en dessous, pour quand tu veux.',
            capture: { coparentGroup: true },
            joinPointer: 'below',
          };
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(pointed.source).toBe('composed');
    expect(pointed.body).toContain('en dessous');

    const wordsOnly = await speakFriend(
      {
        async compose() {
          return {
            reply: 'Add the number below whenever you want.',
            capture: { coparentGroup: true },
          };
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(wordsOnly.source).toBe('unsent');
    expect(wordsOnly.body).toBe('');

    const noEnglishCue = await speakFriend(
      {
        async compose() {
          return {
            reply: '好，按你方便的时候用就行。',
            capture: { coparentGroup: true },
            joinPointer: 'below',
          };
        },
      },
      blank({ ...input, parentWords: '好' }),
      { page: async () => undefined },
    );
    expect(noEnglishCue.source).toBe('composed');
    expect(noEnglishCue.body).toContain('好');
  });

  it('does not rewrite a draft that asks twice, in English or Chinese', async () => {
    const schedule = blank({
      step: 'schedule',
      parentWords: 'maybe',
      findLines: ['Swim Kids on Saturdays'],
      checklist: { ...checklist, gmail: true, calendar: true },
    });
    const english = await speakFriend(
      {
        async compose() {
          return {
            reply:
              'Which of these would help? Baby and Me storytime on Thursdays, or Swim Kids on Saturdays?',
          };
        },
      },
      schedule,
      { page: async () => undefined },
    );
    expect(english.source).toBe('unsent');
    expect(english.body).toBe('');
    expect(english.prose).toBe('');

    const chinese = await speakFriend(
      {
        async compose() {
          return { reply: '哪个适合？周六的游泳怎么样？' };
        },
      },
      schedule,
      { page: async () => undefined },
    );
    expect(chinese.source).toBe('unsent');
    expect(chinese.body).toBe('');
  });
});

describe('#868 question marks in any script', () => {
  it('counts the CJK and Arabic question marks as the one ask', () => {
    const base = {
      step: 'place',
      language: 'en',
      address: 'tu',
      introduce: true,
      recentTurns: [],
      placeLabel: null,
      agesLabel: null,
      ageMonths: [],
      findLines: [],
      listKind: 'none',
      activity: null,
      day: null,
      parentName: null,
    } as const;
    expect(
      judgeFriendReply('你好！我是Hale，你住在哪个邮编？', { ...base, parentWords: '你好' }),
    ).toEqual({ ok: true });
    // 'Hale。你…' reads as the host 'hale.你…' (fails closed), so the full stop is not used here.
    expect(
      judgeFriendReply('مرحبا! أنا Hale. ما هو رمزك البريدي؟', { ...base, parentWords: 'مرحبا' }),
    ).toEqual({ ok: true });
  });
});

/**
 * VIL-617: a parent who will not give the postal code. On Preview both attempts died
 * with a StructuredOutputError and the log said only that. The recording is the live
 * Haiku reply on the short retry, cut off at its old 600-token budget.
 */
describe('a declined postal code', () => {
  const recorded = JSON.parse(
    readFileSync(join(__dirname, '__recordings__', 'place-decline-truncated.json'), 'utf8'),
  ) as { response: Anthropic.Message };
  const WORDS = "I'd rather not give out my postal code";
  const declined = blank({
    step: 'place',
    parentWords: WORDS,
    recentTurns: [{ role: 'hale', body: 'What is your postal code or ZIP?', asked: true }],
    checklist: {
      postal: false,
      kids: false,
      ages: false,
      name: false,
      gmail: false,
      calendar: false,
      schedule: false,
      coparent: false,
    },
  });

  function toolReply(input: Record<string, unknown>): Anthropic.Message {
    return {
      ...recorded.response,
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'toolu_test', name: 'reply', input }],
    } as Anthropic.Message;
  }

  /** Replays the given responses in order, through either transport. */
  function replaying(responses: Anthropic.Message[]) {
    const sent: Array<{ max_tokens: number; messages: Array<{ content: string }> }> = [];
    const next = async (request: unknown) => {
      sent.push(request as (typeof sent)[number]);
      const response = responses.shift();
      if (!response) throw new Error('no recorded response left');
      return response;
    };
    const client = {
      messages: {
        create: next,
        stream: (request: unknown) => ({ finalMessage: () => next(request) }),
      },
    };
    return { sent, composer: createFriendVoiceComposer(client as never) };
  }

  it('logs the structured outcome and stop reason of a cut-off reply, and none of their words', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { composer } = replaying([recorded.response, recorded.response]);
      const spoken = await speakFriend(composer, declined, { page: async () => {} });
      expect(spoken.source).toBe('unsent');
      const compose = [...warn.mock.calls, ...error.mock.calls].filter(
        ([fields]) => (fields as { err?: string } | undefined)?.err === 'StructuredOutputError',
      );
      expect(compose).toHaveLength(2);
      for (const [fields] of compose) {
        expect(fields).toMatchObject({ outcome: 'truncated', stopReason: 'max_tokens' });
        expect(JSON.stringify(fields)).not.toMatch(/postal|rather not/i);
      }
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('gives the retry the room the first attempt had, and lets it carry on without the code', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const fields = {
        asks: true,
        parentQuestion: false,
        connectorsOffered: [],
        joinPointer: null,
        claimsSaved: false,
      };
      const { sent, composer } = replaying([
        // Two questions: the judge refuses it, so the short retry runs.
        toolReply({ ...fields, reply: 'Totally fair. Just the first part of it? Or your ZIP?' }),
        toolReply({ ...fields, reply: 'Totally fair. How many kids are we looking for?' }),
      ]);
      const spoken = await speakFriend(composer, declined, { page: async () => {} });
      expect(spoken.source).toBe('retry');
      expect(sent).toHaveLength(2);
      // The recorded retry was cut at 600 tokens; the retry gets the first attempt's room.
      expect(sent[1]?.max_tokens).toBe(sent[0]?.max_tokens);
      expect(sent[1]?.max_tokens).toBeGreaterThan(recorded.response.usage.output_tokens);
      const brief = JSON.parse(sent[1]?.messages[0]?.content ?? '{}') as {
        retry?: { problem: string };
      };
      // The retry is not told to ask again for the code they just turned down.
      expect(brief.retry?.problem).toMatch(/declined/);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });
});

/**
 * VIL-617: a consent guard fails closed. In 2 of 42 live draws Haiku wrote tool-call
 * XML into the `parentQuestion` string; a value that is there but is not a boolean
 * may hide a question, so it counts as one. VIL-645: a draw with that markup is now
 * refused where the answer is read, so the short retry writes the reply instead.
 */
describe('a garbled parentQuestion', () => {
  const base = (
    JSON.parse(
      readFileSync(join(__dirname, '__recordings__', 'place-decline-truncated.json'), 'utf8'),
    ) as { response: Anthropic.Message }
  ).response;
  const GARBLED = 'false</parameter>\n<parameter name="connectorsOffered">[]';
  const fields = {
    reply: 'I only keep what is about the kids. Want me to watch for school email?',
    asks: true,
    connectorsOffered: [],
    joinPointer: null,
    claimsSaved: false,
  };

  /** Answers with each input in turn; the last one repeats. */
  function composerReplying(...inputs: Record<string, unknown>[]) {
    const next = async () => {
      const input = inputs.length > 1 ? inputs.shift() : inputs[0];
      return {
        ...base,
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'toolu_test', name: 'reply', input }],
      } as Anthropic.Message;
    };
    const client = {
      messages: { create: next, stream: () => ({ finalMessage: next }) },
    };
    return createFriendVoiceComposer(client as never);
  }

  const gmailAsk = blank({
    step: 'email',
    parentWords: 'do you read all my emails',
    recentTurns: [{ role: 'hale', body: 'Want me to watch for school email?', asked: true }],
    checklist: {
      postal: true,
      kids: true,
      ages: true,
      name: true,
      gmail: false,
      calendar: false,
      schedule: false,
      coparent: false,
    },
  });

  it('counts a present non-boolean as a question, and an absent one as none', async () => {
    const read = async (input: Record<string, unknown>) =>
      (await composerReplying(input).compose(gmailAsk)).parentQuestion;
    expect(await read({ ...fields, parentQuestion: 'true' })).toBe(true);
    expect(await read(fields)).toBe(false);
    expect(await read({ ...fields, parentQuestion: true })).toBe(true);
    expect(await read({ ...fields, parentQuestion: false })).toBe(false);
  });

  // VIL-617 follow-up: a consent turn the model did not mark keeps no yes.
  it('counts a missing parentQuestion as a question when the turn holds a connect yes', async () => {
    const read = async (input: Record<string, unknown>) =>
      (await composerReplying(input).compose(gmailAsk)).parentQuestion;
    expect(await read({ ...fields, connectGmail: true })).toBe(true);
    expect(await read({ ...fields, connectCalendar: true })).toBe(true);
    // Positive control: with no yes in the turn, a missing value is no question.
    expect(await read({ ...fields, connectGmail: false })).toBe(false);
    expect(await read({ ...fields, connectGmail: true, parentQuestion: false })).toBe(false);
  });

  it('pins parentQuestion: null as a question', async () => {
    const read = async (input: Record<string, unknown>) =>
      (await composerReplying(input).compose(gmailAsk)).parentQuestion;
    expect(await read({ ...fields, parentQuestion: null })).toBe(true);
    expect(await read({ ...fields, parentQuestion: null, connectGmail: false })).toBe(true);
  });

  it('keeps no Gmail yes on a draw that left parentQuestion out', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const unmarked = await speakFriend(
        composerReplying({ ...fields, connectGmail: true }),
        gmailAsk,
        { page: async () => undefined, linkFollows: true },
      );
      expect(unmarked.source).toBe('composed');
      expect(unmarked.capture.connectGmail).not.toBe(true);
    } finally {
      info.mockRestore();
    }
  });

  // VIL-641: a place turned down for good reaches the capture, so code moves on.
  it('passes the model placeDeclined through to the capture', async () => {
    const placeAsk = blank({
      step: 'place',
      parentWords: 'not even that, sorry',
      coarseCodeAsked: true,
      checklist: {
        postal: false,
        kids: false,
        ages: false,
        name: false,
        gmail: false,
        calendar: false,
        schedule: false,
        coparent: false,
      },
    });
    const reply = { ...fields, reply: 'No problem at all. What are your kids called?' };
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const declined = await speakFriend(
        composerReplying({ ...reply, parentQuestion: false, placeDeclined: true }),
        placeAsk,
        { page: async () => undefined },
      );
      expect(declined.capture.placeDeclined).toBe(true);
      const open = await speakFriend(
        composerReplying({ ...reply, parentQuestion: false }),
        placeAsk,
        { page: async () => undefined },
      );
      expect(open.capture.placeDeclined).toBe(false);
    } finally {
      info.mockRestore();
    }
  });

  it('refuses a draw with call markup in a field instead of reading it', async () => {
    await expect(
      composerReplying({ ...fields, parentQuestion: GARBLED }).compose(gmailAsk),
    ).rejects.toMatchObject({ outcome: 'tool_markup' });
  });

  it('writes the reply on the retry when the first draw is garbled, and keeps no Gmail yes', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const retried = await speakFriend(
        composerReplying(
          { ...fields, connectGmail: true, parentQuestion: GARBLED },
          { ...fields, parentQuestion: true },
        ),
        gmailAsk,
        { page: async () => undefined, linkFollows: true },
      );
      expect(retried.source).toBe('retry');
      expect(retried.body).toBe(fields.reply);
      expect(retried.capture.connectGmail).not.toBe(true);
      expect(warn.mock.calls).toContainEqual([
        expect.objectContaining({ err: 'StructuredOutputError', outcome: 'tool_markup' }),
        'onboarding-friend: attempt refused',
      ]);
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it('sends nothing when both draws are garbled, and keeps a Gmail yes on a clean one', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const garbled = await speakFriend(
        composerReplying({ ...fields, connectGmail: true, parentQuestion: GARBLED }),
        gmailAsk,
        { page: async () => undefined, linkFollows: true },
      );
      expect(garbled.source).toBe('unsent');
      expect(garbled.capture.connectGmail).not.toBe(true);

      const clean = await speakFriend(
        composerReplying({ ...fields, connectGmail: true, parentQuestion: false }),
        blank({ ...gmailAsk, parentWords: 'sure' }),
        { page: async () => undefined, linkFollows: true },
      );
      expect(clean.source).toBe('composed');
      expect(clean.capture.connectGmail).toBe(true);
    } finally {
      info.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });
});

/**
 * VIL-641: the second no to the place is final in code. Code hands the turn the fact
 * that the coarse code was already asked, and a reply that asks for a place once the
 * place is declined is refused and written again, read from the model's `placeAsk`.
 */
describe('a declined place, closed in code', () => {
  const NOTHING_KNOWN = {
    postal: false,
    kids: false,
    ages: false,
    name: false,
    gmail: false,
    calendar: false,
    schedule: false,
    coparent: false,
  };
  const secondNo = blank({
    step: 'place',
    parentWords: 'no, not even that',
    coarseCodeAsked: true,
    checklist: NOTHING_KNOWN,
  });

  function sequenced(drafts: FriendComposed[]) {
    const seen: FriendVoiceInput[] = [];
    const composer: FriendVoiceComposer = {
      async compose(input) {
        seen.push(input);
        const draft = drafts[seen.length - 1];
        if (!draft) throw new Error('no draft left');
        return draft;
      },
    };
    return { composer, seen };
  }
  const draft = (over: Partial<FriendComposed> & { placeDeclined?: boolean }): FriendComposed => {
    const { placeDeclined = false, ...rest } = over;
    return {
      reply: 'No problem at all. What are your kids called?',
      capture: { placeDeclined },
      asks: true,
      parentQuestion: false,
      connectorsOffered: [],
      joinPointer: null,
      claimsSaved: false,
      ...rest,
    };
  };

  it('hands the model the fact that the coarse code was asked, and leaves the key out otherwise', () => {
    const facts = (input: FriendVoiceInput) =>
      (friendVoiceContext(input) as { facts: Record<string, unknown> }).facts;
    expect(facts(secondNo).coarseCodeAsked).toBe(true);
    expect(facts({ ...secondNo, coarseCodeAsked: false })).not.toHaveProperty('coarseCodeAsked');
    expect(facts(blank({ step: 'place' }))).not.toHaveProperty('coarseCodeAsked');
  });

  it('asks for placeAsk and appends the place skill only while the place is in play', async () => {
    const place = (await loadCronSkill('onboarding-friend-place')).instructions;
    const base = (await loadOnboardingFriendSkill()).instructions;
    expect((await friendVoiceSystem(secondNo, false)).system).toBe(`${base}\n\n${place}`);
    expect(
      (await friendVoiceSystem({ step: 'kids_names', placeDeclined: true }, true)).system,
    ).toBe(`${(await loadOnboardingFriendShortSkill()).instructions}\n\n${place}`);
    expect((await friendVoiceSystem({ step: 'email' }, false)).system).toBe(base);
    expect(onboardingReplyToolSchema(secondNo).properties).toHaveProperty('placeAsk');
    expect(onboardingReplyToolSchema(secondNo).required).toContain('placeAsk');
    const email = onboardingReplyToolSchema(blank({ step: 'email' }));
    expect(email.properties).not.toHaveProperty('placeAsk');
    expect(email.required).not.toContain('placeAsk');
  });

  it('refuses a reply that asks for the place after the second no, and sends the rewrite', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { composer, seen } = sequenced([
        draft({
          reply: 'I get it. Would you share just the first three characters?',
          placeDeclined: true,
          placeAsk: 'coarse',
        }),
        draft({ placeAsk: 'none' }),
      ]);
      const sent = await speakFriend(composer, secondNo, { page: async () => undefined });
      expect(seen).toHaveLength(2);
      expect(sent.source).toBe('retry');
      expect(sent.body).toBe('No problem at all. What are your kids called?');
      expect(sent.capture.placeDeclined).toBe(true);
      // The rewrite is written from the walk after the place, with the place closed.
      expect(seen[1]?.step).toBe('kids_names');
      expect(seen[1]?.placeDeclined).toBe(true);
      expect(seen[1]?.retry?.problem).toBeTruthy();
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it('refuses a rewrite that still asks for the place: nothing is sent', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const asking = draft({
        reply: 'Fair enough. Would a ZIP work instead?',
        placeDeclined: true,
        placeAsk: 'full',
      });
      const { composer, seen } = sequenced([asking, { ...asking, capture: {} }]);
      const sent = await speakFriend(composer, secondNo, { page: async () => undefined });
      expect(seen).toHaveLength(2);
      expect(sent.source).toBe('unsent');
    } finally {
      info.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('sends a closed place that asks for no place, and a first no that asks for the coarse code', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      // The field decides, not the words: the same text marked as asking no place goes.
      const closed = sequenced([
        draft({
          reply: 'I get it. Would you share just the first three characters?',
          placeDeclined: true,
          placeAsk: 'none',
        }),
      ]);
      const moved = await speakFriend(closed.composer, secondNo, { page: async () => undefined });
      expect(closed.seen).toHaveLength(1);
      expect(moved.source).toBe('composed');
      expect(moved.capture.placeDeclined).toBe(true);

      const firstNo = sequenced([
        draft({
          reply: 'No problem. Would you share just the first three characters?',
          placeAsk: 'coarse',
        }),
      ]);
      const asked = await speakFriend(
        firstNo.composer,
        { ...secondNo, coarseCodeAsked: undefined, parentWords: "I'd rather not" },
        { page: async () => undefined },
      );
      expect(firstNo.seen).toHaveLength(1);
      expect(asked.source).toBe('composed');
      expect(asked.placeAsk).toBe('coarse');
    } finally {
      info.mockRestore();
    }
  });

  it('keeps the place open on a first no even when the draft marks it declined', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const coarse = 'No problem. Would you share just the first three characters?';
      const marked = () =>
        sequenced([draft({ reply: coarse, placeDeclined: true, placeAsk: 'coarse' })]);
      const first = marked();
      const sent = await speakFriend(
        first.composer,
        { ...secondNo, coarseCodeAsked: undefined, parentWords: "I'd rather not" },
        { page: async () => undefined },
      );
      expect(first.seen).toHaveLength(1);
      expect(sent.source).toBe('composed');
      expect(sent.body).toBe(coarse);
      expect(sent.capture.placeDeclined).toBe(false);

      const closing = sequenced([draft({ placeDeclined: true, placeAsk: 'none' })]);
      const closed = await speakFriend(closing.composer, secondNo, { page: async () => undefined });
      expect(closed.capture.placeDeclined).toBe(true);
    } finally {
      info.mockRestore();
    }
  });

  it('briefs the rewrite of a first no to ask the coarse code, and only a second no to move on', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const twoQuestions = draft({
        reply: 'Totally fair. Could you tell me the city? Or the first three characters?',
        placeAsk: 'coarse',
      });
      const rewriteBrief = async (input: FriendVoiceInput) => {
        const { composer, seen } = sequenced([twoQuestions, draft({ placeAsk: 'coarse' })]);
        await speakFriend(composer, input, { page: async () => undefined });
        expect(seen).toHaveLength(2);
        return seen[1]?.retry?.problem ?? '';
      };
      const firstNo = await rewriteBrief({
        ...secondNo,
        coarseCodeAsked: undefined,
        parentWords: "I'd rather not",
      });
      expect(firstNo).toMatch(/coarse code/);
      expect(firstNo).not.toMatch(/`next`/);
      const second = await rewriteBrief(secondNo);
      expect(second).toMatch(/`next`/);
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it('reads placeAsk from the tool value, and a value outside the enum as not said', async () => {
    const base = (
      JSON.parse(
        readFileSync(join(__dirname, '__recordings__', 'place-decline-truncated.json'), 'utf8'),
      ) as { response: Anthropic.Message }
    ).response;
    const composerReplying = (input: Record<string, unknown>) => {
      const response = {
        ...base,
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'toolu_test', name: 'reply', input }],
      } as Anthropic.Message;
      const next = async () => response;
      return createFriendVoiceComposer({
        messages: { create: next, stream: () => ({ finalMessage: next }) },
      } as never);
    };
    const fields = { reply: 'What are your kids called?', asks: true, parentQuestion: false };
    expect(
      (await composerReplying({ ...fields, placeAsk: 'coarse' }).compose(secondNo)).placeAsk,
    ).toBe('coarse');
    expect(
      (await composerReplying({ ...fields, placeAsk: 'town' }).compose(secondNo)).placeAsk,
    ).toBeNull();
  });
});

describe('VIL-541 model fields', () => {
  const FIELD_ENV = FRIEND_VOICE_MODEL_FIELDS_ENABLED_ENV;
  const NAMES = [
    'asksCount',
    'asksName',
    'speaksAsParent',
    'joinInProse',
    'messageIsYes',
    'messageOnlyName',
    'questionBeforeList',
  ] as const;

  function fields(over: Partial<FriendComposed> = {}): FriendComposed {
    return {
      reply: 'What is your postal code?',
      asks: true,
      parentQuestion: false,
      asksCount: 1,
      asksName: false,
      speaksAsParent: false,
      joinInProse: false,
      messageIsYes: false,
      messageOnlyName: null,
      questionBeforeList: false,
      connectorsOffered: [],
      ...over,
    };
  }

  function judgeOpts(composed: FriendComposed) {
    return {
      asksCount: composed.asksCount,
      asksName: composed.asksName,
      speaksAsParent: composed.speaksAsParent,
      questionBeforeList: composed.questionBeforeList,
      connectorsOffered: composed.connectorsOffered,
    };
  }

  function composerOf(composed: FriendComposed): FriendVoiceComposer {
    return {
      async compose() {
        return composed;
      },
    };
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('stays off unless the env is exactly true', () => {
    expect(onboardingReplyMaxTokens()).toBe(1000);
    for (const value of [undefined, '', 'TRUE', '1', 'true\n', ' true']) {
      vi.stubEnv(FIELD_ENV, value);
      expect(onboardingReplyMaxTokens(), JSON.stringify(value)).toBe(1000);
    }
    vi.stubEnv(FIELD_ENV, 'true');
    expect(onboardingReplyMaxTokens()).toBe(2000);
  });

  it('adds the decision fields to the tool only when lit, and none of them start with par', () => {
    const email = blank({ step: 'email' });
    expect(onboardingReplyToolSchema(email).properties).not.toHaveProperty('asksCount');
    expect(onboardingReplyToolSchema(email).required).not.toContain('asksCount');
    vi.stubEnv(FIELD_ENV, 'true');
    const lit = onboardingReplyToolSchema(email);
    for (const name of NAMES) {
      expect(lit.properties).toHaveProperty(name);
      expect(lit.required).toContain(name);
      expect(name.startsWith('par')).toBe(false);
    }
  });

  it('with the group flag on, does not point at a number below when code puts none there', async () => {
    vi.stubEnv('LINQ_GROUP_ONBOARDING_V2_ENABLED', 'true');
    const yes = blank({
      step: 'coparent',
      parentWords: 'yes',
      recentTurns: [{ role: 'hale', body: 'Want a group with the other parent?', asked: true }],
      coparentJoin: { line: '+1 555-555-0100', phrase: 'this is our year' },
      checklist: {
        postal: true,
        kids: true,
        ages: true,
        name: true,
        gmail: true,
        calendar: true,
        schedule: true,
        coparent: false,
      },
    });
    const reply = (mode: 'existing' | null, joinPointer: 'below' | null, text: string) =>
      speakFriend(
        composerOf(
          fields({
            reply: text,
            asks: false,
            asksCount: 0,
            messageIsYes: true,
            joinPointer,
            capture: { coparentGroup: true, coparentGroupMode: mode },
          }),
        ),
        yes,
        { page: async () => undefined },
      );

    // Dark, today's send is unchanged.
    const dark = await reply(null, 'below', 'The number is below whenever you want.');
    expect(dark.source).toBe('composed');

    // A plain yes: code puts nothing under the reply, so "below" points at nothing.
    vi.stubEnv(FIELD_ENV, 'true');
    const plain = await reply(null, 'below', 'The number is below whenever you want.');
    expect(plain.source).toBe('unsent');
    expect(plain.body).toBe('');

    // Positive controls: their existing group gets the number below, and a plain yes
    // that points at nothing below goes out.
    const existing = await reply('existing', 'below', 'The number is below whenever you want.');
    expect(existing.source).toBe('composed');
    expect(existing.body).toBe('The number is below whenever you want.');
    const unpointed = await reply(null, null, 'Great, I will set that up with them.');
    expect(unpointed.source).toBe('composed');
    expect(unpointed.body).toBe('Great, I will set that up with them.');
  });

  it('appends the decision skill only when lit, so a dark turn keeps its bytes', async () => {
    const base = (await loadOnboardingFriendSkill()).instructions;
    expect((await friendVoiceSystem({ step: 'ack' }, false)).system).toBe(base);
    vi.stubEnv(FIELD_ENV, 'true');
    const addendum = (await loadCronSkill('onboarding-friend-model-fields')).instructions;
    expect((await friendVoiceSystem({ step: 'ack' }, false)).system).toBe(`${base}\n\n${addendum}`);
  });

  it('does not drop a sentence when lit, and still drops a question when dark', () => {
    const input = blank({ step: 'ack' });
    expect(tidyProse('Hello. Want this?', input, 'ack')).toBe('Hello.');
    vi.stubEnv(FIELD_ENV, 'true');
    expect(tidyProse('Hello. Want this?', input, 'ack')).toBe('Hello. Want this?');
  });

  it('counts questions from asksCount, in a language with no question mark', () => {
    const place = blank({ step: 'place', parentWords: 'hi' });
    const prose = '你的邮编是多少';
    expect(judgeFriendReply(prose, place).ok).toBe(false);
    vi.stubEnv(FIELD_ENV, 'true');
    expect(judgeFriendReply(prose, place, judgeOpts(fields({ asksCount: 1 }))).ok).toBe(true);
    expect(
      judgeFriendReply('What is your postal code??', place, judgeOpts(fields({ asksCount: 1 }))).ok,
    ).toBe(true);
  });

  it('treats a name ask as the asksName field, not an English or French pattern', () => {
    const email = blank({ step: 'email', parentWords: 'hi' });
    const named = "What's your name?";
    expect(judgeFriendReply(named, email, { connectorsOffered: ['gmail'] })).toEqual({
      ok: false,
      reason: 'question',
    });
    vi.stubEnv(FIELD_ENV, 'true');
    const composed = fields({
      reply: named,
      asksName: false,
      connectorsOffered: ['gmail'],
    });
    expect(judgeFriendReply(named, email, judgeOpts(composed)).ok).toBe(true);
    expect(
      judgeFriendReply('想怎么称呼你', email, judgeOpts({ ...composed, asksName: true })),
    ).toEqual({ ok: false, reason: 'question' });
  });

  it('refuses a question above a list from the field', () => {
    vi.stubEnv(FIELD_ENV, 'true');
    const place = blank({ step: 'place', parentWords: 'hi' });
    expect(
      judgeFriendReply('Which one?', place, judgeOpts(fields({ questionBeforeList: true }))),
    ).toEqual({
      ok: false,
      reason: 'question',
    });
  });

  it('decides the connector from connectorsOffered, including a wow line that never says the word', () => {
    const email = blank({ step: 'email', parentWords: '你好' });
    const prose = '要不要连上';
    const wow = blank({ step: 'connected', connector: 'gcal', parentWords: '' });
    const landed = 'It landed.';
    expect(judgeFriendReply(prose, email).ok).toBe(false);
    expect(judgeFriendReply(landed, wow)).toEqual({ ok: true });
    vi.stubEnv(FIELD_ENV, 'true');
    expect(
      judgeFriendReply(prose, email, judgeOpts(fields({ connectorsOffered: ['gmail'] }))).ok,
    ).toBe(true);
    expect(judgeFriendReply(prose, email, judgeOpts(fields({ connectorsOffered: [] }))).ok).toBe(
      false,
    );
    expect(
      judgeFriendReply(
        landed,
        wow,
        judgeOpts(fields({ asks: false, asksCount: 0, connectorsOffered: ['gmail'] })),
      ),
    ).toEqual({
      ok: false,
      reason: 'invented',
      detail: 'gmail on calendar wow',
      kinds: ['other_connector'],
    });
  });

  it('reads speaksAsParent from the field, so a French sentence is not matched', () => {
    const place = blank({ step: 'place', parentWords: 'hi', parentName: 'Barton' });
    const prose = 'Je suis Barton. What is your postal code?';
    expect(judgeFriendReply(prose, place)).toEqual({ ok: false, reason: 'identity' });
    vi.stubEnv(FIELD_ENV, 'true');
    expect(judgeFriendReply(prose, place, judgeOpts(fields({ speaksAsParent: false }))).ok).toBe(
      true,
    );
    expect(judgeFriendReply('Hello.', place, judgeOpts(fields({ speaksAsParent: true })))).toEqual({
      ok: false,
      reason: 'identity',
    });
  });

  it('sends nothing when a decision field is left out, and writes no sentence of its own', async () => {
    vi.stubEnv(FIELD_ENV, 'true');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const spoken = await speakFriend(
        composerOf({ reply: 'Hello from the model.', asks: false, parentQuestion: false }),
        blank({ step: 'place', parentWords: 'hi' }),
        { page: async () => undefined },
      );
      expect(spoken.source).toBe('unsent');
      expect(spoken.body).toBe('');
      expect(spoken.prose).toBe('');
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it('takes a yes and a lone name from the model, in a language the word list does not know', async () => {
    vi.stubEnv(FIELD_ENV, 'true');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const checklist = {
      postal: true,
      kids: true,
      ages: true,
      name: true,
      gmail: false,
      calendar: false,
      schedule: false,
      coparent: false,
    } as const;
    try {
      const yes = await speakFriend(
        composerOf(
          fields({
            reply: 'I will watch for the kids from here.',
            asks: false,
            asksCount: 0,
            messageIsYes: true,
            connectorsOffered: ['gmail'],
          }),
        ),
        blank({
          step: 'email',
          parentWords: '好的',
          checklist,
          recentTurns: [{ role: 'hale', body: '要连邮箱吗', asked: true }],
        }),
        { page: async () => undefined },
      );
      expect(yes.source).toBe('composed');
      expect(yes.capture.connectGmail).toBe(true);
      expect(yes.body).toBe('I will watch for the kids from here.');

      const notYes = await speakFriend(
        composerOf(
          fields({
            reply: '要不要连上',
            messageIsYes: false,
            connectorsOffered: ['gmail'],
          }),
        ),
        blank({
          step: 'email',
          parentWords: 'oui',
          checklist,
          recentTurns: [{ role: 'hale', body: '要连邮箱吗', asked: true }],
        }),
        { page: async () => undefined },
      );
      expect(notYes.source).toBe('composed');
      expect(notYes.capture.connectGmail).toBeNull();

      const named = await speakFriend(
        composerOf(
          fields({
            reply: '接下来呢',
            messageOnlyName: 'Mina',
            connectorsOffered: ['gmail'],
          }),
        ),
        blank({
          step: 'names',
          parentWords: 'Mina',
          checklist: { ...checklist, name: false },
          recentTurns: [{ role: 'hale', body: '怎么称呼', asked: true }],
        }),
        { page: async () => undefined },
      );
      expect(named.source).toBe('composed');
      expect(named.capture.parentName).toBe('Mina');
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it('refuses a stop that still asks from asksCount, even with no question mark', async () => {
    const quiet = fields({
      reply: 'Okay, I will leave it.',
      asks: false,
      asksCount: 1,
    });
    const input = blank({ step: 'ack', parentWords: 'stop' });
    const dark = await speakFriend(
      {
        async compose() {
          return { ...quiet, capture: { stopAsking: true } };
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(dark.source).toBe('composed');
    expect(dark.body).toContain('leave it');

    vi.stubEnv(FIELD_ENV, 'true');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const lit = await speakFriend(
        {
          async compose() {
            return { ...quiet, capture: { stopAsking: true } };
          },
        },
        input,
        { page: async () => undefined },
      );
      expect(lit.source).toBe('unsent');
      expect(lit.body).toBe('');
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it('a receipt asks nothing when lit: one question is refused, not trimmed', () => {
    vi.stubEnv(FIELD_ENV, 'true');
    const email = blank({ step: 'email', parentWords: 'yes' });
    const asking = fields({
      asksCount: 1,
      connectorsOffered: ['gmail'],
      reply: 'Great, tap the link above. Want to connect your calendar too?',
    });
    expect(
      judgeFriendReply(asking.reply, email, { ...judgeOpts(asking), yesToLink: true }),
    ).toEqual({
      ok: false,
      reason: 'question',
      detail: 'asks_nothing',
    });
    const quiet = fields({
      asks: false,
      asksCount: 0,
      connectorsOffered: ['gmail'],
      reply: "I'll text you when something is there.",
    });
    expect(judgeFriendReply(quiet.reply, email, { ...judgeOpts(quiet), yesToLink: true }).ok).toBe(
      true,
    );
  });

  it('does not treat a yes as consent when parentQuestion was left out', () => {
    vi.stubEnv(FIELD_ENV, 'true');
    const parsed = parseReplyTool({
      reply: 'Tap it when you want.',
      asks: false,
      connectorsOffered: [],
      joinPointer: null,
      claimsSaved: false,
      messageIsYes: true,
      asksCount: 0,
      asksName: false,
      speaksAsParent: false,
      joinInProse: false,
      messageOnlyName: null,
      questionBeforeList: false,
    });
    expect(parsed.parentQuestion).toBe(true);
    const input = blank({
      step: 'email',
      parentWords: '好的',
      checklist: {
        postal: true,
        kids: true,
        ages: true,
        name: true,
        gmail: false,
        calendar: false,
        schedule: false,
        coparent: false,
      },
      recentTurns: [{ role: 'hale', body: '要连邮箱吗', asked: true }],
    });
    return speakFriend(
      composerOf(
        fields({
          reply: '要不要连上',
          asksCount: 1,
          messageIsYes: true,
          parentQuestion: undefined,
          connectorsOffered: ['gmail'],
        }),
      ),
      input,
      { page: async () => undefined },
    ).then((spoken) => {
      expect(spoken.source).toBe('composed');
      expect(spoken.capture.connectGmail).toBeNull();
    });
  });

  it('refuses a join written into the prose from joinInProse, not from the digits', async () => {
    vi.stubEnv(FIELD_ENV, 'true');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const seen: FriendComposed[] = [];
    try {
      const spoken = await speakFriend(
        {
          async compose() {
            const composed =
              seen.length === 0
                ? fields({ joinInProse: true, reply: 'What is your postal code?' })
                : fields({ joinInProse: false, reply: 'What is your postal code?' });
            seen.push(composed);
            return composed;
          },
        },
        blank({
          step: 'place',
          parentWords: 'hi',
          coparentJoin: { line: '+1 416 555 0199', phrase: 'hale-join-phrase' },
        }),
        { page: async () => undefined },
      );
      expect(seen).toHaveLength(2);
      expect(spoken.source).toBe('retry');
      expect(spoken.body).toBe('What is your postal code?');
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });
});

describe('first text friend read (VIL-948)', () => {
  it('sends the name back to the model when the draft says it is not a name', async () => {
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', 'true');
    const seen: FriendVoiceInput[] = [];
    const composer: FriendVoiceComposer = {
      async compose(input) {
        seen.push(input);
        if (seen.length === 1) {
          return {
            reply: 'That does not look like a name. What are the kids called?',
            arguedName: true,
            asks: true,
            capture: {},
          };
        }
        return {
          reply: 'True. How old is True?',
          arguedName: false,
          reasked: false,
          expecting: false,
          stillAsksAge: true,
          placeReacted: true,
          asks: true,
          capture: { children: [{ name: 'True', ageMonths: null }] },
        };
      },
    };
    const spoken = await speakFriend(
      composer,
      blank({ step: 'kids_names', parentWords: 'True', introduce: false }),
      { page: async () => undefined },
    );
    expect(seen[1]?.retry?.problem).toMatch(/one word \(True\)/);
    expect(seen[1]?.retry?.problem).toMatch(/unusual name/);
    expect(spoken.body).toMatch(/True/);
    expect(spoken.body).not.toMatch(/does not look like a name/i);
  });

  it('accepts a no to names and sends the retry, instead of going silent on a privacy claim', async () => {
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', 'true');
    const seen: FriendVoiceInput[] = [];
    const composer: FriendVoiceComposer = {
      async compose(input) {
        seen.push(input);
        if (seen.length === 1) {
          return {
            reply:
              "That's okay. I'll never see a name you don't want to share. Want to connect Gmail?",
            asks: true,
            capture: { nameDeclined: true, parentName: null },
          };
        }
        return {
          reply: 'No problem. Want me to watch school and camp email for the dates?',
          asks: true,
          capture: { nameDeclined: true, parentName: null },
        };
      },
    };
    const spoken = await speakFriend(
      composer,
      blank({
        step: 'names',
        parentWords: "we'd rather not share names…",
        checklist: {
          postal: true,
          kids: true,
          ages: true,
          name: false,
          gmail: false,
          calendar: false,
          schedule: true,
          coparent: true,
        },
      }),
      { page: async () => undefined },
    );
    expect(seen[1]?.step).toBe('email');
    expect(seen[1]?.retry?.problem).toMatch(/would rather not share a name/);
    expect(seen[1]?.retry?.problem).toMatch(/school and camp email/);
    expect(seen[1]?.retry?.problem).toMatch(/do not say next/i);
    expect(seen[1]?.retry?.problem).not.toMatch(/Google shares the whole inbox/);
    expect(seen[1]?.retry?.problem).not.toMatch(/trust line/);
    expect(spoken.source).toBe('retry');
    expect(spoken.body).toMatch(/No problem/);
    expect(spoken.capture.nameDeclined).toBe(true);
    expect(spoken.fallback).toBeNull();
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', undefined);
  });

  const openChecklist = {
    postal: false,
    kids: false,
    ages: false,
    name: false,
    gmail: false,
    calendar: false,
    schedule: true,
    coparent: true,
  };

  function draft(
    reply: string,
    capture: {
      children?: readonly { name: string | null; ageMonths: number | null }[];
      parentName?: string | null;
    } = {},
  ): FriendComposed {
    return {
      reply,
      arguedName: false,
      reasked: false,
      expecting: false,
      stillAsksAge: false,
      placeReacted: true,
      asks: true,
      capture: { children: [], parentName: null, ...capture },
    };
  }

  it('treats a lone name as the child, and a dark turn does not', () => {
    const turn = blank({
      step: 'place',
      parentWords: 'True',
      checklist: openChecklist,
      recentTurns: [
        {
          role: 'hale',
          body: 'Which city are you in, and how old are the kids?',
        },
      ],
    });
    const dark = friendVoiceContext(turn) as { answering: string | null; reading: string | null };
    expect(offeredKidName(turn)).toBeNull();
    expect(dark.answering).toBe('postal');
    expect(dark.reading).toBeNull();

    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', 'true');
    const lit = friendVoiceContext(turn) as { answering: string | null; reading: string | null };
    expect(offeredKidName(turn)).toBe('True');
    expect(lit.answering).toBe('kids');
    expect(lit.reading).toMatch(/True/);
    expect(lit.reading).toMatch(/child's name/);
    expect(lit.reading).toMatch(/not as the person you are texting/);
    expect(lit.reading).toMatch(/Do not address them by that name/);
    expect(lit.reading).toMatch(/unanswered, the age or the city/);
    expect(lit.reading).toMatch(/wins on this turn/);
    expect(lit.reading).toMatch(/greeting/);
    expect(lit.reading).not.toMatch(/kids' first names/);
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', undefined);
  });

  it('leaves a greeting alone, sends a city-and-ages repeat back, and a ZIP that names only the country', () => {
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', 'true');
    const asked = blank({
      step: 'kids_names',
      parentWords: 'True',
      checklist: openChecklist,
      recentTurns: [{ role: 'hale', body: 'Which city are you in, and how old are the kids?' }],
    });
    expect(friendReadProblem(asked, draft('How old are your kids, and what city?'))).toBe('reasked');
    expect(
      friendReadProblem(
        asked,
        draft("True is your child's name. Which city are you in?", {
          children: [{ name: 'True', ageMonths: null }],
        }),
      ),
    ).toBeNull();
    expect(
      friendReadProblem(
        asked,
        draft('True, love that name! How old is True?', {
          children: [{ name: 'True', ageMonths: null }],
        }),
      ),
    ).toBeNull();
    expect(
      friendReadProblem(asked, {
        ...draft('True, love that name! How old is True?', {
          children: [{ name: 'True', ageMonths: null }],
        }),
        reasked: true,
      }),
    ).toBe('reasked');
    const answered = blank({
      step: 'kids_names',
      parentWords: 'True',
      checklist: { ...openChecklist, postal: true, ages: true },
      recentTurns: [{ role: 'hale', body: 'Which city are you in, and how old are the kids?' }],
    });
    expect(friendReadProblem(answered, draft('How old are your kids, and what city?'))).toBe(
      'reasked',
    );
    expect(
      friendReadProblem(
        answered,
        draft('True, love that name! How old is True?', {
          children: [{ name: 'True', ageMonths: null }],
        }),
      ),
    ).toBe('reasked');
    const hello = blank({
      step: 'kids_names',
      parentWords: 'Bonjour',
      checklist: openChecklist,
      recentTurns: [{ role: 'hale', body: 'Which city are you in, and how old are the kids?' }],
    });
    expect(
      friendReadProblem(hello, draft('Enchanté. Quel est le prénom de votre enfant?')),
    ).toBeNull();
    expect(
      friendReadProblem(
        asked,
        draft('True. What should I call you?', { children: [{ name: 'True', ageMonths: null }] }),
      ),
    ).toBeNull();
    const place = blank({
      step: 'place',
      parentWords: 'True',
      children: [{ name: 'True', ageMonths: null }],
      checklist: openChecklist,
    });
    expect(judgeFriendReply('Got it, True! What should I call you?', place)).toEqual({
      ok: false,
      reason: 'question',
    });
    expect(judgeFriendReply('True, love that name! How old is True?', place)).toEqual({
      ok: true,
    });
    expect(
      friendReadProblem(
        asked,
        draft('How old are your kids, and what city are you in?', {
          children: [{ name: 'True', ageMonths: null }],
        }),
      ),
    ).toBe('reasked');
    const zip = blank({
      step: 'place',
      parentWords: '32712',
      checklist: { ...openChecklist, kids: true },
      zipTown: { city: 'Apopka', region: 'Florida' },
    });
    expect(friendReadProblem(zip, draft("Thanks, that's a US ZIP, so you're in the US now."))).toBe(
      'zip_unreacted',
    );
    expect(
      friendReadProblem(zip, draft("32712 is Apopka, Florida. What are the kids' names?")),
    ).toBeNull();
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', undefined);
  });

  it('lets a lone child name pick up one unanswered opener item on the production step', () => {
    vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'true');
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', 'true');
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    vi.stubEnv('FRIEND_VOICE_KEEP_ANSWERING_ENABLED', 'true');
    vi.stubEnv('FRIEND_VOICE_LEFTOVER_MARKS_ENABLED', 'true');
    vi.stubEnv('INTAKE_LIVE_REG_CITY_ENABLED', 'true');
    vi.stubEnv('FOLLOWUP_ASKS_ENABLED', 'true');
    const turn = blank({
      step: 'place',
      parentWords: 'True',
      children: [{ name: 'True', ageMonths: null }],
      checklist: openChecklist,
      recentTurns: [{ role: 'hale', body: 'Which city are you in, and how old are the kids?' }],
    });
    const reply = 'True, love that name! How old is True?';
    expect(
      friendReadProblem(
        turn,
        draft(reply, { children: [{ name: 'True', ageMonths: null }] }),
      ),
    ).toBeNull();
    expect(judgeFriendReply(reply, turn)).toEqual({ ok: true });
    vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', undefined);
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', undefined);
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', undefined);
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'false');
    vi.stubEnv('COLD_START_LADDER_ENABLED', undefined);
    vi.stubEnv('FRIEND_VOICE_KEEP_ANSWERING_ENABLED', 'false');
    vi.stubEnv('FRIEND_VOICE_LEFTOVER_MARKS_ENABLED', undefined);
    vi.stubEnv('INTAKE_LIVE_REG_CITY_ENABLED', undefined);
    vi.stubEnv('FOLLOWUP_ASKS_ENABLED', undefined);
  });

  it('puts the Gmail reading only on a Google turn answering an ask already sent', () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    const sending = blank({
      step: 'google',
      parentWords: 'Dana',
      parentName: 'Dana',
      recentTurns: [{ role: 'hale', body: 'What should I call you?', asked: true }],
    });
    const answering = blank({
      step: 'google',
      parentWords: 'can we do my gmail first instead',
      parentName: 'Dana',
      recentTurns: [
        {
          role: 'hale',
          body: "Want me to watch your Gmail and calendar for the kids' stuff?",
          asked: true,
        },
      ],
    });
    const sendingFacts = friendVoiceContext(sending) as { facts: { googleAskAnswer?: string } };
    const answeringFacts = friendVoiceContext(answering) as { facts: { googleAskAnswer?: string } };
    expect(sendingFacts.facts.googleAskAnswer).toBeUndefined();
    expect(answeringFacts.facts.googleAskAnswer).toMatch(/combined Google link/);
    expect(answeringFacts.facts.googleAskAnswer).toMatch(/the link above/);
    expect(answeringFacts.facts.googleAskAnswer).toMatch(/connectorsOffered empty/);
    expect(answeringFacts.facts.googleAskAnswer).not.toMatch(/\bthe link\b(?! above)/);
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'false');
    vi.stubEnv('COLD_START_LADDER_ENABLED', undefined);
  });

  it('sends a Gmail-first reply that points at the link above', () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    const turn = blank({
      step: 'google',
      parentWords: 'can we do my gmail first instead',
      parentName: 'Dana',
      checklist: {
        postal: true,
        kids: true,
        ages: true,
        activities: true,
        name: true,
        gmail: false,
        calendar: false,
        google: false,
        schedule: false,
        coparent: false,
      },
    });
    const reply = 'Gmail and the calendar are both on the link above.';
    expect(
      judgeFriendReply(reply, turn, {
        linkAbove: true,
        yesToLink: true,
        offered: ['gmail', 'calendar'],
        connectorsOffered: ['gmail', 'calendar'],
      }),
    ).toEqual({ ok: true });
    expect(
      judgeFriendReply('Gmail and the calendar are both on the link.', turn, {
        linkAbove: true,
        yesToLink: true,
        offered: ['gmail', 'calendar'],
        connectorsOffered: ['gmail', 'calendar'],
      }),
    ).toMatchObject({ ok: false, reason: 'link' });
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'false');
    vi.stubEnv('COLD_START_LADDER_ENABLED', undefined);
  });

  it('reads 32712 as Apopka from the postal table', async () => {
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', 'true');
    await expect(zipTownFor('32712')).resolves.toMatchObject({ city: 'Apopka' });
    expect(await zipTownFor('Yes')).toBeNull();
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', undefined);
  });
});

describe('kat walk', () => {
  const open = {
    postal: true,
    kids: true,
    ages: true,
    name: true,
    gmail: false,
    calendar: false,
    schedule: true,
    coparent: true,
  } as const;

  it('a lit Kat walk ends the onboarding prompt, including a find turn', async () => {
    const kat = (await loadCronSkill('intake-kat-walk')).instructions;
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    const recorded = await friendVoiceSystem(
      { step: 'activities', householdGroup: 'claimed' },
      false,
    );
    const live = await friendComposePrompt(
      { step: 'activities', householdGroup: 'claimed' },
      false,
    );
    expect(recorded.system.endsWith(kat)).toBe(true);
    expect(live.system.endsWith(kat)).toBe(true);
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', undefined);
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', undefined);
  });

  it('leaves the access script off the lit turn and on the dark one', async () => {
    const email = blank({ step: 'email', checklist: open });
    const darkFacts = (
      friendVoiceContext(email) as { facts: { access: { true: string[] } | null } }
    ).facts.access;
    expect(darkFacts?.true.join(' ')).toMatch(/Google shares the whole inbox/);
    const darkSystem = await friendVoiceSystem(email, false);
    expect(darkSystem.system).toMatch(/facts\.access/);

    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const litFacts = (friendVoiceContext(email) as { facts: { access: unknown } }).facts.access;
    expect(litFacts).toBeNull();
    const litSystem = await friendVoiceSystem(email, false);
    expect(litSystem.system).not.toMatch(/trust line from `facts\.access`/);
    expect(litSystem.system).not.toMatch(/Google shares/);
    expect(litSystem.system).toMatch(/Intake, like a text to a friend/);
    expect(retryProblem('privacy')).not.toMatch(/Google shares the whole inbox/);
    expect(retryProblem('topic', undefined, email)).not.toMatch(/facts\.access/);
    const schema = await onboardingReplySchemaForTurn(email);
    expect(schema.required).toEqual(
      expect.arrayContaining(['droppedAsk', 'privacyScript', 'tooLong', 'closedAgain']),
    );
  });

  it('does not hand the model a field named next when lit, and dark still has it', async () => {
    const email = blank({ step: 'email', checklist: open });
    expect(friendVoiceContext(email)).toHaveProperty('next');
    const darkSystem = await friendVoiceSystem(email, false);
    expect(darkSystem.system).toMatch(/ask `next`/);

    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    expect(friendVoiceContext(email)).not.toHaveProperty('next');
    expect(friendVoiceContext(email)).toHaveProperty('alsoOpen');
    const midWalk = blank({
      step: 'email',
      checklist: { ...open, kids: false, gmail: false, calendar: false },
    });
    expect(friendVoiceContext(midWalk)).toMatchObject({ answering: 'gmail', alsoOpen: 'calendar' });
    const litSystem = await friendVoiceSystem(email, false);
    expect(litSystem.system).not.toMatch(/ask `next`/);
    expect(litSystem.system).toMatch(/ask `alsoOpen`/);
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', undefined);
  });

  it('sends a long access paragraph back, and a no that still asks back', async () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const input = blank({
      step: 'email',
      parentWords: 'yes, still 3. can you just find the swim class?',
      checklist: open,
    });
    const wall = `${'Google shares the whole inbox with me, but I only keep what is about the kids. '.repeat(4)}Want me to connect Gmail?`;
    expect(
      katWalkProblem(input, {
        reply: wall,
        asks: true,
        privacyScript: true,
        parentQuestion: true,
      }),
    ).toBe('privacy_script');
    expect(katWalkProblem(input, { reply: 'x'.repeat(161), asks: false, tooLong: false })).toBe(
      'too_long',
    );

    const seen: string[] = [];
    const spoken = await speakFriend(
      {
        async compose(turn) {
          seen.push(turn.parentWords);
          if (seen.length === 1) {
            return {
              reply: wall,
              asks: true,
              parentQuestion: true,
              privacyScript: true,
              droppedAsk: true,
              tooLong: true,
              closedAgain: false,
              capture: {},
            };
          }
          return {
            reply: "I'll look for winter swim that fits her.",
            asks: false,
            parentQuestion: true,
            privacyScript: false,
            droppedAsk: false,
            tooLong: false,
            closedAgain: false,
            capture: {},
          };
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toMatch(/winter swim/);
    expect(spoken.body).not.toMatch(/Google shares/);
    expect(seen.length).toBeGreaterThan(1);
  });

  it('a connector no that still asks is retried, then sent without the re-ask', async () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const input = blank({
      step: 'email',
      parentWords: 'no thanks',
      lastAsk: 'gmail',
      checklist: open,
      recentTurns: [{ role: 'hale', body: 'Want me to connect Gmail?', asked: true }],
    });
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: 'Totally fine to skip the calendar. Want me to connect it?',
            asks: true,
            parentQuestion: false,
            privacyScript: false,
            droppedAsk: false,
            tooLong: false,
            closedAgain: true,
            capture: { gmailLater: true },
          };
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toMatch(/skip the calendar/i);
    expect(spoken.body).not.toMatch(/\?/);
    expect(spoken.capture.gmailLater).toBe(true);
  });

  it('a reply that stays long after the retry is split at sentences, never dropped', async () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const input = blank({
      step: 'email',
      parentWords: 'yes, still 3. can you just find the swim class?',
      checklist: open,
    });
    const sentences = [
      'I will keep looking for winter swim that fits her, and I will not stop at the first thing that turns up.',
      'There is usually more than one pool near you, and some of them fill up fast once the season gets close.',
      'So I will check the ones that suit a kid her age and tell you what I find as soon as I know.',
    ];
    const long = sentences.join(' ');
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: long,
            asks: false,
            parentQuestion: true,
            privacyScript: false,
            droppedAsk: false,
            tooLong: false,
            closedAgain: false,
            capture: {},
          };
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body.replace(/\s+/g, ' ')).toBe(long);
    for (const piece of spoken.body.split(/\n\n/u)) {
      expect(piece.length).toBeLessThanOrEqual(160);
    }
  });

  it('splitAtSentences keeps every word and leaves short text alone', () => {
    expect(splitAtSentences('Short one.')).toBe('Short one.');
    const text = `${'A'.repeat(90)}. ${'B'.repeat(90)}. ${'C'.repeat(20)}.`;
    expect(splitAtSentences(text)).toBe(
      `${'A'.repeat(90)}.\n\n${'B'.repeat(90)}. ${'C'.repeat(20)}.`,
    );
  });

  it('an answer that also offers a connect goes back, and a label step is flagged', () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const input = blank({ step: 'email', parentWords: 'find swim', checklist: open });
    expect(
      katWalkProblem(input, {
        reply: 'Here is the swim.',
        asks: true,
        parentQuestion: true,
        connectorsOffered: ['gmail'],
      }),
    ).toBe('connect_with_answer');
    expect(katWalkProblem(input, { reply: 'Okay.', asks: false, labelsStep: true })).toBe(
      'labels_step',
    );
  });

  it('a lit reply is cut into bubbles of about 80 characters at sentence ends', async () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const input = blank({
      step: 'email',
      parentWords: 'yes, still 3. can you just find the swim class?',
      checklist: open,
    });
    const first = 'I will keep looking for winter swim that fits her.';
    const second = 'There is usually more than one pool near you.';
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: `${first} ${second}`,
            asks: false,
            parentQuestion: true,
            privacyScript: false,
            droppedAsk: false,
            tooLong: false,
            closedAgain: false,
            capture: {},
          };
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(spoken.body.split(/\n+/u)).toEqual([first, second]);
  });

  it('a declined access item leaves missing and alsoOpen, and a no without the field still closes', () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const openAsk = blank({
      step: 'email',
      parentWords: 'no thanks',
      lastAsk: 'gmail',
      checklist: open,
    });
    expect(friendVoiceContext(openAsk)).toMatchObject({
      answering: 'gmail',
      alsoOpen: null,
      lastAsk: 'gmail',
    });
    expect((friendVoiceContext(openAsk) as { missing: string[] }).missing).toContain('gmail');

    const closed = blank({
      step: 'calendar',
      lastAsk: null,
      closed: ['gmail'],
      checklist: open,
    });
    const ctx = friendVoiceContext(closed) as {
      missing: string[];
      closed: string[];
      alsoOpen: string | null;
    };
    expect(ctx.missing).not.toContain('gmail');
    expect(ctx.closed).toEqual(['gmail']);
    expect(ctx.alsoOpen).not.toBe('gmail');

    const capture = closeAccessOnNo(acceptOnboardingCapture(null), openAsk, {
      parentQuestion: false,
    });
    expect(capture.gmailLater).toBe(true);
    expect(capture.connectGmail).toBe(false);

    const unchanged = closeAccessOnNo(acceptOnboardingCapture(null), openAsk, {
      parentQuestion: true,
    });
    const gaveFact = closeAccessOnNo(
      {
        ...acceptOnboardingCapture(null),
        children: [{ name: 'Ellie', ageMonths: 48, agePrecision: 'years' }],
      },
      openAsk,
      { parentQuestion: false },
    );
    expect(gaveFact.gmailLater).toBeFalsy();
    expect(unchanged.gmailLater).toBeFalsy();

    expect(
      dropQuestionSentences('We can skip that. Any school or camp email I should watch?'),
    ).toBe('We can skip that.');
  });

  it('a Gmail no whose draft re-asks school or camp email is closed and still sent', async () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const input = blank({
      step: 'email',
      parentWords: 'no thanks',
      lastAsk: 'gmail',
      checklist: open,
      recentTurns: [
        { role: 'parent', body: "Hi, we're in Toronto M6G. my daughter Ellie is 4" },
        { role: 'parent', body: "I'm Maya" },
        {
          role: 'hale',
          body: 'Do you use Gmail for school or camp emails?',
          asked: true,
        },
      ],
    });
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply:
              'No problem at all, we can skip that. Do you have any school or camp email I should keep an eye on for Ellie?',
            asks: true,
            parentQuestion: false,
            privacyScript: false,
            droppedAsk: false,
            tooLong: false,
            closedAgain: false,
            capture: {},
            connectorsOffered: ['gmail'],
          };
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.capture.gmailLater).toBe(true);
    expect(spoken.capture.connectGmail).toBe(false);
    expect(spoken.body).toMatch(/skip that/i);
    expect(spoken.body).not.toMatch(/\?/);
    expect(spoken.body).not.toMatch(/school or camp email/i);
    expect(spoken.body).not.toMatch(/\/connect\?|[?&]to=gmail/i);
  });

  it('a kids-name skip whose every draft re-asks the name still sends the accepting words', async () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    vi.stubEnv('FRIEND_VOICE_KEEP_ANSWERING_ENABLED', 'true');
    const input = blank({
      step: 'kids_names',
      parentWords: "let's skip the name and keep going",
      checklist: { ...open, kids: false },
      recentTurns: [
        {
          role: 'hale',
          body: "Nice to meet you, [parent]. What's your kid's first name?",
          asked: true,
        },
      ],
    });
    let calls = 0;
    const spoken = await speakFriend(
      {
        async compose() {
          calls += 1;
          return {
            reply: "No problem, we'll skip the name. What is your kid's first name?",
            asks: true,
            parentQuestion: false,
            privacyScript: false,
            droppedAsk: false,
            tooLong: false,
            closedAgain: false,
            capture: { kidsNamesDeclined: true },
          };
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(calls).toBeGreaterThan(1);
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body.trim().length).toBeGreaterThan(0);
    expect(spoken.body).toMatch(/skip the name/i);
    expect(spoken.body).not.toMatch(/\?/);
    expect(spoken.capture.kidsNamesDeclined).toBe(true);
  });

  it('a last draft that is only a question is never turned into an empty reply', async () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const input = blank({
      step: 'email',
      parentWords: 'no thanks',
      lastAsk: 'gmail',
      checklist: open,
      recentTurns: [{ role: 'hale', body: 'Want me to connect Gmail?', asked: true }],
    });
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: 'Anything in your inbox I should keep an eye on?',
            asks: true,
            parentQuestion: false,
            privacyScript: false,
            droppedAsk: false,
            tooLong: false,
            closedAgain: false,
            capture: {},
          };
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body.trim().length).toBeGreaterThan(0);
    expect(spoken.capture.gmailLater).toBe(true);
  });

  it('a dropped ask on the last draft still goes out', async () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const input = blank({
      step: 'email',
      parentWords: 'what swim is there?',
      checklist: open,
    });
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: 'There is winter swim at a pool near you.',
            asks: false,
            parentQuestion: true,
            privacyScript: false,
            droppedAsk: true,
            tooLong: false,
            closedAgain: false,
            capture: {},
          };
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toMatch(/winter swim/i);
  });

  it('after a no, this reply and the next offer nothing new, and the model is told so', async () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const noGroup = acceptOnboardingCapture(null);
    expect(connectorJustClosed({ ...noGroup, coparentGroup: false })).toBe(true);
    expect(connectorJustClosed({ ...noGroup, gmailLater: true })).toBe(true);
    expect(connectorJustClosed(noGroup)).toBe(false);

    const held = blank({
      step: 'coparent',
      parentWords: 'any swim for a 4 year old?',
      holdOffers: true,
      checklist: { ...open, gmail: true, calendar: true, coparent: false },
    });
    expect(friendVoiceContext(held)).toMatchObject({ holdOffers: true, alsoOpen: null });
    const free = blank({
      step: 'coparent',
      parentWords: 'any swim for a 4 year old?',
      checklist: { ...open, gmail: true, calendar: true, coparent: false },
    });
    expect(friendVoiceContext(free)).not.toHaveProperty('holdOffers');
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', undefined);
    expect(friendVoiceContext(held)).not.toHaveProperty('holdOffers');
  });

  it('a held reply that offers a setup is refused, then sent without the offer', async () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const input = blank({
      step: 'coparent',
      parentWords: 'any swim for a 4 year old?',
      holdOffers: true,
      checklist: { ...open, gmail: true, calendar: true, coparent: false },
    });
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply:
              'There is winter swim at a pool near you. Want me to start a group chat with her dad?',
            asks: true,
            parentQuestion: true,
            privacyScript: false,
            droppedAsk: false,
            tooLong: false,
            closedAgain: false,
            capture: {},
          };
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body).toMatch(/winter swim/i);
    expect(spoken.body).not.toMatch(/group chat/i);
  });

  it('a Gmail no is accepted, and the next question still gets a reply', async () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const declined = await speakFriend(
      {
        async compose() {
          return {
            reply: 'No problem, we can leave Gmail.',
            asks: false,
            parentQuestion: false,
            privacyScript: false,
            droppedAsk: false,
            tooLong: false,
            closedAgain: false,
            capture: { gmailLater: true, connectGmail: false },
          };
        },
      },
      blank({
        step: 'email',
        parentWords: 'no thanks, not Gmail',
        lastAsk: 'gmail',
        checklist: open,
        recentTurns: [{ role: 'hale', body: 'Want me to watch school email?', asked: true }],
      }),
      { page: async () => undefined },
    );
    expect(declined.source).not.toBe('unsent');
    expect(declined.capture.gmailLater).toBe(true);
    expect(declined.body).not.toMatch(/\?/);
    expect(declined.body.toLowerCase()).not.toMatch(/school or camp email/);

    const next = await speakFriend(
      {
        async compose() {
          return {
            reply:
              'Swim this weekend is what you asked about. I can tell you more when you say more.',
            asks: false,
            parentQuestion: true,
            privacyScript: false,
            droppedAsk: false,
            tooLong: false,
            closedAgain: false,
            capture: {},
            connectorsOffered: [],
          };
        },
      },
      blank({
        step: 'calendar',
        parentWords: 'what swim is on this weekend?',
        lastAsk: null,
        closed: ['gmail'],
        checklist: { ...open, gmail: true },
        recentTurns: [
          { role: 'parent', body: 'no thanks, not Gmail' },
          { role: 'hale', body: declined.body, asked: false },
        ],
      }),
      { page: async () => undefined },
    );
    expect(next.source).not.toBe('unsent');
    expect(next.body).toMatch(/swim/i);
    expect(next.body.toLowerCase()).not.toMatch(/gmail|inbox/);
    const bubbles = next.body
      .split(/\n+/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(bubbles.length).toBeGreaterThan(0);
    expect(bubbles.every((bubble) => bubble.length <= 160)).toBe(true);
    expect(
      bubbles.filter((bubble) => bubble.length <= 80).length / bubbles.length,
    ).toBeGreaterThanOrEqual(0.8);
  });

  it('a sentence past 160 characters is still sent, in short bubbles', async () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const sentence =
      'Swim this weekend is what you asked about and swim this weekend is still the only thing I can say back from that and swim this weekend stays the answer while I wait for the rest of what you want';
    expect(sentence.length).toBeGreaterThan(160);
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: sentence,
            asks: false,
            parentQuestion: true,
            privacyScript: false,
            droppedAsk: false,
            tooLong: false,
            closedAgain: false,
            capture: {},
          };
        },
      },
      blank({
        step: 'email',
        parentWords: 'what swim is on this weekend?',
        checklist: open,
      }),
      { page: async () => undefined },
    );
    expect(spoken.source).not.toBe('unsent');
    expect(spoken.body.replace(/\s+/g, ' ').trim()).toBe(sentence);
    const bubbles = spoken.body
      .split(/\n+/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(bubbles.every((bubble) => bubble.length <= 160)).toBe(true);
    expect(bubbles.every((bubble) => !bubble.endsWith(','))).toBe(true);
    expect(bubbles.every((bubble) => !/[-–—]$/u.test(bubble))).toBe(true);
  });

  it('five quick texts in one turn get one reply and no second copy', async () => {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    const burst = [
      'hey',
      'we are in Toronto',
      'Maya is 4',
      'what is on this weekend',
      'thanks',
    ].join('\n');
    let calls = 0;
    const spoken = await speakFriend(
      {
        async compose(input) {
          calls += 1;
          expect(input.parentWords).toBe(burst);
          return {
            reply:
              'Hey. Toronto works. Maya at 4 is plenty to start from. This weekend is what you asked about. Glad that helps.',
            asks: false,
            parentQuestion: true,
            privacyScript: false,
            droppedAsk: false,
            tooLong: false,
            closedAgain: false,
            capture: {},
          };
        },
      },
      blank({
        step: 'ages',
        parentWords: burst,
        checklist: { ...open, ages: false },
      }),
      { page: async () => undefined },
    );
    expect(calls).toBe(1);
    expect(spoken.source).not.toBe('unsent');
    const bubbles = spoken.body
      .split(/\n+/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(new Set(bubbles).size).toBe(bubbles.length);
    expect(bubbles.every((bubble) => bubble.length <= 160)).toBe(true);
    expect(
      bubbles.filter((bubble) => bubble.length <= 80).length / bubbles.length,
    ).toBeGreaterThanOrEqual(0.8);
    expect(spoken.body).toMatch(/Maya/);
    expect(spoken.body).toMatch(/weekend/i);
  });

  const prodNameOpen = {
    postal: true,
    kids: true,
    ages: true,
    activities: true,
    name: false,
    gmail: false,
    calendar: false,
    google: false,
    schedule: false,
    coparent: false,
  } as const;

  function stubProdWalk() {
    vi.stubEnv('INTAKE_KAT_WALK_ENABLED', 'true');
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    vi.stubEnv('FRIEND_VOICE_KEEP_ANSWERING_ENABLED', 'true');
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', 'true');
    vi.stubEnv('FIRST_TEXT_CITY_AGES_ENABLED', 'true');
  }

  function katDraft(
    reply: string,
    over: Partial<FriendComposed> & { capture?: FriendComposed['capture'] } = {},
  ): FriendComposed {
    return {
      reply,
      asks: reply.includes('?'),
      parentQuestion: false,
      privacyScript: false,
      droppedAsk: false,
      tooLong: false,
      closedAgain: false,
      capture: {},
      ...over,
    };
  }

  it('sends a skipped parent name on the first draft and a retry does not push Google', async () => {
    stubProdWalk();
    const input = blank({
      step: 'names',
      parentWords: "we'd rather not share names",
      checklist: prodNameOpen,
      recentTurns: [{ role: 'hale', body: 'What should I call you?', asked: true }],
    });
    let calls = 0;
    const spoken = await speakFriend(
      {
        async compose() {
          calls += 1;
          return katDraft('No problem at all.', { capture: { nameDeclined: true } });
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(calls).toBe(1);
    expect(spoken.source).toBe('composed');
    expect(spoken.body.trim()).toBe('No problem at all.');
    expect(spoken.body).not.toMatch(/\?/);
    expect(spoken.capture.nameDeclined).toBe(true);

    const seen: FriendVoiceInput[] = [];
    const retried = await speakFriend(
      {
        async compose(turn) {
          seen.push(turn);
          if (seen.length === 1) {
            return katDraft('No problem. Want me to watch Gmail and the calendar?', {
              asks: true,
              capture: { nameDeclined: true },
              connectorsOffered: ['gmail', 'calendar'],
            });
          }
          return katDraft('No problem at all.', { capture: { nameDeclined: true } });
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(seen.length).toBeGreaterThan(1);
    expect(seen[1]?.holdOffers).not.toBe(true);
    const problem = seen[1]?.retry?.problem ?? '';
    expect(problem).toContain('This reply only accepts what they just closed');
    expect(problem).toContain('They skipped a name.');
    expect(problem).not.toContain('They said yes to the Google link');
    expect(problem).not.toContain('This message should');
    expect(seen[1]?.step).toBe('names');
    expect(retried.source).not.toBe('unsent');
    expect(retried.body).not.toMatch(/\?/);
  });

  it('sends skipped kids names on the first draft', async () => {
    stubProdWalk();
    const input = blank({
      step: 'kids_names',
      parentWords: "let's skip the names",
      checklist: { ...prodNameOpen, kids: false, name: true },
      recentTurns: [{ role: 'hale', body: "What's your kid's first name?", asked: true }],
    });
    let calls = 0;
    const spoken = await speakFriend(
      {
        async compose() {
          calls += 1;
          return katDraft('No problem at all.', { capture: { kidsNamesDeclined: true } });
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(calls).toBe(1);
    expect(spoken.source).toBe('composed');
    expect(spoken.body.trim()).toBe('No problem at all.');
    expect(spoken.body).not.toMatch(/\?/);
    expect(spoken.capture.kidsNamesDeclined).toBe(true);
  });

  it('answers a question that comes with a skipped name before the walk moves on', async () => {
    stubProdWalk();
    const answer = 'I text when something about the kids needs a look.';
    const input = blank({
      step: 'names',
      parentWords: "we'd rather not share names. what do you do?",
      checklist: prodNameOpen,
      recentTurns: [{ role: 'hale', body: 'What should I call you?', asked: true }],
    });
    let calls = 0;
    const spoken = await speakFriend(
      {
        async compose() {
          calls += 1;
          return katDraft(answer, {
            parentQuestion: true,
            questionAnswer: answer,
            capture: { nameDeclined: true },
          });
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(calls).toBe(1);
    expect(spoken.source).toBe('composed');
    expect(spoken.body).toContain(answer);
    expect(spoken.body).not.toMatch(/Gmail|calendar/i);

    const seen: FriendVoiceInput[] = [];
    await speakFriend(
      {
        async compose(turn) {
          seen.push(turn);
          if (seen.length === 1) {
            return katDraft('No problem. Want me to watch Gmail and the calendar?', {
              parentQuestion: true,
              asks: true,
              capture: { nameDeclined: true },
              connectorsOffered: ['gmail', 'calendar'],
            });
          }
          return katDraft(answer, {
            parentQuestion: true,
            questionAnswer: answer,
            capture: { nameDeclined: true },
          });
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(seen.length).toBeGreaterThan(1);
    expect(seen[1]?.retry?.problem ?? '').toMatch(/asked/i);
    expect(seen[1]?.retry?.problem ?? '').not.toMatch(/watch Gmail|Google link/i);
  });

  it('an over-long skipped-name reply retries by accepting the skip and asking nothing', async () => {
    stubProdWalk();
    const long =
      'No problem at all, we can keep going without sharing a name and I will leave that be.';
    expect(long.length).toBeGreaterThan(80);
    const input = blank({
      step: 'names',
      parentWords: "we'd rather not share names",
      checklist: prodNameOpen,
      recentTurns: [{ role: 'hale', body: 'What should I call you?', asked: true }],
    });
    const seen: FriendVoiceInput[] = [];
    await speakFriend(
      {
        async compose(turn) {
          seen.push(turn);
          if (seen.length === 1) {
            return katDraft(long, { capture: { nameDeclined: true } });
          }
          return katDraft('No problem at all.', { capture: { nameDeclined: true } });
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(seen.length).toBeGreaterThan(1);
    const problem = seen[1]?.retry?.problem ?? '';
    expect(problem).toContain('about 80 characters');
    expect(problem).toContain(
      'They skipped a name. Accept that in a few words. This reply asks nothing: not that name, not the next item. Set asksCount to 0. Write it again.',
    );
    expect(problem).not.toContain('This message should');
    expect(seen[1]?.step).toBe('names');
  });

  it('other skipped-name refusals retry by accepting the skip and asking nothing', async () => {
    stubProdWalk();
    const input = blank({
      step: 'names',
      parentWords: "we'd rather not share names",
      checklist: prodNameOpen,
      recentTurns: [{ role: 'hale', body: 'What should I call you?', asked: true }],
    });
    const cases: Array<{
      name: string;
      draft: FriendComposed;
      fields?: boolean;
    }> = [
      {
        name: 'privacy_script',
        draft: katDraft('No problem at all.', {
          privacyScript: true,
          capture: { nameDeclined: true },
        }),
      },
      {
        name: 'labels_step',
        draft: katDraft('No problem at all.', {
          labelsStep: true,
          capture: { nameDeclined: true },
        }),
      },
      {
        name: 'too_long',
        draft: katDraft('No problem at all.', {
          tooLong: true,
          capture: { nameDeclined: true },
        }),
      },
      {
        name: 'invented',
        draft: katDraft('No problem, Zorblax.', { capture: { nameDeclined: true } }),
      },
      {
        name: 'question',
        draft: katDraft('No problem. Want me to watch Gmail and the calendar?', {
          asks: true,
          capture: { nameDeclined: true },
          connectorsOffered: ['gmail', 'calendar'],
        }),
      },
      {
        name: 'model_fields',
        fields: true,
        draft: katDraft('No problem at all.', { capture: { nameDeclined: true } }),
      },
    ];
    for (const item of cases) {
      if (item.fields) vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'true');
      const seen: FriendVoiceInput[] = [];
      await speakFriend(
        {
          async compose(turn) {
            seen.push(turn);
            if (seen.length === 1) return item.draft;
            return katDraft('No problem at all.', {
              capture: { nameDeclined: true },
              ...(item.fields
                ? {
                    asksCount: 0,
                    asksName: false,
                    speaksAsParent: false,
                    joinInProse: false,
                    messageIsYes: false,
                    messageOnlyName: null,
                    questionBeforeList: false,
                  }
                : {}),
            });
          },
        },
        input,
        { page: async () => undefined },
      );
      if (item.fields) vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', undefined);
      expect(seen.length, item.name).toBeGreaterThan(1);
      const problem = seen[1]?.retry?.problem ?? '';
      expect(problem, item.name).toMatch(/skipped a name/i);
      expect(problem, item.name).toMatch(/asks nothing/i);
      expect(problem, item.name).not.toMatch(/one short question|Ask the question itself/i);
      expect(problem, item.name).not.toContain('They said yes to the Google link');
      expect(problem, item.name).not.toContain('This message should');
      if (item.name === 'invented') {
        expect(problem).toContain('It named something not in facts (Zorblax)');
      }
      if (item.name === 'model_fields') {
        expect(problem).toContain('The reply left out a decision field');
      }
      if (item.name === 'privacy_script') {
        expect(problem).toContain('This reply describes what is shared or kept');
      }
      if (item.name === 'too_long') {
        expect(problem).toContain('about 80 characters');
      }
      if (item.name === 'question') {
        expect(problem).toContain('This reply only accepts what they just closed');
      }
      if (item.name === 'labels_step') {
        expect(problem).toBe(
          "Leave the walk's next question out. A line labels or announces a step. They skipped a name. Accept that in a few words. This reply asks nothing: not that name, not the next item. Set asksCount to 0. Write it again.",
        );
        expect(problem).not.toContain('Ask the question itself');
      }
      if (item.name !== 'question') {
        expect(problem, item.name).not.toMatch(/Gmail|calendar|Google/i);
      }
    }
  });

  it('leaves a dropped ask alone on a skipped-name turn with no question of their own', async () => {
    stubProdWalk();
    const input = blank({
      step: 'names',
      parentWords: "we'd rather not share names",
      checklist: prodNameOpen,
      recentTurns: [{ role: 'hale', body: 'What should I call you?', asked: true }],
    });
    const seen: FriendVoiceInput[] = [];
    await speakFriend(
      {
        async compose(turn) {
          seen.push(turn);
          if (seen.length === 1) {
            return katDraft('No problem at all.', {
              droppedAsk: true,
              parentQuestion: false,
              capture: { nameDeclined: true },
            });
          }
          return katDraft('No problem at all.', { capture: { nameDeclined: true } });
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(seen.length).toBeGreaterThan(1);
    expect(seen[1]?.retry?.problem ?? '').toBe(retryProblem('dropped_ask'));
    expect(seen[1]?.retry?.problem ?? '').not.toContain('They skipped a name.');
    expect(seen[1]?.retry?.problem ?? '').not.toContain('This message should');
    expect(seen[1]?.step).toBe('names');
  });

  it('covers every skipped-name retry reason and detail', () => {
    stubProdWalk();
    const skip =
      'They skipped a name. Accept that in a few words. This reply asks nothing: not that name, not the next item. Set asksCount to 0. Write it again.';
    const input = blank({
      step: 'names',
      parentWords: "we'd rather not share names",
      checklist: prodNameOpen,
      recentTurns: [{ role: 'hale', body: 'What should I call you?', asked: true }],
    });
    const named = blank({
      step: 'place',
      parentWords: 'True',
      checklist: { ...prodNameOpen, kids: false, name: false },
    });
    const rows: Array<{
      reason: Parameters<typeof retryProblem>[0];
      detail?: string;
      action: 'kept' | 'replaced' | 'left';
      input?: FriendVoiceInput;
    }> = [
      { reason: 'empty', action: 'kept' },
      { reason: 'banned', action: 'kept' },
      { reason: 'compliance', action: 'kept' },
      { reason: 'registration_claim', action: 'kept' },
      { reason: 'privacy', action: 'kept' },
      { reason: 'privacy', detail: 'name_declined', action: 'kept' },
      { reason: 'link', action: 'kept' },
      { reason: 'identity', action: 'kept' },
      { reason: 'identity', detail: 'unknown_name', action: 'kept' },
      { reason: 'identity', detail: 'speaks_as_parent_missing', action: 'kept' },
      { reason: 'identity', detail: 'price', action: 'replaced' },
      { reason: 'premature', action: 'replaced' },
      { reason: 'topic', action: 'replaced' },
      { reason: 'topic', detail: 'name_skipped', action: 'replaced' },
      { reason: 'topic', detail: 'listings before they said what the kids do', action: 'replaced' },
      { reason: 'topic', detail: 'parent_asked', action: 'left' },
      { reason: 'topic', detail: 'negative_frame', action: 'kept' },
      { reason: 'topic', detail: 'bubble_length', action: 'kept' },
      { reason: 'topic', detail: 'too_many_bubbles', action: 'replaced' },
      { reason: 'question', action: 'replaced' },
      { reason: 'question', detail: 'parent_asked', action: 'left' },
      { reason: 'question', detail: 'answer_missing', action: 'left' },
      { reason: 'question', detail: 'answer_not_first', action: 'left' },
      { reason: 'question', detail: 'answer_asks', action: 'left' },
      { reason: 'question', detail: 'needs_next', action: 'replaced' },
      { reason: 'question', detail: 'unpriced_next', action: 'replaced' },
      { reason: 'question', detail: 'name_skipped', action: 'replaced' },
      { reason: 'question', detail: 'asks_nothing', action: 'kept' },
      { reason: 'question', detail: 'asks_count_missing', action: 'replaced' },
      { reason: 'question', detail: 'question_before_list_missing', action: 'replaced' },
      { reason: 'question', detail: 'asks_name_missing', action: 'replaced' },
      { reason: 'invented', action: 'kept' },
      { reason: 'invented', detail: 'Zorblax', action: 'kept' },
      {
        reason: 'invented',
        detail: 'listings before they said what the kids do',
        action: 'replaced',
      },
      { reason: 'invented', detail: 'more than two picks', action: 'kept' },
      { reason: 'invented', detail: 'registration_unposted', action: 'kept' },
      { reason: 'invented', detail: 'bare_nothing', action: 'replaced' },
      { reason: 'invented', detail: 'unsearched_nothing', action: 'replaced' },
      { reason: 'schedule', action: 'kept' },
      { reason: 'join', action: 'kept' },
      { reason: 'join', detail: 'page', action: 'kept' },
      { reason: 'join', detail: 'card', action: 'kept' },
      { reason: 'other_connector', action: 'replaced' },
      { reason: 'unbacked_save', action: 'kept' },
      { reason: 'health_echo', action: 'kept' },
      { reason: 'unbacked_claim', action: 'kept' },
      { reason: 'no_group_bubble', action: 'kept' },
      { reason: 'stop_still_asking', action: 'replaced' },
      { reason: 'place_closed', action: 'replaced' },
      { reason: 'model_fields', action: 'kept' },
      { reason: 'argued_name', action: 'kept' },
      { reason: 'argued_name', action: 'replaced', input: named },
      { reason: 'reasked', action: 'replaced' },
      { reason: 'reasked', action: 'replaced', input: named },
      { reason: 'dropped_ask', action: 'left' },
      { reason: 'privacy_script', action: 'kept' },
      { reason: 'too_long', action: 'replaced' },
      { reason: 'closed_again', action: 'kept' },
      { reason: 'labels_step', action: 'replaced' },
      { reason: 'connect_with_answer', action: 'left' },
      { reason: 'connector_closed', action: 'kept' },
      { reason: 'expecting_age', action: 'replaced' },
      { reason: 'denies_capability', action: 'kept' },
      { reason: 'zip_unreacted', action: 'kept' },
      { reason: 'postal_opener', action: 'replaced' },
      { reason: 'activities_again', action: 'replaced' },
      { reason: 'kids_name_again', action: 'replaced' },
      { reason: 'kids_name_again', detail: 'continue', action: 'kept' },
    ];
    for (const row of rows) {
      const turn = row.input ?? input;
      const label = `${row.reason}${row.detail ? `/${row.detail}` : ''}${row.input ? '/named' : ''}`;
      const original = retryProblem(row.reason, row.detail, turn);
      const result = skippedNameRetry(row.reason, row.detail, turn);
      expect(result.action, label).toBe(row.action);
      expect(result.problem, label).not.toContain('This message should');
      if (row.action === 'left') {
        expect(result.problem, label).toBe(original);
        continue;
      }
      expect(result.problem, label).toContain(skip);
      if (row.reason === 'too_long' || row.detail === 'bubble_length') {
        expect(result.problem, label).toContain('about 80 characters');
      }
      if (row.action === 'kept') {
        expect(result.problem, label).toBe(`${original} ${skip}`);
        continue;
      }
      if (
        row.reason === 'question' ||
        (row.reason === 'topic' &&
          row.detail !== 'too_many_bubbles' &&
          row.detail !== 'bubble_length' &&
          row.detail !== 'listings before they said what the kids do')
      ) {
        expect(result.problem, label).toBe(skip);
      }
    }
    expect(skippedNameRetry('premature', undefined, input).problem).toBe(
      `It says the connector is already on. It is not until they tap the link. ${skip}`,
    );
    expect(skippedNameRetry('other_connector', undefined, input).problem).toBe(
      `The draft offered to connect the connector this step is not (Gmail on the calendar step, the calendar on the Gmail step), but the link under it connects only this step's. ${skip}`,
    );
    expect(skippedNameRetry('labels_step', undefined, input).problem).toBe(
      `Leave the walk's next question out. A line labels or announces a step. ${skip}`,
    );
    expect(skippedNameRetry('postal_opener', undefined, input).problem).toBe(
      `Do not lead with a postal code or a ZIP. Set placeAsk to none. Write the reply again. ${skip}`,
    );
    expect(skippedNameRetry('question', 'unpriced_next', input).problem).toBe(skip);
    expect(
      skippedNameRetry('topic', 'listings before they said what the kids do', input).problem,
    ).toBe(
      `It listed classes before they said what the kids do. Name only what facts or the parent gave. ${skip}`,
    );
    expect(
      skippedNameRetry('invented', 'listings before they said what the kids do', input).problem,
    ).toBe(
      `It listed classes before they said what the kids do. Name only what facts or the parent gave. ${skip}`,
    );
    expect(skippedNameRetry('premature', undefined, input).problem).toContain(
      'It is not until they tap the link',
    );
    expect(skippedNameRetry('premature', undefined, input).problem).not.toContain('just ask');
    expect(skippedNameRetry('labels_step', undefined, input).problem).not.toContain(
      'Ask the question itself',
    );
    expect(skippedNameRetry('other_connector', undefined, input).problem).not.toContain(
      "Ask about this step's connector only",
    );
    expect(skippedNameRetry('postal_opener', undefined, input).problem).not.toContain(
      'which city and how old the kids are',
    );
    expect(skippedNameRetry('postal_opener', undefined, input).problem).not.toContain(
      'The first text is two short bubbles',
    );
    expect(skippedNameRetry('question', 'unpriced_next', input).problem).not.toContain(
      'ask one question',
    );
    expect(skippedNameRetry('question', 'unpriced_next', input).problem).not.toContain(
      'They asked the price',
    );
    expect(
      skippedNameRetry('topic', 'listings before they said what the kids do', input).problem,
    ).not.toContain('One short question');
    expect(
      skippedNameRetry('invented', 'listings before they said what the kids do', input).problem,
    ).not.toContain('One short question');
    expect(skippedNameRetry('expecting_age', undefined, input).problem).not.toContain(
      'then one question',
    );
    expect(skippedNameRetry('activities_again', undefined, input).problem).not.toContain(
      'ends with one question',
    );
    expect(skippedNameRetry('kids_name_again', undefined, input).problem).not.toContain(
      'exactly one question',
    );
    expect(skippedNameRetry('place_closed', undefined, input).problem).not.toContain('ask `next`');
    expect(skippedNameRetry('topic', 'too_many_bubbles', input).problem).not.toContain(
      'and one question',
    );
    expect(skippedNameRetry('invented', 'bare_nothing', input).problem).not.toContain(
      'End with exactly one question',
    );
    expect(skippedNameRetry('invented', 'unsearched_nothing', input).problem).not.toContain(
      'and ask one question',
    );
    expect(skippedNameRetry('stop_still_asking', undefined, input).problem).not.toContain(
      'and ask.',
    );
    expect(skippedNameRetry('identity', 'price', input).problem).not.toContain(
      'closest real next step',
    );
    expect(skippedNameRetry('reasked', undefined, input).problem).not.toContain('Move on');
    expect(skippedNameRetry('argued_name', undefined, named).problem).not.toContain(
      'Pick up one opener item',
    );
    expect(skippedNameRetry('reasked', undefined, named).problem).not.toContain(
      'Pick up one opener item',
    );
  });

  it('with model fields on, a skipped-name reply sends from asksCount and a missing field retries the skip', async () => {
    stubProdWalk();
    vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'true');
    const input = blank({
      step: 'names',
      parentWords: "we'd rather not share names",
      checklist: prodNameOpen,
      recentTurns: [{ role: 'hale', body: 'What should I call you?', asked: true }],
    });
    const fields = {
      asksCount: 0,
      asksName: false,
      speaksAsParent: false,
      joinInProse: false,
      messageIsYes: false,
      messageOnlyName: null,
      questionBeforeList: false,
    };
    let calls = 0;
    const spoken = await speakFriend(
      {
        async compose() {
          calls += 1;
          return katDraft('No problem at all.', {
            asks: false,
            capture: { nameDeclined: true },
            ...fields,
          });
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(calls).toBe(1);
    expect(spoken.source).toBe('composed');
    expect(spoken.body.trim()).toBe('No problem at all.');

    const seen: FriendVoiceInput[] = [];
    await speakFriend(
      {
        async compose(turn) {
          seen.push(turn);
          if (seen.length === 1) {
            return katDraft('No problem at all.', { capture: { nameDeclined: true } });
          }
          return katDraft('No problem at all.', {
            capture: { nameDeclined: true },
            ...fields,
          });
        },
      },
      input,
      { page: async () => undefined },
    );
    expect(seen.length).toBeGreaterThan(1);
    expect(seen[1]?.retry?.problem ?? '').toMatch(/skipped a name/i);
    expect(seen[1]?.retry?.problem ?? '').toMatch(/asks nothing/i);
    vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', undefined);
  });

  it('a later turn still carries the walk after a name was already skipped', async () => {
    stubProdWalk();
    const later = blank({
      step: 'google',
      parentWords: 'ok',
      checklist: { ...prodNameOpen, name: true },
      recentTurns: [
        { role: 'parent', body: "we'd rather not share names" },
        { role: 'hale', body: 'No problem at all.', asked: false },
      ],
    });
    let walkCalls = 0;
    const walked = await speakFriend(
      {
        async compose() {
          walkCalls += 1;
          return katDraft('Want me to watch Gmail and the calendar?', {
            asks: true,
            connectorsOffered: ['gmail', 'calendar'],
            capture: { nameDeclined: true },
          });
        },
      },
      later,
      { page: async () => undefined },
    );
    expect(walkCalls).toBe(1);
    expect(walked.source).toBe('composed');
    expect(walked.body).toMatch(/\?/);

    let skipCalls = 0;
    const seen: FriendVoiceInput[] = [];
    await speakFriend(
      {
        async compose(turn) {
          skipCalls += 1;
          seen.push(turn);
          return katDraft('No problem at all.', { capture: { nameDeclined: true } });
        },
      },
      later,
      { page: async () => undefined },
    );
    expect(skipCalls).toBeGreaterThan(1);
    expect(seen[1]?.holdOffers).not.toBe(true);
    expect(seen[1]?.retry?.problem ?? '').toMatch(/question|Gmail|calendar|watch/i);
  });

  it('keeps a held first-speak capture without judging invented activity prose', async () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    const input = blank({
      step: 'activities',
      parentWords:
        "Please don't sign Maya up or pay for the gymnastics class. Different question: any fun indoor ideas for Maya this weekend?",
      children: [{ name: 'Maya', ageMonths: 72 }],
      ageMonths: [72],
      placeLabel: 'Toronto',
      findLines: [
        '{"name":"Gymnastics Level 1","when":"Saturdays 10:00 AM - 11:00 AM","venue":"East York Cmty Centre","price":"$42.00","openings":4,"ref":"link-b2c3d4"}',
      ],
    });
    const choice =
      'No worries, nothing is booked or paid for. For indoor weekend ideas in Toronto, is Maya into swim, skate, or arts?';
    let calls = 0;
    const spoken = await speakFriend(
      {
        async compose() {
          calls += 1;
          return {
            reply: choice,
            asks: true,
            capture: { findExclude: ['gymnastics'], findWindow: 'weekend' },
          };
        },
      },
      input,
      {
        page: async () => undefined,
        proseHeldWhen: () => true,
      },
    );
    expect(calls).toBe(1);
    expect(spoken.capture.findWindow).toBe('weekend');
    expect(spoken.capture.findExclude).toEqual(['gymnastics']);
    expect(spoken.body).toContain('swim');
  });

  it('still retries a held first speak that argued a child name', async () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    const input = blank({
      step: 'kids_names',
      parentWords: 'True',
      children: [],
      ageMonths: [],
      placeLabel: 'Toronto',
    });
    const seen: FriendVoiceInput[] = [];
    const spoken = await speakFriend(
      {
        async compose(turn) {
          seen.push(turn);
          if (seen.length === 1) {
            return {
              reply: 'That does not look like a name. Indoor play this weekend?',
              arguedName: true,
              asks: true,
              capture: { findWindow: 'weekend' },
            };
          }
          return {
            reply: 'True. Indoor play this weekend?',
            arguedName: false,
            asks: true,
            childName: 'True',
            capture: {
              findWindow: 'weekend',
              children: [{ name: 'True', ageMonths: null, agePrecision: null }],
            },
          };
        },
      },
      input,
      {
        page: async () => undefined,
        proseHeldWhen: () => true,
      },
    );
    expect(seen.length).toBeGreaterThan(1);
    expect(seen[1]?.retry?.problem ?? '').toMatch(/name/i);
    expect(spoken.capture.children.some((child) => child.name === 'True')).toBe(true);
    expect(spoken.capture.findWindow).toBe('weekend');
  });

  it('still retries a held first speak that left out a model field', async () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'true');
    const input = blank({
      step: 'activities',
      parentWords: 'any fun indoor ideas for Maya this weekend?',
      children: [{ name: 'Maya', ageMonths: 72 }],
      ageMonths: [72],
      placeLabel: 'Toronto',
    });
    const fields = {
      asksCount: 1,
      asksName: false,
      speaksAsParent: false,
      joinInProse: false,
      messageIsYes: false,
      messageOnlyName: null,
      questionBeforeList: false,
    };
    const seen: FriendVoiceInput[] = [];
    const spoken = await speakFriend(
      {
        async compose(turn) {
          seen.push(turn);
          if (seen.length === 1) {
            return {
              reply: 'Indoor play this weekend. Want a class?',
              asks: true,
              capture: { findWindow: 'weekend' },
            };
          }
          return {
            reply: 'Indoor play this weekend. Want a class?',
            asks: true,
            capture: { findWindow: 'weekend' },
            ...fields,
          };
        },
      },
      input,
      {
        page: async () => undefined,
        proseHeldWhen: () => true,
      },
    );
    expect(seen.length).toBeGreaterThan(1);
    expect(seen[1]?.retry?.problem ?? '').toMatch(/decision field/i);
    expect(spoken.capture.findWindow).toBe('weekend');
  });

  it('still discards a walk hand-off before model fields, the way replyDiscardedWhen already does', async () => {
    vi.stubEnv('FRIEND_VOICE_MODEL_FIELDS_ENABLED', 'true');
    const input = blank({
      step: 'names',
      parentWords: 'stop',
    });
    let calls = 0;
    const spoken = await speakFriend(
      {
        async compose() {
          calls += 1;
          return { reply: 'Leaving the walk.', asks: false, capture: { stopAsking: true } };
        },
      },
      input,
      {
        page: async () => undefined,
        replyDiscardedWhen: (capture) => capture.stopAsking === true,
      },
    );
    expect(calls).toBe(1);
    expect(spoken.body).toBe('');
    expect(spoken.prose).toBe('');
    expect(spoken.capture.stopAsking).toBe(true);
  });
});

describe('expecting draft check', () => {
  const agesOpen = {
    postal: true,
    kids: true,
    ages: false,
    name: false,
    gmail: false,
    calendar: false,
    schedule: true,
    coparent: true,
  } as const;

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function expectingTurn() {
    return blank({
      step: 'ages',
      parentWords: "Hasn't come yet",
      children: [{ name: 'True', ageMonths: null }],
      checklist: agesOpen,
    });
  }

  it('checks a city-first expecting draft and recomposes once with the expecting fact', async () => {
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', 'true');
    const seen: FriendVoiceInput[] = [];
    const checked: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const spoken = await speakFriend(
        {
          async compose(input, options) {
            seen.push(input);
            if (options?.prompt === 'short') {
              return {
                reply: 'When is the baby due?',
                expecting: true,
                stillAsksAge: false,
                asks: true,
                placeAsk: 'none',
              };
            }
            return {
              reply: 'Which city are you in?',
              expecting: true,
              stillAsksAge: false,
              asks: true,
              placeAsk: 'none',
            };
          },
        },
        expectingTurn(),
        {
          page: async () => undefined,
          readExpectingDraft: async (draft) => {
            checked.push(draft);
            return { asksDueOrNewbornBeforeCity: false };
          },
        },
      );
      expect(checked).toEqual(['Which city are you in?']);
      expect(seen).toHaveLength(2);
      expect(seen[1]?.expecting).toBe(true);
      const facts = (
        friendVoiceContext(seen[1] as FriendVoiceInput) as {
          facts: { expecting?: string };
        }
      ).facts;
      expect(facts.expecting).toContain(
        'Ask the due date, or what a newborn needs, before the city',
      );
      expect(spoken.source).toBe('retry');
      expect(spoken.body).toBe('When is the baby due?');
      expect(warn.mock.calls.some((call) => call[0]?.reason === 'expecting_before_city')).toBe(
        true,
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('checks a due-date expecting draft and sends it unchanged', async () => {
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', 'true');
    const seen: FriendVoiceInput[] = [];
    const checked: string[] = [];
    const spoken = await speakFriend(
      {
        async compose(input) {
          seen.push(input);
          return {
            reply: 'When is the baby due?',
            expecting: true,
            stillAsksAge: false,
            asks: true,
            placeAsk: 'none',
          };
        },
      },
      expectingTurn(),
      {
        page: async () => undefined,
        readExpectingDraft: async (draft) => {
          checked.push(draft);
          return { asksDueOrNewbornBeforeCity: true };
        },
      },
    );
    expect(checked).toEqual(['When is the baby due?']);
    expect(seen).toHaveLength(1);
    expect(spoken.source).toBe('composed');
    expect(spoken.body).toBe('When is the baby due?');
  });

  it('sends a still-city-first second draft and does not drop the turn', async () => {
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', 'true');
    const checked: string[] = [];
    let composes = 0;
    const spoken = await speakFriend(
      {
        async compose() {
          composes += 1;
          return {
            reply: 'Which city are you in?',
            expecting: true,
            stillAsksAge: false,
            asks: true,
            placeAsk: 'none',
          };
        },
      },
      expectingTurn(),
      {
        page: async () => undefined,
        readExpectingDraft: async (draft) => {
          checked.push(draft);
          return { asksDueOrNewbornBeforeCity: false };
        },
      },
    );
    expect(checked).toEqual(['Which city are you in?']);
    expect(composes).toBe(2);
    expect(spoken.source).toBe('retry');
    expect(spoken.body).toBe('Which city are you in?');
    expect(spoken.body).not.toBe('');
  });

  it('makes no check call when the draft does not say expecting', async () => {
    vi.stubEnv('FIRST_TEXT_FRIEND_READ_ENABLED', 'true');
    const checked: string[] = [];
    const spoken = await speakFriend(
      {
        async compose() {
          return {
            reply: 'How old are your kids?',
            expecting: false,
            stillAsksAge: true,
            asks: true,
            placeAsk: 'none',
          };
        },
      },
      expectingTurn(),
      {
        page: async () => undefined,
        readExpectingDraft: async (draft) => {
          checked.push(draft);
          return { asksDueOrNewbornBeforeCity: false };
        },
      },
    );
    expect(checked).toEqual([]);
    expect(spoken.source).toBe('composed');
    expect(spoken.body).toBe('How old are your kids?');
  });
});

describe('find lines carry their ref beside the line number', () => {
  it('lifts the ref out of a fields line and leaves a plain line as it was', async () => {
    const { numberedFindLine } = await import('./friend-voice');
    const line = JSON.stringify({ name: 'Camp', ref: 'link-1a2b3c' });
    expect(numberedFindLine(line, 3)).toEqual({ n: 3, ref: 'link-1a2b3c', text: line });
    expect(numberedFindLine('Swim at the Y', 1)).toEqual({ n: 1, text: 'Swim at the Y' });
  });
});
