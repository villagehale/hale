import { beforeEach, describe, expect, it } from 'vitest';
import {
  type GmailRejudgeGet,
  listGmailIdsForRejudge,
  readGmailRejudgeEnvelope,
} from './rejudge-gmail';
import { resetScreenMailPace } from './screen-mail';

/**
 * Gmail list and read for the manual re-judge. The HTTP client is a fake at the
 * fetch port. No mailbox is contacted, and the token below is not a credential.
 */

const TOKEN = 'test-access-token';
const SINCE = new Date('2026-12-07T00:00:00.000Z');
const NOW = new Date('2026-12-09T00:00:00.000Z');

function fakeGet(handler: (url: string) => { status: number; body?: unknown }): {
  get: GmailRejudgeGet;
  urls: string[];
} {
  const urls: string[] = [];
  const get: GmailRejudgeGet = async (url, init) => {
    urls.push(url);
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    const response = handler(url);
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      json: async () => response.body,
    };
  };
  return { get, urls };
}

describe('listGmailIdsForRejudge', () => {
  it('walks oldest day first, skips ids already judged, and drops sent and draft mail from the query', async () => {
    const { get, urls } = fakeGet((url) => {
      const q = new URL(url).searchParams.get('q') ?? '';
      expect(q).toContain('-in:sent');
      expect(q).toContain('-in:draft');
      const day = q.includes(`after:${Math.floor(SINCE.getTime() / 1000) - 1}`)
        ? 'first'
        : 'second';
      return {
        status: 200,
        body: { messages: [{ id: day === 'first' ? 'already' : 'older-missed' }, { id: 'fresh' }] },
      };
    });

    const listed = await listGmailIdsForRejudge(get, TOKEN, SINCE, NOW, 10, new Set(['already']));

    expect(listed).toEqual({ ids: ['fresh', 'older-missed'], truncated: false });
    expect(urls).toHaveLength(2);
    const firstQuery = new URL(urls[0] ?? '').searchParams.get('q') ?? '';
    expect(firstQuery).toContain(`after:${Math.floor(SINCE.getTime() / 1000) - 1}`);
  });

  it('a 429 stops the run as throttled', async () => {
    const { get } = fakeGet(() => ({ status: 429, body: {} }));
    await expect(listGmailIdsForRejudge(get, TOKEN, SINCE, NOW, 10, new Set())).resolves.toEqual({
      throttled: true,
    });
  });

  it('a 403 stops the run as throttled', async () => {
    const { get } = fakeGet(() => ({ status: 403, body: {} }));
    await expect(listGmailIdsForRejudge(get, TOKEN, SINCE, NOW, 10, new Set())).resolves.toEqual({
      throttled: true,
    });
  });

  it('stops at the page bound and names the run truncated', async () => {
    let pages = 0;
    const { get } = fakeGet(() => {
      pages += 1;
      return { status: 200, body: { messages: [{ id: `m${pages}` }], nextPageToken: 'more' } };
    });

    const listed = await listGmailIdsForRejudge(get, TOKEN, SINCE, NOW, 100, new Set());

    expect(listed).toEqual({
      ids: Array.from({ length: 30 }, (_, index) => `m${index + 1}`),
      truncated: true,
    });
    expect(pages).toBe(30);
  });
});

describe('readGmailRejudgeEnvelope', () => {
  beforeEach(() => {
    resetScreenMailPace();
  });

  it('reads the screened body from the same full-message get the sweep uses', async () => {
    const body = 'The cottage note is only in this body.';
    const { get, urls } = fakeGet(() => ({
      status: 200,
      body: {
        snippet: 'bring shoes',
        payload: {
          mimeType: 'text/plain',
          headers: [
            { name: 'Subject', value: 'Saturday practice' },
            { name: 'From', value: 'coach@example.test' },
          ],
          body: { data: Buffer.from(body, 'utf8').toString('base64url') },
        },
      },
    }));

    await expect(readGmailRejudgeEnvelope(get, TOKEN, 'msg/1')).resolves.toEqual({
      title: body,
      sender: 'coach@example.test',
    });
    expect(urls[0]).toContain('/messages/msg%2F1');
    expect(urls[0]).toContain('format=full');
    expect(urls[0]).not.toContain('format=metadata');
  });

  it('a 404 is missing', async () => {
    const { get } = fakeGet(() => ({ status: 404, body: {} }));
    await expect(readGmailRejudgeEnvelope(get, TOKEN, 'gone')).resolves.toBe('missing');
  });

  it('a 429 or 403 is throttled and any other error is failed', async () => {
    const throttled = fakeGet(() => ({ status: 429, body: {} }));
    await expect(readGmailRejudgeEnvelope(throttled.get, TOKEN, 'm')).resolves.toBe('throttled');
    resetScreenMailPace();
    const forbidden = fakeGet(() => ({ status: 403, body: {} }));
    await expect(readGmailRejudgeEnvelope(forbidden.get, TOKEN, 'm')).resolves.toBe('throttled');
    resetScreenMailPace();
    const failed = fakeGet(() => ({ status: 500, body: {} }));
    await expect(readGmailRejudgeEnvelope(failed.get, TOKEN, 'm')).resolves.toBe('failed');
  });
});
