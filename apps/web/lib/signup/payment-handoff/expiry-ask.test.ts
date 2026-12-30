import { describe, expect, it } from 'vitest';
import { expiryAskUserMessage, expiryAskViolations } from './expiry-ask';

describe('payment hold expiry ask writer', () => {
  it('passes the child, the class, the expired hold, and the retry ask as facts', () => {
    const message = JSON.parse(
      expiryAskUserMessage(
        {
          childFirstName: 'Ada',
          program: 'Gymnastics - Beginner',
          holdExpired: true,
          askToRetry: true,
        },
        null,
      ),
    ) as { facts: Record<string, unknown> };
    expect(message.facts).toEqual({
      childFirstName: 'Ada',
      program: 'Gymnastics - Beginner',
      holdExpired: true,
      askToRetry: true,
    });
  });

  it('rejects a link and an empty draft', () => {
    expect(expiryAskViolations('')).toContain('empty');
    expect(expiryAskViolations('Pay at https://example.test/cart')).toContain(
      'a link was not handed',
    );
  });
});
