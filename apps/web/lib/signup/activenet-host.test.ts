import { describe, expect, it } from 'vitest';
import {
  sameSignupPayee,
  signupProviderHost,
  signupProviderHostAliases,
  signupSite,
} from './activenet-host';

const CATALOG = 'https://ca.apm.activecommunities.com/toronto/activity/search/detail/219213';
const ANC_CHECKOUT = 'https://anc.ca.apm.activecommunities.com/toronto/newcart/checkout';
const OTHER_ORG = 'https://anc.ca.apm.activecommunities.com/mississauga/newcart/checkout';
const LOOKALIKE = 'https://ca.apm.activecommunities.com.evil.example/toronto/newcart/checkout';

describe('canonical ActiveNet site identity', () => {
  it('maps the Toronto catalog host and the registration host to one site', () => {
    expect(signupSite(CATALOG)).toEqual({
      host: 'anc.ca.apm.activecommunities.com',
      org: 'toronto',
    });
    expect(signupSite(ANC_CHECKOUT)).toEqual({
      host: 'anc.ca.apm.activecommunities.com',
      org: 'toronto',
    });
    expect(sameSignupPayee(CATALOG, ANC_CHECKOUT)).toBe(true);
  });

  it('keeps another org and a lookalike domain off that site', () => {
    expect(sameSignupPayee(CATALOG, OTHER_ORG)).toBe(false);
    expect(sameSignupPayee(CATALOG, LOOKALIKE)).toBe(false);
    expect(signupSite(LOOKALIKE)?.host).not.toBe('anc.ca.apm.activecommunities.com');
  });

  it('does not treat a trailing-dot hostname as the same payee', () => {
    expect(
      sameSignupPayee(
        'https://register.example-rec.test/Checkout',
        'https://register.example-rec.test./Checkout',
      ),
    ).toBe(false);
    expect(
      sameSignupPayee(
        CATALOG,
        'https://anc.ca.apm.activecommunities.com./toronto/newcart/checkout',
      ),
    ).toBe(false);
  });

  it('keys a stored host through the same identity, including a catalog row', () => {
    expect(signupProviderHost('ca.apm.activecommunities.com')).toBe(
      'anc.ca.apm.activecommunities.com',
    );
    expect(signupProviderHostAliases('ca.apm.activecommunities.com')).toEqual([
      'anc.ca.apm.activecommunities.com',
      'ca.apm.activecommunities.com',
    ]);
  });
});
