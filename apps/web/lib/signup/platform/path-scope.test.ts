import { describe, expect, it } from 'vitest';
import { registrationPathPrefix, staysOnRegistrationPath } from './path-scope';

describe('registration path prefix', () => {
  it('reads a digit tenant or a platform root, and nothing else', () => {
    expect(registrationPathPrefix('/23453/Clients/BookMe4')).toBe('/23453');
    expect(registrationPathPrefix('/25216/Clients/BookMe4')).toBe('/25216');
    expect(registrationPathPrefix('/Contacts/BookMe4')).toBe('/Contacts');
    expect(registrationPathPrefix('/Clients/BookMe4LandingPages/CoursesLandingPage')).toBe(
      '/Clients',
    );
    expect(registrationPathPrefix('/SocialSite/MemberRegistration/MemberSignIn')).toBe(
      '/SocialSite',
    );
    expect(registrationPathPrefix('/swim/123')).toBeNull();
    expect(registrationPathPrefix('/')).toBeNull();
  });

  it('keeps a later page on that exact host and under that prefix', () => {
    const digit = 'https://tenant.example.com/23453/Clients/BookMe4LandingPages/Class';
    expect(staysOnRegistrationPath(digit, 'https://tenant.example.com/23453/Checkout')).toBe(true);
    expect(staysOnRegistrationPath(digit, 'https://tenant.example.com/Checkout')).toBe(false);
    expect(staysOnRegistrationPath(digit, 'https://tenant.example.com/99999/Checkout')).toBe(false);
    expect(staysOnRegistrationPath(digit, 'https://other.example.com/23453/Checkout')).toBe(false);
    expect(staysOnRegistrationPath(digit, 'http://tenant.example.com/23453/Checkout')).toBe(false);

    const root = 'https://tenant.example.com/Contacts/BookMe4LandingPages/CoursesLandingPage';
    expect(staysOnRegistrationPath(root, 'https://tenant.example.com/Contacts/Checkout')).toBe(
      true,
    );
    expect(staysOnRegistrationPath(root, 'https://tenant.example.com/Clients/Checkout')).toBe(
      false,
    );
    expect(staysOnRegistrationPath(root, 'https://tenant.example.com/Checkout')).toBe(false);
  });

  it('keeps a same-host checkout when the registration URL has no tenant prefix', () => {
    const home = 'https://register.example-rec.test/swim/123';
    expect(staysOnRegistrationPath(home, 'https://register.example-rec.test/checkout')).toBe(true);
    expect(staysOnRegistrationPath(home, 'https://other.example-rec.test/checkout')).toBe(false);
    expect(
      staysOnRegistrationPath(
        'https://ca.apm.activecommunities.com/toronto/activity/search/detail/219213',
        'https://anc.ca.apm.activecommunities.com/toronto/newcart/checkout',
      ),
    ).toBe(true);
    expect(
      staysOnRegistrationPath(
        'https://ca.apm.activecommunities.com/toronto/activity/search/detail/219213',
        'https://ca.apm.activecommunities.com.evil.example/toronto/newcart/checkout',
      ),
    ).toBe(false);
    expect(
      staysOnRegistrationPath(
        'https://ca.apm.activecommunities.com/toronto/activity/search/detail/219213',
        'https://anc.ca.apm.activecommunities.com/mississauga/newcart/checkout',
      ),
    ).toBe(false);
  });
});
