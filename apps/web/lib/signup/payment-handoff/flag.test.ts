import { syncFlags } from '@hale/flags';
import { describe, expect, it, vi } from 'vitest';
import { paymentHandoffEnabled, phoneViewportEnabled } from './flag';

describe('payment handoff flags are env-only', () => {
  it('a PostHog sync never creates them, while it still creates an ordinary flag', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('a dry sync makes no request');
    }) as unknown as typeof fetch;
    const { flags } = await syncFlags({ dry: true, env: {}, fetchImpl });
    const keys = flags.map((flag) => flag.key);
    expect(keys).toContain('group-reminder-inflight-cancel');
    expect(keys).not.toContain('payment-handoff');
    expect(keys).not.toContain('browser-use-phone-viewport');
  });

  it('is on only for the exact value true', () => {
    expect(paymentHandoffEnabled({ PAYMENT_HANDOFF_ENABLED: 'true' })).toBe(true);
    expect(paymentHandoffEnabled({})).toBe(false);
    expect(paymentHandoffEnabled({ PAYMENT_HANDOFF_ENABLED: 'TRUE' })).toBe(false);
    expect(paymentHandoffEnabled({ PAYMENT_HANDOFF_ENABLED: 'true\n' })).toBe(false);
    expect(paymentHandoffEnabled({ PAYMENT_HANDOFF_ENABLED: '1' })).toBe(false);
    expect(phoneViewportEnabled({ BROWSER_USE_PHONE_VIEWPORT: 'true' })).toBe(true);
    expect(phoneViewportEnabled({ BROWSER_USE_PHONE_VIEWPORT: 'true\n' })).toBe(false);
  });
});
