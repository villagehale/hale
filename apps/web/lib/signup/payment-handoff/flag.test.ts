import { getFlag, syncFlags } from '@hale/flags';
import { describe, expect, it, vi } from 'vitest';
import {
  paymentHandoffEnabled,
  paymentHandoffSwitchOn,
  paymentSessionKeepAliveEnabled,
  phoneViewportEnabled,
  withPaymentHandoffBrowser,
} from './flag';

const FAMILY_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const FAMILY_B = 'bbbbbbbb-2222-4222-8222-222222222222';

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
    expect(paymentHandoffEnabled(FAMILY_A, { PAYMENT_HANDOFF_ENABLED: 'true' })).toBe(true);
    expect(paymentHandoffEnabled(undefined, {})).toBe(false);
    expect(paymentHandoffEnabled(FAMILY_A, { PAYMENT_HANDOFF_ENABLED: 'TRUE' })).toBe(false);
    expect(paymentHandoffEnabled(FAMILY_A, { PAYMENT_HANDOFF_ENABLED: 'true\n' })).toBe(false);
    expect(paymentHandoffEnabled(FAMILY_A, { PAYMENT_HANDOFF_ENABLED: '1' })).toBe(false);
    expect(phoneViewportEnabled({ BROWSER_USE_PHONE_VIEWPORT: 'true' })).toBe(true);
    expect(phoneViewportEnabled({ BROWSER_USE_PHONE_VIEWPORT: 'true\n' })).toBe(false);
    expect(
      paymentSessionKeepAliveEnabled(FAMILY_A, { PAYMENT_SESSION_KEEPALIVE_ENABLED: 'true' }),
    ).toBe(true);
    expect(paymentSessionKeepAliveEnabled(FAMILY_A, {})).toBe(false);
    expect(
      paymentSessionKeepAliveEnabled(FAMILY_A, { PAYMENT_SESSION_KEEPALIVE_ENABLED: 'TRUE' }),
    ).toBe(false);
    expect(
      paymentSessionKeepAliveEnabled(FAMILY_A, { PAYMENT_SESSION_KEEPALIVE_ENABLED: 'true\n' }),
    ).toBe(false);
  });

  it('narrows to PAYMENT_HANDOFF_FAMILIES and never lets the list turn it on', () => {
    expect(getFlag('payment-handoff').allowlistEnv).toBe('PAYMENT_HANDOFF_FAMILIES');
    expect(getFlag('payment-handoff').allowlistMode).toBe('narrow');
    const listed = {
      PAYMENT_HANDOFF_ENABLED: 'true',
      PAYMENT_HANDOFF_FAMILIES: FAMILY_A,
    };
    expect(paymentHandoffEnabled(FAMILY_A, listed)).toBe(true);
    expect(paymentHandoffEnabled(FAMILY_B, listed)).toBe(false);
    expect(paymentHandoffEnabled(undefined, listed)).toBe(false);
    expect(paymentHandoffSwitchOn(listed)).toBe(true);
    expect(paymentHandoffSwitchOn({ PAYMENT_HANDOFF_FAMILIES: FAMILY_A })).toBe(false);
    expect(withPaymentHandoffBrowser({ record: false }, FAMILY_A, listed)).toEqual({
      record: false,
      allowResizing: true,
    });
    expect(withPaymentHandoffBrowser({ record: false }, FAMILY_B, listed)).toEqual({
      record: false,
    });
    expect(withPaymentHandoffBrowser({ record: false }, undefined, listed)).toEqual({
      record: false,
    });

    for (const empty of [undefined, '', ' , ']) {
      const env = { PAYMENT_HANDOFF_ENABLED: 'true', PAYMENT_HANDOFF_FAMILIES: empty };
      expect(paymentHandoffEnabled(FAMILY_B, env)).toBe(true);
      expect(paymentHandoffEnabled(undefined, env)).toBe(true);
    }

    expect(
      paymentHandoffEnabled(FAMILY_A, {
        PAYMENT_HANDOFF_FAMILIES: FAMILY_A,
      }),
    ).toBe(false);
    expect(
      paymentHandoffEnabled(FAMILY_A, {
        PAYMENT_HANDOFF_ENABLED: 'true\n',
        PAYMENT_HANDOFF_FAMILIES: FAMILY_A,
      }),
    ).toBe(false);
  });
});
