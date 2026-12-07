import { describe, expect, it } from 'vitest';
import { signupApprovalAskViolations } from './approval-ask';
import type { SignupApprovalAskFacts } from './approval-ask';

const ASK: SignupApprovalAskFacts = {
  moment: 'ask',
  childFirstName: 'Maya',
  activityLabel: 'Saturday swim',
  sessions: [
    {
      label: 'Sat 9am',
      startsAt: '2026-12-13T14:00:00.000Z',
      endsAt: '2026-12-13T15:00:00.000Z',
      priceCents: 8500,
      full: false,
    },
  ],
  shownPriceCents: 8500,
  registrationUrl: 'https://riverdale.example/swim',
  language: 'en',
  waitlist: false,
};

const ok = [
  'I can sign Maya up for Saturday swim, Sat 9am.',
  "It's $85, and you'd pay them. I won't.",
];

describe('signup approval ask gate', () => {
  it('accepts a draft that names the child, the session, and the price, with no link', () => {
    expect(signupApprovalAskViolations({ bubbles: ok, attachLink: true }, ASK)).toEqual([]);
  });

  it('rejects a draft that drops the child, the session, or the price', () => {
    expect(
      signupApprovalAskViolations(
        { bubbles: ['Saturday swim, Sat 9am.', "It's $85 and you'd pay them."], attachLink: true },
        ASK,
      ),
    ).toContain('missing the child');
    expect(
      signupApprovalAskViolations(
        { bubbles: ['I can sign Maya up.', "It's $85 and you'd pay them."], attachLink: true },
        ASK,
      ),
    ).toContain('missing the session');
    expect(
      signupApprovalAskViolations(
        {
          bubbles: ['I can sign Maya up for Sat 9am.', "You'd pay them, I won't."],
          attachLink: true,
        },
        ASK,
      ),
    ).toContain('missing the price');
  });

  it('rejects a link inside a bubble and an opt-out footer', () => {
    expect(
      signupApprovalAskViolations(
        {
          bubbles: ['I can sign Maya up for Sat 9am.', 'https://riverdale.example/swim is $85.'],
          attachLink: true,
        },
        ASK,
      ),
    ).toContain('contains a link');
    expect(
      signupApprovalAskViolations({ bubbles: [...ok, 'Reply STOP'], attachLink: true }, ASK),
    ).toContain('opt-out footer');
  });

  it('a price change must restate the new price', () => {
    const session = {
      label: 'Sat 9am',
      startsAt: '2026-12-13T14:00:00.000Z',
      endsAt: '2026-12-13T15:00:00.000Z',
      priceCents: 13500,
      full: false,
    };
    const facts: SignupApprovalAskFacts = {
      ...ASK,
      moment: 'price_change',
      shownPriceCents: 13500,
      sessions: [session],
    };
    expect(
      signupApprovalAskViolations(
        {
          bubbles: [
            'The page now shows $135 for Maya, Sat 9am.',
            "You'd pay that. Want me to submit it?",
          ],
          attachLink: true,
        },
        facts,
      ),
    ).toEqual([]);
    expect(
      signupApprovalAskViolations(
        { bubbles: ['Still Maya, Sat 9am, at $85.', 'Should I go ahead?'], attachLink: true },
        facts,
      ),
    ).toContain('missing the new price');
  });

  it('accepts a Chinese and an Arabic draft that keep the name, the session, and the digits', () => {
    expect(
      signupApprovalAskViolations(
        {
          bubbles: ['我可以给 Maya 报周六游泳，Sat 9am。', '85 元，你在他们的网站付，我不收。'],
          attachLink: true,
        },
        { ...ASK, language: 'zh' },
      ),
    ).toEqual([]);
    expect(
      signupApprovalAskViolations(
        {
          bubbles: ['أقدر أسجّل Maya في Sat 9am.', '85، وأنت تدفع لهم، مو أنا.'],
          attachLink: true,
        },
        { ...ASK, language: 'ar' },
      ),
    ).toEqual([]);
  });

  it('accepts a draft that names only the session Hale chose', () => {
    const sessions = [
      {
        label: 'Tiny Tumble',
        startsAt: '2026-12-07T21:00:00.000Z',
        endsAt: '2026-12-07T22:00:00.000Z',
        priceCents: 4500,
        full: false,
      },
      {
        label: 'Saturday Tumble',
        startsAt: '2026-12-12T14:00:00.000Z',
        endsAt: '2026-12-12T15:00:00.000Z',
        priceCents: 6000,
        full: false,
      },
      {
        label: 'Big Tumble',
        startsAt: '2026-12-12T16:00:00.000Z',
        endsAt: '2026-12-12T17:00:00.000Z',
        priceCents: 8000,
        full: false,
      },
    ];
    const named = {
      bubbles: [
        'I can sign Maya up for Saturday Tumble.',
        "It's $60, and you'd pay them. I'll accept the site's terms for you.",
      ],
      attachLink: true,
    };
    expect(
      signupApprovalAskViolations(named, {
        ...ASK,
        activityLabel: 'Tumble',
        sessions,
        shownPriceCents: null,
        chosenSessionLabel: 'Saturday Tumble',
        acceptsSiteTerms: true,
      }),
    ).toEqual([]);
    expect(
      signupApprovalAskViolations(named, {
        ...ASK,
        activityLabel: 'Tumble',
        sessions,
        shownPriceCents: null,
      }),
    ).toContain('missing a choice');
  });
});
