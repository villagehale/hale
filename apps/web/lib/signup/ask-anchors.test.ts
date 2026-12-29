import { describe, expect, it } from 'vitest';
import {
  offerAskDelivered,
  offerAskTextSurvived,
  presentCoachSignupOffer,
  signupAskBubbleAnchors,
} from './ask-anchors';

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
});
