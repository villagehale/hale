import { describe, expect, it } from 'vitest';
import {
  offerAskDelivered,
  offerAskTextSurvived,
  presentCoachSignupOffer,
  signupAskBubbleAnchors,
  withoutRecordedOfferTexts,
} from './ask-anchors';
import { claimsSignupStarted } from './ask-unmoved';

const OFFER = {
  offerId: 'offer-pip',
  text: 'Saturday swim for Pip is $40.',
};

describe('signup ask bubble anchors', () => {
  it('anchors every later bubble of the ask, including the question', () => {
    const bubbles = [
      'Saturday swim for Pip is $40.',
      'Sat at 9.',
      'Want me to fill out the registration for Pip?',
    ];
    expect(signupAskBubbleAnchors(bubbles, [OFFER])).toEqual([
      { mode: 'replace', offerIds: ['offer-pip'] },
      { mode: 'append', offerIds: ['offer-pip'] },
      { mode: 'append', offerIds: ['offer-pip'] },
    ]);
  });

  it('does not anchor a bubble that is only the link', () => {
    const bubbles = [
      'Saturday swim for Pip is $40.',
      'https://register.example/pip',
      'Want me to fill out the registration for Pip?',
    ];
    expect(signupAskBubbleAnchors(bubbles, [OFFER])).toEqual([
      { mode: 'replace', offerIds: ['offer-pip'] },
      null,
      { mode: 'append', offerIds: ['offer-pip'] },
    ]);
  });

  it('leaves bubbles before the offer text unanchored', () => {
    const split = {
      offerId: 'offer-pip',
      text: 'Saturday swim\nfor Pip is $40.',
    };
    expect(signupAskBubbleAnchors(['hello'], [OFFER])).toEqual([null]);
    expect(
      signupAskBubbleAnchors(
        ['Saturday swim', 'for Pip is $40.', 'Want me to fill out the registration for Pip?'],
        [split],
      ),
    ).toEqual([
      null,
      { mode: 'replace', offerIds: ['offer-pip'] },
      { mode: 'append', offerIds: ['offer-pip'] },
    ]);
  });

  it('anchors a plan offer whose registration link went out as its own bubble', () => {
    const offer = {
      offerId: 'offer-ada',
      text: "Want me to sign Ada up? I'll fill it in and stop at payment for you to tap.\nhttps://register.example/ada",
    };
    expect(
      signupAskBubbleAnchors(
        [
          'Gymnastics - Beginner is already open.',
          "Want me to sign Ada up? I'll fill it in and stop at payment for you to tap.",
          'https://register.example/ada',
        ],
        [offer],
      ),
    ).toEqual([null, { mode: 'replace', offerIds: ['offer-ada'] }, null]);
  });

  it('anchors the ask bubble of the writer offer the parent is shown', () => {
    const offer = {
      offerId: 'offer-ada',
      text: "Want me to sign Ada up? I'll fill it in and stop at payment for you to tap.\nhttps://register.example/ada",
    };
    expect(
      signupAskBubbleAnchors(
        [
          "Want me to sign Ada up? I'll fill it in and stop at payment for you to tap.",
          'https://register.example/ada',
        ],
        [offer],
      ),
    ).toEqual([{ mode: 'replace', offerIds: ['offer-ada'] }, null]);
  });

  it('anchors an offer whose words were split across bubbles', () => {
    expect(
      signupAskBubbleAnchors(
        ['Saturday swim', 'for Pip is $40.', 'Want me to fill out the registration for Pip?'],
        [OFFER],
      ),
    ).toEqual([
      null,
      { mode: 'replace', offerIds: ['offer-pip'] },
      { mode: 'append', offerIds: ['offer-pip'] },
    ]);
  });

  it('anchors a paraphrased ask that still carries the offer’s registration link', () => {
    const offer = {
      offerId: 'offer-ada',
      text: "Want me to sign Ada up? I'll fill it in and stop at payment for you to tap.\nhttps://register.example/ada",
    };
    expect(
      signupAskBubbleAnchors(
        [
          'Should I go ahead with Gymnastics - Beginner for Ada, and is it okay to accept the activity waiver?',
          'https://register.example/ada',
        ],
        [offer],
      ),
    ).toEqual([{ mode: 'replace', offerIds: ['offer-ada'] }, null]);
  });

  it('does not anchor a paraphrase that dropped the registration link', () => {
    const offer = {
      offerId: 'offer-ada',
      text: 'Want me to sign Ada up?\nhttps://register.example/ada',
    };
    expect(
      signupAskBubbleAnchors(
        [
          'Should I go ahead with Gymnastics - Beginner for Ada, and is it okay to accept the activity waiver?',
        ],
        [offer],
      ),
    ).toEqual([null]);
  });

  it('anchors a one-text offer whose line break was flattened to a space', () => {
    const offer = {
      offerId: 'offer-ada',
      text: 'Want me to sign Ada up?\nhttps://register.example/ada',
    };
    expect(
      signupAskBubbleAnchors(['Want me to sign Ada up? https://register.example/ada'], [offer]),
    ).toEqual([{ mode: 'replace', offerIds: ['offer-ada'] }]);
  });

  it('treats a rewritten reply that kept the registration link as delivered', () => {
    const offerText =
      "Want me to sign Ada up? I'll fill it in and stop at payment for you to tap.\nhttps://register.example/ada";
    expect(
      offerAskDelivered(
        'Ada fits the age range. Want me to sign Ada up?\nhttps://register.example/ada',
        offerText,
      ),
    ).toBe(true);
    expect(offerAskDelivered('Want me to sign Ada up?', offerText)).toBe(false);
  });

  it('does not treat a leftover registration link as the offer text surviving a cut', () => {
    const offerText = 'Want me to sign Ada up?\nhttps://register.example/ada';
    expect(offerAskTextSurvived('https://register.example/ada', offerText)).toBe(false);
    expect(offerAskTextSurvived(offerText, offerText)).toBe(true);
  });

  it('sends the writer offer once, in place of a coach rewrite', () => {
    const offer = {
      offerId: 'offer-ada',
      text: 'Want me to sign Ada up?\nhttps://register.example/ada',
    };
    expect(
      presentCoachSignupOffer({
        reply: [
          'Ada fits the age range, and withdrawals are prorated less an administration fee.',
          'Want me to sign Ada up?',
        ].join('\n'),
        signupOffers: [offer],
      }),
    ).toEqual({
      reply: offer.text,
      signupOffers: [offer],
    });
  });

  it('drops the discarded reply side effects and keeps the thread source marks', () => {
    const offer = {
      offerId: 'offer-ada',
      text: 'Want me to sign Ada up?\nhttps://register.example/ada',
    };
    const dropped: string[] = [];
    const presented = presentCoachSignupOffer(
      {
        reply: 'Ada fits the age range. I will come back with more.',
        signupOffers: [offer],
        planOffer: { sentence: 'Want a plan?' },
        activityPromise: { subject: 'swim' },
        spotWatch: { host: 'register.example' },
        capabilityNotes: { declined: ['book'] },
        experienceCard: { url: 'https://example.test/card', title: 'Swim' },
        promiseOnlyWithFinds: true,
        emailRead: true,
        photoDate: { offer: { title: 'Picture day' } },
      },
      (event) => {
        if (event.field) dropped.push(event.field);
      },
    );
    expect(presented.reply).toBe(offer.text);
    expect(presented.planOffer).toBeNull();
    expect(presented.activityPromise).toBeNull();
    expect(presented.spotWatch).toBeNull();
    expect(presented.capabilityNotes).toBeNull();
    expect(presented.experienceCard).toBeNull();
    expect(presented.promiseOnlyWithFinds).toBeUndefined();
    expect(presented.emailRead).toBe(true);
    expect(presented.photoDate).toEqual({ offer: null });
    expect(dropped).toEqual([
      'planOffer',
      'activityPromise',
      'spotWatch',
      'capabilityNotes',
      'promiseOnlyWithFinds',
      'photoDate.offer',
      'experienceCard',
    ]);
  });

  it('drops the experience card even when the coach reply already is the offer', () => {
    const offer = {
      offerId: 'offer-ada',
      text: 'Want me to sign Ada up?\nhttps://register.example/ada',
    };
    const dropped: string[] = [];
    const presented = presentCoachSignupOffer(
      {
        reply: offer.text,
        signupOffers: [offer],
        experienceCard: { url: 'https://register.example/ada', title: 'Swim' },
        planOffer: { sentence: 'Want a plan?' },
      },
      (event) => {
        if (event.field) dropped.push(event.field);
      },
    );
    expect(presented.reply).toBe(offer.text);
    expect(presented.experienceCard).toBeNull();
    expect(presented.planOffer).toEqual({ sentence: 'Want a plan?' });
    expect(dropped).toEqual(['experienceCard']);
  });

  it('leaves the recorded offer text out of the coach-written remainder', () => {
    const offer =
      "Want me to sign Ada up? I'll fill it in and stop at payment for you to tap.\nhttps://register.example/ada";
    expect(withoutRecordedOfferTexts(offer, [{ text: offer }])).toBe('');
    expect(claimsSignupStarted(offer)).toBe(true);
    expect(claimsSignupStarted(withoutRecordedOfferTexts(offer, [{ text: offer }]))).toBe(false);
    expect(
      claimsSignupStarted(
        withoutRecordedOfferTexts(`I'll fill it in and stop at payment for you to tap.\n${offer}`, [
          { text: offer },
        ]),
      ),
    ).toBe(true);
  });

  it('does not replace an empty reply or a group goodbye, and does not stamp', () => {
    const offer = {
      offerId: 'offer-ada',
      text: 'Want me to sign Ada up?',
    };
    expect(
      presentCoachSignupOffer({
        reply: '   ',
        signupOffers: [offer],
        planOffer: { sentence: 'Want a plan?' },
      }),
    ).toEqual({
      reply: '   ',
      signupOffers: [],
      planOffer: { sentence: 'Want a plan?' },
    });
    expect(
      presentCoachSignupOffer({
        reply: 'Leaving the group.',
        signupOffers: [offer],
        groupLeave: { ifLeaveFails: 'I could not leave.' },
        spotWatch: { host: 'register.example' },
      }),
    ).toEqual({
      reply: 'Leaving the group.',
      signupOffers: [],
      groupLeave: { ifLeaveFails: 'I could not leave.' },
      spotWatch: { host: 'register.example' },
    });
  });

  it('keeps the coach words before a replaced offer when the reply already carries that text', () => {
    const offer = {
      offerId: 'offer-kickers',
      text: 'Want me to sign Ada up for Little Kickers?',
      replacedDifferentProgram: true as const,
    };
    expect(
      presentCoachSignupOffer({
        reply: `Gymnastics is off.\n${offer.text}\nAnything else?`,
        signupOffers: [offer],
        activityPromise: { subject: 'gymnastics' },
      }),
    ).toEqual({
      reply: `Gymnastics is off.\n${offer.text}`,
      signupOffers: [offer],
      activityPromise: null,
    });
  });

  it('sends the offer once when a replaced ask was rewritten without the offer text', () => {
    const offer = {
      offerId: 'offer-kickers',
      text: 'Want me to sign Ada up for Little Kickers?',
      replacedDifferentProgram: true as const,
    };
    const outcomes: string[] = [];
    expect(
      presentCoachSignupOffer(
        {
          reply: 'Gymnastics is off. Want me to put Ada in Kickers?',
          signupOffers: [offer],
        },
        (event) => {
          outcomes.push(event.outcome);
        },
      ),
    ).toEqual({
      reply: offer.text,
      signupOffers: [offer],
    });
    expect(outcomes).toContain('signup_replaced_note_unseparated');
  });
});
