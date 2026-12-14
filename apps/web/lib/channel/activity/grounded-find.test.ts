import { describe, expect, it } from 'vitest';
import type { ActivityQuery } from './deidentify';
import {
  FIND_SEARCH_DEFAULT_MODEL,
  FIND_SEARCH_THINKING_BUDGET,
  GROUNDING_RESOLVE_MS,
  findSearchConfig,
  groundedActivityFind,
  groundedFindUserMessage,
  listingReplyOk,
  groundingPageKey,
  resolveGroundingUrl,
} from './grounded-find';

const REDIRECT = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect';
const SEATTLE = 'https://www.seattle.gov/parks/swim';
const BEGINNER = 'https://www.seattle.gov/parks/swim/beginner';
const EVIL = 'https://evil.example/swim';
const WIKI = 'https://en.wikipedia.org/wiki/Seattle';

const QUERY: ActivityQuery = {
  subject: 'swim',
  town: 'Seattle',
  stage: null,
  window: null,
};

function redirectTo(finalUrl: string): Response {
  return new Response(null, { status: 302, headers: { location: finalUrl } });
}

function fetchImpl(pages: Record<string, string | 'dead'>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/dead')) throw new Error('timeout');
    const target = pages[url];
    if (target === 'dead') throw new Error('timeout');
    if (target) return redirectTo(target);
    if (url === WIKI) return new Response('no', { status: 404 });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
}

function message(input: unknown, citations: string[]) {
  return {
    content: [
      {
        type: 'web_search_tool_result',
        content: citations.map((url) => ({ type: 'web_search_result', url })),
      },
      { type: 'tool_use', name: 'activity_picks', input },
    ],
  };
}

function scripted(reply: unknown) {
  const calls: Record<string, unknown>[] = [];
  const client = () =>
    ({
      messages: {
        stream(request: Record<string, unknown>) {
          calls.push(request);
          return { finalMessage: async () => reply };
        },
      },
    }) as never;
  return { calls, client };
}

describe('find search config', () => {
  it('defaults to hydrogen and thinkingBudget 0', () => {
    expect(findSearchConfig({})).toEqual({ model: FIND_SEARCH_DEFAULT_MODEL });
    expect(FIND_SEARCH_DEFAULT_MODEL).toBe('gemini-4-hydrogen');
    expect(FIND_SEARCH_THINKING_BUDGET).toBe(0);
    expect(GROUNDING_RESOLVE_MS).toBe(1_500);
  });

  it('reads another Gemini id and refuses carbon', () => {
    expect(findSearchConfig({ MODEL_ROUTE_FIND_SEARCH: 'gemini:gemini-4-neon' })).toEqual({
      model: 'gemini-4-neon',
    });
    expect(findSearchConfig({ MODEL_ROUTE_FIND_SEARCH: 'gemini:gemini-4-carbon' })).toEqual({
      model: 'gemini-4-hydrogen',
    });
    expect(
      findSearchConfig({ MODEL_ROUTE_FIND_SEARCH: 'gateway:google/gemini-4-hydrogen' }),
    ).toEqual({ model: 'gemini-4-hydrogen' });
  });
});

describe('grounding redirects', () => {
  it('reads one Location header and does not load the page', async () => {
    const calls: string[] = [];
    const redirectFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (url.endsWith('/dead')) throw new Error('timeout');
      if (url.endsWith('/again')) {
        return new Response(null, {
          status: 302,
          headers: { location: `${REDIRECT}/again` },
        });
      }
      return new Response(null, { status: 302, headers: { location: SEATTLE } });
    }) as typeof fetch;
    expect(await resolveGroundingUrl(`${REDIRECT}/ok`, redirectFetch)).toBe(SEATTLE);
    expect(calls).toEqual([`${REDIRECT}/ok`]);
    expect(await resolveGroundingUrl(`${REDIRECT}/dead`, redirectFetch)).toBeNull();
    expect(await resolveGroundingUrl(`${REDIRECT}/again`, redirectFetch)).toBeNull();
    expect(calls).not.toContain(SEATTLE);
    expect(await resolveGroundingUrl(SEATTLE, fetch)).toBe(SEATTLE);
  });

  it('treats a trailing slash and a fragment as the same page, and another path as a different one', () => {
    expect(groundingPageKey(`${SEATTLE}/`)).toBe(groundingPageKey(SEATTLE));
    expect(groundingPageKey(`${SEATTLE}#times`)).toBe(groundingPageKey(SEATTLE));
    expect(groundingPageKey(BEGINNER)).not.toBe(groundingPageKey(SEATTLE));
    expect(groundingPageKey('https://evilseattle.gov/swim')).not.toBe(groundingPageKey(SEATTLE));
  });
});

describe('groundedActivityFind', () => {
  it('keeps resolved pages from the source domain and never a redirect', async () => {
    const pages = {
      [`${REDIRECT}/seattle`]: SEATTLE,
      [`${REDIRECT}/beginner`]: BEGINNER,
      [`${REDIRECT}/evil`]: EVIL,
      [`${REDIRECT}/wiki`]: WIKI,
    };
    const { calls, client } = scripted(
      message(
        {
          picks: [
            {
              name: 'Seattle Swim',
              age_fit: 'Age at least 3 yrs but less than 6 yrs',
              source_name: 'Seattle Parks',
              source_url: `${REDIRECT}/seattle`,
              entry: true,
            },
            {
              name: 'Beginner Swim',
              age_fit: 'Age at least 3 yrs but less than 6 yrs',
              source_name: 'Seattle Parks',
              source_url: `${REDIRECT}/beginner`,
              entry: true,
            },
            {
              name: 'Other City Swim',
              age_fit: 'Age at least 3 yrs but less than 6 yrs',
              source_name: 'Elsewhere',
              source_url: `${REDIRECT}/evil`,
              entry: true,
            },
            {
              name: 'Missing Page',
              age_fit: 'Age at least 3 yrs but less than 6 yrs',
              source_name: 'Nowhere',
              source_url: `${REDIRECT}/dead`,
              entry: true,
            },
            {
              name: 'Wiki Swim',
              age_fit: 'Age at least 3 yrs but less than 6 yrs',
              source_name: 'Wikipedia',
              source_url: `${REDIRECT}/wiki`,
              entry: true,
            },
            {
              name: 'Advanced Swim',
              age_fit: 'Age at least 3 yrs but less than 6 yrs',
              source_name: 'Seattle Parks',
              source_url: `${REDIRECT}/seattle`,
              entry: false,
            },
            {
              name: 'Older Swim',
              age_fit: 'Age at least 6 yrs but less than 12 yrs',
              source_name: 'Seattle Parks',
              source_url: `${REDIRECT}/beginner`,
              entry: true,
            },
          ],
          reply: 'Seattle Swim is on. Want that one?',
        },
        [`${REDIRECT}/seattle`, `${REDIRECT}/wiki`, `${REDIRECT}/dead`],
      ),
    );
    const found = await groundedActivityFind(client, QUERY, {
      ageMonths: [36],
      language: 'en',
      fetchImpl: fetchImpl(pages),
    });
    expect(calls).toHaveLength(1);
    const request = calls[0] ?? {};
    expect(request.model).toBe('gemini-4-hydrogen');
    expect(request.thinking).toBeUndefined();
    const tools = request.tools as Array<{ name?: string }>;
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['web_search', 'activity_picks']),
    );
    const user = JSON.parse(String((request.messages as Array<{ content: string }>)[0]?.content));
    expect(user.town).toBe('Seattle');
    expect(user.subject).toBe('swim');
    expect(user.search).toContain('Seattle');
    expect(user.search).toContain('beginner');
    expect(user.search).toContain('3 years');
    expect(user).not.toHaveProperty('name');
    expect(JSON.stringify(user)).not.toContain('Pip');
    expect(found.found).toBe(true);
    if (!found.found) return;
    expect(found.picks.map((pick) => pick.name)).toEqual(['Seattle Swim']);
    expect(found.picks.map((pick) => pick.url)).toEqual([SEATTLE]);
    expect(JSON.stringify(found)).not.toContain('vertexaisearch');
    expect(JSON.stringify(found)).not.toContain('grounding-api-redirect');
    expect(found.reply).toMatch(/Want that one\?/);
  });

  it('drops an unseen path on a source domain and maps a cited redirect to the source URL', async () => {
    const guessed = 'https://www.seattle.gov/parks/swim/guessed';
    const pages = {
      [`${REDIRECT}/seattle`]: SEATTLE,
      [`${REDIRECT}/slash`]: `${SEATTLE}/`,
    };
    const { client } = scripted(
      message(
        {
          picks: [
            {
              name: 'Seattle Swim',
              age_fit: 'ages 3 to 5',
              source_name: 'Seattle Parks',
              source_url: `${REDIRECT}/slash`,
            },
            {
              name: 'Guessed Swim',
              age_fit: 'ages 3 to 5',
              source_name: 'Seattle Parks',
              source_url: guessed,
            },
          ],
          reply: 'Seattle Swim is on. Want that one?',
        },
        [`${REDIRECT}/seattle`],
      ),
    );
    const found = await groundedActivityFind(client, QUERY, { fetchImpl: fetchImpl(pages) });
    expect(found.found).toBe(true);
    if (!found.found) return;
    expect(found.picks.map((pick) => pick.name)).toEqual(['Seattle Swim']);
    expect(found.picks.map((pick) => pick.url)).toEqual([SEATTLE]);
    expect(JSON.stringify(found)).not.toContain('guessed');
    expect(JSON.stringify(found)).not.toContain('vertexaisearch');
  });

  it('drops Adapted Ultra Swim for a 3-year-old when the source starts at age 5', async () => {
    const page = 'https://ca.apm.activecommunities.com/toronto/Activity_Search/ultra-swim-1/200752';
    const { client } = scripted(
      message(
        {
          picks: [
            {
              name: 'Adapted Ultra Swim',
              age_fit: 'Age at least 5 yrs but less than 17 yrs,',
              source_name: 'City of Toronto',
              source_url: `${REDIRECT}/ultra`,
            },
          ],
          reply: 'Adapted Ultra Swim starts at age 5. Want that one?',
        },
        [`${REDIRECT}/ultra`],
      ),
    );
    const found = await groundedActivityFind(
      client,
      { subject: 'swim lessons', town: 'Toronto', stage: null, window: null },
      { ageMonths: [36], fetchImpl: fetchImpl({ [`${REDIRECT}/ultra`]: page }) },
    );
    expect(found.found).toBe(false);
    expect(JSON.stringify(found)).not.toContain('Adapted Ultra Swim');
    expect(JSON.stringify(found)).not.toContain('starts at age 5');
  });

  it('drops the reply when a nearby place is not named in it', async () => {
    const pages = { [`${REDIRECT}/seattle`]: SEATTLE };
    const { client } = scripted(
      message(
        {
          picks: [
            {
              name: 'Splash Class',
              age_fit: 'ages 3 to 5',
              source_name: 'Seattle Parks',
              source_url: `${REDIRECT}/seattle`,
              place: 'White Center',
              entry: true,
            },
          ],
          reply: 'Splash Class is on. Want that one?',
        },
        [`${REDIRECT}/seattle`],
      ),
    );
    const found = await groundedActivityFind(client, QUERY, { fetchImpl: fetchImpl(pages) });
    expect(found.found).toBe(true);
    if (!found.found) return;
    expect(found.picks[0]?.name).toBe('Splash Class');
    expect(found.picks[0]?.place).toBe('White Center');
    expect(found.reply).toBeNull();
  });

  it('puts the city, the activity, the age, and the language on the search', () => {
    const text = groundedFindUserMessage(
      { subject: 'musique', town: 'Montreal', stage: null, window: null },
      { ageMonths: [36], language: 'fr' },
    );
    const body = JSON.parse(text) as { town: string; search: string; language: string };
    expect(body.town).toBe('Montreal');
    expect(body.language).toBe('fr');
    expect(body.search).toContain('musique');
    expect(body.search).toContain('Montreal');
    expect(body.search).toContain('beginner');
    expect(text).not.toContain('Pip');
  });

  it('rejects a listing that asks a name or uses 您', () => {
    const picks = [{ name: 'Seattle Swim', place: null }];
    expect(listingReplyOk('Seattle Swim is on. Want that one?', picks)).toBe(true);
    expect(listingReplyOk('Seattle Swim is on. What is your name?', picks)).toBe(false);
    expect(listingReplyOk('Seattle Swim 可以。您想去吗？', picks)).toBe(false);
  });
});
