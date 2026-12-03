import { describe, expect, it } from 'vitest';
import { signupAskBubbleAnchors } from './ask-anchors';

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
        [OFFER],
      ),
    ).toEqual([null, null, null]);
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
});
