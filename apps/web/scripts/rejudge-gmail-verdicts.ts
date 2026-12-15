#!/usr/bin/env tsx
// One-off. Not a cron. Re-judges Gmail that has no kid-relevance verdict since --since.
// Each message is read with readGmailScreen, the same body the sweep judges. A stored
// subject or snippet is never the title.
//
//   pnpm --filter @hale/web exec tsx scripts/rejudge-gmail-verdicts.ts --since=2026-12-07T15:28:00.000Z
//   pnpm --filter @hale/web exec tsx scripts/rejudge-gmail-verdicts.ts --since=2026-12-07T15:28:00.000Z --cap=40 --family=<uuid>
//
// Needs DATABASE_URL, APP_ENCRYPTION_KEY, and a model credential. Prints counts only.
// A refreshed access token stays in this process and is not written back.

import { createDb, schema } from '@hale/db';
import { and, eq } from 'drizzle-orm';
import { refreshAccessToken } from '../lib/integrations/google-oauth';
import { kidRelevanceJudgeEnv } from '../lib/integrations/kid-relevance/judge-route';
import {
  REJUDGE_DEFAULT_CAP,
  REJUDGE_MAX_CAP,
  listGmailIdsForRejudge,
  readGmailRejudgeEnvelope,
  rejudgeGmailVerdicts,
} from '../lib/integrations/kid-relevance/rejudge-gmail';
import { decryptTokens } from '../lib/integrations/token-vault';
import { budgetedAnthropic, modelConfigured } from '../lib/pipeline/client';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REFRESH_SKEW_MS = 60_000;

function flag(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

const sinceRaw = flag('since');
if (!sinceRaw) {
  console.error('--since is required, as an ISO timestamp. Nothing was judged.');
  process.exit(1);
}
const since = new Date(sinceRaw);
if (Number.isNaN(since.getTime())) {
  console.error('--since is not a timestamp. Nothing was judged.');
  process.exit(1);
}
const capRaw = flag('cap');
const cap = capRaw === undefined ? REJUDGE_DEFAULT_CAP : Number(capRaw);
if (!Number.isInteger(cap) || cap < 1 || cap > REJUDGE_MAX_CAP) {
  console.error('--cap must be an integer from 1 to 200. Nothing was judged.');
  process.exit(1);
}
const familyId = flag('family');
if (familyId !== undefined && !UUID.test(familyId)) {
  console.error('--family must be a uuid. Nothing was judged.');
  process.exit(1);
}

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set. Nothing was judged.');
  process.exit(1);
}
if (!process.env.APP_ENCRYPTION_KEY) {
  console.error('APP_ENCRYPTION_KEY is not set. Nothing was judged.');
  process.exit(1);
}
if (!modelConfigured('background_classify_extract')) {
  console.error('no model credential for the kid-relevance judge. Nothing was judged.');
  process.exit(1);
}

const database = createDb({ connectionString: url });

async function gmailGet(requestUrl: string, init: { headers: { Authorization: string } }) {
  const response = await fetch(requestUrl, { headers: init.headers });
  return {
    ok: response.ok,
    status: response.status,
    json: () => response.json() as Promise<unknown>,
  };
}

try {
  const rows = await database
    .select({
      id: schema.integrations.id,
      oauthTokensEncrypted: schema.integrations.oauthTokensEncrypted,
    })
    .from(schema.integrations)
    .innerJoin(schema.families, eq(schema.families.id, schema.integrations.familyId))
    .where(
      and(
        eq(schema.integrations.provider, 'gmail'),
        eq(schema.integrations.status, 'active'),
        familyId ? eq(schema.integrations.familyId, familyId) : undefined,
      ),
    );

  const access = new Map<string, string | 'failed'>();
  const tokenFor = async (integrationId: string): Promise<string | null> => {
    const cached = access.get(integrationId);
    if (cached === 'failed') return null;
    if (cached) return cached;
    const row = rows.find((candidate) => candidate.id === integrationId);
    if (!row?.oauthTokensEncrypted) {
      access.set(integrationId, 'failed');
      return null;
    }
    try {
      const tokens = decryptTokens(row.oauthTokensEncrypted);
      let current = tokens.accessToken;
      if (
        tokens.expiresAt !== undefined &&
        tokens.expiresAt - REFRESH_SKEW_MS <= Date.now() &&
        tokens.refreshToken
      ) {
        const refreshed = await refreshAccessToken(tokens.refreshToken);
        current = refreshed.accessToken;
      }
      if (!current) throw new Error('no access token');
      access.set(integrationId, current);
      return current;
    } catch (err) {
      console.error(
        { integrationId, err: err instanceof Error ? err.constructor.name : 'unknown' },
        'gmail rejudge: token unusable',
      );
      access.set(integrationId, 'failed');
      return null;
    }
  };

  const now = new Date();
  const counts = await rejudgeGmailVerdicts(
    database,
    { since, cap, now, deadline: new Date(now.getTime() + cap * 20_000), familyId },
    {
      client: budgetedAnthropic(
        { timeout: 20_000, maxRetries: 0 },
        { stage: 'classify_event', env: kidRelevanceJudgeEnv() },
      ),
      listMessages: async ({ integrationId, since: from, limit, skip }) => {
        const token = await tokenFor(integrationId);
        if (!token) return { failed: true };
        return listGmailIdsForRejudge(gmailGet, token, from, now, limit, skip);
      },
      readMessage: async ({ integrationId, messageId }) => {
        const token = await tokenFor(integrationId);
        if (!token) return 'failed';
        return readGmailRejudgeEnvelope(gmailGet, token, messageId);
      },
    },
  );
  console.info(JSON.stringify(counts));
  process.exit(0);
} catch (err) {
  console.error(
    { err: err instanceof Error ? err.constructor.name : 'unknown' },
    'gmail rejudge failed',
  );
  process.exit(1);
}
