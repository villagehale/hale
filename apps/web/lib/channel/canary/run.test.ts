import { type Database, schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LINQ_WEBHOOK_VERSION, verifyLinqWebhookSignature } from '~/lib/channel/linq/signature';
import { schedulePeriodSeconds } from '~/lib/cron/deadman';
import { phoneBlindIndex } from '~/lib/crypto/blind-index';
import { encryptString } from '~/lib/crypto/string-cipher';
import { failurePageOpsPager } from '~/lib/monitoring/failure-page';
import { type SeededFamily, type TestDb, createTestDb, seedFamily } from '~/lib/testing/pglite';
import vercelConfig from '~/vercel.json';
import { PROD_COACH_APOLOGIES } from './coach-path';
import { CANARY_ANSWERED_ACTION, CANARY_PHONE_E164, canaryChannel } from './config';
import { CANARY_SID_PREFIX, VERIFY_NOT_BEFORE_MS, runInboundCanary } from './run';

/**
 * The write side, over the real tables.
 *
 * The order is the design: config, then household, then INJECT, then verify
 * the PREVIOUS tick. Inject-before-verify is what makes a broken lane keep
 * being probed and clears the alarm on the tick after a fix lands; the
 * household check ahead of both is what stops an unseeded canary reaching the
 * intake path, where an unknown `From` would start a conversation and text the
 * probe number every ten minutes.
 */

const KEY = Buffer.alloc(32, 11).toString('base64');
const LINQ_KEY_BYTES = Buffer.alloc(32, 9);
const LINQ_SECRET = `whsec_${LINQ_KEY_BYTES.toString('base64')}`;
const APP_URL = 'https://app.villagehale.com';
const NOW = new Date('2026-09-09T12:04:30.000Z');
const CANARY_CRON_PATH = '/api/cron/inbound-canary';

let db: TestDb;
let canary: SeededFamily;
/** What reached #ops: the real pager, with only the Slack post faked. */
let posted: string[];

interface Capture {
  url: string;
  body: string;
  signature: string | null;
  webhookId: string | null;
  timestamp: string | null;
}

/**
 * A fake door that answers `status`, records what crossed the wire, and — on a
 * 2xx — does the one thing the real door does that this cron can see: writes the
 * inbound `channel_messages` row, stamped `sentAt = its own clock`
 * the Linq door records.
 *
 * That clock belongs to the WEBHOOK instance, not to the cron's. `skewMs` is the
 * difference, and NEGATIVE skew — the webhook running behind — is the only case
 * the verify window's upper bound exists for. Without the bound, the canary
 * selects the row it posted milliseconds ago, whose answer cannot have landed
 * yet (the drain kick is async), and pages every tick forever.
 */
function fakeDoor(options: { status?: number; skewMs?: number } = {}): {
  fetch: typeof globalThis.fetch;
  calls: Capture[];
} {
  const { status = 200, skewMs = 0 } = options;
  const calls: Capture[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = String(init.body);
    const headers = new Headers(init.headers);
    calls.push({
      url,
      body,
      signature: headers.get('webhook-signature'),
      webhookId: headers.get('webhook-id'),
      timestamp: headers.get('webhook-timestamp'),
    });
    if (status < 300) {
      const payload = JSON.parse(body) as { data: { id: string } };
      await db.database.insert(schema.channelMessages).values({
        familyId: canary.familyId,
        parentUserId: canary.parentUserId,
        channel: 'imessage',
        direction: 'in',
        category: 'reply',
        providerMessageId: payload.data.id,
        status: 'delivered',
        body: 'CANARY',
        sentAt: new Date(NOW.getTime() + skewMs),
      });
    }
    return new Response('{}', { status });
  }) as unknown as typeof globalThis.fetch;
  return { fetch: fetchImpl, calls };
}

function run(fetchImpl: typeof globalThis.fetch, now = NOW): Promise<void> {
  const post = async (text: string) => {
    posted.push(text);
    return 'sent' as const;
  };
  return runInboundCanary({
    database: db.database,
    fetch: fetchImpl,
    now: () => now,
    pager: failurePageOpsPager(() => db.database, { post, now }),
  });
}

/** A landed injection, as the door records one. */
async function seedPriorInjection(
  database: Database,
  sentAt: Date,
  sid = `${CANARY_SID_PREFIX}2026-09-09T11:54:00.000Z`,
): Promise<string> {
  const [row] = await database
    .insert(schema.channelMessages)
    .values({
      familyId: canary.familyId,
      parentUserId: canary.parentUserId,
      channel: 'sms',
      direction: 'in',
      category: 'reply',
      providerMessageId: sid,
      status: 'delivered',
      body: 'CANARY',
      sentAt,
    })
    .returning({ id: schema.channelMessages.id });
  if (!row) throw new Error('seedPriorInjection: insert returned no row');
  return row.id;
}

async function seedAnswer(database: Database, channelMessageId: string, at: Date): Promise<void> {
  await database.insert(schema.auditLog).values({
    familyId: canary.familyId,
    actor: canary.parentUserId,
    actionTaken: CANARY_ANSWERED_ACTION,
    targetTable: 'channel_messages',
    targetId: channelMessageId,
    occurredAt: at,
  });
}

beforeAll(async () => {
  db = await createTestDb();
  canary = await seedFamily(db.database, 'Hale inbound canary');
}, 120_000);

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  process.env.APP_ENCRYPTION_KEY = KEY;
  vi.stubEnv('APP_URL', APP_URL);
  vi.stubEnv('LINQ_API_KEY', 'linq_test_key');
  vi.stubEnv('LINQ_WEBHOOK_SECRET', LINQ_SECRET);
  vi.stubEnv('LINQ_FROM_E164', '+16462352164');

  posted = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await db.database.delete(schema.rateLimits);
  await db.database.delete(schema.auditLog);
  await db.database.delete(schema.channelMessages);
  await db.database.delete(schema.parentChannels);
  await db.database.insert(schema.parentChannels).values({
    userId: canary.parentUserId,
    familyId: canary.familyId,
    kind: 'sms',
    phoneE164Encrypted: encryptString(CANARY_PHONE_E164),
    phoneE164Hash: phoneBlindIndex(CANARY_PHONE_E164),
    verifiedAt: NOW,
  });
});

afterEach(() => {
  process.env.APP_ENCRYPTION_KEY = '';
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('runInboundCanary · the injection', () => {
  it('signs the body exactly as the Linq door verifies it', async () => {
    const door = fakeDoor();
    const prior = await seedPriorInjection(db.database, new Date(NOW.getTime() - 10 * 60_000));
    await seedAnswer(db.database, prior, NOW);

    await run(door.fetch);

    const [call] = door.calls;
    if (!call) throw new Error('the canary never posted');
    expect(call.url).toBe(`${APP_URL}/api/channels/linq/inbound?version=${LINQ_WEBHOOK_VERSION}`);

    expect(
      verifyLinqWebhookSignature({
        secret: LINQ_SECRET,
        rawBody: call.body,
        webhookId: call.webhookId,
        timestamp: call.timestamp,
        signature: call.signature,
        now: NOW,
      }),
    ).toBe(true);

    const payload = JSON.parse(call.body) as {
      data: { id: string; sender_handle: { handle: string }; parts: Array<{ value: string }> };
    };
    expect(payload.data.sender_handle.handle).toBe('+14375550100');
    expect(payload.data.parts[0]?.value).toBe('CANARY');
    // Minute-truncated: a double invocation inside one minute lands on the
    // partial unique index as a 'duplicate' rather than as a second turn.
    expect(payload.data.id).toBe(`${CANARY_SID_PREFIX}2026-09-09T12:04:00.000Z`);
  });

  it('a signature over a different body is refused by that same verifier', async () => {
    const door = fakeDoor();
    const prior = await seedPriorInjection(db.database, new Date(NOW.getTime() - 10 * 60_000));
    await seedAnswer(db.database, prior, NOW);

    await run(door.fetch);
    const [call] = door.calls;
    if (!call) throw new Error('the canary never posted');

    expect(
      verifyLinqWebhookSignature({
        secret: LINQ_SECRET,
        rawBody: '{"event_type":"message.received"}',
        webhookId: call.webhookId,
        timestamp: call.timestamp,
        signature: call.signature,
        now: NOW,
      }),
    ).toBe(false);
  });
});

describe('runInboundCanary · fail-closed ordering', () => {
  it('refuses before posting anything when Linq is not configured', async () => {
    vi.stubEnv('LINQ_API_KEY', '');
    const door = fakeDoor();

    await expect(run(door.fetch)).rejects.toThrow(/not configured/);
    expect(door.calls).toHaveLength(0);
  });

  it('refuses before posting anything when the household is inactive', async () => {
    // Revoked (or never-verified) is refuse-closed: seedCanaryHousehold names
    // `inactive` and does not re-activate. An unknown `From` must never reach
    // intake and text +1 437-555-0100 every tick.
    await db.database
      .update(schema.parentChannels)
      .set({ revokedAt: NOW })
      .where(eq(schema.parentChannels.familyId, canary.familyId));
    const door = fakeDoor();

    await expect(run(door.fetch)).rejects.toThrow(/household inactive/);
    expect(door.calls).toHaveLength(0);
  });

  it('re-seeds a missing household, then injects before verifying', async () => {
    // Roster wipe (hard-delete of test families) can take the canary with it.
    // Seed restores the household; this tick still has no previous inject to
    // verify, so it pages once and the next tick clears the alarm.
    await db.database.delete(schema.parentChannels);
    const door = fakeDoor();

    await expect(run(door.fetch)).rejects.toThrow(/no injection in the last 125 minutes/);
    expect(door.calls).toHaveLength(1);
    expect(await canaryChannel(db.database)).not.toBeNull();
  });

  it('names the door when the door refuses the injection', async () => {
    const door = fakeDoor({ status: 403 });

    // 403 is a bad signature, 503 is linq_not_configured — either way
    // the webhook itself is the thing to look at, and the throw says so.
    await expect(run(door.fetch)).rejects.toThrow(/door refused the injection \(403\)/);
  });

  it('pages when no injection landed, having injected FIRST', async () => {
    const door = fakeDoor();

    await expect(run(door.fetch)).rejects.toThrow(/no injection in the last 125 minutes/);
    // Inject-before-verify: a broken lane keeps being probed, so the alarm
    // clears itself on the tick after the fix lands.
    expect(door.calls).toHaveLength(1);
  });

  it('pages when the turn landed but nothing answered it', async () => {
    const door = fakeDoor();
    await seedPriorInjection(db.database, new Date(NOW.getTime() - 10 * 60_000));

    await expect(run(door.fetch)).rejects.toThrow(/was never answered/);
  });

  it('passes when the previous tick landed AND carries its answer', async () => {
    const door = fakeDoor();
    const prior = await seedPriorInjection(db.database, new Date(NOW.getTime() - 10 * 60_000));
    await seedAnswer(db.database, prior, new Date(NOW.getTime() - 10 * 60_000 + 1_000));

    await expect(run(door.fetch)).resolves.toBeUndefined();
  });

  it('refuses to count an answer from BEFORE the window — a stopped canary cannot look alive', async () => {
    const door = fakeDoor();
    const stale = new Date(NOW.getTime() - 130 * 60_000);
    const prior = await seedPriorInjection(db.database, stale);
    await seedAnswer(db.database, prior, stale);

    await expect(run(door.fetch)).rejects.toThrow(/no injection in the last 125 minutes/);
  });

  it('grades the PREVIOUS tick, never the row it just posted, even with the door ninety seconds behind', async () => {
    // The row the door just wrote carries the WEBHOOK instance's clock. Nothing
    // guarantees it is later than the cron's — so the upper bound, not the
    // ordering of two wall clocks, is what keeps this tick out of its own
    // verdict. Grading it would read a turn whose answer the drain has not had
    // time to write, and page every ten minutes forever.
    const door = fakeDoor({ skewMs: -90_000 });
    const prior = await seedPriorInjection(db.database, new Date(NOW.getTime() - 10 * 60_000));
    await seedAnswer(db.database, prior, new Date(NOW.getTime() - 10 * 60_000 + 1_000));

    await expect(run(door.fetch)).resolves.toBeUndefined();

    // Positive control: the injection really did land, so the pass above is not
    // the door quietly writing nothing.
    const landed = await db.database
      .select({ id: schema.channelMessages.id })
      .from(schema.channelMessages)
      .where(
        eq(
          schema.channelMessages.providerMessageId,
          `${CANARY_SID_PREFIX}2026-09-09T12:04:00.000Z`,
        ),
      );
    expect(landed).toHaveLength(1);
  });

  it('keeps a window wide enough for two ticks of the SHIPPED cadence', async () => {
    // The 125 minutes and the manifest's hourly `9 * * * *` are one decision in two files.
    // At a 20-minute cadence the previous tick sits at the very edge and any
    // scheduler lag reads as "no injection" — a false page, from an edit that
    // never touched this file.
    const entry = vercelConfig.crons.find((cron) => cron.path === CANARY_CRON_PATH);
    if (!entry) throw new Error(`${CANARY_CRON_PATH} is not in vercel.json`);

    expect(VERIFY_NOT_BEFORE_MS).toBeGreaterThan(2 * schedulePeriodSeconds(entry.schedule) * 1_000);
  });
});

describe('runInboundCanary · a failed tick pages #ops within one canary period', () => {
  it('a turn that was never answered pages inbound_canary_failed, and the tick still throws', async () => {
    const door = fakeDoor();
    await seedPriorInjection(db.database, new Date(NOW.getTime() - 10 * 60_000));

    // Still thrown: cronRoute withholds the heartbeat stamp, so the dead-man stays armed.
    await expect(run(door.fetch)).rejects.toThrow(/was never answered/);
    expect(posted).toEqual(['Hale: ops page. site inbound_canary_failed. stage never_answered.']);
  });

  it.each([
    { stage: 'not_configured', arrange: () => vi.stubEnv('LINQ_API_KEY', ''), status: 200 },
    { stage: 'injection', arrange: () => undefined, status: 403 },
    { stage: 'not_landed', arrange: () => undefined, status: 200 },
  ])('a tick that fails at $stage pages that stage', async ({ stage, arrange, status }) => {
    arrange();
    const door = fakeDoor({ status });

    await expect(run(door.fetch)).rejects.toThrow(/inbound canary/);
    expect(posted).toEqual([`Hale: ops page. site inbound_canary_failed. stage ${stage}.`]);
  });

  it('positive control: a tick whose previous turn was answered pages nobody', async () => {
    const door = fakeDoor();
    const prior = await seedPriorInjection(db.database, new Date(NOW.getTime() - 10 * 60_000));
    await seedAnswer(db.database, prior, new Date(NOW.getTime() - 10 * 60_000 + 1_000));

    await expect(run(door.fetch)).resolves.toBeUndefined();
    expect(posted).toEqual([]);
  });
});

describe('runInboundCanary · coach path', () => {
  beforeEach(() => {
    vi.stubEnv('COACH_PATH_CANARY_ENABLED', 'true');
  });

  async function coachReply(inboundId: string, body: string, at: Date, part = 0): Promise<void> {
    await db.database.insert(schema.auditLog).values({
      familyId: canary.familyId,
      actor: canary.parentUserId,
      actionTaken: 'sms_canary_coach_reply',
      targetTable: 'channel_messages',
      targetId: inboundId,
      occurredAt: at,
      after: { body, part, deploymentId: 'dpl_test' },
    });
  }

  it('an audit row with no model reply is a failure', async () => {
    const door = fakeDoor();
    const prior = await seedPriorInjection(db.database, new Date(NOW.getTime() - 10 * 60_000));
    await seedAnswer(db.database, prior, new Date(NOW.getTime() - 10 * 60_000 + 1_000));

    await expect(run(door.fetch)).rejects.toThrow(/no model reply/);
  });

  it('a recorded model reply passes', async () => {
    const door = fakeDoor();
    const prior = await seedPriorInjection(db.database, new Date(NOW.getTime() - 10 * 60_000));
    await coachReply(
      prior,
      'EarlyON is 5 to 7 at Acton.',
      new Date(NOW.getTime() - 10 * 60_000 + 2_000),
    );

    await expect(run(door.fetch)).resolves.toBeUndefined();
    expect(posted).toEqual([]);
  });

  it('joins bubbles, so one bubble that is the Prod apology is not the whole reply', async () => {
    const door = fakeDoor();
    const at = new Date(NOW.getTime() - 10 * 60_000);
    const prior = await seedPriorInjection(db.database, at);
    await coachReply(prior, 'Bring a towel.', new Date(at.getTime() + 2_000), 1);
    await coachReply(prior, PROD_COACH_APOLOGIES[0], new Date(at.getTime() + 3_000), 0);

    await expect(run(door.fetch)).resolves.toBeUndefined();
  });

  it('a direction=out row is not the model reply', async () => {
    const door = fakeDoor();
    await seedPriorInjection(db.database, new Date(NOW.getTime() - 10 * 60_000));
    await db.database.insert(schema.channelMessages).values({
      familyId: canary.familyId,
      parentUserId: canary.parentUserId,
      channel: 'imessage',
      direction: 'out',
      category: 'reply',
      status: 'sent',
      body: 'EarlyON is 5 to 7 at Acton.',
      sentAt: new Date(NOW.getTime() - 10 * 60_000 + 2_000),
    });

    await expect(run(door.fetch)).rejects.toThrow(/no model reply/);
  });

  it('either Prod apology fails the tick', async () => {
    const door = fakeDoor();
    const prior = await seedPriorInjection(db.database, new Date(NOW.getTime() - 10 * 60_000));
    await coachReply(prior, PROD_COACH_APOLOGIES[0], new Date(NOW.getTime() - 10 * 60_000 + 2_000));

    await expect(run(door.fetch)).rejects.toThrow(/failure apology/);
  });

  it('a blank recorded reply is no model reply', async () => {
    const door = fakeDoor();
    const prior = await seedPriorInjection(db.database, new Date(NOW.getTime() - 10 * 60_000));
    await coachReply(prior, '   ', new Date(NOW.getTime() - 10 * 60_000 + 2_000));

    await expect(run(door.fetch)).rejects.toThrow(/no model reply/);
  });
});
