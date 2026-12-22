import { EventEmitter } from 'node:events';
import type { RequestOptions } from 'node:https';
import type { AgentClient } from '@hale/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLiveClassAvailabilityReader } from './class-availability';
import { stripHtml } from './fetch';

const network = vi.hoisted(() => ({ request: vi.fn(), lookup: vi.fn() }));
const forceToolJson = vi.hoisted(() => vi.fn());
vi.mock('node:https', () => ({ request: network.request }));
vi.mock('node:dns/promises', () => ({ lookup: network.lookup }));
// Client-port stand-in so this test can prove the redirected page bytes were read.
// Quote checks still run on the page text. This is not a model-judgement test.
vi.mock('~/lib/pipeline/structured', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/lib/pipeline/structured')>();
  return { ...actual, forceToolJson };
});

type FakeRequest = EventEmitter & {
  end: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};
type Opened = {
  url: string;
  respond: (response: EventEmitter) => void;
};
let opened: Opened[];
const latest = () => {
  const current = opened[opened.length - 1];
  if (!current) throw new Error('no request opened');
  return current;
};

const DETAIL = 'https://anc.ca.apm.activecommunities.com/toronto/activity/search/detail/202962';
const REST =
  'https://anc.ca.apm.activecommunities.com/toronto/rest/activity/detail/202962?locale=en-US';
const PAGE_HTML = `<html><body>
<h1>City of Toronto</h1>
<table>
<tr><td>Preschool Swim - Saturdays 9:00 AM</td><td>3 spots left</td></tr>
</table></body></html>`;
const PAGE_TEXT = stripHtml(PAGE_HTML);
const REST_JSON = JSON.stringify({
  headers: { response_code: '0000' },
  body: {
    detail: {
      activity_id: 202962,
      activity_name: 'Preschool Swim - Saturdays 9:00 AM',
      space_status: '3 openings remaining',
      first_date: '2027-01-06',
    },
  },
});

function extraction() {
  return {
    page_kind: 'program_page' as const,
    session_quote: 'Preschool Swim - Saturdays 9:00 AM',
    sessions_matching: 'one' as const,
    availability_quote: '3 spots left',
    waitlist_quote: null,
    schedule_quote: 'Saturdays 9:00 AM',
    session_start_quote: null,
    session_start_date_text: null,
    session_start: null,
    state: 'open' as const,
    spots_left: 3,
    waitlist_room: null,
    confidence: 0.9,
  };
}

function response(status = 200, headers: Record<string, string> = {}) {
  return Object.assign(new EventEmitter(), { statusCode: status, headers, destroy: vi.fn() });
}

async function flushMicrotasks(): Promise<void> {
  for (let step = 0; step < 8; step += 1) await Promise.resolve();
}

beforeEach(() => {
  opened = [];
  vi.spyOn(console, 'info').mockImplementation(() => {});
  network.lookup.mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  forceToolJson.mockResolvedValue({ value: extraction() });
  network.request.mockImplementation(
    (url: string, _options: RequestOptions, respond: Opened['respond']) => {
      const req: FakeRequest = Object.assign(new EventEmitter(), {
        end: vi.fn(),
        destroy: vi.fn(),
      });
      opened.push({ url, respond });
      return req;
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const target = {
  sourceUrl: DETAIL,
  label: 'Saturday preschool swim',
  anchor: null,
  lastDigest: null,
};

const client = { messages: { create: vi.fn() } } as unknown as AgentClient;

describe('live class availability follows ActiveNet locale redirects', () => {
  it('reads ActiveNet REST JSON and never asks the model', async () => {
    const pending = createLiveClassAvailabilityReader(client)(target);
    expect(opened[0]?.url).toBe(REST);
    const res = response();
    latest().respond(res);
    res.emit('data', Buffer.from(REST_JSON));
    res.emit('end');
    await expect(pending).resolves.toMatchObject({
      status: 'read',
      state: 'open',
      spotsLeft: 3,
      session: 'Preschool Swim - Saturdays 9:00 AM',
    });
    expect(forceToolJson).not.toHaveBeenCalled();
  });

  it('reads availability after a 302 to the same detail URL with locale when REST fails', async () => {
    const pending = createLiveClassAvailabilityReader(client)(target);
    expect(opened[0]?.url).toBe(REST);
    latest().respond(response(503));
    await flushMicrotasks();
    expect(opened[1]?.url).toBe(DETAIL);
    latest().respond(response(302, { location: `${DETAIL}?locale=en-US` }));
    await flushMicrotasks();
    expect(network.request).toHaveBeenCalledTimes(3);
    expect(opened[2]?.url).toBe(`${DETAIL}?locale=en-US`);
    const res = response();
    latest().respond(res);
    res.emit('data', Buffer.from(PAGE_HTML));
    res.emit('end');
    await expect(pending).resolves.toMatchObject({
      status: 'read',
      state: 'open',
      spotsLeft: 3,
      session: 'Preschool Swim - Saturdays 9:00 AM',
    });
    expect(forceToolJson).toHaveBeenCalledTimes(1);
    expect(PAGE_TEXT).toContain('3 spots left');
  });

  it.each(['http://127.0.0.1/admin', 'http://169.254.169.254/latest/meta-data'])(
    'still refuses a redirect to %s',
    async (location) => {
      const pending = createLiveClassAvailabilityReader(client)(target);
      latest().respond(response(503));
      await flushMicrotasks();
      latest().respond(response(302, { location }));
      await expect(pending).resolves.toEqual({
        status: 'refused',
        reason: 'redirect_refused',
      });
      expect(network.request).toHaveBeenCalledTimes(2);
      expect(forceToolJson).not.toHaveBeenCalled();
    },
  );

  it('refuses more than three redirects and never asks the model', async () => {
    const pending = createLiveClassAvailabilityReader(client)(target);
    latest().respond(response(503));
    await flushMicrotasks();
    const hops = [
      `${DETAIL}?locale=en-US`,
      `${DETAIL}?locale=en-US&hop=2`,
      `${DETAIL}?locale=en-US&hop=3`,
      `${DETAIL}?locale=en-US&hop=4`,
    ];
    for (const location of hops) {
      latest().respond(response(302, { location }));
      await flushMicrotasks();
    }
    await expect(pending).resolves.toEqual({ status: 'refused', reason: 'redirected' });
    expect(network.request).toHaveBeenCalledTimes(5);
    expect(forceToolJson).not.toHaveBeenCalled();
  });
});
