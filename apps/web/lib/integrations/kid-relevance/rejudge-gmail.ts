import type { AgentClient } from '@hale/agent';
import { type Database, schema } from '@hale/db';
import { and, asc, eq, gte } from 'drizzle-orm';
import { judgeKidRelevance, loadKidRelevanceChildren, loadNotMineHints } from './judge';
import type { KidRelevanceChild } from './skill-contract';

/**
 * Re-judge Gmail that has no kid-relevance verdict, from a start time. Manual only:
 * the script calls this; nothing on a cron does. A run is capped, stops on a Gmail
 * 429 or 403, and stops when the deadline passes (those items stay unwritten and
 * the next run asks again). A stored verdict is skipped, so a second run is a no-op
 * for mail already judged.
 */

export const REJUDGE_MAX_CAP = 200;
export const REJUDGE_DEFAULT_CAP = 40;
const EVENT_SCAN_CAP = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LIST_PAGES = 30;
const LIST_PAGE_SIZE = 50;
const GMAIL_MESSAGES = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';

export interface GmailRejudgeCounts {
  considered: number;
  judged: number;
  kid: number;
  adult: number;
  unsure: number;
  held: number;
  missing: number;
  noText: number;
  unkeyed: number;
  ambiguousIntegration: number;
  noIntegration: number;
  skippedErasure: number;
  readFailed: number;
  listFailed: number;
  throttled: boolean;
  deferred: number;
  truncated: boolean;
}

export type GmailRejudgeGet = (
  url: string,
  init: { headers: { Authorization: string } },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export type GmailListResult =
  | { ids: string[]; truncated: boolean }
  | { throttled: true }
  | { failed: true };

export type GmailReadResult =
  | { subject: string; from: string; snippet: string }
  | 'missing'
  | 'throttled'
  | 'failed';

export interface GmailRejudgePorts {
  client: AgentClient;
  /** Mailbox ids with no verdict, oldest day first. Absent: events already stored are enough. */
  listMessages?: (input: {
    familyId: string;
    integrationId: string;
    since: Date;
    limit: number;
    skip: ReadonlySet<string>;
  }) => Promise<GmailListResult>;
  /** The subject, sender and snippet when the stored event has none. */
  readMessage?: (input: {
    familyId: string;
    integrationId: string;
    messageId: string;
  }) => Promise<GmailReadResult>;
}

function emptyCounts(): GmailRejudgeCounts {
  return {
    considered: 0,
    judged: 0,
    kid: 0,
    adult: 0,
    unsure: 0,
    held: 0,
    missing: 0,
    noText: 0,
    unkeyed: 0,
    ambiguousIntegration: 0,
    noIntegration: 0,
    skippedErasure: 0,
    readFailed: 0,
    listFailed: 0,
    throttled: false,
    deferred: 0,
    truncated: false,
  };
}

function messagesOf(body: unknown): string[] {
  if (!body || typeof body !== 'object') return [];
  const messages = (body as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return [];
  return messages.flatMap((message) => {
    if (!message || typeof message !== 'object') return [];
    const id = (message as { id?: unknown }).id;
    return typeof id === 'string' && id.length > 0 ? [id] : [];
  });
}

function nextPageOf(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const token = (body as { nextPageToken?: unknown }).nextPageToken;
  return typeof token === 'string' && token.length > 0 ? token : undefined;
}

function headerValue(payload: unknown, name: string): string {
  if (!payload || typeof payload !== 'object') return '';
  const headers = (payload as { headers?: unknown }).headers;
  if (!Array.isArray(headers)) return '';
  const found = headers.find(
    (header) =>
      header &&
      typeof header === 'object' &&
      typeof (header as { name?: unknown }).name === 'string' &&
      (header as { name: string }).name.toLowerCase() === name,
  );
  const value = found && typeof found === 'object' ? (found as { value?: unknown }).value : '';
  return typeof value === 'string' ? value : '';
}

/**
 * Gmail message ids since `since`, oldest day first. `skip` is already judged.
 * 429 and 403 stop the run. A full page of skipped ids is not the end of the mailbox:
 * paging continues until the cap, the day is exhausted, or the page bound.
 */
export async function listGmailIdsForRejudge(
  get: GmailRejudgeGet,
  accessToken: string,
  since: Date,
  now: Date,
  limit: number,
  skip: ReadonlySet<string>,
): Promise<GmailListResult> {
  if (limit < 1) return { ids: [], truncated: false };
  const ids: string[] = [];
  const seen = new Set<string>(skip);
  let pages = 0;
  let truncated = false;
  let windowStart = since.getTime();
  const end = now.getTime();

  while (windowStart < end && ids.length < limit && !truncated) {
    const windowEnd = Math.min(windowStart + DAY_MS, end);
    let pageToken: string | undefined;
    let windowDone = false;
    while (!windowDone && ids.length < limit) {
      if (pages >= MAX_LIST_PAGES) {
        truncated = true;
        break;
      }
      pages += 1;
      const q = [
        `after:${Math.floor(windowStart / 1000) - 1}`,
        `before:${Math.floor(windowEnd / 1000) + 1}`,
        '-in:sent',
        '-in:draft',
      ].join(' ');
      const params = new URLSearchParams({ maxResults: String(LIST_PAGE_SIZE), q });
      if (pageToken) params.set('pageToken', pageToken);
      const response = await get(`${GMAIL_MESSAGES}?${params}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (response.status === 429 || response.status === 403) return { throttled: true };
      if (!response.ok) return { failed: true };
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return { failed: true };
      }
      for (const id of messagesOf(body)) {
        if (seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
        if (ids.length >= limit) break;
      }
      const next = nextPageOf(body);
      if (!next) windowDone = true;
      else pageToken = next;
    }
    if (truncated) break;
    windowStart = windowEnd;
  }
  return { ids, truncated };
}

/** metadata get: subject, from, snippet. 404 is missing. 429 and 403 stop the run. */
export async function readGmailRejudgeEnvelope(
  get: GmailRejudgeGet,
  accessToken: string,
  messageId: string,
): Promise<GmailReadResult> {
  const params = new URLSearchParams({ format: 'metadata' });
  params.append('metadataHeaders', 'Subject');
  params.append('metadataHeaders', 'From');
  const response = await get(`${GMAIL_MESSAGES}/${encodeURIComponent(messageId)}?${params}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (response.status === 404) return 'missing';
  if (response.status === 429 || response.status === 403) return 'throttled';
  if (!response.ok) return 'failed';
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return 'failed';
  }
  if (!body || typeof body !== 'object') return 'failed';
  const snippet =
    typeof (body as { snippet?: unknown }).snippet === 'string'
      ? (body as { snippet: string }).snippet
      : '';
  const payload = (body as { payload?: unknown }).payload;
  return {
    subject: headerValue(payload, 'subject'),
    from: headerValue(payload, 'from'),
    snippet,
  };
}

function messageIdOf(
  sourceExternalId: string | null,
  payload: Record<string, unknown>,
): string | null {
  if (sourceExternalId && sourceExternalId.length > 0) return sourceExternalId;
  const id = payload.id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function textOf(payload: Record<string, unknown>): { title: string; sender: string | null } | null {
  const subject = typeof payload.subject === 'string' ? payload.subject : '';
  const snippet = typeof payload.snippet === 'string' ? payload.snippet : '';
  const from = typeof payload.from === 'string' ? payload.from : null;
  const title = [subject, snippet]
    .filter((part) => part.length > 0)
    .join(' ')
    .slice(0, 500);
  if (title.length === 0) return null;
  return { title, sender: from };
}

export async function rejudgeGmailVerdicts(
  database: Database,
  input: { since: Date; cap: number; now?: Date; deadline: Date; familyId?: string },
  ports: GmailRejudgePorts,
): Promise<GmailRejudgeCounts> {
  if (!Number.isInteger(input.cap) || input.cap < 1 || input.cap > REJUDGE_MAX_CAP) {
    throw new Error('gmail rejudge: cap must be an integer from 1 to 200');
  }
  const now = input.now ?? new Date();
  const counts = emptyCounts();
  const links = await database
    .select({
      integrationId: schema.integrations.id,
      familyId: schema.integrations.familyId,
      erasure: schema.families.scheduledDeletionAt,
    })
    .from(schema.integrations)
    .innerJoin(schema.families, eq(schema.families.id, schema.integrations.familyId))
    .where(
      and(
        eq(schema.integrations.provider, 'gmail'),
        eq(schema.integrations.status, 'active'),
        input.familyId ? eq(schema.integrations.familyId, input.familyId) : undefined,
      ),
    );

  if (input.familyId && links.length === 0) {
    const [family] = await database
      .select({ erasure: schema.families.scheduledDeletionAt })
      .from(schema.families)
      .where(eq(schema.families.id, input.familyId))
      .limit(1);
    if (family?.erasure) counts.skippedErasure = 1;
    else counts.noIntegration = 1;
    return counts;
  }

  const byFamily = new Map<string, { erasure: Date | null; integrationIds: string[] }>();
  for (const link of links) {
    const current = byFamily.get(link.familyId) ?? { erasure: link.erasure, integrationIds: [] };
    current.integrationIds.push(link.integrationId);
    byFamily.set(link.familyId, current);
  }

  let remaining = input.cap;
  let stop = false;
  const childrenByFamily = new Map<string, KidRelevanceChild[]>();
  const hintsByFamily = new Map<string, string[]>();

  const contextFor = async (familyId: string) => {
    let children = childrenByFamily.get(familyId);
    if (!children) {
      children = await loadKidRelevanceChildren(database, familyId);
      childrenByFamily.set(familyId, children);
    }
    let hints = hintsByFamily.get(familyId);
    if (!hints) {
      hints = await loadNotMineHints(database, familyId);
      hintsByFamily.set(familyId, hints);
    }
    return { children, hints };
  };

  const judgeOne = async (
    familyId: string,
    integrationId: string,
    messageId: string,
    text: { title: string; sender: string | null },
  ): Promise<void> => {
    if (Date.now() >= input.deadline.getTime()) {
      counts.deferred += 1;
      stop = true;
      return;
    }
    remaining -= 1;
    const { children, hints } = await contextFor(familyId);
    const [judgement] = await judgeKidRelevance(
      database,
      {
        familyId,
        now,
        deadline: input.deadline,
        items: [
          {
            ref: messageId,
            source: 'gmail',
            integrationId,
            itemKey: messageId,
            title: text.title,
            startsAt: null,
            place: null,
            sender: text.sender,
          },
        ],
      },
      { client: ports.client, children, notMineHints: hints, jevScreen: true },
    );
    if (!judgement || judgement.verdict === 'held') {
      if (judgement?.why === 'judge_deferred') {
        counts.deferred += 1;
        stop = true;
        return;
      }
      counts.held += 1;
      return;
    }
    counts.judged += 1;
    counts[judgement.verdict] += 1;
  };

  const textFor = async (
    familyId: string,
    integrationId: string,
    messageId: string,
    payload: Record<string, unknown>,
  ): Promise<{ title: string; sender: string | null } | null> => {
    const stored = textOf(payload);
    if (stored) return stored;
    if (!ports.readMessage) {
      counts.noText += 1;
      return null;
    }
    const read = await ports.readMessage({ familyId, integrationId, messageId });
    if (read === 'throttled') {
      counts.throttled = true;
      stop = true;
      return null;
    }
    if (read === 'missing') {
      counts.missing += 1;
      return null;
    }
    if (read === 'failed') {
      counts.readFailed += 1;
      return null;
    }
    const fromRead = textOf({ subject: read.subject, snippet: read.snippet, from: read.from });
    if (!fromRead) counts.noText += 1;
    return fromRead;
  };

  const consider = async (
    familyId: string,
    integrationId: string,
    messageId: string,
    payload: Record<string, unknown>,
    known: Set<string>,
  ): Promise<void> => {
    if (known.has(messageId) || stop || remaining <= 0) return;
    counts.considered += 1;
    known.add(messageId);
    const text = await textFor(familyId, integrationId, messageId, payload);
    if (!text || stop) return;
    await judgeOne(familyId, integrationId, messageId, text);
  };

  for (const [familyId, family] of byFamily) {
    if (stop || remaining <= 0) break;
    if (family.erasure) {
      counts.skippedErasure += 1;
      continue;
    }
    const integrations = family.integrationIds;
    if (integrations.length === 0) {
      counts.noIntegration += 1;
      continue;
    }
    if (integrations.length > 1) counts.ambiguousIntegration += 1;

    for (const integrationId of integrations) {
      if (stop || remaining <= 0) break;
      const known = await verdictKeys(database, familyId, integrationId);

      if (integrations.length === 1) {
        const events = await database
          .select({
            sourceExternalId: schema.events.sourceExternalId,
            payload: schema.events.payload,
            receivedAt: schema.events.receivedAt,
          })
          .from(schema.events)
          .where(
            and(
              eq(schema.events.familyId, familyId),
              eq(schema.events.source, 'gmail'),
              gte(schema.events.receivedAt, input.since),
            ),
          )
          .orderBy(asc(schema.events.receivedAt), asc(schema.events.id))
          .limit(EVENT_SCAN_CAP + 1);
        if (events.length > EVENT_SCAN_CAP) {
          counts.truncated = true;
          events.pop();
        }
        for (const event of events) {
          if (stop || remaining <= 0) break;
          const payload = event.payload ?? {};
          const messageId = messageIdOf(event.sourceExternalId, payload);
          if (!messageId) {
            counts.considered += 1;
            counts.unkeyed += 1;
            continue;
          }
          await consider(familyId, integrationId, messageId, payload, known);
        }
      }

      if (!ports.listMessages || stop || remaining <= 0) continue;
      const listed = await ports.listMessages({
        familyId,
        integrationId,
        since: input.since,
        limit: remaining,
        skip: known,
      });
      if ('throttled' in listed) {
        counts.throttled = true;
        stop = true;
        break;
      }
      if ('failed' in listed) {
        counts.listFailed += 1;
        continue;
      }
      if (listed.truncated) counts.truncated = true;
      for (const messageId of listed.ids) {
        if (stop || remaining <= 0) break;
        await consider(familyId, integrationId, messageId, {}, known);
      }
    }
  }

  return counts;
}

async function verdictKeys(
  database: Database,
  familyId: string,
  integrationId: string,
): Promise<Set<string>> {
  const rows = await database
    .select({ itemKey: schema.kidRelevanceVerdicts.itemKey })
    .from(schema.kidRelevanceVerdicts)
    .where(
      and(
        eq(schema.kidRelevanceVerdicts.familyId, familyId),
        eq(schema.kidRelevanceVerdicts.source, 'gmail'),
        eq(schema.kidRelevanceVerdicts.integrationId, integrationId),
      ),
    );
  return new Set(rows.map((row) => row.itemKey));
}
