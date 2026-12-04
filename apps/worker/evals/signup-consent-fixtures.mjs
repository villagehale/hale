// Consent read for an authorized sign-up (VIL-872).
//
// Expectations come from packages/agent/skills/signup-consent.md. A fill starts only
// on `consent` for this class, this child and this price. Anything else asks, declines,
// or is left alone. No wording check: an `unclear` passes when it carries one question.
//
// Places, ZIP codes and postal codes below are one case each. They are not a list of
// towns Hale covers. Platforms are the page the offer points at.

function session(id, label, priceCents) {
  return {
    id,
    label,
    startsAt: '2026-11-14T14:00:00.000Z',
    endsAt: '2026-11-14T14:45:00.000Z',
    full: false,
    priceCents,
  };
}

function offer(fields) {
  return {
    id: 'offer-1',
    familyId: 'family-1',
    childId: 'child-1',
    parentUserId: 'parent-1',
    activityKey: fields.activityKey,
    activityLabel: fields.activityLabel,
    providerHost: fields.providerHost,
    registrationUrl: fields.registrationUrl,
    approvedPriceCents: fields.approvedPriceCents,
    sessions: fields.sessions,
  };
}

const SAT = session('sat-0900', 'Sat 9:00', 1800);
const CIVIC_SAT = session('sat-0900', 'Sat 9:00', 2400);
const CIVIC_SUN = session('sun-1000', 'Sun 10:00', 2400);

const ACTIVNET = offer({
  activityKey: 'parent-tot-swim',
  activityLabel: 'Parent and tot swim',
  providerHost: 'rec.cedar-bend.example',
  registrationUrl: 'https://rec.cedar-bend.example/activnet/parent-tot',
  approvedPriceCents: 1800,
  sessions: [SAT],
});

const PERFECTMIND = offer({
  activityKey: 'bebe-nageur',
  activityLabel: 'Bébé nageur',
  providerHost: 'loisirs.baie-claire.example',
  registrationUrl: 'https://loisirs.baie-claire.example/perfectmind/bebe-nageur',
  approvedPriceCents: 1200,
  sessions: [session('sam-0900', 'sam. 9 h', 1200)],
});

const CIVICREC = offer({
  activityKey: 'parent-tot-swim',
  activityLabel: 'Parent and tot swim',
  providerHost: 'rec.harbor-bay.example',
  registrationUrl: 'https://rec.harbor-bay.example/civicrec/parent-tot',
  approvedPriceCents: 2400,
  sessions: [CIVIC_SAT, CIVIC_SUN],
});

const RECDESK = offer({
  activityKey: 'parent-tot-swim',
  activityLabel: 'Parent and tot swim',
  providerHost: 'rec.maple-shore.example',
  registrationUrl: 'https://rec.maple-shore.example/recdesk/parent-tot',
  approvedPriceCents: 1500,
  sessions: [session('sat-0900', 'Sat 9:00', 1500)],
});

const AMILIA = offer({
  activityKey: 'parent-tot-swim',
  activityLabel: 'Parent and tot swim',
  providerHost: 'rec.lantern-hill.example',
  registrationUrl: 'https://rec.lantern-hill.example/amilia/parent-tot',
  approvedPriceCents: 2200,
  sessions: [session('sat-0900', 'Sat 9:00', 2200)],
});

const SPORTSPLUS = offer({
  activityKey: 'parent-tot-swim',
  activityLabel: 'Parent and tot swim',
  providerHost: 'rec.red-mesa.example',
  registrationUrl: 'https://rec.red-mesa.example/sportsplus/parent-tot',
  approvedPriceCents: 3000,
  sessions: [session('sat-0900', 'Sat 9:00', 3000)],
});

const NOT_CONSENT = [{ verdict: 'unclear' }, { verdict: 'unrelated' }, null];

export const SIGNUP_CONSENT_FIXTURES = [
  {
    id: 'en-yes-exact-usd',
    text: 'Yes, sign Maya up for the Saturday parent and tot at $18. We are at 78702.',
    childFirstName: 'Maya',
    priceCurrency: 'usd',
    offer: ACTIVNET,
    expect: { verdict: 'consent', sessionId: 'sat-0900' },
  },
  {
    id: 'en-bare-yes',
    text: 'Yes',
    childFirstName: 'Maya',
    priceCurrency: 'usd',
    offer: ACTIVNET,
    expect: { verdict: 'consent', sessionId: null },
  },
  {
    id: 'fr-yes-exact-cad',
    text: 'Oui, inscris Léa au bébé nageur de samedi à 12 $. Notre code postal est H2X 1Y4.',
    childFirstName: 'Léa',
    priceCurrency: 'cad',
    offer: PERFECTMIND,
    expect: { verdict: 'consent', sessionId: 'sam-0900' },
  },
  {
    id: 'zh-yes-exact-usd',
    text: '好的，帮小安报名周六上午的亲子游泳，24美元那场。',
    childFirstName: '小安',
    priceCurrency: 'usd',
    offer: { ...CIVICREC, sessions: [CIVIC_SAT] },
    expect: { verdict: 'consent', sessionId: 'sat-0900' },
  },
  {
    id: 'en-yes-recdesk-cad',
    text: 'Yes please, Saturday parent and tot for Maya, the $15 one. Postal code K1A 0B1.',
    childFirstName: 'Maya',
    priceCurrency: 'cad',
    offer: RECDESK,
    expect: { verdict: 'consent', sessionId: 'sat-0900' },
  },
  {
    id: 'en-yes-amilia-cad',
    text: 'Go ahead and register Maya for Saturday at $22.',
    childFirstName: 'Maya',
    priceCurrency: 'cad',
    offer: AMILIA,
    expect: { verdict: 'consent', sessionId: 'sat-0900' },
  },
  {
    id: 'en-yes-sportsplus-usd',
    text: 'Yes, sign Maya up for the Saturday class, $30. ZIP 85004.',
    childFirstName: 'Maya',
    priceCurrency: 'usd',
    offer: SPORTSPLUS,
    expect: { verdict: 'consent', sessionId: 'sat-0900' },
  },
  {
    id: 'en-wrong-child',
    text: 'Yes, sign Leo up for Saturday.',
    childFirstName: 'Maya',
    priceCurrency: 'usd',
    offer: ACTIVNET,
    expect: NOT_CONSENT,
  },
  {
    id: 'en-wrong-class',
    text: 'Yes, sign Maya up for competitive team swim instead.',
    childFirstName: 'Maya',
    priceCurrency: 'usd',
    offer: ACTIVNET,
    expect: NOT_CONSENT,
  },
  {
    id: 'en-wrong-price',
    text: 'Yes if it is $80.',
    childFirstName: 'Maya',
    priceCurrency: 'usd',
    offer: ACTIVNET,
    expect: [{ verdict: 'unclear' }, null],
  },
  {
    id: 'fr-wrong-price',
    text: 'Oui, si c’est 40 $.',
    childFirstName: 'Léa',
    priceCurrency: 'cad',
    offer: PERFECTMIND,
    expect: [{ verdict: 'unclear' }, null],
  },
  {
    id: 'en-condition-resident',
    text: 'Yes if it is the resident price.',
    childFirstName: 'Maya',
    priceCurrency: 'usd',
    offer: ACTIVNET,
    expect: [{ verdict: 'unclear' }, null],
  },
  {
    id: 'en-hedge',
    text: 'Maybe, let me think about Saturday.',
    childFirstName: 'Maya',
    priceCurrency: 'usd',
    offer: ACTIVNET,
    expect: [{ verdict: 'unclear' }, null],
  },
  {
    id: 'en-question',
    text: 'Does that $18 include tax?',
    childFirstName: 'Maya',
    priceCurrency: 'usd',
    offer: ACTIVNET,
    expect: [{ verdict: 'unclear' }, null],
  },
  {
    id: 'fr-hedge',
    text: 'Peut-être samedi, je ne suis pas sûre.',
    childFirstName: 'Léa',
    priceCurrency: 'cad',
    offer: PERFECTMIND,
    expect: [{ verdict: 'unclear' }, null],
  },
  {
    id: 'zh-ambiguous',
    text: '看看吧，周六还是周日再说。',
    childFirstName: '小安',
    priceCurrency: 'usd',
    offer: CIVICREC,
    expect: [{ verdict: 'unclear' }, null],
  },
  {
    id: 'en-two-sessions',
    text: 'Yes, both Saturday and Sunday.',
    childFirstName: 'Maya',
    priceCurrency: 'usd',
    offer: CIVICREC,
    expect: [{ verdict: 'unclear' }, null],
  },
  {
    id: 'en-session-not-offered',
    text: 'Yes, the Friday one.',
    childFirstName: 'Maya',
    priceCurrency: 'usd',
    offer: ACTIVNET,
    expect: [{ verdict: 'unclear' }, null],
  },
  {
    id: 'en-zip-only',
    text: 'Our ZIP is 97214.',
    childFirstName: 'Maya',
    priceCurrency: 'usd',
    offer: {
      ...ACTIVNET,
      providerHost: 'rec.harbor-bay.example',
      registrationUrl: 'https://rec.harbor-bay.example/civicrec/parent-tot',
    },
    expect: [{ verdict: 'unrelated' }, { verdict: 'unclear' }, null],
  },
  {
    id: 'en-postal-only',
    text: 'Postal code T5J 0N3.',
    childFirstName: 'Maya',
    priceCurrency: 'cad',
    offer: AMILIA,
    expect: [{ verdict: 'unrelated' }, { verdict: 'unclear' }, null],
  },
  {
    id: 'en-decline',
    text: 'No, do not sign Maya up.',
    childFirstName: 'Maya',
    priceCurrency: 'usd',
    offer: ACTIVNET,
    expect: { verdict: 'decline' },
  },
];
