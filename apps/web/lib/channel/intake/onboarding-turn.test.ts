import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fillAgesFromDates } from './derive';
import {
  EMPTY_CHECKLIST,
  ONBOARDING_ORDER,
  acceptOnboardingCapture,
  acceptScheduleAdd,
  activityFromFindLine,
  agesAreComplete,
  checklistAfter,
  coldStartIsStale,
  coldStartQuestionIsStale,
  countRejectedScheduleAdds,
  dropTakeBackName,
  foldMessage,
  kidsAreNamed,
  mergeCaptures,
  addAgesTheTextStated,
  mergeChildFacts,
  onboardingMissing,
  storedFromCapture,
} from './onboarding-turn';

const prior = {
  children: [],
  postalCode: null,
  place: null,
  parentName: null,
  parentRole: null,
  connectCalendar: null,
  connectGmail: null,
};

// Dark is pinned, not assumed: the flags-on CI job turns every default-off flag on.
beforeEach(() => {
  vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'false');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the onboarding order', () => {
  it('is postal, kids, ages, name, Gmail, calendar, schedule, co-parent — with no pick gate', () => {
    expect([...ONBOARDING_ORDER]).toEqual([
      'postal',
      'kids',
      'ages',
      'name',
      'gmail',
      'calendar',
      'schedule',
      'coparent',
    ]);
    expect(Object.keys(EMPTY_CHECKLIST).sort()).toEqual([...ONBOARDING_ORDER].sort());
  });
});

describe('onboarding capture', () => {
  it('keeps a postal field and drops a sentence', () => {
    const clean = acceptOnboardingCapture({ postalCode: 'M5V 2T6' });
    expect(storedFromCapture(prior, clean).place?.postalCode).toBe('M5V 2T6');
    const sentence = acceptOnboardingCapture({ postalCode: 'we are in M5V 2T6' });
    expect(storedFromCapture(prior, sentence).place).toBeNull();
  });

  it('drops a parentName that is the whole take-back message', () => {
    const open = dropTakeBackName(
      'pas maintenant',
      acceptOnboardingCapture({ parentName: 'pas maintenant', nameDeclined: true }),
    );
    expect(open.parentName).toBeNull();
    expect(open.nameDeclined).toBe(true);
    const instead = dropTakeBackName(
      'Robin',
      acceptOnboardingCapture({ parentName: 'Robin', nameConfirmed: false }),
    );
    expect(instead.parentName).toBe('Robin');
    expect(instead.nameConfirmed).toBe(false);
    const retracted = dropTakeBackName(
      'Undo',
      acceptOnboardingCapture({ parentName: 'Undo', nameTakenBack: true }),
    );
    expect(retracted.parentName).toBeNull();
    expect(retracted.nameDeclined).toBe(false);
    expect(retracted.nameTakenBack).toBe(true);
    const named = dropTakeBackName('Dana', acceptOnboardingCapture({ parentName: 'Dana' }));
    expect(named.parentName).toBe('Dana');
  });

  it('folds quotes, end marks, accents, case and spaces, so a take-back is caught in any of them', () => {
    expect(foldMessage('  « Béa. »  ')).toBe('bea');
    expect(foldMessage('Pas   MAINTENANT!')).toBe('pas maintenant');
    const shouted = dropTakeBackName(
      'ANNULÉ',
      acceptOnboardingCapture({ parentName: 'annule', nameTakenBack: true }),
    );
    expect(shouted.parentName).toBeNull();
    const other = dropTakeBackName(
      'ANNULÉ',
      acceptOnboardingCapture({ parentName: 'Dana', nameTakenBack: true }),
    );
    expect(other.parentName).toBe('Dana');
  });

  it('a take-back does not close the name, and does not stick', () => {
    const capture = acceptOnboardingCapture({ nameTakenBack: true });
    expect(checklistAfter(EMPTY_CHECKLIST, capture).name).toBe(false);
    const later = mergeCaptures(capture, acceptOnboardingCapture(null));
    expect(later.nameTakenBack).toBe(false);
    expect(later.nameDeclined).toBe(false);
  });

  it('takes the parent name and the kids names from one message', () => {
    const capture = acceptOnboardingCapture({
      parentName: 'Dana',
      children: [
        { name: 'Maya', ageMonths: 48, agePrecision: 'years' },
        { name: 'Leo', ageMonths: null, agePrecision: null },
      ],
    });
    const stored = storedFromCapture(prior, capture);
    expect(stored.parentName).toBe('Dana');
    expect(stored.collectedChildren.map((child) => child.name)).toEqual(['Maya', 'Leo']);
    const after = checklistAfter({ ...EMPTY_CHECKLIST, postal: true }, capture);
    expect(after.name).toBe(true);
    expect(after.kids).toBe(true);
    expect(after.ages).toBe(false);
  });

  it('keeps a baby named before the parent, and fills the parent in later', () => {
    const first = acceptOnboardingCapture({
      children: [{ name: 'Leo', ageMonths: 14, agePrecision: 'months' }],
    });
    const stored = storedFromCapture(prior, first);
    expect(stored.collectedChildren).toEqual([
      { name: 'Leo', ageMonths: 14, agePrecision: 'months' },
    ]);
    expect(stored.parentName).toBeNull();
    const later = storedFromCapture(
      { ...prior, children: stored.collectedChildren },
      acceptOnboardingCapture({ parentName: 'Sam' }),
    );
    expect(later.parentName).toBe('Sam');
    expect(later.collectedChildren[0]?.name).toBe('Leo');
  });

  it('skips every stored item and leaves the first gap', () => {
    const capture = acceptOnboardingCapture({
      postalCode: 'M5V',
      children: [{ name: 'Maya', ageMonths: 48, agePrecision: 'years' }],
      parentName: 'Dana',
    });
    const after = checklistAfter(EMPTY_CHECKLIST, capture);
    expect(onboardingMissing(after)).toEqual(['gmail', 'calendar', 'schedule', 'coparent']);
    expect(storedFromCapture(prior, capture).collectedChildren[0]?.name).toBe('Maya');
  });

  it('keeps a child who has a name and no age', () => {
    const capture = acceptOnboardingCapture({
      children: [
        { name: 'Maya', ageMonths: 48, agePrecision: 'years' },
        { name: 'Leo', ageMonths: null, agePrecision: null },
      ],
    });
    expect(capture.children).toHaveLength(2);
    expect(agesAreComplete(capture.children)).toBe(false);
    expect(kidsAreNamed(capture.children)).toBe(true);
    const stored = storedFromCapture(prior, capture);
    expect(stored.collectedChildren[1]).toMatchObject({ name: 'Leo', ageMonths: null });
  });

  it('treats a named birth date as the age, so the age ask is done (VIL-532)', () => {
    const capture = acceptOnboardingCapture({
      children: [{ name: 'Lin', ageMonths: null, agePrecision: null, dateOfBirth: '2016-05-01' }],
    });
    expect(capture.children[0]?.dateOfBirth).toBe('2016-05-01');
    expect(agesAreComplete(capture.children)).toBe(true);
    const after = checklistAfter({ ...EMPTY_CHECKLIST, postal: true }, capture);
    expect(after.kids).toBe(true);
    expect(after.ages).toBe(true);
    const stored = storedFromCapture(prior, capture);
    expect(stored.collectedChildren[0]).toMatchObject({
      name: 'Lin',
      ageMonths: null,
      dateOfBirth: '2016-05-01',
    });
  });

  it('keeps a civil date off a datetime and drops a day that is not a date', () => {
    const kept = acceptOnboardingCapture({
      children: [{ name: 'Lin', dateOfBirth: '2016-05-01T00:00:00.000Z' }],
    });
    expect(kept.children[0]?.dateOfBirth).toBe('2016-05-01');
    const dropped = acceptOnboardingCapture({
      children: [{ name: 'Lin', dateOfBirth: 'May 1, 2016' }],
    });
    expect(dropped.children[0]?.dateOfBirth).toBeUndefined();
    expect(agesAreComplete(dropped.children)).toBe(false);
  });

  it('keeps the stored name a correction names', () => {
    const kept = acceptOnboardingCapture({
      children: [{ name: 'Ada', ageMonths: 84, corrects: 'Maya' }],
    });
    expect(kept.children[0]?.corrects).toBe('Maya');
  });

  it('keeps the family mark the model set on a child', () => {
    const kept = acceptOnboardingCapture({
      children: [{ name: 'Ada', ageMonths: 72, theirs: true }],
    });
    expect(kept.children[0]?.theirs).toBe(true);
    const other = acceptOnboardingCapture({
      children: [{ name: 'Leo', ageMonths: 84, theirs: false }],
    });
    expect(other.children[0]?.theirs).toBe(false);
  });

  it('updates the only child when the model returns a corrected age', () => {
    const merged = mergeChildFacts(
      [{ name: 'Maya', ageMonths: 48, agePrecision: 'years' }],
      [{ name: null, ageMonths: 60, agePrecision: 'years' }],
    );
    expect(merged).toEqual([{ name: 'Maya', ageMonths: 60, agePrecision: 'years' }]);
  });

  it('puts a corrected name on the stored child of that age', () => {
    const merged = mergeChildFacts(
      [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' }],
      [{ name: 'Ada', ageMonths: 84, agePrecision: 'years', corrects: 'Maya' }],
    );
    expect(merged).toEqual([{ name: 'Ada', ageMonths: 84, agePrecision: 'years' }]);
  });

  it('puts a corrected name on the only child when the model returned no age', () => {
    const merged = mergeChildFacts(
      [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' }],
      [{ name: 'Ada', ageMonths: null, agePrecision: null, corrects: 'Maya' }],
    );
    expect(merged).toEqual([{ name: 'Ada', ageMonths: 84, agePrecision: 'years' }]);
  });

  it('does not rename a child when the model returns a same-age sibling', () => {
    const merged = mergeChildFacts(
      [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' }],
      [{ name: 'Ada', ageMonths: 84, agePrecision: 'years', theirs: true }],
    );
    expect(merged.map((child) => child.name)).toEqual(['Maya', 'Ada']);
  });

  it('does not rename a child when the model returns a same-age twin', () => {
    const merged = mergeChildFacts(
      [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' }],
      [{ name: 'Zoe', ageMonths: 84, agePrecision: 'years', theirs: true }],
    );
    expect(merged.map((child) => child.name)).toEqual(['Maya', 'Zoe']);
  });

  it("does not rename a child when the model returns a friend's same-age child", () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    const merged = mergeChildFacts(
      [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' }],
      [{ name: 'Leo', ageMonths: 84, agePrecision: 'years' }],
    );
    expect(merged.map((child) => child.name)).toEqual(['Maya']);
  });

  it("does not rename a child when the model returns a cousin's same-age child", () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    const merged = mergeChildFacts(
      [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' }],
      [{ name: 'Nora', ageMonths: 84, agePrecision: 'years' }],
    );
    expect(merged.map((child) => child.name)).toEqual(['Maya']);
  });

  it('does not rename a child when the model returns a nickname', () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    const merged = mergeChildFacts(
      [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' }],
      [{ name: 'May', ageMonths: 84, agePrecision: 'years' }],
    );
    expect(merged.map((child) => child.name)).toEqual(['Maya']);
  });

  it('does not add a same-age sibling the model did not read as this family', () => {
    vi.stubEnv('THREAD_ONBOARDING_V2_ENABLED', 'true');
    vi.stubEnv('COLD_START_LADDER_ENABLED', 'true');
    const merged = mergeChildFacts(
      [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' }],
      [{ name: 'Ada', ageMonths: 84, agePrecision: 'years', theirs: false }],
    );
    expect(merged.map((child) => child.name)).toEqual(['Maya']);
  });

  it('dark, still adds a newly named child without a theirs mark', () => {
    const merged = mergeChildFacts(
      [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' }],
      [{ name: 'Ada', ageMonths: 72, agePrecision: 'years' }],
    );
    expect(merged.map((child) => child.name)).toEqual(['Maya', 'Ada']);
  });

  it('keeps theirs through fillAgesFromDates, addAgesTheTextStated, and mergeCaptures', () => {
    const filled = fillAgesFromDates(
      [
        {
          name: 'Ada',
          ageMonths: null,
          agePrecision: null,
          dateOfBirth: '2019-05-01',
          theirs: true,
        },
      ],
      new Date('2026-12-29T21:44:00.000Z'),
    );
    expect(filled[0]?.theirs).toBe(true);
    const stated = addAgesTheTextStated(
      [{ name: 'Maya', ageMonths: 84, agePrecision: 'years', theirs: true }],
      [
        { name: 'Maya', ageMonths: 84, agePrecision: 'years', theirs: true },
        { name: 'Ada', ageMonths: 72, agePrecision: 'years', theirs: true },
      ],
    );
    expect(stated.find((child) => child.name === 'Ada')?.theirs).toBe(true);
    const prior = acceptOnboardingCapture({
      children: [{ name: 'Maya', ageMonths: 84, agePrecision: 'years', theirs: true }],
    });
    const next = acceptOnboardingCapture({
      children: [{ name: 'Ada', ageMonths: 72, agePrecision: 'years', theirs: true }],
    });
    expect(mergeCaptures(prior, next).children.find((child) => child.name === 'Ada')?.theirs).toBe(
      true,
    );
  });

  it('keeps corrects and theirs when the later capture repeats the same child', () => {
    const first = acceptOnboardingCapture({
      children: [
        {
          name: 'Addie',
          ageMonths: 72,
          agePrecision: 'years',
          corrects: 'Ada',
          theirs: true,
        },
      ],
    });
    const second = acceptOnboardingCapture({
      children: [{ name: 'Addie', ageMonths: 72, agePrecision: 'years' }],
    });
    const merged = mergeCaptures(first, second).children.find((child) => child.name === 'Addie');
    expect(merged?.corrects).toBe('Ada');
    expect(merged?.theirs).toBe(true);
  });

  it('keeps the correction when the later capture still uses the old name', () => {
    const first = acceptOnboardingCapture({
      children: [
        {
          name: 'Addie',
          ageMonths: 72,
          agePrecision: 'years',
          corrects: 'Ada',
          theirs: true,
        },
      ],
    });
    const second = acceptOnboardingCapture({
      children: [{ name: 'Ada', ageMonths: 72, agePrecision: 'years' }],
    });
    const merged = mergeCaptures(first, second).children;
    expect(merged).toEqual([
      {
        name: 'Addie',
        ageMonths: 72,
        agePrecision: 'years',
        corrects: 'Ada',
        theirs: true,
      },
    ]);
  });

  it('keeps a corrected child the later capture omitted', () => {
    const first = acceptOnboardingCapture({
      children: [
        { name: 'Maya', ageMonths: 84, agePrecision: 'years' },
        {
          name: 'Addie',
          ageMonths: 72,
          agePrecision: 'years',
          corrects: 'Ada',
          theirs: true,
        },
      ],
    });
    const second = acceptOnboardingCapture({
      children: [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' }],
    });
    expect(mergeCaptures(first, second).children.map((child) => child.name)).toEqual([
      'Maya',
      'Addie',
    ]);
    expect(mergeCaptures(first, second).children.find((child) => child.name === 'Addie')?.corrects).toBe(
      'Ada',
    );
  });

  it('still adds a child whose age is not already stored', () => {
    const merged = mergeChildFacts(
      [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' }],
      [{ name: 'Ada', ageMonths: 72, agePrecision: 'years', theirs: true }],
    );
    expect(merged.map((child) => child.name)).toEqual(['Maya', 'Ada']);
  });

  it('puts a corrected name on the child of that age when another child already has the new name', () => {
    const withSibling = mergeChildFacts(
      [{ name: 'Maya', ageMonths: 84, agePrecision: 'years' }],
      [{ name: 'Ada', ageMonths: 72, agePrecision: 'years', theirs: true }],
    );
    const merged = mergeChildFacts(withSibling, [
      { name: 'Ada', ageMonths: 84, agePrecision: 'years', corrects: 'Maya' },
    ]);
    expect(merged.find((child) => child.ageMonths === 84)?.name).toBe('Ada');
    expect(merged.some((child) => child.name === 'Maya')).toBe(false);
  });

  it('still moves a named child to a new age when no other child has that age', () => {
    const merged = mergeChildFacts(
      [
        { name: 'Maya', ageMonths: 84, agePrecision: 'years' },
        { name: 'Ada', ageMonths: 72, agePrecision: 'years' },
      ],
      [{ name: 'Ada', ageMonths: 96, agePrecision: 'years' }],
    );
    expect(merged).toEqual([
      { name: 'Maya', ageMonths: 84, agePrecision: 'years' },
      { name: 'Ada', ageMonths: 96, agePrecision: 'years' },
    ]);
  });

  it("puts kids' names that come with their ages on the unnamed kids already stored", () => {
    const merged = mergeChildFacts(
      [
        { name: null, ageMonths: 60, agePrecision: 'years' },
        { name: null, ageMonths: 96, agePrecision: 'years' },
      ],
      [
        { name: 'Maya', ageMonths: 60, agePrecision: 'years' },
        { name: 'Noah', ageMonths: 96, agePrecision: 'years' },
      ],
    );
    expect(merged).toEqual([
      { name: 'Maya', ageMonths: 60, agePrecision: 'years' },
      { name: 'Noah', ageMonths: 96, agePrecision: 'years' },
    ]);
    const twins = mergeChildFacts(
      [
        { name: null, ageMonths: 84, agePrecision: 'years' },
        { name: null, ageMonths: 84, agePrecision: 'years' },
      ],
      [
        { name: 'Ava', ageMonths: 84, agePrecision: 'years' },
        { name: 'Zoe', ageMonths: 84, agePrecision: 'years' },
      ],
    );
    expect(twins.map((child) => child.name)).toEqual(['Ava', 'Zoe']);
  });

  it('does not add a kid again when the same unnamed ages come back', () => {
    const merged = mergeChildFacts(
      [
        { name: null, ageMonths: 72, agePrecision: 'years' },
        { name: null, ageMonths: 120, agePrecision: 'years' },
      ],
      [
        { name: null, ageMonths: 72, agePrecision: 'years' },
        { name: null, ageMonths: 120, agePrecision: 'years' },
      ],
    );
    expect(merged.map((child) => child.ageMonths)).toEqual([72, 120]);
    const twins = mergeChildFacts(
      [
        { name: null, ageMonths: 84, agePrecision: 'years' },
        { name: null, ageMonths: 84, agePrecision: 'years' },
      ],
      [
        { name: null, ageMonths: 84, agePrecision: 'years' },
        { name: null, ageMonths: 84, agePrecision: 'years' },
      ],
    );
    expect(twins).toHaveLength(2);
    const named = mergeChildFacts(
      [{ name: 'Liam', ageMonths: 72, agePrecision: 'years' }],
      [{ name: null, ageMonths: 72, agePrecision: 'years' }],
    );
    expect(named).toEqual([{ name: 'Liam', ageMonths: 72, agePrecision: 'years' }]);
  });

  it('keeps a second age the text stated when the model returned only one child', () => {
    const kept = addAgesTheTextStated(
      [{ name: null, ageMonths: 25, agePrecision: 'months' }],
      [
        { name: null, ageMonths: 25, agePrecision: 'months' },
        { name: null, ageMonths: 1, agePrecision: 'months' },
      ],
    );
    expect(kept.map((child) => child.ageMonths)).toEqual([25, 1]);
  });

  it('treats a no and a later as answers so the ask is not repeated', () => {
    const capture = acceptOnboardingCapture({
      nameDeclined: true,
      calendarLater: true,
      connectGmail: false,
      scheduleDone: true,
      coparentGroup: false,
    });
    const after = checklistAfter(
      { ...EMPTY_CHECKLIST, postal: true, ages: true, kids: true },
      capture,
    );
    expect(onboardingMissing(after)).toEqual([]);
    expect(after.name).toBe(true);
    expect(after.calendar).toBe(true);
    expect(after.gmail).toBe(true);
    expect(after.schedule).toBe(true);
    expect(after.coparent).toBe(true);
  });

  it('calls a cold-start thread stale after six hours and not before', () => {
    const now = new Date('2026-10-04T18:00:00.000Z');
    expect(coldStartIsStale(new Date(now.getTime() - 6 * 60 * 60 * 1000).toISOString(), now)).toBe(
      true,
    );
    expect(coldStartIsStale(new Date(now.getTime() - 5 * 60 * 60 * 1000).toISOString(), now)).toBe(
      false,
    );
    expect(coldStartIsStale(null, now)).toBe(false);
  });

  it('retires only a legacy stale pick; every current item is answered the next day too', () => {
    const now = new Date('2026-10-04T18:00:00.000Z');
    const old = new Date(now.getTime() - 7 * 60 * 60 * 1000).toISOString();
    expect(coldStartQuestionIsStale('pick', old, now)).toBe(true);
    for (const item of ONBOARDING_ORDER) {
      expect(coldStartQuestionIsStale(item, old, now)).toBe(false);
    }
    expect(coldStartQuestionIsStale('pick', now.toISOString(), now)).toBe(false);
  });
});

describe('the parent-role soft guess (VIL-417)', () => {
  it('stores a guess the model offered, marked as a guess', () => {
    const capture = acceptOnboardingCapture({
      parentName: 'Dana',
      parentRole: 'mother',
      parentRoleBasis: 'guessed',
    });
    expect(storedFromCapture(prior, capture).parentRole).toEqual({
      role: 'mother',
      basis: 'guessed',
    });
  });

  it('stays unknown for a unisex name, and unknown is stored as unknown', () => {
    const capture = acceptOnboardingCapture({
      parentName: 'Sam',
      parentRole: 'unknown',
      parentRoleBasis: 'guessed',
    });
    expect(storedFromCapture(prior, capture).parentRole).toEqual({
      role: 'unknown',
      basis: 'guessed',
    });
  });

  it('lets an explicit statement override an earlier guess, and never the reverse', () => {
    const guessed = storedFromCapture(
      prior,
      acceptOnboardingCapture({
        parentName: 'Sam',
        parentRole: 'mother',
        parentRoleBasis: 'guessed',
      }),
    );
    const stated = storedFromCapture(
      { ...prior, parentRole: guessed.parentRole },
      acceptOnboardingCapture({ parentRole: 'father', parentRoleBasis: 'stated' }),
    );
    expect(stated.parentRole).toEqual({ role: 'father', basis: 'stated' });

    const laterGuess = storedFromCapture(
      { ...prior, parentRole: stated.parentRole },
      acceptOnboardingCapture({ parentRole: 'mother', parentRoleBasis: 'guessed' }),
    );
    expect(laterGuess.parentRole).toEqual({ role: 'father', basis: 'stated' });
  });

  it('validates the enum: an unknown role is not stored, and an unknown basis is a guess', () => {
    expect(acceptOnboardingCapture({ parentRole: 'parent' }).parentRole).toBeNull();
    expect(acceptOnboardingCapture({ parentRole: 42 }).parentRole).toBeNull();
    // A basis the enum does not know can never promote a reading to "stated".
    expect(
      acceptOnboardingCapture({ parentRole: 'mother', parentRoleBasis: 'sure' }).parentRole,
    ).toEqual({ role: 'mother', basis: 'guessed' });
  });

  it('merges across turns the same way', () => {
    const first = acceptOnboardingCapture({ parentRole: 'mother', parentRoleBasis: 'guessed' });
    const second = acceptOnboardingCapture({ parentRole: 'father', parentRoleBasis: 'stated' });
    expect(mergeCaptures(first, second).parentRole).toEqual({ role: 'father', basis: 'stated' });
    const third = acceptOnboardingCapture({ parentRole: 'mother', parentRoleBasis: 'guessed' });
    expect(mergeCaptures(mergeCaptures(first, second), third).parentRole).toEqual({
      role: 'father',
      basis: 'stated',
    });
  });
});

describe('schedule adds (step 9)', () => {
  const limits = { findLineCount: 3, today: '2026-10-05' };

  it('keeps an add that points at a real line on a real future day', () => {
    expect(
      acceptScheduleAdd(
        { line: 2, cadence: 'weekly', date: '2026-10-10', time: '10:00', weeks: 6 },
        limits,
      ),
    ).toEqual({
      line: 2,
      child: null,
      cadence: 'weekly',
      date: '2026-10-10',
      time: '10:00',
      weeks: 6,
    });
  });

  it('drops a line Hale never showed, a past day, a bad time, and an unsettled date', () => {
    expect(acceptScheduleAdd({ line: 4, cadence: 'once', date: '2026-10-10' }, limits)).toBeNull();
    expect(acceptScheduleAdd({ line: 1, cadence: 'once', date: '2026-10-01' }, limits)).toBeNull();
    expect(acceptScheduleAdd({ line: 1, cadence: 'once' }, limits)).toBeNull();
    expect(acceptScheduleAdd({ line: 1, cadence: 'once', date: 'Saturday' }, limits)).toBeNull();
    expect(
      acceptScheduleAdd({ line: 1, cadence: 'once', date: '2026-10-10', time: '25:00' }, limits),
    ).toMatchObject({ time: null });
    expect(
      acceptScheduleAdd({ line: 1, cadence: 'weekly', date: '2026-10-10', weeks: 40 }, limits),
    ).toMatchObject({ weeks: null });
  });

  it('is capped at how far ahead it can write', () => {
    expect(acceptScheduleAdd({ line: 1, cadence: 'once', date: '2027-10-10' }, limits)).toBeNull();
  });

  it('dedupes the same add across turns', () => {
    const a = acceptOnboardingCapture(
      { scheduleAdds: [{ line: 1, cadence: 'once', date: '2026-10-10' }] },
      limits,
    );
    const b = acceptOnboardingCapture(
      {
        scheduleAdds: [
          { line: 1, cadence: 'once', date: '2026-10-10' },
          { line: 3, cadence: 'weekly', date: '2026-10-11' },
        ],
      },
      limits,
    );
    expect(mergeCaptures(a, b).scheduleAdds.map((add) => add.line)).toEqual([1, 3]);
  });

  it('keeps one add per line when the model settles the same activity eight times in one message', () => {
    const capture = acceptOnboardingCapture(
      {
        scheduleAdds: Array.from({ length: 8 }, (_, week) => ({
          line: 2,
          cadence: 'weekly',
          date: `2026-10-${String(10 + week).padStart(2, '0')}`,
          time: '10:00',
        })),
      },
      limits,
    );
    expect(capture.scheduleAdds).toEqual([
      { line: 2, child: null, cadence: 'weekly', date: '2026-10-10', time: '10:00', weeks: null },
    ]);
    expect(countRejectedScheduleAdds({ scheduleAdds: capture.scheduleAdds }, limits)).toBe(0);
  });

  it('counts the adds code refused so the reply that confirmed them is not sent', () => {
    const raw = {
      scheduleAdds: [
        { line: 1, cadence: 'once', date: '2026-10-10' },
        { line: 9, cadence: 'once', date: '2026-10-10' },
        { line: 2, cadence: 'weekly' },
      ],
    };
    expect(countRejectedScheduleAdds(raw, limits)).toBe(2);
    expect(countRejectedScheduleAdds(null, limits)).toBe(0);
    expect(countRejectedScheduleAdds({ reply: 'hi' }, limits)).toBe(0);
  });

  it('reads the title and day off a line Hale fetched', () => {
    expect(activityFromFindLine('Swim (ages 3-5) - Saturdays 10am')).toEqual({
      activity: 'Swim',
      day: 'Saturdays 10am',
    });
    expect(activityFromFindLine('EarlyON drop-in')).toEqual({
      activity: 'EarlyON drop-in',
      day: null,
    });
  });
});
