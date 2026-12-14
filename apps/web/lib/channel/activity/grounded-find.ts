import { type AgentClient, cachedSystemBlocks, layoutTools } from '@hale/agent';
import { z } from 'zod';
import { fitsHouseholdAges } from '~/lib/channel/intake/pick-fit';
import { loadCronSkill } from '~/lib/cron/skill';
import { absoluteHttpsUrl, parentFacingActivityUrl } from '~/lib/format/http-url';
import { hasLinkShape } from '~/lib/format/link-shape';
import type { ActivityQuery } from './deidentify';
import {
  type ActivityFindOptions,
  type ActivityFindResult,
  type ActivityFinder,
  type ActivityPick,
  MAX_PICKS,
} from './lane';

/**
 * Parent find as one Gemini call with Google Search grounding, plus a
 * separate acknowledgement that does not search.
 *
 * The client is the plug. Production uses {@link findSearchClient}: task
 * class `find_search`, gemini-4-hydrogen unless `MODEL_ROUTE_FIND_SEARCH`
 * names another Gemini id. Carbon is refused. A 503 is retried once on
 * Gemini, then the router fails over to Bedrock. Thinking is
 * {@link FIND_SEARCH_THINKING_BUDGET} (`thinkingBudget` 0). `thinkingLevel`
 * `minimal` is an HTTP 400 on hydrogen, so it is not sent. Jev is not a
 * provider here. It has no web search. A later provider that can search
 * implements {@link FindSearchProvider}.
 *
 * Age is a fit constraint on this call, in years or months, never a name or
 * a date of birth. US processing is allowed.
 *
 * Grounding links arrive as vertexaisearch redirect URLs. Each one is
 * resolved with a single redirect:'manual' request. The Location header is
 * the page. The page itself is not loaded. A listing link is sent only when
 * it is that resolved source URL. A trailing slash or a fragment does not
 * make it a different page. Any other path is dropped, including another
 * page on the same host. A redirect the model cites is mapped to the
 * source's resolved URL. Nothing is guessed.
 */

/** The only thinking setting for find. A thinking level is not sent. */
export const FIND_SEARCH_THINKING_BUDGET = 0;

/** Default model. The routed client replaces the request model with the class route. */
export const FIND_SEARCH_DEFAULT_MODEL = 'gemini-4-hydrogen';

/** One Location read. Not a global client timeout, and not a page load. */
export const GROUNDING_RESOLVE_MS = 1_500;

const GROUNDING_REDIRECT_HOST = 'vertexaisearch.cloud.google.com';

export function findSearchConfig(env: Record<string, string | undefined> = process.env): {
  model: string;
} {
  const route = env.MODEL_ROUTE_FIND_SEARCH?.trim() ?? '';
  const named = route.startsWith('gemini:') ? route.slice('gemini:'.length).trim() : '';
  const model =
    named.startsWith('gemini-') && !/carbon/i.test(named) ? named : FIND_SEARCH_DEFAULT_MODEL;
  return { model };
}

const pickSchema = z.object({
  picks: z.array(
    z.object({
      name: z.string().nullish(),
      age_fit: z.string().nullish(),
      source_url: z.string().nullish(),
      when: z.string().nullish(),
      price: z.string().nullish(),
      source_name: z.string().nullish(),
      place: z.string().nullish(),
      entry: z.boolean().nullish(),
    }),
  ),
  reply: z.string().nullish(),
});

const pickJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    picks: {
      type: 'array',
      maxItems: MAX_PICKS,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          age_fit: { type: 'string' },
          when: { type: 'string' },
          price: { type: 'string' },
          source_name: { type: 'string' },
          source_url: { type: 'string' },
          place: { type: 'string' },
          entry: { type: 'boolean' },
        },
        required: ['name', 'age_fit', 'source_name', 'source_url'],
      },
    },
    reply: { type: 'string' },
  },
  required: ['picks', 'reply'],
} as const;

const ackSchema = z.object({
  line: z.string().nullish(),
  later: z.string().nullish(),
  missed: z.string().nullish(),
});

const ackJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    line: { type: 'string' },
    later: { type: 'string' },
    missed: { type: 'string' },
  },
  required: ['line', 'later', 'missed'],
} as const;

export interface FindAck {
  line: string;
  later: string;
  missed: string;
}

export function ageFitPhrase(months: number): string {
  if (!Number.isFinite(months) || months < 0) return '';
  if (months < 24) return `${Math.round(months)} months old`;
  const years = Math.floor(months / 12);
  const rem = Math.round(months % 12);
  if (rem === 0) return `${years} years old`;
  return `${years} years ${rem} months old`;
}

/**
 * What this one call is asked to search. The activity, the city, and the age
 * are in `search` itself. A name is not a field here.
 */
export function groundedFindUserMessage(
  query: ActivityQuery,
  options?: Pick<ActivityFindOptions, 'ageMonths' | 'language' | 'level'>,
): string {
  const ages = (options?.ageMonths ?? [])
    .filter((months) => Number.isFinite(months))
    .map(ageFitPhrase)
    .filter((phrase) => phrase !== '');
  const age = ages.length > 0 ? ages.join(' or ') : null;
  const level = options?.level?.trim() || null;
  const town = query.town?.trim() ?? '';
  const activity = query.subject.trim();
  const search = [activity, town, age, level ?? 'beginner'].filter(Boolean).join(' ');
  return JSON.stringify({
    subject: activity,
    ...(town ? { town } : {}),
    ...(query.window ? { window: query.window } : {}),
    ...(query.stage ? { stage: query.stage } : {}),
    ...(age ? { age } : {}),
    level,
    prefer_level: level ? null : 'entry',
    prefer_city: town || null,
    ...(options?.language ? { language: options.language } : {}),
    search,
    ...(town
      ? {
          instruction:
            'Prefer programs in the named city. A nearby place is allowed only when place names it.',
        }
      : {}),
  });
}

export function isGroundingRedirect(raw: string | null | undefined): boolean {
  if (!raw) return false;
  if (raw.includes('grounding-api-redirect')) return true;
  try {
    return new URL(raw).hostname.toLowerCase() === GROUNDING_REDIRECT_HOST;
  } catch {
    return false;
  }
}

/**
 * The page a listing may send. Trailing slashes and fragments are ignored.
 * The host, path, and query stay. A grounding redirect is not a page.
 */
export function groundingPageKey(raw: string | null | undefined): string | null {
  if (isGroundingRedirect(raw)) return null;
  const https = absoluteHttpsUrl(raw);
  if (!https) return null;
  const page = parentFacingActivityUrl(https);
  if (!page || !hasLinkShape(page)) return null;
  try {
    const url = new URL(page);
    url.hash = '';
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');
    return url.href;
  } catch {
    return null;
  }
}

/**
 * One request. The Location header is the page. The page is not fetched.
 * A missing header, a timeout, or a Location that is still a grounding
 * redirect is dropped. Nothing is guessed.
 */
export async function resolveGroundingUrl(
  raw: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  timeoutMs = GROUNDING_RESOLVE_MS,
): Promise<string | null> {
  const start = absoluteHttpsUrl(raw);
  if (!start) return null;
  if (!isGroundingRedirect(start)) return groundingPageKey(start) ? start : null;
  let response: Response;
  try {
    response = await fetchImpl(start, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
  await response.body?.cancel?.().catch(() => undefined);
  const location = response.headers.get('location');
  if (response.status < 300 || response.status >= 400 || !location) return null;
  let target: string;
  try {
    target = new URL(location, start).href;
  } catch {
    return null;
  }
  if (isGroundingRedirect(target)) return null;
  const page = absoluteHttpsUrl(target);
  if (!page || !groundingPageKey(page)) return null;
  return page;
}

async function resolveAll(
  urls: readonly string[],
  fetchImpl: typeof fetch,
): Promise<Map<string, string>> {
  const unique = [...new Set(urls.filter((url) => url.trim() !== ''))];
  const pairs = await Promise.all(
    unique.map(async (url) => [url, await resolveGroundingUrl(url, fetchImpl)] as const),
  );
  return new Map(pairs);
}

function citationUrls(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const urls: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const rec = block as { type?: unknown; content?: unknown };
    if (rec.type === 'web_search_tool_result' && Array.isArray(rec.content)) {
      for (const item of rec.content) {
        if (!item || typeof item !== 'object') continue;
        const row = item as { type?: unknown; url?: unknown };
        if (row.type === 'web_search_result' && typeof row.url === 'string') urls.push(row.url);
      }
    }
  }
  return urls;
}

function toolInput(content: unknown, name: string): unknown {
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const rec = block as { type?: unknown; name?: unknown; input?: unknown };
    if (rec.type === 'tool_use' && rec.name === name) return rec.input;
  }
  return null;
}

const NAME_ASK =
  /what (?:should|can|do|shall) i call you|what(?:['’]s| is) your name|your name\?|comment (?:je )?(?:dois|peux)|ton (?:pr[ée]nom|nom)|怎么称呼|你叫什么/iu;

function questionCount(text: string): number {
  return [...text].filter((ch) => ch === '?' || ch === '？').length;
}

/** A listing the parent can be sent: one question, no name, no link, no 您. */
export function listingReplyOk(
  reply: string,
  picks: readonly Pick<ActivityPick, 'name' | 'place'>[],
): boolean {
  const text = reply.trim();
  if (text === '' || questionCount(text) !== 1) return false;
  if (NAME_ASK.test(text) || text.includes('您')) return false;
  if (hasLinkShape(text)) return false;
  const folded = text.toLowerCase();
  for (const pick of picks) {
    if (!folded.includes(pick.name.trim().toLowerCase())) return false;
    if (pick.place && !folded.includes(pick.place.trim().toLowerCase())) return false;
  }
  return true;
}

function ackLineOk(text: string): boolean {
  const line = text.trim();
  if (line === '' || hasLinkShape(line) || line.includes('您') || NAME_ASK.test(line)) return false;
  return questionCount(line) <= 1;
}

export type GroundedFindResult = ActivityFindResult & { reply: string | null };

export interface FindSearchProvider {
  /** `gemini` today. A provider without web search is not one of these. */
  id: 'gemini';
  search(query: ActivityQuery, options?: ActivityFindOptions): Promise<GroundedFindResult>;
}

function aborted(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'APIUserAbortError');
}

async function complete(
  client: AgentClient,
  request: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ content?: unknown }> {
  const messages = client.messages as {
    stream?: (
      req: unknown,
      opts?: { signal?: AbortSignal },
    ) => { finalMessage: () => Promise<{ content?: unknown }> };
    create?: (req: unknown, opts?: { signal?: AbortSignal }) => Promise<{ content?: unknown }>;
  };
  if (typeof messages.stream === 'function') {
    const pending = signal ? messages.stream(request, { signal }) : messages.stream(request);
    return pending.finalMessage();
  }
  if (typeof messages.create === 'function') {
    return signal ? messages.create(request, { signal }) : messages.create(request);
  }
  throw new Error('grounded find: client has no messages');
}

/**
 * One streamed call: Google Search grounding and the listing together.
 * Links are resolved before a pick is returned.
 */
export async function groundedActivityFind(
  client: () => AgentClient,
  query: ActivityQuery,
  options?: ActivityFindOptions & { fetchImpl?: typeof fetch },
): Promise<GroundedFindResult> {
  const none = (reason: ActivityFindResult extends { found: false; reason: infer R } ? R : never) =>
    ({ found: false, reason, reply: null }) as GroundedFindResult;
  let resolved: AgentClient;
  try {
    resolved = client();
  } catch {
    console.info({ outcome: 'client_unavailable' }, 'grounded find: client unavailable');
    return none('client_unavailable');
  }

  let skill: Awaited<ReturnType<typeof loadCronSkill>>;
  try {
    skill = await loadCronSkill('find-grounded');
  } catch {
    console.error({ outcome: 'skill_unavailable' }, 'grounded find: skill unavailable');
    return none('skill_unavailable');
  }

  const config = findSearchConfig();
  const request = {
    model: config.model,
    max_tokens: 2048,
    system: cachedSystemBlocks(skill.instructions, '5m'),
    tools: layoutTools([
      { name: 'web_search', type: 'web_search_20250305' as const, max_uses: 1 },
      {
        name: 'activity_picks',
        description:
          'Programs from this turn’s search results. One source_url each, copied from those results.',
        input_schema: pickJsonSchema,
      },
    ]),
    tool_choice: { type: 'auto' as const },
    messages: [{ role: 'user' as const, content: groundedFindUserMessage(query, options) }],
  };

  let message: { content?: unknown };
  try {
    message = await complete(resolved, request, options?.signal);
  } catch (err) {
    if (aborted(err, options?.signal)) {
      console.info({ outcome: 'over_budget' }, 'grounded find: stopped');
      return none('over_budget');
    }
    console.error(
      { outcome: 'ground_failed', err: err instanceof Error ? err.name : 'unknown' },
      'grounded find: call failed',
    );
    return none('ground_failed');
  }

  const content = message.content;
  const cited = citationUrls(content);
  if (cited.length === 0) {
    console.info({ outcome: 'not_grounded' }, 'grounded find: no citations');
    return none('not_grounded');
  }
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const resolvedUrls = await resolveAll(cited, fetchImpl);
  const sources = [...resolvedUrls.values()].filter((url): url is string => url !== null);
  const sourceByPage = new Map<string, string>();
  for (const source of sources) {
    const key = groundingPageKey(source);
    if (key && !sourceByPage.has(key)) sourceByPage.set(key, source);
  }
  if (sourceByPage.size === 0) {
    console.info({ outcome: 'not_grounded' }, 'grounded find: citations did not resolve');
    return none('not_grounded');
  }

  const parsed = pickSchema.safeParse(toolInput(content, 'activity_picks'));
  if (!parsed.success) {
    return {
      found: false,
      reason: 'no_picks',
      reply: null,
      searched: { town: query.town, notes: '' },
    };
  }

  const children = (options?.ageMonths ?? []).map((ageMonths) => ({
    ageMonths,
    dobPrecision: 'exact' as const,
  }));
  const level = options?.level?.trim() || null;
  const pickUrls = await resolveAll(
    parsed.data.picks.flatMap((row) => (row.source_url ? [row.source_url] : [])),
    fetchImpl,
  );
  let dropped = 0;
  const picks: Array<ActivityPick & { entry?: boolean }> = [];
  for (const row of parsed.data.picks) {
    const name = row.name?.trim() ?? '';
    const ageFit = row.age_fit?.trim() ?? '';
    const sourceName = row.source_name?.trim() ?? '';
    const resolved = row.source_url ? pickUrls.get(row.source_url) : null;
    const page = resolved ? groundingPageKey(resolved) : null;
    const url = page ? sourceByPage.get(page) : undefined;
    if (!name || !ageFit || !sourceName || !url) {
      dropped += 1;
      continue;
    }
    if (isGroundingRedirect(url)) {
      dropped += 1;
      continue;
    }
    if (
      hasLinkShape(name) ||
      hasLinkShape(ageFit) ||
      hasLinkShape(sourceName) ||
      (row.when ? hasLinkShape(row.when) : false) ||
      (row.price ? hasLinkShape(row.price) : false)
    ) {
      dropped += 1;
      continue;
    }
    const place = row.place?.trim() || null;
    const pick: ActivityPick & { entry?: boolean } = {
      name,
      ageFit,
      when: row.when?.trim() || null,
      price: row.price?.trim() || null,
      sourceName,
      source: 'web',
      url,
      ...(place ? { place } : {}),
      ...(row.entry === true || row.entry === false ? { entry: row.entry } : {}),
    };
    if (children.length > 0 && !fitsHouseholdAges(pick, children)) {
      dropped += 1;
      continue;
    }
    picks.push(pick);
  }

  const preferred =
    level || !picks.some((pick) => pick.entry === true)
      ? picks
      : picks.filter((pick) => pick.entry !== false);
  const kept = preferred
    .filter((pick, index, all) => {
      const key = groundingPageKey(pick.url);
      return (
        key !== null && all.findIndex((other) => groundingPageKey(other.url) === key) === index
      );
    })
    .slice(0, MAX_PICKS)
    .map(({ entry: _entry, ...pick }) => pick);

  console.info({ kept: kept.length, dropped }, 'grounded find: links checked');
  if (kept.length === 0) {
    return {
      found: false,
      reason: 'no_picks',
      reply: null,
      searched: { town: query.town, notes: '' },
    };
  }
  const reply = parsed.data.reply?.trim() ?? '';
  return {
    found: true,
    picks: kept,
    reply: listingReplyOk(reply, kept) ? reply : null,
  };
}

/** Gemini grounding. The only find provider that can search. */
export function geminiFindSearch(client: () => AgentClient): FindSearchProvider {
  return {
    id: 'gemini',
    search: (query, options) => groundedActivityFind(client, query, options),
  };
}

export function createGroundedFinder(client: () => AgentClient): ActivityFinder {
  const provider = geminiFindSearch(client);
  return {
    find: (query, options) => provider.search(query, options),
  };
}

/**
 * The acknowledgement, with no search. One call writes the first line, the
 * still-looking line, and the line for a look that does not come back.
 */
export async function writeFindAck(
  client: () => AgentClient,
  input: {
    activity: string | null;
    town: string | null;
    language?: string | null;
    ageMonths?: readonly number[];
  },
): Promise<FindAck | null> {
  let resolved: AgentClient;
  try {
    resolved = client();
  } catch {
    console.info({ outcome: 'client_unavailable' }, 'find ack: client unavailable');
    return null;
  }
  let skill: Awaited<ReturnType<typeof loadCronSkill>>;
  try {
    skill = await loadCronSkill('find-ack');
  } catch {
    console.error({ outcome: 'skill_unavailable' }, 'find ack: skill unavailable');
    return null;
  }
  const config = findSearchConfig();
  const ages = (input.ageMonths ?? []).map(ageFitPhrase).filter((phrase) => phrase !== '');
  const request = {
    model: config.model,
    max_tokens: 256,
    system: cachedSystemBlocks(skill.instructions, '5m'),
    tools: layoutTools([
      {
        name: 'find_ack',
        description: 'Three short lines while a search is in flight. No programs and no links.',
        input_schema: ackJsonSchema,
      },
    ]),
    tool_choice: { type: 'tool' as const, name: 'find_ack' },
    messages: [
      {
        role: 'user' as const,
        content: JSON.stringify({
          activity: input.activity,
          town: input.town,
          ...(ages.length > 0 ? { age: ages.join(' or ') } : {}),
          ...(input.language ? { language: input.language } : {}),
        }),
      },
    ],
  };
  try {
    const message = await complete(resolved, request);
    const parsed = ackSchema.safeParse(toolInput(message.content, 'find_ack'));
    if (!parsed.success) return null;
    const line = parsed.data.line?.trim() ?? '';
    const later = parsed.data.later?.trim() ?? '';
    const missed = parsed.data.missed?.trim() ?? '';
    if (!ackLineOk(line) || !ackLineOk(later) || !ackLineOk(missed)) return null;
    if (questionCount(missed) !== 1) return null;
    return { line, later, missed };
  } catch (err) {
    console.error(
      { outcome: 'ack_failed', err: err instanceof Error ? err.name : 'unknown' },
      'find ack: call failed',
    );
    return null;
  }
}
