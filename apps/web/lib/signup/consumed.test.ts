import { schema } from '@hale/db';
import { describe, expect, it } from 'vitest';
import { makeFakeDb } from '~/lib/channel/intake/fakes';
import { inboundSignupConsumed, markInboundSignupConsumed } from './consumed';

const FAMILY = '00000000-0000-4000-8000-000000000011';
const PARENT = '00000000-0000-4000-8000-000000000012';
const NOW = new Date('2026-12-29T18:13:00.000Z');

async function inbound(
  fake: ReturnType<typeof makeFakeDb>,
  providerMessageId: string,
): Promise<string> {
  const [row] = await fake.db
    .insert(schema.channelMessages)
    .values({
      familyId: FAMILY,
      parentUserId: PARENT,
      channel: 'sms',
      direction: 'in',
      category: 'reply',
      status: 'delivered',
      providerMessageId,
      body: 'hello',
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('inbound row missing');
  return row.id;
}

describe('inboundSignupConsumed', () => {
  it('leaves an ordinary inbound unconsumed when the store returns every ledger row', async () => {
    const fake = makeFakeDb();
    await inbound(fake, 'msg-earlier');
    const current = await inbound(fake, 'msg-now');

    await expect(
      inboundSignupConsumed(fake.db, {
        familyId: FAMILY,
        inboundChannelMessageId: current,
        providerMessageId: 'msg-now',
      }),
    ).resolves.toBe(false);
  });

  it('finds the consumed inbound even when it is not the first ledger row', async () => {
    const fake = makeFakeDb();
    await inbound(fake, 'msg-earlier');
    const consumed = await inbound(fake, 'msg-none');
    await markInboundSignupConsumed(fake.db, {
      familyId: FAMILY,
      inboundChannelMessageId: consumed,
      now: NOW,
    });

    await expect(
      inboundSignupConsumed(fake.db, {
        familyId: FAMILY,
        providerMessageId: 'msg-none',
      }),
    ).resolves.toBe(true);
    await expect(
      inboundSignupConsumed(fake.db, {
        familyId: FAMILY,
        providerMessageId: 'msg-earlier',
      }),
    ).resolves.toBe(false);
  });
});
