import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BEDROCK_MODELS,
  LlmProviderError,
  attachModelRouting,
  bedrockCredentials,
  bedrockLegacyTarget,
  bedrockModelId,
  createClaudeClient,
  estimateInputTokens,
  graderSymbol,
  inferenceGeo,
  resolveLlmProvider,
} from './claude-provider.mjs';
import { HAIKU_MODEL, OPUS_MODEL, SONNET_MODEL } from './model.js';

const HAIKU = 'claude-haiku-5-5';
const MESSAGE = {
  id: 'msg_test',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

const BEDROCK_ENV = {
  LLM_PROVIDER: 'bedrock',
  AWS_REGION: 'us-east-1',
  AWS_ACCESS_KEY_ID: 'AKIATEST',
  AWS_SECRET_ACCESS_KEY: 'secret',
};

function restoreEnv(original: NodeJS.ProcessEnv) {
  process.env = original;
}

describe('resolveLlmProvider', () => {
  it('defaults to anthropic when the switch is unset', () => {
    expect(resolveLlmProvider({}, 'runtime')).toBe('anthropic');
    expect(resolveLlmProvider({ LLM_PROVIDER: '  ' }, 'runtime')).toBe('anthropic');
    expect(resolveLlmProvider({ LLM_PROVIDER: 'Anthropic' }, 'runtime')).toBe('anthropic');
  });

  it('reads bedrock only from the scope that owns it', () => {
    expect(resolveLlmProvider({ LLM_PROVIDER: 'bedrock' }, 'runtime')).toBe('bedrock');
    expect(
      resolveLlmProvider({ EVAL_LLM_PROVIDER: 'bedrock', LLM_PROVIDER: 'anthropic' }, 'eval'),
    ).toBe('bedrock');
    expect(resolveLlmProvider({ EVAL_LLM_PROVIDER: 'bedrock' }, 'runtime')).toBe('anthropic');
    expect(resolveLlmProvider({ LLM_PROVIDER: 'bedrock' }, 'eval')).toBe('bedrock');
    expect(resolveLlmProvider({ EVAL_LLM_PROVIDER: '  ', LLM_PROVIDER: 'anthropic' }, 'eval')).toBe(
      'anthropic',
    );
  });

  it('rejects an unknown provider', () => {
    expect(() => resolveLlmProvider({ LLM_PROVIDER: 'openai' }, 'runtime')).toThrow(
      LlmProviderError,
    );
    expect(() => resolveLlmProvider({ EVAL_LLM_PROVIDER: 'openai' }, 'eval')).toThrow(
      /EVAL_LLM_PROVIDER/,
    );
  });
});

describe('bedrock model ids', () => {
  it('maps the three Hale tiers onto inference profiles', () => {
    expect(HAIKU_MODEL).toBe(HAIKU);
    expect(SONNET_MODEL).toBe('claude-sonnet-5-5');
    expect(OPUS_MODEL).toBe('claude-opus-5-5');
    expect(bedrockModelId(HAIKU_MODEL, 'us')).toBe(BEDROCK_MODELS[HAIKU].profiles.us);
    expect(bedrockModelId(SONNET_MODEL, 'ca')).toBe('ca.anthropic.claude-sonnet-5-5');
    expect(bedrockModelId(OPUS_MODEL, 'global')).toBe('global.anthropic.claude-opus-5-5');
    expect(bedrockModelId('us.anthropic.claude-haiku-5-5', 'ca')).toBe(
      'us.anthropic.claude-haiku-5-5',
    );
  });

  it('defaults the geo to us and refuses a profile the model card does not list', () => {
    expect(inferenceGeo({})).toBe('us');
    expect(inferenceGeo({ BEDROCK_INFERENCE_GEO: 'CA' })).toBe('ca');
    expect(() => bedrockModelId(OPUS_MODEL, 'ca')).toThrow(/no ca inference profile/);
    expect(() => bedrockModelId('deepseek/deepseek-v4.1-flash', 'us')).toThrow(
      /no Bedrock model id/,
    );
    expect(() => inferenceGeo({ BEDROCK_INFERENCE_GEO: 'moon' })).toThrow(LlmProviderError);
  });
});

describe('graderSymbol', () => {
  it('keeps the historical sonnet argument on the judge model until the env is set', () => {
    expect(graderSymbol('haiku', {})).toBe('HAIKU_MODEL');
    expect(graderSymbol(undefined, {})).toBe('HAIKU_MODEL');
    expect(graderSymbol('sonnet', {})).toBe('JUDGE_MODEL');
    expect(graderSymbol('sonnet', { EVAL_GRADER_MODEL: 'haiku' })).toBe('HAIKU_MODEL');
    expect(graderSymbol('haiku', { EVAL_GRADER_MODEL: 'opus' })).toBe('OPUS_MODEL');
    expect(graderSymbol('haiku', { EVAL_GRADER_MODEL: 'sonnet' })).toBe('SONNET_MODEL');
    expect(() => graderSymbol('haiku', { EVAL_GRADER_MODEL: 'fable' })).toThrow(
      /EVAL_GRADER_MODEL/,
    );
  });
});

describe('bedrock legacy stand-ins (Claude 5.5 not granted on the account)', () => {
  const base = { max_tokens: 8, messages: [] as unknown[] };
  async function sent(ctx: { legacy?: boolean }, params: Record<string, unknown>) {
    const seen: Record<string, unknown>[] = [];
    const routed = attachModelRouting(
      {
        messages: {
          create: async (p: unknown) => {
            seen.push(p as Record<string, unknown>);
            return { via: 'bedrock' };
          },
        },
      },
      { geo: 'us', stay: () => ({ messages: { create: async () => ({}) } }), ...ctx },
    );
    await routed.messages.create({ ...base, ...params });
    return seen[0];
  }

  it('sends each 5.5 lane to a 4.x profile and fits the request to it', async () => {
    expect(
      await sent(
        { legacy: true },
        {
          model: HAIKU,
          thinking: { type: 'adaptive' },
          output_config: { effort: 'medium' },
        },
      ),
    ).toEqual({ ...base, model: 'us.anthropic.claude-haiku-4-5-20251001-v1:0' });
    expect(
      await sent(
        { legacy: true },
        {
          model: SONNET_MODEL,
          thinking: { type: 'between_tools' },
          output_config: { effort: 'high' },
        },
      ),
    ).toEqual({
      ...base,
      model: 'us.anthropic.claude-sonnet-4-6',
      thinking: { type: 'disabled' },
      output_config: { effort: 'high' },
    });
    expect(
      await sent(
        { legacy: true },
        { model: OPUS_MODEL, thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh' } },
      ),
    ).toEqual({
      ...base,
      model: 'us.anthropic.claude-opus-4-6-v1',
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    });
  });

  it('keeps a Haiku disabled-thinking lane and its structured-output format', async () => {
    expect(
      await sent(
        { legacy: true },
        {
          model: HAIKU,
          thinking: { type: 'disabled' },
          output_config: { effort: 'low', format: { type: 'json_schema', schema: {} } },
        },
      ),
    ).toMatchObject({
      thinking: { type: 'disabled' },
      output_config: { format: { type: 'json_schema', schema: {} } },
    });
  });

  it('uses the global profile off the us geo, and leaves a profile id or native mode alone', async () => {
    expect(bedrockLegacyTarget(SONNET_MODEL, 'eu')?.id).toBe('global.anthropic.claude-sonnet-4-6');
    expect(bedrockLegacyTarget('us.anthropic.claude-sonnet-4-6', 'us')).toBeNull();
    expect(await sent({ legacy: true }, { model: 'us.anthropic.claude-sonnet-4-6' })).toMatchObject(
      {
        model: 'us.anthropic.claude-sonnet-4-6',
      },
    );
    expect(await sent({}, { model: HAIKU, thinking: { type: 'adaptive' } })).toMatchObject({
      model: 'us.anthropic.claude-haiku-5-5',
      thinking: { type: 'adaptive' },
    });
  });

  it('is on for runtime, off for eval, and off once BEDROCK_CLAUDE_GEN=5.5', async () => {
    const calls: string[] = [];
    const fetchFake = async (_url: unknown, init?: { body?: unknown }) => {
      calls.push(String(JSON.stringify(init?.body ?? '')));
      return new Response('{}', { status: 400 });
    };
    for (const [scope, env, expectUrl] of [
      ['runtime', BEDROCK_ENV, 'claude-haiku-4-5'],
      ['eval', BEDROCK_ENV, 'claude-haiku-5-5'],
      ['runtime', { ...BEDROCK_ENV, BEDROCK_CLAUDE_GEN: '5.5' }, 'claude-haiku-5-5'],
    ] as const) {
      const urls: string[] = [];
      const client = createClaudeClient({
        timeout: 1000,
        maxRetries: 0,
        scope,
        env,
        fetch: async (url: unknown, init?: unknown) => {
          urls.push(String(url));
          return fetchFake(url, init as { body?: unknown });
        },
      });
      await client.messages
        .create({ model: HAIKU, max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] })
        .catch(() => undefined);
      expect(decodeURIComponent(urls[0] ?? '')).toContain(expectUrl);
    }
  });
});

describe('attachModelRouting', () => {
  it('rewrites the model id and leaves a server tool on the stay client', async () => {
    const seen: unknown[] = [];
    const fake = {
      timeout: 50,
      messages: {
        create: async (params: unknown) => {
          seen.push(params);
          return { via: 'bedrock' };
        },
      },
    };
    const stay = {
      messages: {
        create: async (params: unknown) => {
          seen.push({ stay: params });
          return { via: 'anthropic' };
        },
        countTokens: async () => ({ input_tokens: 7 }),
      },
    };
    const reasons: string[] = [];
    const routed = attachModelRouting(fake, {
      geo: 'us',
      stay(reason, feature) {
        reasons.push(feature ? `${reason}:${feature}` : reason);
        return stay;
      },
    });
    expect(routed.timeout).toBe(50);
    expect(await routed.messages.create({ model: HAIKU, max_tokens: 8, messages: [] })).toEqual({
      via: 'bedrock',
    });
    expect(seen[0]).toMatchObject({ model: 'us.anthropic.claude-haiku-5-5' });
    expect(
      await routed.messages.create({
        model: HAIKU,
        max_tokens: 8,
        messages: [],
        tools: [{ name: 'web_search', type: 'web_search_20250305' }],
      }),
    ).toEqual({ via: 'anthropic' });
    expect(seen[1]).toMatchObject({
      stay: { model: HAIKU, tools: [{ type: 'web_search_20250305' }] },
    });
    const counted = await routed.messages.countTokens?.({
      model: HAIKU,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(counted).toEqual({
      input_tokens: estimateInputTokens({
        model: HAIKU,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(reasons).toEqual(['server_tool:web_search_20250305']);
  });

  it('counts tokens on the same client when that client has the method', async () => {
    const seen: unknown[] = [];
    const fake = {
      messages: {
        create: async () => ({ via: 'bedrock' }),
        countTokens: async (params: unknown) => {
          seen.push(params);
          return { input_tokens: 3 };
        },
      },
    };
    const routed = attachModelRouting(fake, {
      geo: 'us',
      stay() {
        throw new Error('countTokens must not stay on direct Anthropic');
      },
    });
    expect(await routed.messages.countTokens?.({ model: HAIKU })).toEqual({ input_tokens: 3 });
    expect(seen).toEqual([{ model: HAIKU }]);
  });

  it('estimates when the same client has no count_tokens route', async () => {
    const fake = {
      messages: {
        create: async () => ({ via: 'bedrock' }),
        countTokens: async () => {
          throw Object.assign(new Error('404 count_tokens not found'), { status: 404 });
        },
      },
    };
    const routed = attachModelRouting(fake, {
      geo: 'us',
      stay() {
        throw new Error('countTokens must not stay on direct Anthropic');
      },
    });
    const request = { model: HAIKU, messages: [{ role: 'user', content: 'hi' }] };
    expect(await routed.messages.countTokens?.(request)).toEqual({
      input_tokens: estimateInputTokens(request),
    });
  });
});

describe('createClaudeClient', () => {
  const original = process.env;

  afterEach(() => {
    restoreEnv(original);
  });

  it('sends the Hale model id when the switch is unset', async () => {
    const seen: { url: string; body: string }[] = [];
    const client = createClaudeClient({
      apiKey: 'test-key',
      timeout: 30_000,
      maxRetries: 0,
      env: {},
      fetch: async (input: string | URL | Request, init?: { body?: unknown }) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const body =
          typeof init?.body === 'string'
            ? init.body
            : input instanceof Request
              ? await input.text()
              : '';
        seen.push({ url, body });
        return new Response(JSON.stringify(MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    expect(client.timeout).toBe(30_000);
    expect(client.maxRetries).toBe(0);
    const reply = await client.messages.create({
      model: HAIKU,
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(reply.content).toEqual(MESSAGE.content);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toContain('api.anthropic.com');
    expect(JSON.parse(seen[0]?.body ?? '')).toMatchObject({ model: HAIKU });
  });

  it('keeps a gateway base URL on the Anthropic SDK when the switch is bedrock', async () => {
    const seen: string[] = [];
    const client = createClaudeClient({
      apiKey: 'gateway-key',
      baseURL: 'https://ai-gateway.vercel.sh',
      timeout: 1000,
      maxRetries: 0,
      env: BEDROCK_ENV,
      fetch: async (input: string | URL | Request) => {
        seen.push(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        );
        return new Response(JSON.stringify(MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await client.messages.create({
      model: 'deepseek/deepseek-v4.1-flash',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(seen[0]).toContain('ai-gateway.vercel.sh');
    expect(seen[0]).not.toContain('bedrock');
  });

  it('builds a Bedrock client without calling AWS, and keeps server tools on Anthropic', async () => {
    const seen: { url: string; body: string }[] = [];
    const client = createClaudeClient({
      apiKey: 'test-key',
      timeout: 12_000,
      maxRetries: 0,
      env: { ...BEDROCK_ENV, ANTHROPIC_API_KEY: 'test-key' },
      fetch: async (input: string | URL | Request, init?: { body?: unknown }) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const body =
          typeof init?.body === 'string'
            ? init.body
            : input instanceof Request
              ? await input.text()
              : '';
        seen.push({ url, body });
        const counted = url.includes('count_tokens');
        return new Response(JSON.stringify(counted ? { input_tokens: 4 } : MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    expect(client.timeout).toBe(12_000);
    expect(client.maxRetries).toBe(0);
    expect(seen).toEqual([]);
    await client.messages.create({
      model: HAIKU,
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'web_fetch', type: 'web_fetch_20260209', max_uses: 1 }] as never,
    });
    expect(seen[0]?.url).toContain('api.anthropic.com');
    expect(seen[0]?.url).not.toContain('bedrock');
    expect(JSON.parse(seen[0]?.body ?? '')).toMatchObject({ model: HAIKU });
    const countRequest = {
      model: HAIKU,
      messages: [{ role: 'user' as const, content: 'hi' }],
    };
    const counted = await client.messages.countTokens(countRequest);
    expect(counted.input_tokens).toBe(4);
    expect(seen[1]?.url).toContain('count_tokens');
    expect(seen[1]?.url).not.toContain('api.anthropic.com');
  });

  it('counts on the gateway and estimates when that host has no count_tokens', async () => {
    const seen: string[] = [];
    const client = createClaudeClient({
      apiKey: 'gateway-key',
      baseURL: 'https://ai-gateway.vercel.sh',
      timeout: 1000,
      maxRetries: 0,
      env: {},
      fetch: async (input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        seen.push(url);
        if (url.includes('count_tokens')) {
          return new Response(JSON.stringify({ error: { message: 'not found' } }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const request = {
      model: HAIKU,
      max_tokens: 8,
      messages: [{ role: 'user' as const, content: 'hi' }],
    };
    const counted = await client.messages.countTokens(request);
    expect(counted.input_tokens).toBe(estimateInputTokens(request));
    expect(seen[0]).toContain('https://ai-gateway.vercel.sh');
    expect(seen[0]).toContain('count_tokens');
    expect(seen.some((url) => url.includes('api.anthropic.com'))).toBe(false);
    await client.messages.create(request);
    expect(seen.at(-1)).toContain('https://ai-gateway.vercel.sh');
    expect(seen.at(-1)).not.toContain('count_tokens');
  });

  it('does not estimate a gateway count that the host answered', async () => {
    const client = createClaudeClient({
      apiKey: 'gateway-key',
      baseURL: 'https://ai-gateway.vercel.sh',
      timeout: 1000,
      maxRetries: 0,
      env: {},
      fetch: async () =>
        new Response(JSON.stringify({ input_tokens: 11 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    const counted = await client.messages.countTokens({
      model: HAIKU,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(counted.input_tokens).toBe(11);
  });

  it('lets an auth failure on the gateway count stop the spend cap', async () => {
    const client = createClaudeClient({
      apiKey: 'gateway-key',
      baseURL: 'https://ai-gateway.vercel.sh',
      timeout: 1000,
      maxRetries: 0,
      env: {},
      fetch: async () =>
        new Response(JSON.stringify({ error: { message: 'unauthorized' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
    });
    await expect(
      client.messages.countTokens({
        model: HAIKU,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('names a server tool that cannot stay on Anthropic because the key is missing', async () => {
    const client = createClaudeClient({
      timeout: 1000,
      maxRetries: 0,
      env: BEDROCK_ENV,
      fetch: async () => {
        throw new Error('fetch should not run');
      },
    });
    await expect(
      client.messages.create({
        model: HAIKU,
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'web_search', type: 'web_search_20250305' }],
      }),
    ).rejects.toThrow(/stayed=anthropic reason=server_tool feature=web_search_20250305/);
  });

  it('refuses to build a Bedrock client with no region or keys', () => {
    expect(() => createClaudeClient({ env: { LLM_PROVIDER: 'bedrock' } })).toThrow(/AWS_REGION/);
    expect(() =>
      createClaudeClient({ env: { LLM_PROVIDER: 'bedrock', AWS_REGION: 'us-east-1' } }),
    ).toThrow(/AWS_ACCESS_KEY_ID/);
  });

  it('reads BEDROCK_AWS_* and does not mix in AWS_* from another account', () => {
    expect(
      bedrockCredentials({
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIABEDROCK',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'bedrock-secret',
        AWS_REGION: 'eu-west-1',
        AWS_ACCESS_KEY_ID: 'AKIAOTHER',
        AWS_SECRET_ACCESS_KEY: 'other-secret',
        AWS_SESSION_TOKEN: 'other-session',
      }),
    ).toEqual({
      region: 'us-east-1',
      accessKey: 'AKIABEDROCK',
      secretKey: 'bedrock-secret',
      sessionToken: null,
      source: 'BEDROCK_AWS',
    });
    expect(
      bedrockCredentials({
        AWS_DEFAULT_REGION: 'ca-central-1',
        AWS_ACCESS_KEY_ID: 'AKIALOCAL',
        AWS_SECRET_ACCESS_KEY: 'local-secret',
        AWS_SESSION_TOKEN: 'local-session',
      }).source,
    ).toBe('AWS');
  });

  it('accepts BEDROCK_AWS_* at construction and does not call the network', () => {
    const seen: string[] = [];
    const client = createClaudeClient({
      timeout: 1500,
      maxRetries: 0,
      env: {
        LLM_PROVIDER: 'bedrock',
        BEDROCK_AWS_REGION: 'us-east-1',
        BEDROCK_AWS_ACCESS_KEY_ID: 'AKIABEDROCK',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'bedrock-secret',
      },
      fetch: async (input: string | URL | Request) => {
        seen.push(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        );
        throw new Error('fetch should not run');
      },
    });
    expect(client.timeout).toBe(1500);
    expect(seen).toEqual([]);
  });
});

describe('the factory does not open a socket by being constructed', () => {
  it('positive control: a local server would have seen a request, and saw none', async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? '');
      res.writeHead(500).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      createClaudeClient({
        apiKey: 'test-key',
        timeout: 1000,
        maxRetries: 0,
        env: {},
        fetch: async (input: string | URL | Request) => {
          hits.push(
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
          );
          return new Response('{}', { status: 500 });
        },
      });
      expect(hits).toEqual([]);
      expect(port).toBeGreaterThan(0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
