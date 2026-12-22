import { schema } from '@hale/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertProactiveSendAllowed, buildOutboundGatePorts } from '~/lib/channel/outbound-gate';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';

// Live 2026-12-21: a parent with sms_service_messages granted and no proactive_watch
// row was told they had not opted in, and no watched_spots row was written.
const KEY = Buffer.alloc(32, 7).toString('base64');
const MIDDAY = new Date('2026-07-16T16:00:00.000Z');

let db: TestDb;
let phones = 0;

beforeAll(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', KEY);
  db = await createTestDb();
});
afterAll(async () => {
  await db.close();
});

async function enrolledParent() {
  phones += 1;
  const seeded = await seedFamily(db.database);
  const phone = `+1416555${String(1000 + phones).slice(-4)}`;
  await db.database.insert(schema.parentChannels).values({
    familyId: seeded.familyId,
    userId: seeded.parentUserId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(phone),
    phoneE164Hash: phoneBlindIndex(phone),
    verifiedAt: new Date(MIDDAY.getTime() - 86_400_000),
  });
  return seeded;
}

async function grantSms(
  parent: { familyId: string; parentUserId: string },
  over: { granted?: boolean; revokedAt?: Date | null; scope?: string } = {},
) {
  await db.database.insert(schema.consentRecords).values({
    familyId: parent.familyId,
    userId: parent.parentUserId,
    consentType: 'sms_service_messages',
    consentScope: over.scope ?? 'sms_intake_origination',
    granted: over.granted ?? true,
    revokedAt: over.revokedAt ?? null,
    policyVersion: 'sms_service_messages:v2',
    grantedAt: MIDDAY,
  });
}

describe('a class the parent asked Hale to watch', () => {
  it('may be watched and texted on a live service-text grant, with no radar row', async () => {
    const parent = await enrolledParent();
    await grantSms(parent);
    const ports = buildOutboundGatePorts(db.database);

    expect(await ports.watchConsentGranted(parent.parentUserId)).toBe(false);
    expect(await ports.spotWatchConsentGranted?.(parent.parentUserId)).toBe(true);
    await expect(
      assertProactiveSendAllowed(
        {
          familyId: parent.familyId,
          parentUserId: parent.parentUserId,
          kind: 'spot_open',
          now: MIDDAY,
        },
        ports,
      ),
    ).resolves.toMatchObject({ allowed: true });
    await expect(
      assertProactiveSendAllowed(
        {
          familyId: parent.familyId,
          parentUserId: parent.parentUserId,
          kind: 'nudge',
          now: MIDDAY,
        },
        ports,
      ),
    ).resolves.toEqual({ allowed: false, reason: 'no_watch_consent' });
    await expect(
      assertProactiveSendAllowed(
        {
          familyId: parent.familyId,
          parentUserId: parent.parentUserId,
          kind: 'activity_followup',
          now: MIDDAY,
        },
        ports,
      ),
    ).resolves.toMatchObject({ allowed: true });
  });

  it('refuses when the newest service-text row is a no, or the radar was declined', async () => {
    const declined = await enrolledParent();
    await grantSms(declined, { granted: false });
    const revoked = await enrolledParent();
    await grantSms(revoked, { revokedAt: MIDDAY });
    const radarNo = await enrolledParent();
    await grantSms(radarNo);
    await db.database.insert(schema.consentRecords).values({
      familyId: radarNo.familyId,
      userId: radarNo.parentUserId,
      consentType: 'proactive_watch',
      consentScope: 'proactive_watch',
      granted: false,
      policyVersion: 'proactive_watch',
      grantedAt: new Date(MIDDAY.getTime() + 1_000),
    });
    const ports = buildOutboundGatePorts(db.database);

    expect(await ports.spotWatchConsentGranted?.(declined.parentUserId)).toBe(false);
    expect(await ports.spotWatchConsentGranted?.(revoked.parentUserId)).toBe(false);
    expect(await ports.spotWatchConsentGranted?.(radarNo.parentUserId)).toBe(false);
    await expect(
      assertProactiveSendAllowed(
        {
          familyId: radarNo.familyId,
          parentUserId: radarNo.parentUserId,
          kind: 'activity_followup',
          now: MIDDAY,
        },
        ports,
      ),
    ).resolves.toEqual({ allowed: false, reason: 'no_watch_consent' });
  });

  it('does not treat a co-parent seating grant as consent to watch a class', async () => {
    const seated = await enrolledParent();
    await grantSms(seated, { scope: 'sms_coparent_invite_reply' });
    const ports = buildOutboundGatePorts(db.database);
    expect(await ports.spotWatchConsentGranted?.(seated.parentUserId)).toBe(false);
  });
});
