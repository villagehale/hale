import { describe, expect, it } from 'vitest';
import {
  type OpenQuestion,
  type OpenQuestionKind,
  type OpenQuestionSources,
  createOpenQuestionReader,
  latestAsked,
  newestSolicitedKind,
  soleOpenKind,
} from './open-questions';

/**
 * The bare-affirmative binding rules over the open-question list.
 *
 * The 2026-08-28 ads-week audit: an outbound ending "Reply YES ..." — an EXPLICIT
 * solicited-keyword ask — was answered with a bare YES minutes later, and the YES fell
 * to an older open question instead. A parent (or the founder) doing exactly what the
 * last message told them to do must land on that message's question.
 *
 * The precedence is deliberately narrow: it fires only when every open question's ask
 * time is KNOWN and the newest one is a solicited-keyword ask. Anything else — mixed
 * kinds with no solicited ask, an undated question in the list, a tie — keeps the
 * 2026-08-13 rule: nobody claims, the resolver reads or Hale asks.
 */

const T0 = new Date('2026-08-28T00:00:00.000Z');
const T1 = new Date('2026-08-28T01:00:00.000Z');

function question(kind: OpenQuestionKind, overrides: Partial<OpenQuestion> = {}): OpenQuestion {
  return {
    id: `${kind}-1`,
    kind,
    description: `an open ${kind} question`,
    subject: kind,
    answerable: { yes: true, no: true },
    askedAt: null,
    solicited: false,
    ...overrides,
  };
}

describe('newest-solicited precedence (ads-week audit, 2026-08-28)', () => {
  it('binds a bare YES to the newest ask when it printed "Reply YES ..."', () => {
    const questions = [
      question('activity_followup', { askedAt: T0 }),
      question('founder_welcome_offer', { askedAt: T1, solicited: true }),
    ];
    expect(newestSolicitedKind(questions)).toBe('founder_welcome_offer');
    expect(soleOpenKind(questions, 'founder_welcome_offer')).toBe(true);
    // The older question gains nothing: only the newest solicited ask wins.
    expect(soleOpenKind(questions, 'activity_followup')).toBe(false);
  });

  it('changes nothing when no ask was solicited — the 2026-08-13 rule stands (pin)', () => {
    const questions = [
      question('activity_followup', { askedAt: T0 }),
      question('checkup_offer', { askedAt: T1 }),
    ];
    expect(newestSolicitedKind(questions)).toBeNull();
    expect(soleOpenKind(questions, 'checkup_offer')).toBe(false);
    expect(soleOpenKind(questions, 'activity_followup')).toBe(false);
  });

  it('fails closed when any open question has no known ask time', () => {
    const questions = [
      question('approval'),
      question('founder_welcome_offer', { askedAt: T1, solicited: true }),
    ];
    // An approval's ask time is not threaded, so recency cannot be established — and a
    // bare YES near an open approval is exactly the coin flip the old priority rule
    // resolved wrongly. Nobody claims; the resolver or a clarifying sentence takes it.
    expect(newestSolicitedKind(questions)).toBeNull();
    expect(soleOpenKind(questions, 'founder_welcome_offer')).toBe(false);
  });

  it('fails closed on a tie at the top', () => {
    const questions = [
      question('plan_offer', { askedAt: T1, solicited: true }),
      question('checkup_offer', { askedAt: T1 }),
    ];
    expect(newestSolicitedKind(questions)).toBeNull();
  });

  it('an older solicited ask does not outrank a newer plain one', () => {
    const questions = [
      question('plan_offer', { askedAt: T0, solicited: true }),
      question('checkup_offer', { askedAt: T1 }),
    ];
    expect(newestSolicitedKind(questions)).toBeNull();
    expect(soleOpenKind(questions, 'plan_offer')).toBe(false);
  });

  it('a single open question still binds exactly as before (pin)', () => {
    const solo = [question('plan_offer', { askedAt: T0, solicited: true })];
    expect(soleOpenKind(solo, 'plan_offer')).toBe(true);
    expect(soleOpenKind([question('checkup_offer')], 'checkup_offer')).toBe(true);
    expect(soleOpenKind([], null)).toBe(true);
  });
});

/**
 * VIL-302 · the yes answers the ask the parent is replying to.
 *
 * 2026-08-20: Hale offered an introduction, later answered a search with an offer to add
 * the find, and the parent said yes. The yes landed on the introduction. The preference
 * below picks the newest ask; the router reads the whole open list first and narrows to
 * this subset only when that read is `ambiguous`.
 */
describe('latestAsked — the ask a bare reply answers (VIL-302)', () => {
  const T2 = new Date('2026-08-28T02:00:00.000Z');

  it('picks the newer of two standing offers', () => {
    const intro = question('intro_optin', { id: 'intro', askedAt: T0 });
    const search = question('email_alert_add', { id: 'search', askedAt: T1 });
    expect(latestAsked([intro, search], [])?.map((q) => q.id)).toEqual(['search']);
    // Order on the list must not matter: oldest-first selection would pick the intro.
    expect(latestAsked([search, intro], [])?.map((q) => q.id)).toEqual(['search']);
  });

  it('prefers nothing when the newest ask and an older one are both consequential', () => {
    const card = question('intro_proposal', { id: 'card', askedAt: T0 });
    const search = question('email_alert_add', { id: 'search', askedAt: T1 });
    expect(latestAsked([card, search], [])).toBeNull();
    expect(latestAsked([search, card], [])).toBeNull();
  });

  it('still prefers the newest when only one side of the gap is consequential', () => {
    const optIn = question('intro_optin', { id: 'opt-in', askedAt: T0 });
    const card = question('intro_proposal', { id: 'card', askedAt: T0 });
    const search = question('email_alert_add', { id: 'search', askedAt: T1 });
    const plan = question('plan_offer', { id: 'plan', askedAt: T1 });
    // Consequential newest, ordinary older.
    expect(latestAsked([optIn, search], [])?.map((q) => q.id)).toEqual(['search']);
    // Ordinary newest, consequential older.
    expect(latestAsked([card, plan], [])?.map((q) => q.id)).toEqual(['plan']);
  });

  it('keeps every ask that ties at the top, so the model can still say which', () => {
    const older = question('intro_optin', { id: 'intro', askedAt: T0 });
    const a = question('email_alert_add', { id: 'a', askedAt: T2 });
    const b = question('email_alert_add', { id: 'b', askedAt: T2 });
    expect(latestAsked([older, a, b], [])?.map((q) => q.id)).toEqual(['a', 'b']);
  });

  it('prefers nothing when recency cannot be established', () => {
    const draft = question('approval', { id: 'draft' });
    const search = question('email_alert_add', { id: 'search', askedAt: T1 });
    expect(latestAsked([draft, search], [])).toBeNull();
  });

  it('prefers nothing when there is nothing to prefer over', () => {
    const search = question('email_alert_add', { id: 'search', askedAt: T1 });
    expect(latestAsked([search], [])).toBeNull();
    expect(latestAsked([], [])).toBeNull();
    const twin = question('email_alert_add', { id: 'twin', askedAt: T1 });
    expect(latestAsked([search, twin], [])).toBeNull();
  });

  // The sign-up lane's asks are off this list. Hale's last text about one is ranked against
  // the open questions by the same rule, so the newest of them all is what a bare yes answers.
  it('narrows past an off-list ask Hale texted before the newest open question', () => {
    const intro = question('intro_optin', { id: 'intro', askedAt: T1 });
    const search = question('email_alert_add', { id: 'search', askedAt: T2 });
    expect(latestAsked([intro, search], [{ askedAt: T0 }])?.map((q) => q.id)).toEqual(['search']);
  });

  it('prefers no open question when an off-list ask was texted last, or at the same time', () => {
    const intro = question('intro_optin', { id: 'intro', askedAt: T0 });
    const search = question('email_alert_add', { id: 'search', askedAt: T1 });
    expect(latestAsked([intro, search], [{ askedAt: T2 }])).toBeNull();
    expect(latestAsked([intro, search], [{ askedAt: T1 }])).toBeNull();
  });

  it('prefers nothing when an off-list ask has no known time', () => {
    const intro = question('intro_optin', { id: 'intro', askedAt: T0 });
    const search = question('email_alert_add', { id: 'search', askedAt: T1 });
    expect(latestAsked([intro, search], [{ askedAt: null }])).toBeNull();
  });
});

describe('the intro asks carry their ask time (VIL-302)', () => {
  it('dates the opt-in and the proposal off their own rows', async () => {
    const reader = createOpenQuestionReader({
      pendingApprovals: async () => [],
      introOptInOpen: async () => ({ askedAt: T0 }),
      introProposal: async () => ({ id: 'proposal-1', askedAt: T1 }),
      planOffer: async () => null,
      checkupOffer: async () => null,
      founderWelcomeOffer: async () => null,
      activityPromise: async () => null,
      registrationReadiness: async () => null,
      coParentAssent: async () => null,
      emailAlertOffers: async () => [],
      eveningCheckIn: async () => null,
      activityFollowupAsk: async () => null,
      weekdayCare: async () => null,
      emptySaturday: async () => null,
      daycareFollowup: async () => null,
      forwardAddressRevoke: async () => null,
    });

    const questions = await reader.open({} as never, {
      familyId: 'fam-1',
      parentUserId: 'parent-1',
      now: T1,
    });

    const byKind = new Map(questions.map((q) => [q.kind, q]));
    expect(byKind.get('intro_optin')?.askedAt).toEqual(T0);
    expect(byKind.get('intro_proposal')).toMatchObject({ id: 'proposal-1', askedAt: T1 });
  });
});

describe('the reader stamps recency and solicitation from the owning rows', () => {
  it('carries askedAt off the commitment rows and marks the keyword-printing kinds', async () => {
    const reader = createOpenQuestionReader({
      pendingApprovals: async () => [],
      introOptInOpen: async () => null,
      introProposal: async () => null,
      planOffer: async () => ({ id: 'plan-1', summary: 'a plan', askedAt: T0 }),
      checkupOffer: async () => null,
      founderWelcomeOffer: async () => ({ id: 'offer-1', summary: 'a note', askedAt: T1 }),
      activityPromise: async () => ({ id: 'promise-1', summary: 'a promise', askedAt: T0 }),
      registrationReadiness: async () => null,
      coParentAssent: async () => null,
      emailAlertOffers: async () => [],
      eveningCheckIn: async () => null,
      activityFollowupAsk: async () => null,
      weekdayCare: async () => null,
      emptySaturday: async () => null,
      daycareFollowup: async () => null,
      forwardAddressRevoke: async () => null,
    });

    const questions = await reader.open({} as never, {
      familyId: 'fam-1',
      parentUserId: 'parent-1',
      now: T1,
    });

    const byKind = new Map(questions.map((q) => [q.kind, q]));
    // The plan offer asks in a sentence and stays solicited. The founder ping is
    // newer and model-written, so it is not solicited, and a newer plain ask
    // blocks the older solicited one.
    expect(byKind.get('plan_offer')).toMatchObject({ askedAt: T0, solicited: true });
    expect(byKind.get('founder_welcome_offer')).toMatchObject({ askedAt: T1, solicited: false });
    expect(byKind.get('activity_followup')).toMatchObject({ askedAt: T0, solicited: false });
    expect(newestSolicitedKind(questions)).toBeNull();
  });

  it('a coach offer of a reviewer-approved calendar add is that one question', async () => {
    const startsAt = '2026-10-31T19:00:00.000Z';
    const reader = createOpenQuestionReader({
      pendingApprovals: async () => [
        {
          actionId: 'a-1',
          actionType: 'calendar_add',
          reviewerApproved: true,
          occasion: { title: 'Trunk or Treat', startsAt },
        },
        {
          actionId: 'a-other',
          actionType: 'calendar_add',
          reviewerApproved: true,
          occasion: { title: 'Swim lessons', startsAt },
        },
      ],
      introOptInOpen: async () => null,
      introProposal: async () => null,
      planOffer: async () => null,
      checkupOffer: async () => null,
      founderWelcomeOffer: async () => null,
      activityPromise: async () => null,
      registrationReadiness: async () => null,
      coParentAssent: async () => null,
      emailAlertOffers: async () => [
        {
          id: 'offer-1',
          summary: 'An offer to put Trunk or Treat on your week',
          subject: 'putting Trunk or Treat on your week',
          askedAt: T0,
          title: 'Trunk or Treat',
          startsAt,
        },
      ],
      eveningCheckIn: async () => null,
      activityFollowupAsk: async () => null,
      weekdayCare: async () => null,
      emptySaturday: async () => null,
      daycareFollowup: async () => null,
      forwardAddressRevoke: async () => null,
    });

    const questions = await reader.open({} as never, {
      familyId: 'fam-1',
      parentUserId: 'parent-1',
      now: T1,
    });

    const approvals = questions.filter((question) => question.kind === 'approval');
    expect(approvals.map((question) => question.id)).toEqual(['a-other']);
    expect(questions.find((question) => question.id === 'offer-1')?.approvesActionId).toBe('a-1');
  });

  it('keeps a paired draft visible when the questions are read for the group', async () => {
    const startsAt = '2026-10-31T19:00:00.000Z';
    const reader = createOpenQuestionReader({
      pendingApprovals: async () => [
        {
          actionId: 'a-1',
          actionType: 'calendar_add',
          reviewerApproved: true,
          occasion: { title: 'Trunk or Treat', startsAt },
        },
      ],
      introOptInOpen: async () => null,
      introProposal: async () => null,
      planOffer: async () => null,
      checkupOffer: async () => null,
      founderWelcomeOffer: async () => null,
      activityPromise: async () => null,
      registrationReadiness: async () => null,
      coParentAssent: async () => null,
      emailAlertOffers: async () => [
        {
          id: 'offer-1',
          summary: 'An offer to put Trunk or Treat on your week',
          subject: 'putting Trunk or Treat on your week',
          askedAt: T0,
          title: 'Trunk or Treat',
          startsAt,
        },
      ],
      eveningCheckIn: async () => null,
      activityFollowupAsk: async () => null,
      weekdayCare: async () => null,
      emptySaturday: async () => null,
      daycareFollowup: async () => null,
      forwardAddressRevoke: async () => null,
    });

    const questions = await reader.open({} as never, {
      familyId: 'fam-1',
      parentUserId: 'parent-1',
      now: T1,
      surface: 'group',
    });

    expect(questions.filter((question) => question.kind === 'approval').map((q) => q.id)).toEqual([
      'a-1',
    ]);
  });

  it('does not list an unapproved add the offer already asked', async () => {
    const startsAt = '2026-10-31T19:00:00.000Z';
    const reader = createOpenQuestionReader({
      pendingApprovals: async () => [
        {
          actionId: 'a-1',
          actionType: 'calendar_add',
          reviewerApproved: false,
          occasion: { title: 'Trunk or Treat', startsAt },
        },
        {
          actionId: 'a-other',
          actionType: 'calendar_add',
          reviewerApproved: false,
          occasion: { title: 'Swim lessons', startsAt },
        },
      ],
      introOptInOpen: async () => null,
      introProposal: async () => null,
      planOffer: async () => null,
      checkupOffer: async () => null,
      founderWelcomeOffer: async () => null,
      activityPromise: async () => null,
      registrationReadiness: async () => null,
      coParentAssent: async () => null,
      emailAlertOffers: async () => [
        {
          id: 'offer-1',
          summary: 'An offer to put Trunk or Treat on your week',
          subject: 'putting Trunk or Treat on your week',
          askedAt: T0,
          title: 'Trunk or Treat',
          startsAt: '2026-10-31T19:01:00.000Z',
        },
      ],
      eveningCheckIn: async () => null,
      activityFollowupAsk: async () => null,
      weekdayCare: async () => null,
      emptySaturday: async () => null,
      daycareFollowup: async () => null,
      forwardAddressRevoke: async () => null,
    });

    const questions = await reader.open({} as never, {
      familyId: 'fam-1',
      parentUserId: 'parent-1',
      now: T1,
    });

    expect(questions.filter((question) => question.kind === 'approval').map((q) => q.id)).toEqual([
      'a-other',
    ]);
    const listed = questions.find((question) => question.id === 'offer-1');
    expect(listed?.approvesActionId).toBeUndefined();
    expect(listed?.declinesActionId).toBe('a-1');
  });

  it('keeps an afternoon add listed beside a morning offer of the same title', async () => {
    const reader = createOpenQuestionReader({
      pendingApprovals: async () => [
        {
          actionId: 'afternoon',
          actionType: 'calendar_add',
          reviewerApproved: false,
          occasion: { title: 'Gymnastics', startsAt: '2026-10-10T20:00:00.000Z' },
        },
      ],
      introOptInOpen: async () => null,
      introProposal: async () => null,
      planOffer: async () => null,
      checkupOffer: async () => null,
      founderWelcomeOffer: async () => null,
      activityPromise: async () => null,
      registrationReadiness: async () => null,
      coParentAssent: async () => null,
      emailAlertOffers: async () => [
        {
          id: 'offer-morning',
          summary: 'An offer to put Gymnastics on your week',
          subject: 'putting Gymnastics on your week',
          askedAt: T0,
          title: 'Gymnastics',
          startsAt: '2026-10-10T13:00:00.000Z',
        },
      ],
      eveningCheckIn: async () => null,
      activityFollowupAsk: async () => null,
      weekdayCare: async () => null,
      emptySaturday: async () => null,
      daycareFollowup: async () => null,
      forwardAddressRevoke: async () => null,
    });

    const questions = await reader.open({} as never, {
      familyId: 'fam-1',
      parentUserId: 'parent-1',
      now: T1,
    });

    expect(questions.filter((question) => question.kind === 'approval').map((q) => q.id)).toEqual([
      'afternoon',
    ]);
    expect(questions.find((question) => question.id === 'offer-morning')?.declinesActionId).toBe(
      undefined,
    );
  });

  it('pairs an offer with its draft by the clock alone, never by a UTC day', async () => {
    const reader = createOpenQuestionReader({
      pendingApprovals: async () => [
        {
          actionId: 'minute-off-next-utc-day',
          actionType: 'calendar_add',
          reviewerApproved: false,
          occasion: { title: 'Gymnastics', startsAt: '2026-11-01T00:00:30.000Z' },
        },
        {
          actionId: 'same-utc-day-hours-earlier',
          actionType: 'calendar_add',
          reviewerApproved: false,
          occasion: { title: 'Gymnastics', startsAt: '2026-10-31T17:00:00.000Z' },
        },
      ],
      introOptInOpen: async () => null,
      introProposal: async () => null,
      planOffer: async () => null,
      checkupOffer: async () => null,
      founderWelcomeOffer: async () => null,
      activityPromise: async () => null,
      registrationReadiness: async () => null,
      coParentAssent: async () => null,
      emailAlertOffers: async () => [
        {
          id: 'offer-late',
          summary: 'An offer to put Gymnastics on your week',
          subject: 'putting Gymnastics on your week',
          askedAt: T0,
          title: 'Gymnastics',
          startsAt: '2026-10-31T23:59:30.000Z',
        },
      ],
      eveningCheckIn: async () => null,
      activityFollowupAsk: async () => null,
      weekdayCare: async () => null,
      emptySaturday: async () => null,
      daycareFollowup: async () => null,
      forwardAddressRevoke: async () => null,
    });

    const questions = await reader.open({} as never, {
      familyId: 'fam-1',
      parentUserId: 'parent-1',
      now: T1,
    });

    expect(questions.filter((question) => question.kind === 'approval').map((q) => q.id)).toEqual([
      'same-utc-day-hours-earlier',
    ]);
    expect(questions.find((question) => question.id === 'offer-late')?.declinesActionIds).toEqual([
      'minute-off-next-utc-day',
    ]);
  });

  it('declines every private draft of the occasion and leaves the group-drafted one to the group', async () => {
    const startsAt = '2026-10-31T19:00:00.000Z';
    const reader = createOpenQuestionReader({
      pendingApprovals: async () => [
        {
          actionId: 'private',
          actionType: 'calendar_add',
          reviewerApproved: false,
          occasion: { title: 'Gymnastics', startsAt },
        },
        {
          actionId: 'private-2',
          actionType: 'calendar_add',
          reviewerApproved: false,
          occasion: { title: 'Gymnastics', startsAt: '2026-10-31T19:01:00.000Z' },
        },
        {
          actionId: 'group',
          actionType: 'calendar_add',
          reviewerApproved: false,
          occasion: { title: 'Gymnastics', startsAt },
          groupPlan: true,
        },
      ],
      introOptInOpen: async () => null,
      introProposal: async () => null,
      planOffer: async () => null,
      checkupOffer: async () => null,
      founderWelcomeOffer: async () => null,
      activityPromise: async () => null,
      registrationReadiness: async () => null,
      coParentAssent: async () => null,
      emailAlertOffers: async () => [
        {
          id: 'offer-1',
          summary: 'An offer to put Gymnastics on your week',
          subject: 'putting Gymnastics on your week',
          askedAt: T0,
          title: 'Gymnastics',
          startsAt,
        },
      ],
      eveningCheckIn: async () => null,
      activityFollowupAsk: async () => null,
      weekdayCare: async () => null,
      emptySaturday: async () => null,
      daycareFollowup: async () => null,
      forwardAddressRevoke: async () => null,
    });

    const questions = await reader.open({} as never, {
      familyId: 'fam-1',
      parentUserId: 'parent-1',
      now: T1,
    });

    // The group-drafted add is not listed on the private thread at all.
    expect(questions.filter((question) => question.kind === 'approval')).toEqual([]);
    expect(questions.find((question) => question.id === 'offer-1')?.declinesActionIds).toEqual([
      'private',
      'private-2',
    ]);
    expect(
      questions.find((question) => question.id === 'offer-1')?.approvesActionId,
    ).toBeUndefined();
  });
});

function calendarReader(approvals: unknown[], startsAt: string) {
  return createOpenQuestionReader({
    pendingApprovals: async () => approvals as never,
    introOptInOpen: async () => null,
    introProposal: async () => null,
    planOffer: async () => null,
    checkupOffer: async () => null,
    founderWelcomeOffer: async () => null,
    activityPromise: async () => null,
    registrationReadiness: async () => null,
    coParentAssent: async () => null,
    emailAlertOffers: async () => [
      {
        id: 'offer-1',
        summary: 'An offer to put Gymnastics on your week',
        subject: 'putting Gymnastics on your week',
        askedAt: T0,
        title: 'Gymnastics',
        startsAt,
      },
    ],
    eveningCheckIn: async () => null,
    activityFollowupAsk: async () => null,
    weekdayCare: async () => null,
    emptySaturday: async () => null,
    daycareFollowup: async () => null,
    forwardAddressRevoke: async () => null,
  });
}

describe('VIL-525 · group plan approval never leaks into private replies', () => {
  const startsAt = '2026-10-31T19:00:00.000Z';
  const approvals = [
    {
      actionId: 'group-approved',
      actionType: 'calendar_add',
      reviewerApproved: true,
      occasion: { title: 'Gymnastics', startsAt },
      groupPlan: true,
    },
    {
      actionId: 'private-approved',
      actionType: 'calendar_add',
      reviewerApproved: true,
      occasion: { title: 'Gymnastics', startsAt },
    },
  ];

  it('a private YES approves only the private draft; the group draft is untouched', async () => {
    const questions = await calendarReader(approvals, startsAt).open({} as never, {
      familyId: 'fam-1',
      parentUserId: 'parent-1',
      now: T1,
    });
    const offer = questions.find((question) => question.id === 'offer-1');
    expect(offer?.approvesActionId).toBe('private-approved');
    expect(offer?.declinesActionIds ?? []).not.toContain('group-approved');
    expect(questions.some((question) => question.id === 'group-approved')).toBe(false);
    expect(questions.filter((question) => question.kind === 'approval')).toEqual([]);
  });

  it('the group thread still lists the group-started draft (its own list is unchanged)', async () => {
    const questions = await calendarReader(approvals, startsAt).open({} as never, {
      familyId: 'fam-1',
      parentUserId: 'parent-1',
      now: T1,
      surface: 'group',
    });
    const listed = questions.filter((question) => question.kind === 'approval').map((q) => q.id);
    expect(listed).toContain('group-approved');
    expect(
      questions.find((question) => question.id === 'offer-1')?.approvesActionId,
    ).toBeUndefined();
  });

  it('with only the group draft, the private thread has nothing to approve', async () => {
    const questions = await calendarReader([approvals[0]], startsAt).open({} as never, {
      familyId: 'fam-1',
      parentUserId: 'parent-1',
      now: T1,
    });
    expect(
      questions.find((question) => question.id === 'offer-1')?.approvesActionId,
    ).toBeUndefined();
    expect(questions.some((question) => question.id === 'group-approved')).toBe(false);
  });
});

/**
 * VIL-338 · the readiness question, and the one property that makes it safe to list.
 *
 * Listing a kind changes the ambiguity calculus for EVERY bare YES while it is open —
 * that is what `soleOpenKind` does — so the readiness question is open only while its
 * ask is Hale's LAST WORD (prepare-reply.ts owns that read). These cases pin what the
 * list does with it once the source says it is open, in both directions.
 */
describe('the registration-readiness question on the open list', () => {
  it('lets a bare YES through while it is the only thing open (positive control)', () => {
    const questions = [question('registration_readiness', { askedAt: T0, solicited: true })];

    expect(soleOpenKind(questions, 'registration_readiness')).toBe(true);
  });

  it('makes a bare YES ambiguous for every other kind while it is open', () => {
    const questions = [
      question('approval'),
      question('registration_readiness', { askedAt: T0, solicited: true }),
    ];

    // An approval carries no ask time, so recency cannot be established and nobody
    // claims: the readiness ask does not hand the registration handler a YES that was
    // just as likely meant for the drafted action.
    expect(soleOpenKind(questions, 'approval')).toBe(false);
    expect(soleOpenKind(questions, 'registration_readiness')).toBe(false);
  });

  it('wins recency over an older plan offer, and loses it to a newer one', () => {
    const older = question('plan_offer', { askedAt: T0, solicited: true });
    const reask = question('registration_readiness', { askedAt: T1, solicited: true });

    expect(newestSolicitedKind([older, reask])).toBe('registration_readiness');
    expect(
      newestSolicitedKind([
        question('registration_readiness', { askedAt: T0, solicited: true }),
        question('plan_offer', { askedAt: T1, solicited: true }),
      ]),
    ).toBe('plan_offer');
  });

  it('is read off its own source, dated by the ask row and marked solicited', async () => {
    const reader = createOpenQuestionReader({
      pendingApprovals: async () => [],
      introOptInOpen: async () => null,
      introProposal: async () => null,
      planOffer: async () => null,
      checkupOffer: async () => null,
      founderWelcomeOffer: async () => null,
      activityPromise: async () => null,
      registrationReadiness: async () => ({
        id: 'sequence-1',
        summary: 'Getting set up on the portal before the registration morning',
        askedAt: T1,
      }),
      coParentAssent: async () => null,
      emailAlertOffers: async () => [],
      eveningCheckIn: async () => null,
      activityFollowupAsk: async () => null,
      weekdayCare: async () => null,
      emptySaturday: async () => null,
      daycareFollowup: async () => null,
      forwardAddressRevoke: async () => null,
    });

    const questions = await reader.open({} as never, {
      familyId: 'fam-1',
      parentUserId: 'parent-1',
      now: T1,
    });

    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({
      id: 'sequence-1',
      kind: 'registration_readiness',
      subject: 'getting set up for the registration morning',
      // The leg asks whether to record that the setup is done, and BOTH
      // polarities have a writer — a NO is a fact this feature records, not a lapse.
      answerable: { yes: true, no: true },
      askedAt: T1,
      solicited: true,
    });
  });

  it('is absent from the list when its source says nothing is open (negative control)', async () => {
    const reader = createOpenQuestionReader({
      pendingApprovals: async () => [],
      introOptInOpen: async () => null,
      introProposal: async () => null,
      planOffer: async () => null,
      checkupOffer: async () => null,
      founderWelcomeOffer: async () => null,
      activityPromise: async () => null,
      registrationReadiness: async () => null,
      coParentAssent: async () => null,
      emailAlertOffers: async () => [],
      eveningCheckIn: async () => null,
      activityFollowupAsk: async () => null,
      weekdayCare: async () => null,
      emptySaturday: async () => null,
      daycareFollowup: async () => null,
      forwardAddressRevoke: async () => null,
    });

    const questions = await reader.open({} as never, {
      familyId: 'fam-1',
      parentUserId: 'parent-1',
      now: T1,
    });

    expect(questions).toEqual([]);
  });
});

/**
 * VIL-352 round 6 · the forwarding-address revoke confirm (D17).
 *
 * The one kind on this list whose YES DESTROYS a credential, and the reason it is here at
 * all: five rounds of regex could not tell "should I turn off my forwarding address?"
 * from an instruction, so the turn-off half stopped acting and started asking. What the
 * list has to get right is the arbitration — a revoke must never be claimed off a bare
 * word that could just as easily have been meant for something else.
 */
describe('the forwarding-address revoke confirm on the open list', () => {
  it('lets a bare YES through while it is the only thing open (positive control)', () => {
    const solo = [question('forward_address_revoke', { askedAt: T0, solicited: true })];

    expect(soleOpenKind(solo, 'forward_address_revoke')).toBe(true);
  });

  it('makes a bare YES ambiguous for every other kind while it is open', () => {
    const questions = [
      question('approval'),
      question('forward_address_revoke', { askedAt: T0, solicited: true }),
    ];

    expect(soleOpenKind(questions, 'approval')).toBe(false);
    expect(soleOpenKind(questions, 'forward_address_revoke')).toBe(false);
  });

  /**
   * THE HELPER SAYS YES HERE AND THE HANDLER STILL SAYS NO, and that gap is deliberate
   * rather than a bug this test enshrines. `newestSolicitedKind` exists so a parent doing
   * exactly what the last message told them to do lands on that message's question — a
   * good rule for an offer, and not good enough for a revoke, which a parent cannot undo
   * by saying "no thanks" to the next text. So the handler requires EVERY open question
   * to be this one, and forward-revoke.pglite.test.ts drives that through the real chain.
   */
  it('wins recency over an older solicited ask, which is exactly why the handler is stricter', () => {
    const questions = [
      question('email_alert_add', { askedAt: T0, solicited: true }),
      question('forward_address_revoke', { askedAt: T1, solicited: true }),
    ];

    expect(newestSolicitedKind(questions)).toBe('forward_address_revoke');
    expect(questions.every((each) => each.kind === 'forward_address_revoke')).toBe(false);
  });

  it('is read off its own source, dated by the ask row and marked solicited', async () => {
    const reader = createOpenQuestionReader({
      activityFollowupAsk: async () => null,
      weekdayCare: async () => null,
      emptySaturday: async () => null,
      daycareFollowup: async () => null,
      pendingApprovals: async () => [],
      introOptInOpen: async () => null,
      introProposal: async () => null,
      planOffer: async () => null,
      checkupOffer: async () => null,
      founderWelcomeOffer: async () => null,
      activityPromise: async () => null,
      registrationReadiness: async () => null,
      coParentAssent: async () => null,
      emailAlertOffers: async () => [],
      eveningCheckIn: async () => null,
      forwardAddressRevoke: async () => ({ id: 'ask-1', askedAt: T1 }),
    });

    const questions = await reader.open({} as never, {
      familyId: 'fam-1',
      parentUserId: 'parent-1',
      now: T1,
    });

    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({
      id: 'ask-1',
      kind: 'forward_address_revoke',
      subject: 'turning off your forwarding address',
      answerable: { yes: true, no: true },
      askedAt: T1,
      solicited: false,
    });
    // Rule #1: the description goes to a model, and it carries no address and no token.
    expect(questions[0]?.description).not.toMatch(/hale\+|@/);
  });
});

describe('the weekday-care ask, described to the resolver', () => {
  it('VIL-685 · says the winter-break dates ask is about the break, not weekday cover', async () => {
    const reader = createOpenQuestionReader({
      activityFollowupAsk: async () => null,
      weekdayCare: async () => ({ id: 'ask-2', askedAt: T1, scope: 'break_dates' as const }),
      emptySaturday: async () => null,
      daycareFollowup: async () => null,
      pendingApprovals: async () => [],
      introOptInOpen: async () => null,
      introProposal: async () => null,
      planOffer: async () => null,
      checkupOffer: async () => null,
      founderWelcomeOffer: async () => null,
      activityPromise: async () => null,
      registrationReadiness: async () => null,
      coParentAssent: async () => null,
      emailAlertOffers: async () => [],
      eveningCheckIn: async () => null,
      forwardAddressRevoke: async () => null,
    });

    const [only, ...rest] = await reader.open({} as never, {
      familyId: 'fam-1',
      parentUserId: 'parent-1',
      now: T1,
    });

    expect(rest).toEqual([]);
    expect(only).toMatchObject({ id: 'ask-2', kind: 'weekday_care' });
    expect(only?.description).toBe("When this household's winter break starts and ends");
  });
});

describe('a stalled reader (VIL-400)', () => {
  function sources(overrides: Partial<OpenQuestionSources> = {}): OpenQuestionSources {
    return {
      pendingApprovals: async () => [],
      introOptInOpen: async () => null,
      introProposal: async () => null,
      planOffer: async () => ({ id: 'plan-1', summary: 'a plan', askedAt: T0 }),
      checkupOffer: async () => null,
      founderWelcomeOffer: async () => null,
      activityPromise: async () => null,
      registrationReadiness: async () => null,
      coParentAssent: async () => null,
      emailAlertOffers: async () => [],
      eveningCheckIn: async () => null,
      activityFollowupAsk: async () => null,
      weekdayCare: async () => null,
      emptySaturday: async () => null,
      daycareFollowup: async () => null,
      forwardAddressRevoke: async () => null,
      ...overrides,
    };
  }

  const input = { familyId: 'fam-1', parentUserId: 'parent-1', now: T1 };

  it('treats one stalled reader as not open and keeps the others', async () => {
    const timedOut: string[] = [];
    const reader = createOpenQuestionReader(
      sources({
        eveningCheckIn: () => new Promise(() => null),
      }),
      {
        timeoutMs: 30,
        onReaderTimeout: ({ reader: name }) => {
          timedOut.push(name);
        },
      },
    );

    const questions = await reader.open({} as never, input);

    expect(timedOut).toEqual(['eveningCheckIn']);
    expect(questions.map((q) => q.kind)).toEqual(['plan_offer']);
  });

  it('a question whose read stalled is open again on the next turn', async () => {
    let stalled = true;
    const offer = { id: 'offer-1', summary: 'an offer', subject: 'it', askedAt: T0 };
    const reader = createOpenQuestionReader(
      sources({
        planOffer: async () => null,
        emailAlertOffers: () => (stalled ? new Promise(() => null) : Promise.resolve([offer])),
      }),
      { timeoutMs: 30 },
    );

    expect(await reader.open({} as never, input)).toEqual([]);
    stalled = false;
    const [question] = await reader.open({} as never, input);

    expect(question).toMatchObject({ id: 'offer-1', kind: 'email_alert_add', askedAt: T0 });
  });

  describe('with the pool', () => {
    /** Every reader waits its turn at a gate the test opens, so what runs at once is seen. */
    function gated(overrides: Partial<OpenQuestionSources> = {}) {
      const running = new Set<string>();
      const started: string[] = [];
      let most = 0;
      let open: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const base = sources();
      const all = Object.fromEntries(
        Object.keys(base).map((name) => [
          name,
          async () => {
            started.push(name);
            running.add(name);
            most = Math.max(most, running.size);
            await gate;
            running.delete(name);
            return name === 'pendingApprovals' || name === 'emailAlertOffers' ? [] : null;
          },
        ]),
      ) as unknown as OpenQuestionSources;
      return { all: { ...all, ...overrides }, started, open: () => open(), most: () => most };
    }
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

    it('reads every question on at most six connections', async () => {
      const readers = gated();
      const reading = createOpenQuestionReader(readers.all, { timeoutMs: 2_000 }).open(
        {} as never,
        input,
      );
      await settle();
      expect(readers.started).toHaveLength(6);

      readers.open();
      expect(await reading).toEqual([]);
      expect(readers.started.sort()).toEqual(Object.keys(sources()).sort());
      expect(readers.most()).toBe(6);
    });

    it('a stalled reader holds one of them, and the rest read every other question', async () => {
      const readers = gated({ introOptInOpen: () => new Promise(() => null) });
      readers.open();
      const timedOut: string[] = [];
      const reading = createOpenQuestionReader(readers.all, {
        timeoutMs: 400,
        onReaderTimeout: ({ reader }) => {
          timedOut.push(reader);
        },
      }).open({} as never, input);
      await settle();
      expect(readers.started).toHaveLength(Object.keys(sources()).length - 1);

      await reading;
      expect(timedOut).toEqual(['introOptIn']);
    });

    it('a reader that fails still fails the turn, after the others have settled', async () => {
      const readers = gated({
        weekdayCare: async () => {
          throw new Error('db down');
        },
      });
      readers.open();
      await expect(
        createOpenQuestionReader(readers.all, { timeoutMs: 2_000 }).open({} as never, input),
      ).rejects.toThrow('db down');
      expect(readers.started).toHaveLength(Object.keys(sources()).length - 1);
    });
  });

  it('still throws when a reader fails', async () => {
    const reader = createOpenQuestionReader(
      sources({
        pendingApprovals: async () => {
          throw new Error('db down');
        },
      }),
      { timeoutMs: 200 },
    );

    await expect(reader.open({} as never, input)).rejects.toThrow('db down');
  });

  it('runs one at a time on a transaction connection', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const slow = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      return null;
    };
    const reader = createOpenQuestionReader(
      sources({
        planOffer: slow,
        eveningCheckIn: slow,
      }),
      { timeoutMs: 500 },
    );

    await reader.open({ rollback() {} } as never, input);

    expect(maxInFlight).toBe(1);
  });
});
