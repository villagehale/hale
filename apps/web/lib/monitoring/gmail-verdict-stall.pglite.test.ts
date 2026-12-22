import { schema } from '@hale/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type TestDb, createTestDb, seedFamily, seedIntegration } from '~/lib/testing/pglite';
import { pageFailureAlerts } from './failure-page';
import {
  EMAIL_ALERT_LANE_ROUTE,
  GMAIL_VERDICT_STALL_ROUTE,
  pageGmailVerdictStalls,
} from './gmail-verdict-stall';

/**
 * The failure-page stall check. Slack is a fake post. No parent text is sent.
 * The subject and sender below are the payload a page must not carry.
 */

const NOW = new Date('2026-12-14T18:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const SUBJECT = 'SECRET SUBJECT';
const SENDER = 'secret-sender@example.test';

let db: TestDb;

async function activeGmail(name: string) {
  const family = await seedFamily(db.database, name);
  const integrationId = await seedIntegration(
    db.database,
    family.familyId,
    family.parentUserId,
    'gmail',
  );
  return { ...family, integrationId };
}

async function gmailEvent(familyId: string, id: string, receivedAt: Date) {
  await db.database.insert(schema.events).values({
    familyId,
    source: 'gmail',
    sourceExternalId: id,
    eventType: 'email',
    payload: { id, subject: SUBJECT, from: SENDER, snippet: 'secret snippet' },
    dedupHash: `${familyId}:${id}`,
    receivedAt,
  });
}

async function verdict(familyId: string, integrationId: string, decidedAt: Date, itemKey: string) {
  await db.database.insert(schema.kidRelevanceVerdicts).values({
    familyId,
    source: 'gmail',
    integrationId,
    itemKey,
    inputHash: `hash-${familyId}-${itemKey}`,
    verdict: 'kid',
    decidedBy: 'model',
    decidedAt,
  });
}

function recorder() {
  const texts: string[] = [];
  const post = async (text: string) => {
    texts.push(text);
    return 'sent' as const;
  };
  return { texts, post };
}

function assertNoMail(texts: readonly string[]) {
  for (const text of texts) {
    expect(text).not.toContain(SUBJECT);
    expect(text).not.toContain(SENDER);
    expect(text).not.toContain('secret snippet');
  }
}

beforeAll(async () => {
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  db = await createTestDb();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.stubEnv('APP_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
  await db.exec(
    'truncate table rate_limits, kid_relevance_verdicts, events, integrations, family_members, families, users cascade',
  );
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await db.close();
});

describe('pageGmailVerdictStalls', () => {
  it('a low-mail family with no new mail never pages', async () => {
    const quiet = await activeGmail('Quiet');
    await gmailEvent(quiet.familyId, 'old-mail', new Date(NOW.getTime() - 48 * HOUR));
    await verdict(
      quiet.familyId,
      quiet.integrationId,
      new Date(NOW.getTime() - 24 * HOUR),
      'old-mail',
    );
    const silent = await activeGmail('Silent');
    const recent = await activeGmail('Recent only');
    await gmailEvent(recent.familyId, 'fresh', new Date(NOW.getTime() - 2 * HOUR));
    const stalled = await activeGmail('Stalled');
    await gmailEvent(stalled.familyId, 'stale', new Date(NOW.getTime() - 7 * HOUR));
    const { texts, post } = recorder();

    const result = await pageGmailVerdictStalls(db.database, post, NOW);

    expect(result.stalls.posted).toBe(1);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(stalled.familyId);
    expect(texts[0]).not.toContain(quiet.familyId);
    expect(texts[0]).not.toContain(silent.familyId);
    expect(texts[0]).not.toContain(recent.familyId);
    assertNoMail(texts);
    const messages = await db.database
      .select()
      .from(schema.channelMessages)
      .where(eq(schema.channelMessages.familyId, quiet.familyId));
    expect(messages).toEqual([]);
  });

  it('pages a stall older than 6h once, then dedupes', async () => {
    const family = await activeGmail('Once');
    await gmailEvent(family.familyId, 'stale', new Date(NOW.getTime() - 7 * HOUR));
    const { texts, post } = recorder();

    const first = await pageGmailVerdictStalls(db.database, post, NOW);
    const second = await pageGmailVerdictStalls(db.database, post, NOW);

    expect(first.stalls).toEqual({ posted: 1, deduped: 0, failed: 0 });
    expect(second.stalls.posted).toBe(0);
    expect(second.stalls.deduped).toBe(1);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toBe(
      `Hale: gmail kid verdicts stalled. family ${family.familyId}. oldest 7h.`,
    );
    assertNoMail(texts);
  });

  it('posts recovery once, then stays quiet', async () => {
    const family = await activeGmail('Recovers');
    await gmailEvent(family.familyId, 'stale', new Date(NOW.getTime() - 7 * HOUR));
    const { texts, post } = recorder();
    await pageGmailVerdictStalls(db.database, post, NOW);
    await verdict(family.familyId, family.integrationId, NOW, 'stale');

    const recovered = await pageGmailVerdictStalls(db.database, post, NOW);
    const again = await pageGmailVerdictStalls(db.database, post, NOW);

    expect(recovered.stalls.posted).toBe(1);
    expect(again.stalls).toEqual({ posted: 0, deduped: 0, failed: 0 });
    expect(texts[1]).toBe(`Hale: gmail kid verdicts resumed. family ${family.familyId}.`);
    expect(texts).toHaveLength(2);
  });

  it('mail only 5h after the last verdict does not page', async () => {
    const family = await activeGmail('Five hours');
    await gmailEvent(family.familyId, 'after', new Date(NOW.getTime() - 5 * HOUR));
    await verdict(
      family.familyId,
      family.integrationId,
      new Date(NOW.getTime() - 10 * HOUR),
      'after',
    );
    const { texts, post } = recorder();

    const result = await pageGmailVerdictStalls(db.database, post, NOW);

    expect(result.stalls.posted).toBe(0);
    expect(texts.join('')).not.toContain(family.familyId);
  });

  it('does not flag a judged email whose verdict is older than received_at', async () => {
    const family = await activeGmail('Judged first');
    const receivedAt = new Date(NOW.getTime() - 7 * HOUR);
    await gmailEvent(family.familyId, 'already-judged', receivedAt);
    await verdict(
      family.familyId,
      family.integrationId,
      new Date(receivedAt.getTime() - 26_000),
      'already-judged',
    );
    const { texts, post } = recorder();

    const result = await pageGmailVerdictStalls(db.database, post, NOW);

    expect(result.stalls.posted).toBe(0);
    expect(texts.join('')).not.toContain(family.familyId);
  });

  it('flags a Gmail event that has no matching verdict row', async () => {
    const family = await activeGmail('Unjudged');
    await gmailEvent(family.familyId, 'no-verdict', new Date(NOW.getTime() - 7 * HOUR));
    await verdict(
      family.familyId,
      family.integrationId,
      new Date(NOW.getTime() - 8 * HOUR),
      'some-other-mail',
    );
    const { texts, post } = recorder();

    const result = await pageGmailVerdictStalls(db.database, post, NOW);

    expect(result.stalls.posted).toBe(1);
    expect(texts[0]).toContain(family.familyId);
    assertNoMail(texts);
  });

  it('a revoked gmail integration does not page', async () => {
    const family = await activeGmail('Revoked');
    await db.database
      .update(schema.integrations)
      .set({ status: 'revoked' })
      .where(eq(schema.integrations.id, family.integrationId));
    await gmailEvent(family.familyId, 'stale', new Date(NOW.getTime() - 7 * HOUR));
    const calendar = await seedFamily(db.database, 'Calendar only');
    await seedIntegration(db.database, calendar.familyId, calendar.parentUserId, 'gcal');
    await gmailEvent(calendar.familyId, 'stale-cal', new Date(NOW.getTime() - 7 * HOUR));
    const { texts, post } = recorder();

    await pageGmailVerdictStalls(db.database, post, NOW);

    expect(texts.join('')).not.toContain(family.familyId);
    expect(texts.join('')).not.toContain(calendar.familyId);
  });

  it('a failed post is retried', async () => {
    const family = await activeGmail('Retry');
    await gmailEvent(family.familyId, 'stale', new Date(NOW.getTime() - 7 * HOUR));
    const texts: string[] = [];
    let attempt = 0;
    const post = async (text: string) => {
      attempt += 1;
      if (attempt === 1) return 'failed';
      texts.push(text);
      return 'sent' as const;
    };

    const first = await pageGmailVerdictStalls(db.database, post, NOW);
    const second = await pageGmailVerdictStalls(db.database, post, NOW);

    expect(first.stalls).toEqual({ posted: 0, deduped: 0, failed: 1 });
    expect(second.stalls.posted).toBe(1);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(family.familyId);
  });

  it('EMAIL_ALERT_ENABLED not exactly true pages once in production, then once on recovery', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('EMAIL_ALERT_ENABLED', undefined);
    const { texts, post } = recorder();

    const first = await pageGmailVerdictStalls(db.database, post, NOW);
    const second = await pageGmailVerdictStalls(db.database, post, NOW);
    vi.stubEnv('EMAIL_ALERT_ENABLED', 'true');
    const recovered = await pageGmailVerdictStalls(db.database, post, NOW);
    const quiet = await pageGmailVerdictStalls(db.database, post, NOW);

    expect(first.lane).toEqual({ posted: 1, deduped: 0, failed: 0 });
    expect(second.lane).toEqual({ posted: 0, deduped: 1, failed: 0 });
    expect(recovered.lane.posted).toBe(1);
    expect(quiet.lane).toEqual({ posted: 0, deduped: 0, failed: 0 });
    expect(texts.filter((text) => text.includes('EMAIL_ALERT_ENABLED'))).toEqual([
      'Hale: EMAIL_ALERT_ENABLED is not true.',
      'Hale: EMAIL_ALERT_ENABLED is true.',
    ]);
  });

  it('EMAIL_ALERT_ENABLED true with a newline still pages in production', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('EMAIL_ALERT_ENABLED', 'true\n');
    const { texts, post } = recorder();

    const result = await pageGmailVerdictStalls(db.database, post, NOW);

    expect(result.lane.posted).toBe(1);
    expect(texts).toContain('Hale: EMAIL_ALERT_ENABLED is not true.');
  });

  it('an unset VERCEL_ENV does not page the lane', async () => {
    vi.stubEnv('EMAIL_ALERT_ENABLED', undefined);
    const { texts, post } = recorder();

    const result = await pageGmailVerdictStalls(db.database, post, NOW);

    expect(result.lane).toEqual({ posted: 0, deduped: 0, failed: 0 });
    expect(texts.join('')).not.toContain('EMAIL_ALERT_ENABLED');
  });

  it('a crashed stall claim is released by the failure-page sweep and then pages', async () => {
    const family = await activeGmail('Crashed claim');
    await gmailEvent(family.familyId, 'stale', new Date(NOW.getTime() - 8 * HOUR));
    await db.database.insert(schema.rateLimits).values({
      identifier: family.familyId,
      route: GMAIL_VERDICT_STALL_ROUTE,
      windowStart: new Date(0),
      count: Math.floor((NOW.getTime() - 5 * 60 * 1000) / 1000),
    });
    const { texts, post } = recorder();

    const result = await pageFailureAlerts(db.database, { post, now: NOW });

    expect(result.gmailVerdictStalls.posted).toBe(1);
    expect(result.emailAlertLane).toEqual({ posted: 0, deduped: 0, failed: 0 });
    expect(texts.some((text) => text.includes(family.familyId))).toBe(true);
    assertNoMail(texts);
    const [claim] = await db.database
      .select({ count: schema.rateLimits.count })
      .from(schema.rateLimits)
      .where(eq(schema.rateLimits.route, GMAIL_VERDICT_STALL_ROUTE));
    expect(claim?.count).toBe(1);
    expect(EMAIL_ALERT_LANE_ROUTE).toBe('ops:email-alert-lane');
  });
});
