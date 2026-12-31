import { describe, expect, it } from 'vitest';
import {
  ACTIVE_NET_SPOT_TIMEOUT_MS,
  ACTIVE_NET_SPOT_USER_AGENT,
  type ActiveNetSpotFetch,
  activeNetSpotRef,
  activeNetSpotRestUrl,
  readActiveNetSpot,
} from './activenet';

/**
 * ActiveNet activity pages are a JS shell. The sweep has to read the REST document
 * instead, and every expectation below is about that document: openings, a full
 * roster, a waitlist, a window that is not open, and a fetch that never answered.
 * No test reaches the network.
 */

const HOST = 'anc.ca.apm.activecommunities.com';
const TENANT = 'toronto';
const ACTIVITY_ID = '213285';
const PAGE = `https://${HOST}/${TENANT}/activity/search/detail/${ACTIVITY_ID}`;
const REST = `https://${HOST}/${TENANT}/rest/activity/detail/${ACTIVITY_ID}?locale=en-US`;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function detailPayload(detail: Record<string, unknown>): unknown {
  return { headers: { response_code: '0000' }, body: { detail } };
}

function scripted(
  handler: (
    url: string,
    init: { signal: AbortSignal; headers: Record<string, string> },
  ) => Promise<Response> | Response,
): { fetchPage: ActiveNetSpotFetch; calls: { url: string; headers: Record<string, string> }[] } {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchPage: ActiveNetSpotFetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return handler(url, init);
  };
  return { fetchPage, calls };
}

describe('activeNetSpotRef', () => {
  it('reads the search-detail path, including a query, a hash, and a trailing slash', () => {
    for (const raw of [PAGE, `${PAGE}/`, `${PAGE}?locale=en-US#fee`]) {
      expect(activeNetSpotRef(raw)).toMatchObject({
        host: HOST,
        tenant: TENANT,
        activityId: ACTIVITY_ID,
      });
    }
  });

  it('reads a Toronto catalog page from the registration REST host', () => {
    // ca.apm REST returns 404. The sweep and the watch have to ask anc.ca.apm.
    for (const id of ['200752', '219213', '205038']) {
      const ref = activeNetSpotRef(
        `https://ca.apm.activecommunities.com/toronto/Activity_Search/class/${id}?locale=en-US`,
      );
      expect(ref).toMatchObject({
        host: 'anc.ca.apm.activecommunities.com',
        tenant: 'toronto',
        activityId: id,
      });
      if (!ref) continue;
      expect(activeNetSpotRestUrl(ref)).toBe(
        `https://anc.ca.apm.activecommunities.com/toronto/rest/activity/detail/${id}?locale=en-US`,
      );
    }
  });

  it('reads the Activity_Search path on apm.activecommunities.com', () => {
    expect(
      activeNetSpotRef(`https://apm.activecommunities.com/civitan/Activity_Search/${ACTIVITY_ID}`),
    ).toMatchObject({
      host: 'apm.activecommunities.com',
      tenant: 'civitan',
      activityId: ACTIVITY_ID,
    });
  });

  it('reads the short activity/detail path', () => {
    expect(
      activeNetSpotRef(`https://${HOST}/${TENANT}/activity/detail/${ACTIVITY_ID}`),
    ).toMatchObject({
      host: HOST,
      tenant: TENANT,
      activityId: ACTIVITY_ID,
    });
  });

  it('reads a US Activity_Search slug path and a query the parent pasted', () => {
    expect(
      activeNetSpotRef(
        'https://anc.apm.activecommunities.com/seattle/Activity_Search/adult-adaptive-swim/95184?locale=en-US',
      ),
    ).toMatchObject({
      host: 'anc.apm.activecommunities.com',
      tenant: 'seattle',
      activityId: '95184',
    });
    expect(
      activeNetSpotRef(
        `https://${HOST}/${TENANT}/activity/search/detail/${ACTIVITY_ID}?onlineSiteId=0&from_original_cui=true`,
      ),
    ).toMatchObject({ host: HOST, tenant: TENANT, activityId: ACTIVITY_ID });
  });

  it('refuses a non-ActiveNet host, http, credentials, and a search listing with no id', () => {
    expect(activeNetSpotRef('https://cityofmarkham.perfectmind.com/course')).toBeNull();
    expect(activeNetSpotRef(PAGE.replace('https://', 'http://'))).toBeNull();
    expect(
      activeNetSpotRef(`https://user:pass@${HOST}/${TENANT}/activity/search/detail/1`),
    ).toBeNull();
    expect(activeNetSpotRef(`https://${HOST}/${TENANT}/activity/search`)).toBeNull();
  });
});

describe('activeNetSpotRestUrl', () => {
  it('rebuilds the REST document from host, tenant and id, never from the pasted path', () => {
    const ref = activeNetSpotRef(`${PAGE}?session=abc`);
    expect(ref).not.toBeNull();
    if (ref === null) throw new Error('expected an ActiveNet activity URL');
    expect(activeNetSpotRestUrl(ref)).toBe(REST);
  });
});

describe('readActiveNetSpot', () => {
  it('reads an open class from openings remaining and total_open', async () => {
    const { fetchPage, calls } = scripted(() =>
      jsonResponse(
        detailPayload({
          activity_id: Number(ACTIVITY_ID),
          activity_name: 'Learn To Skate - Beginner',
          space_status: '3 openings remaining',
          total_open: 3,
          already_enrolled: 17,
        }),
      ),
    );

    const reading = await readActiveNetSpot(PAGE, fetchPage);

    expect(reading).toMatchObject({ state: 'open', waitlistRoom: false, spotsLeft: 3 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(REST);
    expect(calls[0]?.headers.Accept).toBe('application/json');
    expect(calls[0]?.headers['User-Agent']).toBe(ACTIVE_NET_SPOT_USER_AGENT);
  });

  it('reads a live Toronto full class whose waiting list is open from space_message', async () => {
    const { fetchPage } = scripted(() =>
      jsonResponse(
        detailPayload({
          activity_id: Number(ACTIVITY_ID),
          activity_name: 'Adapted Ultra Swim - Beginner',
          space_status: 'Full',
          space_message: 'Waiting List registration is open. 2 persons are on waiting list.',
          space_type: 3,
        }),
      ),
    );

    await expect(readActiveNetSpot(PAGE, fetchPage)).resolves.toMatchObject({
      state: 'full',
      waitlistRoom: true,
      spotsLeft: 0,
    });
  });

  it('reads unlimited openings as open with no printed count', async () => {
    const { fetchPage } = scripted(() =>
      jsonResponse(
        detailPayload({
          activity_id: Number(ACTIVITY_ID),
          space_status: 'Unlimited openings',
          space_type: 2,
        }),
      ),
    );

    await expect(readActiveNetSpot(PAGE, fetchPage)).resolves.toMatchObject({
      state: 'open',
      spotsLeft: null,
    });
  });

  it('reads a full class whose waitlist still has room', async () => {
    const { fetchPage } = scripted(() =>
      jsonResponse(
        detailPayload({
          activity_id: Number(ACTIVITY_ID),
          space_status: 'Waitlist',
          total_open: 0,
          wait_list: true,
          num_on_wait_list: 4,
          max_wait_list: 10,
        }),
      ),
    );

    await expect(readActiveNetSpot(PAGE, fetchPage)).resolves.toMatchObject({
      state: 'full',
      waitlistRoom: true,
      spotsLeft: 0,
    });
  });

  it('reads a full class whose waitlist is full', async () => {
    const { fetchPage } = scripted(() =>
      jsonResponse(
        detailPayload({
          activity_id: Number(ACTIVITY_ID),
          space_status: 'Waitlist Full',
          total_open: 0,
          wait_list: true,
          num_on_wait_list: 10,
          max_wait_list: 10,
        }),
      ),
    );

    await expect(readActiveNetSpot(PAGE, fetchPage)).resolves.toMatchObject({
      state: 'waitlist_full',
      waitlistRoom: false,
    });
  });

  it('reads a full class with no waitlist as full, not as waitlist_full', async () => {
    const { fetchPage } = scripted(() =>
      jsonResponse(
        detailPayload({
          activity_id: Number(ACTIVITY_ID),
          space_status: '0 openings remaining',
          total_open: 0,
          wait_list: false,
        }),
      ),
    );

    await expect(readActiveNetSpot(PAGE, fetchPage)).resolves.toMatchObject({
      state: 'full',
      waitlistRoom: false,
    });
  });

  it('treats a closed window as not registrable', async () => {
    const { fetchPage } = scripted(() =>
      jsonResponse(
        detailPayload({
          activity_id: Number(ACTIVITY_ID),
          space_status: 'Registration Closed',
          total_open: 0,
        }),
      ),
    );

    await expect(readActiveNetSpot(PAGE, fetchPage)).resolves.toEqual({
      state: 'not_registrable',
      reason: 'closed',
    });
  });

  it('treats a window that has not opened as not registrable', async () => {
    const { fetchPage } = scripted(() =>
      jsonResponse(
        detailPayload({
          activity_id: Number(ACTIVITY_ID),
          space_status: 'Registration has not started',
          total_open: 4,
        }),
      ),
    );

    await expect(readActiveNetSpot(PAGE, fetchPage)).resolves.toEqual({
      state: 'not_registrable',
      reason: 'future',
    });
  });

  it('is unreadable when the REST document is missing, HTML, or names another activity', async () => {
    const missing = scripted(() => jsonResponse({ body: {} }));
    await expect(readActiveNetSpot(PAGE, missing.fetchPage)).resolves.toMatchObject({
      state: 'unreadable',
    });

    const html = scripted(
      () =>
        new Response('<html><body>shell</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    );
    await expect(readActiveNetSpot(PAGE, html.fetchPage)).resolves.toMatchObject({
      state: 'unreadable',
    });

    const wrong = scripted(() =>
      jsonResponse(
        detailPayload({ activity_id: 1, space_status: '3 openings remaining', total_open: 3 }),
      ),
    );
    await expect(readActiveNetSpot(PAGE, wrong.fetchPage)).resolves.toMatchObject({
      state: 'unreadable',
      reason: 'wrong_activity',
    });
  });

  it('is unreadable on HTTP failure and does not treat a timeout as a full class', async () => {
    const failed = scripted(() => jsonResponse({ error: 'no' }, 503));
    await expect(readActiveNetSpot(PAGE, failed.fetchPage)).resolves.toEqual({
      state: 'unreadable',
      reason: 'fetch_failed',
    });

    const timedOut = scripted((_url, init) => {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    await expect(readActiveNetSpot(PAGE, timedOut.fetchPage, 20)).resolves.toEqual({
      state: 'unreadable',
      reason: 'fetch_failed',
    });
    expect(ACTIVE_NET_SPOT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it('does not fetch a URL that is not an ActiveNet activity page', async () => {
    const { fetchPage, calls } = scripted(() => jsonResponse({}));
    await expect(
      readActiveNetSpot('https://recreation.example.org/programs/swim', fetchPage),
    ).resolves.toEqual({ state: 'unreadable', reason: 'not_activenet' });
    expect(calls).toEqual([]);
  });
});
