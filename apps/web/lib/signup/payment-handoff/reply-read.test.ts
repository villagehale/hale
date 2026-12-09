import { describe, expect, it } from 'vitest';
import { toPaymentReplyReading } from './reply-read';

describe('payment reply reading', () => {
  it('keeps a short clarifying question and rejects one that breaks the parent-text rules', () => {
    expect(
      toPaymentReplyReading({ verdict: 'unclear', question: 'Did the payment go through?' }),
    ).toEqual({ verdict: 'unclear', question: 'Did the payment go through?' });
    expect(
      toPaymentReplyReading({
        verdict: 'unclear',
        question: 'Did it go through?\n\nReply yes or no.',
      }),
    ).toEqual({ verdict: 'unclear', question: 'Did it go through?\n\nReply yes or no.' });
    expect(toPaymentReplyReading({ verdict: 'unclear', question: 'x'.repeat(81) })).toBeNull();
    expect(
      toPaymentReplyReading({ verdict: 'unclear', question: 'Was this a founding charge?' }),
    ).toBeNull();
    expect(
      toPaymentReplyReading({
        verdict: 'unclear',
        question: 'Did it go through? https://pay.example.test/card',
      }),
    ).toBeNull();
  });
});
