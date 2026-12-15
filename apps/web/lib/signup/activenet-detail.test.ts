import { describe, expect, it, vi } from 'vitest';
import { zonedNaiveInstant } from '~/lib/registration/sequence/prepare';
import {
  type ActiveNetFetch,
  activeNetDetailRef,
  activeNetDetailRestUrl,
  readActiveNetActivity,
} from './activenet-detail';

const HOST = 'anc.ca.apm.activecommunities.com';
const PAGE = `https://${HOST}/toronto/activity/search/detail/207168`;

const DETAIL = {
  body: {
    detail: {
      activity_id: 207168,
      activity_name: 'Clinic: Soccer',
      season_name: 'Winter 2027',
      first_date: '2027-03-17',
      last_date: '2027-03-31',
      space_status: '7 openings remaining',
    },
  },
};

const DATES = {
  body: {
    meeting_and_registration_dates: {
      activity_patterns: [
        {
          beginning_date: '2027-03-17',
          ending_date: '2027-03-31',
          exception_dates: [] as string[],
          pattern_dates: [{ weekdays: 'Wed', starting_time: '16:30:00', ending_time: '17:30:00' }],
        },
      ],
      enrollment_datetimes: [{ first_daytime_internet: '2026-12-09 07:00:00' }],
    },
  },
};

const PRICE = { body: { estimateprice: { estimate_price: '$22.08', free: false } } };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function scripted(payloads: {
  detail?: unknown;
  dates?: unknown;
  price?: unknown;
}): { fetchPage: ActiveNetFetch; urls: string[] } {
  const urls: string[] = [];
  const fetchPage: ActiveNetFetch = async (url) => {
    urls.push(url);
    if (url.includes('/meetingandregistrationdates/')) {
      return payloads.dates === undefined
        ? jsonResponse('missing', 404)
        : jsonResponse(payloads.dates);
    }
    if (url.includes('/estimateprice/')) {
      return payloads.price === undefined
        ? jsonResponse('missing', 404)
        : jsonResponse(payloads.price);
    }
    return payloads.detail === undefined
      ? jsonResponse('missing', 404)
      : jsonResponse(payloads.detail);
  };
  return { fetchPage, urls };
}

describe('activeNetDetailRef', () => {
  it('reads an ActiveNet detail page, including a query, a hash, and a trailing slash', () => {
    for (const raw of [PAGE, `${PAGE}/`, `${PAGE}?locale=en-US#fee`]) {
      expect(activeNetDetailRef(raw)).toMatchObject({
        host: HOST,
        org: 'toronto',
        activityId: '207168',
      });
    }
    const ref = activeNetDetailRef(PAGE);
    expect(ref).not.toBeNull();
    if (!ref) return;
    expect(activeNetDetailRestUrl(ref)).toBe(
      `https://${HOST}/toronto/rest/activity/detail/207168?locale=en-US`,
    );
  });

  it('reads the Toronto enroll link as the activity, and does not fetch it', async () => {
    const toronto =
      'https://anc.ca.apm.activecommunities.com/toronto/activity/search/enroll/208717?wishlist_id=0&locale=en-US';
    const ref = activeNetDetailRef(toronto);
    expect(ref).toMatchObject({
      host: HOST,
      org: 'toronto',
      activityId: '208717',
      enroll: true,
    });
    const fetchPage = vi.fn(async () => {
      throw new Error('fetched');
    });
    await expect(readActiveNetActivity(toronto, fetchPage)).resolves.toBeNull();
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it('reads an enroll link as the same activity', () => {
    const enroll = `https://${HOST}/toronto/activity/enroll/207168`;
    const ref = activeNetDetailRef(enroll);
    expect(ref).toMatchObject({ host: HOST, org: 'toronto', activityId: '207168' });
    expect(ref && activeNetDetailRestUrl(ref)).toBe(
      `https://${HOST}/toronto/rest/activity/detail/207168?locale=en-US`,
    );
    const detail = activeNetDetailRef(PAGE);
    expect(ref && detail && ref.activityId).toBe(detail?.activityId);
  });

  it('lowercases the host and the org', () => {
    expect(
      activeNetDetailRef(
        'https://ANC.CA.APM.ACTIVECOMMUNITIES.COM/Toronto/activity/search/detail/207168',
      ),
    ).toMatchObject({ host: HOST, org: 'toronto', activityId: '207168' });
  });

  it('refuses a host, a scheme, or a path that is not that page', () => {
    for (const raw of [
      'http://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/207168',
      'https://user:pass@anc.ca.apm.activecommunities.com/toronto/activity/search/detail/207168',
      'https://anc.ca.apm.activecommunities.com:8443/toronto/activity/search/detail/207168',
      'https://evil.example/toronto/activity/search/detail/207168',
      'https://activecommunities.com.evil.example/toronto/activity/search/detail/207168',
      'https://activecommunities.com/toronto/activity/search/detail/207168',
      'https://anc.ca.apm.activecommunities.com/toronto/activity/search/207168',
    ]) {
      expect(activeNetDetailRef(raw), raw).toBeNull();
    }
  });
});

describe('readActiveNetActivity', () => {
  it('fills the program, the Wednesday, the price, and when registration opened', async () => {
    const { fetchPage, urls } = scripted({ detail: DETAIL, dates: DATES, price: PRICE });
    const facts = await readActiveNetActivity(`${PAGE}?utm=text#fee`, fetchPage);

    expect(urls.sort()).toEqual(
      [
        `https://${HOST}/toronto/rest/activity/detail/207168?locale=en-US`,
        `https://${HOST}/toronto/rest/activity/detail/meetingandregistrationdates/207168?locale=en-US`,
        `https://${HOST}/toronto/rest/activity/detail/estimateprice/207168?locale=en-US`,
      ].sort(),
    );
    expect(facts).toEqual({
      name: 'Clinic: Soccer',
      priceCents: 2208,
      opensAt: zonedNaiveInstant('2026-12-09T07:00:00', 'America/Toronto')?.toISOString(),
      sessions: [
        {
          id: '207168-wed-1630',
          label: 'Wed 4:30-5:30pm, Mar 17-31',
          startsAt: zonedNaiveInstant('2027-03-17T16:30:00', 'America/Toronto')?.toISOString(),
          endsAt: zonedNaiveInstant('2027-03-17T17:30:00', 'America/Toronto')?.toISOString(),
          full: false,
          priceCents: 2208,
        },
      ],
    });
  });

  it('keeps the dated activity when the clock and the fee do not load', async () => {
    const { fetchPage } = scripted({ detail: DETAIL });
    const facts = await readActiveNetActivity(PAGE, fetchPage);
    expect(facts?.priceCents).toBeNull();
    expect(facts?.opensAt).toBeNull();
    expect(facts?.sessions).toEqual([
      expect.objectContaining({ id: '207168', label: 'Mar 17-31', full: false, priceCents: null }),
    ]);
  });

  it('skips an exception date and treats a full class and a free class as such', async () => {
    const dates = structuredClone(DATES);
    dates.body.meeting_and_registration_dates.activity_patterns[0]?.exception_dates.push(
      '2027-03-17',
    );
    const full = structuredClone(DETAIL);
    full.body.detail.space_status = '0 openings remaining';
    const { fetchPage } = scripted({
      detail: full,
      dates,
      price: { body: { estimateprice: { estimate_price: 'Free', free: false } } },
    });
    const facts = await readActiveNetActivity(PAGE, fetchPage);
    expect(facts?.priceCents).toBe(0);
    expect(facts?.sessions[0]).toMatchObject({
      full: true,
      priceCents: 0,
      startsAt: zonedNaiveInstant('2027-03-24T16:30:00', 'America/Toronto')?.toISOString(),
    });
  });

  it('returns null, and does not fetch, when the link is not an ActiveNet detail page', async () => {
    let called = false;
    const fetchPage: ActiveNetFetch = async () => {
      called = true;
      return jsonResponse(DETAIL);
    };
    expect(
      await readActiveNetActivity('https://harbor-rec.example/register', fetchPage),
    ).toBeNull();
    expect(called).toBe(false);
  });

  it('returns null when the activity document does not load', async () => {
    const { fetchPage } = scripted({ dates: DATES, price: PRICE });
    expect(await readActiveNetActivity(PAGE, fetchPage)).toBeNull();
  });
});
