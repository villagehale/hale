import { describe, expect, it, vi } from 'vitest';
import { zonedLocalInstant } from '~/lib/plan/spine';
import {
  ACTIVE_NET_JSON_ACCEPT,
  activeNetSpotRef,
  activeNetSpotRestUrl,
  readActiveNetClassAvailability,
} from './activenet-availability';
import { createClassAvailabilityReader } from './class-availability';
import { DATE_ONLY_WALL_CLOCK, REGISTRATION_TIME_ZONE } from './verify-window';

const CA_HOST = 'anc.ca.apm.activecommunities.com';
const US_HOST = 'anc.apm.activecommunities.com';
const APM_HOST = 'apm.activecommunities.com';
const ACTIVITY_ID = '202962';
const CA_PAGE = `https://${CA_HOST}/toronto/activity/search/detail/${ACTIVITY_ID}`;
const CA_REST = `https://${CA_HOST}/toronto/rest/activity/detail/${ACTIVITY_ID}?locale=en-US`;

function payload(detail: Record<string, unknown>): unknown {
  return { headers: { response_code: '0000' }, body: { detail } };
}

function fetched(body: unknown) {
  return {
    outcome: 'fetched' as const,
    body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

const TARGET = {
  sourceUrl: CA_PAGE,
  label: 'Tuesday adapted swim',
  anchor: null,
  lastDigest: null,
};

describe('ActiveNet URL detection and REST endpoint construction', () => {
  it.each([
    [`${CA_PAGE}?onlineSiteId=0&from_original_cui=true`, CA_HOST, 'toronto', ACTIVITY_ID, CA_REST],
    [
      `https://${US_HOST}/seattle/activity/search/detail/95184?locale=en-US`,
      US_HOST,
      'seattle',
      '95184',
      `https://${US_HOST}/seattle/rest/activity/detail/95184?locale=en-US`,
    ],
    [
      `https://${APM_HOST}/civitan/activity/detail/44001`,
      APM_HOST,
      'civitan',
      '44001',
      `https://${APM_HOST}/civitan/rest/activity/detail/44001?locale=en-US`,
    ],
    [
      `https://${US_HOST}/seattle/Activity_Search/adult-adaptive-swim/95184?locale=en-US`,
      US_HOST,
      'seattle',
      '95184',
      `https://${US_HOST}/seattle/rest/activity/detail/95184?locale=en-US`,
    ],
  ])('reads %s', (page, host, tenant, activityId, rest) => {
    const ref = activeNetSpotRef(page);
    expect(ref).toMatchObject({ host, tenant, activityId });
    if (!ref) throw new Error('expected an ActiveNet activity URL');
    expect(activeNetSpotRestUrl(ref)).toBe(rest);
  });

  it('refuses a host that is not ActiveNet and a listing with no activity id', () => {
    expect(activeNetSpotRef('https://recreation.example.org/swim')).toBeNull();
    expect(activeNetSpotRef(`https://${CA_HOST}/toronto/activity/search`)).toBeNull();
  });
});

describe('readActiveNetClassAvailability', () => {
  it('maps an open class with openings remaining', async () => {
    const fetchJson = vi.fn(async () =>
      fetched(
        payload({
          activity_id: Number(ACTIVITY_ID),
          activity_name: 'Preschool Swim',
          space_status: '3 openings remaining',
          space_message: '',
          first_date: '2027-01-06',
        }),
      ),
    );

    await expect(readActiveNetClassAvailability(TARGET, fetchJson)).resolves.toMatchObject({
      outcome: 'reading',
      reading: {
        status: 'read',
        state: 'open',
        spotsLeft: 3,
        waitlistRoom: false,
        session: 'Preschool Swim',
        sessionStartsAt: zonedLocalInstant(
          '2027-01-06',
          DATE_ONLY_WALL_CLOCK,
          REGISTRATION_TIME_ZONE,
        ),
      },
    });
    expect(fetchJson).toHaveBeenCalledWith(CA_REST);
  });

  it('maps a full class whose waiting list still has room', async () => {
    const fetchJson = vi.fn(async () =>
      fetched(
        payload({
          activity_id: Number(ACTIVITY_ID),
          activity_name: 'Adapted Ultra Swim - Beginner',
          space_status: 'Full',
          space_message: 'Waiting List registration is open. 2 persons are on waiting list.',
          space_type: 3,
          first_date: '2027-01-04',
        }),
      ),
    );

    await expect(readActiveNetClassAvailability(TARGET, fetchJson)).resolves.toMatchObject({
      outcome: 'reading',
      reading: {
        status: 'read',
        state: 'full',
        spotsLeft: null,
        waitlistRoom: true,
        session: 'Adapted Ultra Swim - Beginner',
      },
    });
  });

  it('maps a full class whose waitlist is full', async () => {
    const fetchJson = vi.fn(async () =>
      fetched(
        payload({
          activity_id: Number(ACTIVITY_ID),
          activity_name: 'Saturday skate',
          space_status: 'Full',
          space_message: 'Waiting List Full',
          space_type: 3,
        }),
      ),
    );

    await expect(readActiveNetClassAvailability(TARGET, fetchJson)).resolves.toMatchObject({
      outcome: 'reading',
      reading: { status: 'read', state: 'waitlist_full', waitlistRoom: false },
    });
  });

  it('maps a closed registration window', async () => {
    const fetchJson = vi.fn(async () =>
      fetched(
        payload({
          activity_id: Number(ACTIVITY_ID),
          activity_name: 'Winter camp',
          space_status: 'Registration Closed',
        }),
      ),
    );

    await expect(readActiveNetClassAvailability(TARGET, fetchJson)).resolves.toMatchObject({
      outcome: 'reading',
      reading: { status: 'not_registrable', reason: 'closed' },
    });
  });

  it('falls back when the REST call fails, returns HTML, or cannot be parsed', async () => {
    await expect(
      readActiveNetClassAvailability(TARGET, async () => ({
        outcome: 'refused',
        reason: 'http_status',
        status: 503,
      })),
    ).resolves.toEqual({ outcome: 'fallback' });

    await expect(
      readActiveNetClassAvailability(TARGET, async () =>
        fetched('<html><div id="app"></div></html>'),
      ),
    ).resolves.toEqual({ outcome: 'fallback' });

    await expect(
      readActiveNetClassAvailability(TARGET, async () => fetched({ body: {} })),
    ).resolves.toEqual({ outcome: 'fallback' });
  });

  it('does not fetch REST for a page that is not an ActiveNet activity', async () => {
    const fetchJson = vi.fn(async () => fetched(payload({})));
    await expect(
      readActiveNetClassAvailability(
        { ...TARGET, sourceUrl: 'https://recreation.example.org/swim' },
        fetchJson,
      ),
    ).resolves.toEqual({ outcome: 'fallback' });
    expect(fetchJson).not.toHaveBeenCalled();
  });
});

describe('createClassAvailabilityReader — ActiveNet REST then HTML fallback', () => {
  const extract = vi.fn(async () => {
    throw new Error('the model must not be asked when REST classified the class');
  });

  it('reads REST JSON and never asks the model or the HTML fetcher', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const fetchBody = vi.fn(async () => fetched('<html><div id="app"></div></html>'));
    const fetchJson = vi.fn(async () =>
      fetched(
        payload({
          activity_id: Number(ACTIVITY_ID),
          activity_name: 'Preschool Swim',
          space_status: 'Full',
          space_message: 'Waiting List registration is open.',
          space_type: 3,
        }),
      ),
    );
    const reader = createClassAvailabilityReader({ fetchBody, fetchJson, extract });

    await expect(
      reader({
        ...TARGET,
        sourceUrl: `${CA_PAGE}?onlineSiteId=0&from_original_cui=true`,
      }),
    ).resolves.toMatchObject({ status: 'read', state: 'full', waitlistRoom: true });
    expect(fetchJson).toHaveBeenCalledWith(CA_REST);
    expect(fetchBody).not.toHaveBeenCalled();
    expect(extract).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('falls back to the HTML reader when REST fails', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const html = `<html><body>
<h1>City of Riverton</h1>
<table>
<tr><td>Preschool Swim - Tuesdays 4:30 PM</td><td>Full - Waitlist open</td></tr>
</table></body></html>`;
    const fetchBody = vi.fn(async () => fetched(html));
    const fetchJson = vi.fn(async () => ({
      outcome: 'failed' as const,
      reason: 'timeout' as const,
    }));
    const htmlExtract = vi.fn(async () => ({
      page_kind: 'program_page' as const,
      session_quote: 'Preschool Swim - Tuesdays 4:30 PM',
      sessions_matching: 'one' as const,
      availability_quote: 'Full - Waitlist open',
      waitlist_quote: 'Waitlist open',
      schedule_quote: 'Tuesdays 4:30 PM',
      session_start_quote: null,
      session_start_date_text: null,
      session_start: null,
      state: 'full' as const,
      spots_left: null,
      waitlist_room: true,
      confidence: 0.9,
    }));
    const reader = createClassAvailabilityReader({
      fetchBody,
      fetchJson,
      extract: htmlExtract,
    });

    await expect(reader(TARGET)).resolves.toMatchObject({
      status: 'read',
      state: 'full',
      session: 'Preschool Swim - Tuesdays 4:30 PM',
    });
    expect(fetchJson).toHaveBeenCalledWith(CA_REST);
    expect(fetchBody).toHaveBeenCalledTimes(1);
    expect(htmlExtract).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });
});

describe('ACTIVE_NET_JSON_ACCEPT', () => {
  it('asks for JSON', () => {
    expect(ACTIVE_NET_JSON_ACCEPT).toBe('application/json');
  });
});
