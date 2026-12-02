import { describe, expect, it } from 'vitest';
import { pricingCheckoutQuery } from './founding-checkout-link';

describe('pricingCheckoutQuery', () => {
  it('passes the validated card code and msclkid', () => {
    const query = pricingCheckoutQuery({
      stored: 'utm_source=google&source_code=forged-code',
      search: '?msclkid=msclk&source_code=also-forged',
      sourceCode: 'poster-oakville',
    });
    const params = new URLSearchParams(query);
    expect(params.get('utm_source')).toBe('google');
    expect(params.get('msclkid')).toBe('msclk');
    expect(params.get('source_code')).toBe('poster-oakville');
  });

  it('drops a forged card code and an email', () => {
    const query = pricingCheckoutQuery({
      stored: 'source_code=forged-code',
      search: '?source_code=also-forged',
      sourceCode: 'parent@example.com',
    });
    expect(query).toBe('');
  });

  it('drops an analytics id that a landing address or stored attribution holds', () => {
    const ids = 'ph_distinct_id=0123456789abcdef&checkout_ref=0123456789abcdef0123456789abcdef';
    expect(pricingCheckoutQuery({ stored: ids, search: `?${ids}`, sourceCode: null })).toBe('');
  });
});
