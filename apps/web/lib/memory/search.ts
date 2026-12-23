import { type Database, schema } from '@hale/db';
import {
  episodesForContext,
  factsForContext,
  namesAnyIn,
  teenRoster,
} from '@hale/worker/memory-context';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { isConversationVisibleToParent } from '~/lib/coach/note-key';
import { expandTokens, scoreFact, tokenize, valueText } from './lexicon';

/**
 * Read-only lexical search over one family's memory. Facts go through
 * `factsForContext`, episodes through `episodesForContext`. Digests and the
 * conversation this parent may see are family-scoped. Nothing here writes.
 */

const FACT_READ_LIMIT = 80;
const EPISODE_READ_LIMIT = 40;
const CONVERSATION_READ_LIMIT = 80;
const FACT_HIT_LIMIT = 8;
const EPISODE_HIT_LIMIT = 5;
const DIGEST_HIT_LIMIT = 3;
const CONVERSATION_HIT_LIMIT = 6;
const SNIPPET_CHARS = 240;

export interface MemorySearchHit {
  kind: 'fact' | 'episode' | 'digest' | 'conversation';
  text: string;
  factKey?: string;
  childId?: string | null;
  occurredAt?: string;
  role?: 'user' | 'assistant';
}

export interface MemorySearchResult {
  query: string;
  hits: MemorySearchHit[];
}

function clip(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length <= SNIPPET_CHARS
    ? collapsed
    : `${collapsed.slice(0, SNIPPET_CHARS - 1)}…`;
}

function overlapScore(expanded: ReadonlySet<string>, text: string): number {
  if (expanded.size === 0) return 0;
  const tokens = new Set(tokenize(text.slice(0, 500)));
  let score = 0;
  for (const token of expanded) {
    if (tokens.has(token)) score += 10;
  }
  return score;
}

function digestText(summary: unknown): string {
  return valueText(summary);
}

export async function searchFamilyMemory(
  database: Database,
  input: {
    familyId: string;
    parentUserId: string;
    now: Date;
    query: string;
  },
): Promise<MemorySearchResult> {
  const query = input.query.trim();
  const expanded = expandTokens(tokenize(query));
  if (expanded.size === 0) return { query, hits: [] };

  const teens = await teenRoster(database, input.familyId, input.now);
  const [facts, episodes, aliases, digests, conversations] = await Promise.all([
    factsForContext(database, input.familyId, {
      now: input.now,
      reader: { adult: input.parentUserId },
      limit: FACT_READ_LIMIT,
    }),
    episodesForContext(database, input.familyId, {
      now: input.now,
      limit: EPISODE_READ_LIMIT,
    }),
    database
      .select({
        factId: schema.familyMemoryAliases.factId,
        aliasNorm: schema.familyMemoryAliases.aliasNorm,
      })
      .from(schema.familyMemoryAliases)
      .where(eq(schema.familyMemoryAliases.familyId, input.familyId)),
    database
      .select({
        grain: schema.familyMemoryDigests.grain,
        periodStart: schema.familyMemoryDigests.periodStart,
        summary: schema.familyMemoryDigests.summary,
      })
      .from(schema.familyMemoryDigests)
      .where(eq(schema.familyMemoryDigests.familyId, input.familyId))
      .orderBy(desc(schema.familyMemoryDigests.periodStart))
      .limit(8),
    database
      .select({
        id: schema.conversations.id,
        noteKey: schema.conversations.noteKey,
      })
      .from(schema.conversations)
      .where(eq(schema.conversations.familyId, input.familyId)),
  ]);

  const aliasHits = new Set(
    aliases.filter((row) => expanded.has(row.aliasNorm)).map((row) => row.factId),
  );

  const factHits = facts
    .map((fact) => {
      const scored = scoreFact(expanded, {
        factKey: fact.factKey,
        factValue: fact.factValue,
        confidence: fact.confidence,
        validFrom: fact.validFrom,
        validUntil: fact.validUntil,
        aliasHit: aliasHits.has(fact.id),
      });
      return scored ? { fact, score: scored.score } : null;
    })
    .filter((row): row is { fact: (typeof facts)[number]; score: number } => row !== null)
    .sort((a, b) => b.score - a.score || b.fact.validFrom.getTime() - a.fact.validFrom.getTime())
    .slice(0, FACT_HIT_LIMIT)
    .map(
      ({ fact }): MemorySearchHit => ({
        kind: 'fact',
        factKey: fact.factKey,
        childId: fact.childId,
        text: clip(`${fact.factKey}: ${valueText(fact.factValue)}`),
      }),
    );

  const episodeHits = episodes
    .map((episode) => ({ episode, score: overlapScore(expanded, episode.summary) }))
    .filter((row) => row.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score || b.episode.occurredAt.getTime() - a.episode.occurredAt.getTime(),
    )
    .slice(0, EPISODE_HIT_LIMIT)
    .map(
      ({ episode }): MemorySearchHit => ({
        kind: 'episode',
        childId: episode.childId,
        occurredAt: episode.occurredAt.toISOString(),
        text: clip(episode.summary),
      }),
    );

  const digestHits = digests
    .map((digest) => ({ digest, score: overlapScore(expanded, digestText(digest.summary)) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, DIGEST_HIT_LIMIT)
    .map(
      ({ digest }): MemorySearchHit => ({
        kind: 'digest',
        text: clip(`${digest.grain} ${digest.periodStart}: ${digestText(digest.summary)}`),
      }),
    );

  const visibleIds = conversations
    .filter((row) => isConversationVisibleToParent(row.noteKey, input.parentUserId))
    .map((row) => row.id);
  const conversationHits: MemorySearchHit[] = [];
  if (visibleIds.length > 0) {
    const messages = await database
      .select({
        role: schema.messages.role,
        content: schema.messages.content,
        createdAt: schema.messages.createdAt,
      })
      .from(schema.messages)
      .where(
        and(
          inArray(schema.messages.conversationId, visibleIds),
          isNull(schema.messages.deletedAt),
          sql`coalesce(${schema.messages.source} ->> 'kind', '') not in ('read_email', 'inbound_photo')`,
        ),
      )
      .orderBy(desc(schema.messages.createdAt))
      .limit(CONVERSATION_READ_LIMIT);
    conversationHits.push(
      ...messages
        .filter((message) => !namesAnyIn(message.content, teens.names))
        .map((message) => ({ message, score: overlapScore(expanded, message.content) }))
        .filter((row) => row.score > 0)
        .sort(
          (a, b) =>
            b.score - a.score || b.message.createdAt.getTime() - a.message.createdAt.getTime(),
        )
        .slice(0, CONVERSATION_HIT_LIMIT)
        .map(
          ({ message }): MemorySearchHit => ({
            kind: 'conversation',
            role: message.role,
            occurredAt: message.createdAt.toISOString(),
            text: clip(message.content),
          }),
        ),
    );
  }

  return {
    query,
    hits: [...factHits, ...episodeHits, ...digestHits, ...conversationHits],
  };
}
