import { getFlag, syncFlags } from '@hale/flags';
import { describe, expect, it, vi } from 'vitest';
import { paymentHoldExpiryAskEnabled } from './expiry-ask-flag';

describe('payment hold expiry ask flag', () => {
  it('is env-only and on only for the exact value true', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('a dry sync makes no request');
    }) as unknown as typeof fetch;
    const { flags } = await syncFlags({ dry: true, env: {}, fetchImpl });
    expect(flags.map((flag) => flag.key)).not.toContain('payment-hold-expiry-ask');
    expect(getFlag('payment-hold-expiry-ask').envOnly).toBe(true);
    expect(paymentHoldExpiryAskEnabled({ PAYMENT_HOLD_EXPIRY_ASK_ENABLED: 'true' })).toBe(true);
    expect(paymentHoldExpiryAskEnabled({})).toBe(false);
    expect(paymentHoldExpiryAskEnabled({ PAYMENT_HOLD_EXPIRY_ASK_ENABLED: 'TRUE' })).toBe(false);
    expect(paymentHoldExpiryAskEnabled({ PAYMENT_HOLD_EXPIRY_ASK_ENABLED: 'true\n' })).toBe(false);
    expect(paymentHoldExpiryAskEnabled({ PAYMENT_HOLD_EXPIRY_ASK_ENABLED: '1' })).toBe(false);
  });
});
