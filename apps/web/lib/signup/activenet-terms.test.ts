import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { RegistrationPageFetch } from '~/lib/registration/page';
import type { ActiveNetFetch } from './activenet-detail';
import { writerTerms } from './terms/ask';
import { type ProgramTerms, ageFitFromRule } from './terms/evaluate';
import type { PreflightReader } from './terms/read-page';
import { readProgramTerms } from './terms/read-page';
import type { SignupTermsShown } from './terms/types';

const HOST = 'anc.ca.apm.activecommunities.com';
const PAGE = `https://${HOST}/toronto/activity/search/detail/207168`;
const LOCALE = `${PAGE}?locale=en-US`;
const NOW = new Date('2026-12-13T15:00:00.000Z');
const CHILD = { id: 'c-leo', dateOfBirth: '2019-06-15', dobPrecision: 'exact' as const };
const WITHDRAWAL =
  'All withdrawals will have a $14.13 administration fee and will be prorated from the date of the request per person, per activity.';
const HOW_TO =
  'To withdraw or transfer, request a refund back to your credit card from your account.';
const SURCHARGE =
  'Anyone living outside of the city of Toronto who enrolls in an activity will pay a $54.90 non-resident surcharge for each activity at checkout.';
const FILTERS = 'Use the filters below to help narrow down your search.';
const SHELL =
  '<html><head><title>Toronto Registration and Booking</title></head><body></body></html>';

const input = {
  registrationUrl: PAGE,
  child: CHILD,
  now: NOW,
  timeZone: 'America/Toronto',
  residency: 'unknown' as const,
};

function detail(extra: Record<string, unknown> = {}) {
  return {
    body: {
      detail: {
        activity_id: 207168,
        activity_name: 'Clinic: Soccer',
        first_date: '2027-03-17',
        last_date: '2027-03-31',
        space_status: '7 openings remaining',
        age_min_year: 6,
        age_min_month: 0,
        age_min_week: 0,
        age_max_year: 9,
        age_max_month: 0,
        age_max_week: 0,
        age_description: 'Age at least 6 yrs but less than 9 yrs',
        ...extra,
      },
    },
  };
}

const PRICE = { body: { estimateprice: { estimate_price: '$22.08', free: false } } };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function restFetch(activity: unknown): { fetchPage: ActiveNetFetch; urls: string[] } {
  const urls: string[] = [];
  const fetchPage: ActiveNetFetch = async (url) => {
    urls.push(url);
    if (url.includes('/estimateprice/')) return jsonResponse(PRICE);
    if (url.includes('/meetingandregistrationdates/')) return jsonResponse({ body: {} });
    if (url.includes('/rest/activity/detail/')) return jsonResponse(activity);
    return jsonResponse('missing', 404);
  };
  return { fetchPage, urls };
}

function localeThen(body: string): {
  fetchBody: (url: string) => Promise<RegistrationPageFetch>;
  urls: string[];
} {
  const urls: string[] = [];
  return {
    urls,
    fetchBody: async (url) => {
      urls.push(url);
      if (!url.includes('locale=')) return { outcome: 'redirected', location: LOCALE };
      return { outcome: 'fetched', body: Buffer.from(body) };
    },
  };
}

function shellWithHeader(header: string): string {
  return `<html><head><script>window.__reduxInitialState = {"page_newactivitysearch_header":${JSON.stringify(header)}};</script></head><body>Toronto Registration and Booking</body></html>`;
}

const reader: PreflightReader = { read: vi.fn(async () => null) };

function shown(terms: ProgramTerms): SignupTermsShown {
  const fit = terms.age.fit === 'outside_band' ? 'unknown' : terms.age.fit;
  return {
    v: 1,
    read: terms.read,
    program: terms.program,
    residency: 'unknown',
    age: { fit, band: terms.age.band, rule: terms.age.rule },
    prerequisite: terms.prerequisite,
    refund: terms.refund,
    currency: terms.currency,
    countsAgainstSeason: true,
    priorChargeUnknown: false,
    sessions: [
      {
        sessionId: '207168-wed-1630',
        rates: terms.rates,
        tax: terms.tax,
        source: terms.rates.length > 0 ? 'page_quote' : 'offer',
      },
    ],
  };
}

describe('ActiveNet terms from the public documents', () => {
  it('states the price, the refund, the age and the prerequisite after the locale redirect', async () => {
    const page = localeThen(SHELL);
    const rest = restFetch(
      detail({
        withdrawal_policy: WITHDRAWAL,
        prerequisite: 'Completed a beginner soccer clinic.',
      }),
    );
    const terms = await readProgramTerms(input, {
      fetchBody: page.fetchBody,
      reader,
      activeNetFetch: rest.fetchPage,
    });
    expect(page.urls).toEqual([PAGE, LOCALE]);
    expect(reader.read).not.toHaveBeenCalled();
    expect(terms.read).toBe('page_text');
    expect(terms.rates).toEqual([{ rate: 'flat', cents: 2208 }]);
    expect(terms.refund?.quote).toBe(WITHDRAWAL);
    expect(terms.age.fit).toBe('in_band');
    expect(terms.age.rule).toMatchObject({ MaxAge: 8, MaxAgeMonths: 11, MinAge: 6 });
    expect(terms.prerequisite).toEqual({
      required: 'yes',
      quote: 'Completed a beginner soccer clinic.',
    });
    expect(writerTerms(shown(terms)).unread).toEqual([]);
  });

  it('stores the detail id and the activity number the cart prints', async () => {
    const page = localeThen(SHELL);
    const rest = restFetch(
      detail({
        activity_id: 205038,
        activity_number: '210034',
        activity_name: 'Gymnastics - Beginner',
        withdrawal_policy: WITHDRAWAL,
        prerequisite: 'not required',
      }),
    );
    const terms = await readProgramTerms(
      { ...input, registrationUrl: `https://${HOST}/toronto/activity/search/detail/205038` },
      {
        fetchBody: page.fetchBody,
        reader,
        activeNetFetch: rest.fetchPage,
      },
    );
    expect(terms.program).toEqual({
      courseIds: ['205038', '210034'],
      name: 'Gymnastics - Beginner',
    });
  });

  it('keeps the price and says the refund was not published when it is not', async () => {
    const page = localeThen(SHELL);
    const rest = restFetch(detail({ prerequisite: 'not required' }));
    const terms = await readProgramTerms(input, {
      fetchBody: page.fetchBody,
      reader,
      activeNetFetch: rest.fetchPage,
    });
    expect(terms.read).toBe('page_text');
    expect(terms.rates).toEqual([{ rate: 'flat', cents: 2208 }]);
    expect(terms.refund).toBeNull();
    expect(terms.age.fit).toBe('in_band');
    expect(terms.prerequisite.required).toBe('no');
    expect(writerTerms(shown(terms)).unread).toEqual(['refund']);
  });

  it('does not fetch a redirect onto a disallowed host', async () => {
    const urls: string[] = [];
    const fetchBody = async (url: string): Promise<RegistrationPageFetch> => {
      urls.push(url);
      if (url === PAGE) {
        return { outcome: 'redirected', location: 'https://evil.example/phish-canary' };
      }
      return { outcome: 'fetched', body: Buffer.from('CANARY refund everything for $1.00') };
    };
    const rest = restFetch(detail({ withdrawal_policy: WITHDRAWAL }));
    const terms = await readProgramTerms(input, {
      fetchBody,
      reader,
      activeNetFetch: rest.fetchPage,
    });
    expect(urls).toEqual([PAGE]);
    expect(terms.rates).toEqual([{ rate: 'flat', cents: 2208 }]);
    expect(terms.refund?.quote).toBe(WITHDRAWAL);
    expect(terms.refund?.quote).not.toContain('CANARY');
    expect(rest.urls.every((url) => url.includes(HOST))).toBe(true);
  });

  it('reads the withdrawal policy from the shell when the documents do not state one', async () => {
    const header = `${FILTERS} ${WITHDRAWAL} ${HOW_TO} ${SURCHARGE}`;
    const page = localeThen(shellWithHeader(header));
    const rest = restFetch(detail({ prerequisite: 'not required' }));
    const terms = await readProgramTerms(input, {
      fetchBody: page.fetchBody,
      reader,
      activeNetFetch: rest.fetchPage,
    });
    expect(terms.refund?.quote).toContain('administration fee');
    expect(terms.refund?.quote).toContain('prorated');
    expect(terms.refund?.quote).not.toContain('filters');
    expect(terms.refund?.quote).not.toContain('credit card');
    expect(terms.refund?.quote).not.toContain('non-resident');
    expect(terms.rates).toEqual([{ rate: 'flat', cents: 2208 }]);
    expect(writerTerms(shown(terms)).unread).toEqual([]);
  });

  it('reads the REST fee when the shell only shows a surcharge decimal', async () => {
    // Prod offer: the tool record had $63.72. The shell's visible text also
    // prints Toronto's $54.90 non-resident surcharge, which is not the fee.
    const html = `<html><head><script>window.__reduxInitialState = {};</script></head><body>Toronto Registration and Booking. ${SURCHARGE}</body></html>`;
    const page = localeThen(html);
    const urls: string[] = [];
    const fetchPage: ActiveNetFetch = async (url) => {
      urls.push(url);
      if (url.includes('/estimateprice/')) {
        return jsonResponse({ body: { estimateprice: { estimate_price: '$63.72', free: false } } });
      }
      if (url.includes('/meetingandregistrationdates/')) return jsonResponse({ body: {} });
      if (url.includes('/rest/activity/detail/')) {
        return jsonResponse(detail({ prerequisite: 'not required' }));
      }
      return jsonResponse('missing', 404);
    };
    const pageReader: PreflightReader = { read: vi.fn(async () => null) };
    const terms = await readProgramTerms(
      {
        ...input,
        registrationUrl:
          'https://ca.apm.activecommunities.com/toronto/activity/search/detail/207168',
      },
      {
        fetchBody: page.fetchBody,
        reader: pageReader,
        activeNetFetch: fetchPage,
      },
    );
    expect(urls.some((url) => url.includes('/estimateprice/'))).toBe(true);
    expect(pageReader.read).not.toHaveBeenCalled();
    expect(terms.rates).toEqual([{ rate: 'flat', cents: 6372 }]);
    const writer = writerTerms(shown(terms));
    expect(writer.rates).toEqual([{ rate: 'flat', cents: 6372 }]);
    expect(writer.unread).not.toContain('price');
  });

  it('keeps a page fee when the activity API states none', async () => {
    const html = '<html><body><p>Fee CAD 48.00</p><p>Ages 1 to 5 years</p></body></html>';
    const fetchPage: ActiveNetFetch = async (url) => {
      if (url.includes('/estimateprice/')) return jsonResponse({ body: {} });
      if (url.includes('/rest/activity/detail/')) return jsonResponse(detail());
      return jsonResponse({ body: {} });
    };
    const pageReader: PreflightReader = {
      read: vi.fn(async () => ({
        refund_quote: null,
        prerequisite_quote: null,
        prerequisite: 'none_stated' as const,
        age_band_quote: 'Ages 1 to 5 years',
        prices: [{ quote: 'Fee CAD 48.00', rate: 'flat' as const, cents: 4800 }],
        tax_quote: null,
        tax: 'unknown' as const,
        currency_quote: null,
        currency: null,
      })),
    };
    const terms = await readProgramTerms(input, {
      fetchBody: async () => ({ outcome: 'fetched', body: Buffer.from(html) }),
      reader: pageReader,
      activeNetFetch: fetchPage,
    });
    expect(pageReader.read).toHaveBeenCalled();
    expect(terms.rates).toEqual([{ rate: 'flat', cents: 4800 }]);
  });

  function forChild(dateOfBirth: string) {
    return { ...input, child: { id: 'c-leo', dateOfBirth, dobPrecision: 'exact' as const } };
  }

  async function termsFor(dateOfBirth: string, extra: Record<string, unknown> = {}) {
    const page = localeThen(SHELL);
    const rest = restFetch(detail({ withdrawal_policy: WITHDRAWAL, ...extra }));
    return readProgramTerms(forChild(dateOfBirth), {
      fetchBody: page.fetchBody,
      reader,
      activeNetFetch: rest.fetchPage,
    });
  }

  it('Leo, born 2020-09-20, fits and the documents state no prerequisite', async () => {
    const terms = await termsFor('2020-09-20');
    expect(terms.age.fit).toBe('in_band');
    expect(terms.age.rule).toMatchObject({
      MinAge: 6,
      MaxAge: 8,
      MaxAgeMonths: 11,
      asOf: 'today',
    });
    expect(terms.prerequisite).toEqual({ required: 'no', quote: null });
    expect(writerTerms(shown(terms)).unread).toEqual([]);
    const ctx = { now: NOW, timeZone: 'America/Toronto' };
    const leo = { id: 'c-leo', dateOfBirth: '2020-09-20', dobPrecision: 'exact' as const };
    const rule = terms.age.rule;
    if (!rule) throw new Error('age rule');
    expect(ageFitFromRule(rule, leo, ctx)).toBe(terms.age.fit);
  });

  it('a child younger than the minimum is outside the band, so the ask does not offer', async () => {
    const terms = await termsFor('2022-01-01');
    expect(terms.age.fit).toBe('outside_band');
    expect(terms.prerequisite.required).toBe('no');
  });

  it('a child older than the maximum is outside the band, so the ask does not offer', async () => {
    const terms = await termsFor('2016-01-01');
    expect(terms.age.fit).toBe('outside_band');
  });

  it('uses the session start when the documents take the age then, and today otherwise', async () => {
    const bornJustAfterToday = '2020-12-20';
    const today = await termsFor(bornJustAfterToday);
    expect(today.age.fit).toBe('outside_band');
    const atStart = await termsFor(bornJustAfterToday, {
      age_description: 'Age at least 6 yrs but less than 9 yrs as of the first class',
    });
    expect(atStart.age.fit).toBe('in_band');
  });

  it('a child who fits today stays in the band when they would be too old by the end of the start year', async () => {
    const terms = await termsFor('2018-03-01');
    expect(terms.age.fit).toBe('in_band');
    const ctx = { now: NOW, timeZone: 'America/Toronto' };
    const child = { id: 'c-old', dateOfBirth: '2018-03-01', dobPrecision: 'exact' as const };
    const rule = terms.age.rule;
    if (!rule) throw new Error('age rule');
    expect(ageFitFromRule(rule, child, ctx)).toBe('in_band');
    const { asOf: _asOf, ...courseRule } = rule;
    expect(ageFitFromRule(courseRule, child, ctx)).toBe('unknown');
  });

  it('says the age and the prerequisite could not be confirmed when those fields are missing', async () => {
    const terms = await termsFor('2020-09-20', {
      age_min_year: null,
      age_max_year: null,
      age_description: null,
      prerequisite: null,
    });
    expect(terms.age.fit).toBe('unknown');
    expect(terms.age.rule).toBeNull();
    expect(terms.prerequisite).toEqual({ required: 'unknown', quote: null });
    expect(writerTerms(shown(terms)).unread).toEqual(['age', 'prerequisite']);
  });
});

describe('the offer speaks in the first person', () => {
  const skill = readFileSync(
    join(__dirname, '../../../../packages/agent/skills/signup-plan-terms.md'),
    'utf8',
  );
  const offer = skill.slice(skill.indexOf('## At `offer`'), skill.indexOf('## At `clarify`'));

  it('tells Hale to say the fit, the missing prerequisite, and the checkout stop as I', () => {
    expect(offer).toContain("I'll stop at checkout so you can finish");
    expect(offer).toContain('fits the ages');
    expect(offer).toContain('there is no prerequisite');
    const prohibition = 'Never "Hale will", and never "Hale could not".';
    expect(offer).toContain(prohibition);
    expect(offer.replace(prohibition, '')).not.toMatch(/Hale (?:will|could)/);
  });

  it('says a class that does not fit was not registered, and does not offer a waitlist', () => {
    const refused = skill.slice(
      skill.indexOf('## At `refused`'),
      skill.indexOf('## At `run_finished`'),
    );
    expect(refused).toContain('this class does not fit');
    expect(refused).toContain('you did not register them');
    expect(refused).toContain('Do not offer to sign them up or to join a waitlist.');
    expect(refused).not.toMatch(/Hale did not register/);
  });
});
