import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type LinqFault, fakeLinq, linqTimeout } from '~/lib/channel/linq/one-linq-key.fixture';
import { createLinqTextTransport } from '~/lib/channel/linq/transport';
import { makeFakeDb } from './fakes';
import { handleStop } from './machine';

/**
 * VIL-749 · Linq resends a text whose handling failed, and the opt-out reader writes the
 * confirmation again. Both tries are one message to the parent.
 */

const FLAG = 'ONE_LINQ_KEY_PER_MESSAGE_ENABLED';
const PHONE = '+14375550101';
const key = createHash('sha256').update('intake-stop:in-1').digest('hex');
const NOW = new Date('2026-11-30T15:00:00Z');

beforeEach(() => {
  for (const name of ['VERCEL_ENV', 'PREVIEW_CAPTURE_TRANSPORT']) vi.stubEnv(name, '');
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key_not_a_secret');
  vi.stubEnv('PARENT_SEND_RECEIPT_ENABLED', 'true');
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  vi.stubEnv(FLAG, 'true');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function stop(linq: { fetch: typeof fetch }, confirmation: string) {
  const now = NOW;
  return handleStop(
    makeFakeDb().db,
    {
      phoneE164: PHONE,
      inbound: { from: PHONE, body: 'please stop', providerId: 'in-1', receivedAt: now },
      session: null,
      now,
      providerAnswered: false,
      confirmation,
    },
    { transport: createLinqTextTransport({ chatId: 'chat-1to1', fetch: linq.fetch }) },
  );
}

const UNCLEAR: Array<[string, LinqFault]> = [
  ['a 503', { status: 503, landed: true }],
  ['a timeout', linqTimeout(true)],
  ['a dropped connection', { drop: 'network', landed: true }],
];

describe('the confirmation of an opt-out', () => {
  it('positive control: one POST under the key of the text that asked', async () => {
    const linq = fakeLinq();
    expect(await stop(linq, 'first words')).toEqual({ status: 'stopped', ack: 'sent' });
    expect(linq.keys()).toEqual([key]);
    expect(linq.bubbles).toEqual(['first words']);
  });

  it.each(UNCLEAR)(
    'unclear (%s), then resent in new words: one key, one bubble',
    async (_n, fault) => {
      const linq = fakeLinq([fault]);
      await expect(stop(linq, 'first words')).rejects.toThrow('linq send failed');
      expect(await stop(linq, 'new words')).toEqual({ status: 'stopped', ack: 'sent' });
      expect(linq.keys()).toEqual([key, key]);
      expect(linq.bubbles).toEqual(['first words']);
    },
  );

  it('unclear and never taken: the resend lands once', async () => {
    const linq = fakeLinq([linqTimeout(false)]);
    await expect(stop(linq, 'first words')).rejects.toThrow('linq send failed');
    await stop(linq, 'new words');
    expect(linq.bubbles).toEqual(['new words']);
  });

  it('refused: nothing went and nothing is retried, as main', async () => {
    const linq = fakeLinq([{ status: 403, landed: false }]);
    expect(await stop(linq, 'first words')).toEqual({ status: 'stopped', ack: 'sent' });
    expect(linq.posts).toHaveLength(1);
    expect(linq.bubbles).toEqual([]);
  });

  it('with the flag off, as main: the resend is a second bubble', async () => {
    vi.stubEnv(FLAG, 'false');
    const linq = fakeLinq([linqTimeout(true)]);
    await expect(stop(linq, 'first words')).rejects.toThrow('linq send failed');
    await stop(linq, 'new words');
    expect(new Set(linq.keys()).size).toBe(2);
    expect(linq.bubbles).toEqual(['first words', 'new words']);
  });
});
