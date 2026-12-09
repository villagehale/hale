import { syncFlags } from '@hale/flags';
import { describe, expect, it, vi } from 'vitest';
import {
  browserUsePhoneViewport,
  paymentHandoffPageEnabled,
  paymentPreviewAllowed,
} from './handoff-flags';

describe('payment handoff flags', () => {
  it('the page is on only for the exact value true', () => {
    expect(paymentHandoffPageEnabled({ PAYMENT_HANDOFF_PAGE_ENABLED: 'true' })).toBe(true);
    expect(paymentHandoffPageEnabled({})).toBe(false);
    expect(paymentHandoffPageEnabled({ PAYMENT_HANDOFF_PAGE_ENABLED: 'true\n' })).toBe(false);
    expect(paymentHandoffPageEnabled({ PAYMENT_HANDOFF_PAGE_ENABLED: 'TRUE' })).toBe(false);
    expect(paymentHandoffPageEnabled({ PAYMENT_HANDOFF_PAGE_ENABLED: '1' })).toBe(false);
    expect(paymentHandoffPageEnabled({ PAYMENT_HANDOFF_PAGE_ENABLED: 'on' })).toBe(false);
  });

  it('the phone viewport is on only for the exact value true, including with PostHog on', () => {
    const posthog = { POSTHOG_FLAGS_ENABLED: 'true' };
    expect(browserUsePhoneViewport({ ...posthog, BROWSER_USE_PHONE_VIEWPORT: 'true' })).toBe(true);
    expect(browserUsePhoneViewport(posthog)).toBe(false);
    expect(browserUsePhoneViewport({ ...posthog, BROWSER_USE_PHONE_VIEWPORT: 'true\n' })).toBe(
      false,
    );
    expect(browserUsePhoneViewport({ BROWSER_USE_PHONE_VIEWPORT: 'TRUE' })).toBe(false);
  });

  it('a PostHog sync never creates either flag', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('a dry sync makes no request');
    }) as unknown as typeof fetch;
    const { flags, skippedPayments } = await syncFlags({ dry: true, env: {}, fetchImpl });
    const keys = flags.map((flag) => flag.key);
    expect(keys).not.toContain('browser-use-phone-viewport');
    expect(keys).not.toContain('payment-handoff-page');
    expect(skippedPayments).toContain('PAYMENT_HANDOFF_PAGE_ENABLED');
    expect(flags.some((flag) => flag.env === 'BROWSER_USE_SIGNUP_PAYMENT_ENABLED')).toBe(false);
  });

  it('preview stubs stay off in production and off until the page flag is exact true', () => {
    const on = { PAYMENT_HANDOFF_PAGE_ENABLED: 'true' };
    expect(paymentPreviewAllowed({ ...on, NODE_ENV: 'development' })).toBe(true);
    expect(paymentPreviewAllowed({ ...on, NODE_ENV: 'production', VERCEL_ENV: 'preview' })).toBe(
      true,
    );
    expect(paymentPreviewAllowed({ ...on, NODE_ENV: 'production', VERCEL_ENV: 'production' })).toBe(
      false,
    );
    expect(paymentPreviewAllowed({ ...on, NODE_ENV: 'production' })).toBe(false);
    expect(
      paymentPreviewAllowed({
        PAYMENT_HANDOFF_PAGE_ENABLED: 'true\n',
        NODE_ENV: 'development',
      }),
    ).toBe(false);
    expect(paymentPreviewAllowed({ NODE_ENV: 'development' })).toBe(false);
  });
});
