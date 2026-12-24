import { describe, expect, it } from 'vitest';
import { type SignupChangeOffer, toChangeReading } from './change-reader';

const OFFER: SignupChangeOffer = {
  status: 'running',
  childFirstName: 'Ada',
  children: ['Ada', 'Ben'],
  sessions: [
    { id: 'sat-0900', label: 'Sat 9:00', priceCents: 9800 },
    { id: 'sun-1000', label: 'Sun 10:00', priceCents: 9800 },
  ],
  chosenSessionIds: ['sat-0900'],
  approvedPriceCents: 9800,
};

describe('toChangeReading', () => {
  it('keeps a child or session the offer and the family already have', () => {
    expect(
      toChangeReading(
        {
          reason: 'r',
          verdict: 'change',
          childFirstName: 'Ben',
          sessionId: null,
          said: 'sign up Ben instead',
          question: null,
        },
        OFFER,
        'actually sign up Ben instead',
      ),
    ).toEqual({
      verdict: 'change',
      childFirstName: 'Ben',
      sessionId: null,
      said: 'sign up Ben instead',
    });
    expect(
      toChangeReading(
        {
          reason: 'r',
          verdict: 'change',
          childFirstName: null,
          sessionId: 'sun-1000',
          said: 'the sunday one instead',
          question: null,
        },
        OFFER,
        'can it be the sunday one instead',
      ),
    ).toEqual({
      verdict: 'change',
      childFirstName: null,
      sessionId: 'sun-1000',
      said: 'the sunday one instead',
    });
  });

  it('drops a change that names a child or session Hale was not shown, or words the parent did not write', () => {
    expect(
      toChangeReading(
        {
          reason: 'r',
          verdict: 'change',
          childFirstName: 'Cara',
          sessionId: null,
          said: 'sign up Ben instead',
          question: null,
        },
        OFFER,
        'actually sign up Ben instead',
      ),
    ).toBeNull();
    expect(
      toChangeReading(
        {
          reason: 'r',
          verdict: 'change',
          childFirstName: null,
          sessionId: 'fri-1800',
          said: 'the sunday one instead',
          question: null,
        },
        OFFER,
        'can it be the sunday one instead',
      ),
    ).toBeNull();
    expect(
      toChangeReading(
        {
          reason: 'r',
          verdict: 'change',
          childFirstName: 'Ben',
          sessionId: null,
          said: 'register Ben',
          question: null,
        },
        OFFER,
        'actually sign up Ben instead',
      ),
    ).toBeNull();
  });
});
