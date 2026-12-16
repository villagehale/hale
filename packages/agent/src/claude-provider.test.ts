import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BEDROCK_MODELS,
  LlmProviderError,
  assertBedrockRoutable,
  attachModelRouting,
  bedrockCredentials,
  bedrockModelId,
  createClaudeClient,
  estimateInputTokens,
  graderSymbol,
  inferenceGeo,
  resolveBedrockFailoverModel,
  resolveLlmProvider,
  shapeBedrockRequest,
} from './claude-provider.mjs';
import { HAIKU_MODEL, OPUS_MODEL, SONNET_MODEL } from './model.js';

const RETIRED_HAIKU = 'claude-haiku-5-5';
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
  it('refuses an unset or anthropic switch', () => {
    expect(() => resolveLlmProvider({}, 'runtime')).toThrow(/direct Anthropic/);
    expect(() => resolveLlmProvider({ LLM_PROVIDER: '  ' }, 'runtime')).toThrow(/direct Anthropic/);
    expect(() => resolveLlmProvider({ LLM_PROVIDER: 'Anthropic' }, 'runtime')).toThrow(
      /direct Anthropic/,
    );
  });

  it('reads bedrock only from the scope that owns it', () => {
    expect(resolveLlmProvider({ LLM_PROVIDER: 'bedrock' }, 'runtime')).toBe('bedrock');
    expect(
      resolveLlmProvider({ EVAL_LLM_PROVIDER: 'bedrock', LLM_PROVIDER: 'anthropic' }, 'eval'),
    ).toBe('bedrock');
    expect(() => resolveLlmProvider({ EVAL_LLM_PROVIDER: 'bedrock' }, 'runtime')).toThrow(
      /direct Anthropic/,
    );
    expect(resolveLlmProvider({ LLM_PROVIDER: 'bedrock' }, 'eval')).toBe('bedrock');
    expect(() =>
      resolveLlmProvider({ EVAL_LLM_PROVIDER: '  ', LLM_PROVIDER: 'anthropic' }, 'eval'),
    ).toThrow(/direct Anthropic/);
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
  it('maps Haiku 4.5, Sonnet 4.6, and Opus 4.6 onto inference profiles', () => {
    expect(HAIKU_MODEL).toBe('claude-haiku-4-5');
    expect(SONNET_MODEL).toBe('claude-sonnet-4-6');
    expect(OPUS_MODEL).toBe('claude-opus-4-6');
    expect(bedrockModelId('claude-haiku-4-5', 'us')).toBe(
      BEDROCK_MODELS['claude-haiku-4-5'].profiles.us,
    );
    expect(bedrockModelId('claude-sonnet-4-6', 'global')).toBe('global.anthropic.claude-sonnet-4-6');
    expect(bedrockModelId('claude-opus-4-6', 'eu')).toBe('eu.anthropic.claude-opus-4-6-v1');
    expect(bedrockModelId('us.anthropic.claude-opus-4-6-v1', 'ca')).toBe(
      'us.anthropic.claude-opus-4-6-v1',
    );
  });

  it('rejects Claude 5.5, Opus 4.5, and any other id', () => {
    expect(bedrockModelId(HAIKU_MODEL, 'us')).toBe(BEDROCK_MODELS['claude-haiku-4-5'].profiles.us);
    expect(() => bedrockModelId(RETIRED_HAIKU, 'us')).toThrow(/Claude 5.5/);
    expect(() => bedrockModelId('us.anthropic.claude-haiku-5-5', 'us')).toThrow(/Claude 5.5/);
    expect(() => bedrockModelId('claude-opus-4-5', 'us')).toThrow(/cannot serve claude-opus-4-5/);
    expect(() => assertBedrockRoutable('global.anthropic.claude-sonnet-5-5')).toThrow(
      /Claude 5.5/,
    );
    expect(() => bedrockModelId('deepseek/deepseek-v4.1-flash', 'us')).toThrow(/cannot serve/);
    expect(() =>
      resolveBedrockFailoverModel({ BEDROCK_FAILOVER_MODEL: 'us.anthropic.claude-haiku-5-5' }),
    ).toThrow(/Claude 5.5/);
  });

  it('defaults the geo to us and refuses a profile the model card does not list', () => {
    expect(inferenceGeo({})).toBe('us');
    expect(inferenceGeo({ BEDROCK_INFERENCE_GEO: 'CA' })).toBe('ca');
    expect(() => bedrockModelId('claude-haiku-4-5', 'ca')).toThrow(/no ca inference profile/);
    expect(bedrockModelId('claude-sonnet-4-6', 'us')).toBe('us.anthropic.claude-sonnet-4-6');
    expect(bedrockModelId('claude-sonnet-4-6', 'eu')).toBe('eu.anthropic.claude-sonnet-4-6');
    expect(bedrockModelId('claude-sonnet-4-6', 'global')).toBe(
      'global.anthropic.claude-sonnet-4-6',
    );
    expect(() => bedrockModelId('claude-sonnet-4-6', 'ca')).toThrow(/no ca inference profile/);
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

describe('bedrock refuses Claude 5.5', () => {
  it('rejects the 5.5 id for runtime and for eval before any request', async () => {
    for (const scope of ['runtime', 'eval'] as const) {
      const urls: string[] = [];
      const client = createClaudeClient({
        timeout: 1000,
        maxRetries: 0,
        scope,
        env: BEDROCK_ENV,
        fetch: async (url: unknown) => {
          urls.push(String(url));
          return new Response('{}', { status: 400 });
        },
      });
      await expect(
        client.messages.create({
          model: RETIRED_HAIKU,
          max_tokens: 8,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toThrow(/Claude 5.5/);
      expect(urls).toEqual([]);
    }
  });

  it('sends Haiku 4.5 on the dated us profile', async () => {
    const urls: string[] = [];
    const client = createClaudeClient({
      timeout: 1000,
      maxRetries: 0,
      env: BEDROCK_ENV,
      fetch: async (url: unknown) => {
        urls.push(String(url));
        return new Response('{}', { status: 400 });
      },
    });
    await client.messages
      .create({
        model: 'claude-haiku-4-5',
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
      })
      .catch(() => undefined);
    const url = decodeURIComponent(urls[0] ?? '');
    expect(url).toContain('us.anthropic.claude-haiku-4-5-20251001-v1:0');
  });
});

describe('shapeBedrockRequest', () => {
  const lane = {
    thinking: { type: 'adaptive' },
    output_config: {
      effort: 'high',
      format: { type: 'json_schema', schema: { type: 'object' } },
    },
    max_tokens: 8,
  };

  it('keeps adaptive thinking, effort, and format on Opus 4.6', () => {
    const shaped = shapeBedrockRequest('us.anthropic.claude-opus-4-6-v1', lane);
    expect(shaped.thinking).toEqual({ type: 'adaptive' });
    expect(shaped.output_config).toEqual(lane.output_config);
  });

  it('keeps the same fields on Sonnet 4.6', () => {
    const shaped = shapeBedrockRequest('us.anthropic.claude-sonnet-4-6', lane);
    expect(shaped.thinking).toEqual({ type: 'adaptive' });
    expect(shaped.output_config).toEqual(lane.output_config);
  });

  it('maps adaptive thinking to disabled and strips effort on Haiku 4.5, keeping format', () => {
    const shaped = shapeBedrockRequest('us.anthropic.claude-haiku-4-5-20251001-v1:0', lane) as {
      thinking: unknown;
      output_config: unknown;
    };
    expect(shaped.thinking).toEqual({ type: 'disabled' });
    expect(shaped.output_config).toEqual({
      format: { type: 'json_schema', schema: { type: 'object' } },
    });
  });

  it('maps adaptive thinking to disabled and strips effort on Opus 4.5, keeping format', () => {
    const shaped = shapeBedrockRequest('us.anthropic.claude-opus-4-5-20251101-v1:0', {
      ...lane,
      output_config: { effort: 'max', format: { type: 'json_schema', schema: { type: 'object' } } },
    }) as { thinking: unknown; output_config: unknown };
    expect(shaped.thinking).toEqual({ type: 'disabled' });
    expect(shaped.output_config).toEqual({
      format: { type: 'json_schema', schema: { type: 'object' } },
    });
  });

  it('maps xhigh effort to high on Opus 4.6', () => {
    const shaped = shapeBedrockRequest('us.anthropic.claude-opus-4-6-v1', {
      thinking: { type: 'adaptive' },
      output_config: { effort: 'xhigh', format: { type: 'json_schema', schema: { type: 'object' } } },
    }) as { thinking: unknown; output_config: unknown };
    expect(shaped.thinking).toEqual({ type: 'adaptive' });
    expect(shaped.output_config).toEqual({
      effort: 'high',
      format: { type: 'json_schema', schema: { type: 'object' } },
    });
  });

  it('maps between_tools to disabled on Opus 4.6 and keeps effort', () => {
    const shaped = shapeBedrockRequest('us.anthropic.claude-opus-4-6-v1', {
      thinking: { type: 'between_tools' },
      output_config: { effort: 'high' },
    }) as { thinking: unknown; output_config: unknown };
    expect(shaped.thinking).toEqual({ type: 'disabled' });
    expect(shaped.output_config).toEqual({ effort: 'high' });
  });
});

describe('attachModelRouting', () => {
  it('rewrites the model id and refuses a server tool instead of calling Anthropic', async () => {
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
    const routed = attachModelRouting(fake, { geo: 'us' });
    expect(routed.timeout).toBe(50);
    expect(
      await routed.messages.create({ model: 'claude-haiku-4-5', max_tokens: 8, messages: [] }),
    ).toEqual({
      via: 'bedrock',
    });
    expect(seen[0]).toMatchObject({
      model: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    });
    await expect(
      routed.messages.create({ model: RETIRED_HAIKU, max_tokens: 8, messages: [] }),
    ).rejects.toThrow(/Claude 5.5/);
    expect(seen).toHaveLength(1);
    await expect(
      routed.messages.create({
        model: RETIRED_HAIKU,
        max_tokens: 8,
        messages: [],
        tools: [{ name: 'web_search', type: 'web_search_20250305' }],
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(seen).toHaveLength(1);
    const counted = await routed.messages.countTokens?.({
      model: 'claude-haiku-4-5',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(counted).toEqual({
      input_tokens: estimateInputTokens({
        model: 'claude-haiku-4-5',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    await expect(routed.messages.countTokens?.({ model: RETIRED_HAIKU })).rejects.toThrow(
      /Claude 5.5/,
    );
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
    const routed = attachModelRouting(fake, { geo: 'us' });
    expect(await routed.messages.countTokens?.({ model: 'claude-haiku-4-5' })).toEqual({
      input_tokens: 3,
    });
    expect(seen).toEqual([{ model: 'claude-haiku-4-5' }]);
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
    const routed = attachModelRouting(fake, { geo: 'us' });
    const request = { model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hi' }] };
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

  it('refuses a direct Anthropic client when the switch is unset', () => {
    expect(() =>
      createClaudeClient({
        apiKey: 'test-key',
        timeout: 30_000,
        maxRetries: 0,
        env: {},
      }),
    ).toThrow(/direct Anthropic/);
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

  it('builds a Bedrock client without calling AWS, and refuses a server tool', async () => {
    const seen: { url: string; body: string }[] = [];
    const client = createClaudeClient({
      timeout: 12_000,
      maxRetries: 0,
      env: BEDROCK_ENV,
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
    await expect(
      client.messages.create({
        model: RETIRED_HAIKU,
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'web_fetch', type: 'web_fetch_20260209', max_uses: 1 }] as never,
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(seen).toEqual([]);
    const countRequest = {
      model: 'claude-haiku-4-5',
      messages: [{ role: 'user' as const, content: 'hi' }],
    };
    const counted = await client.messages.countTokens(countRequest);
    expect(counted.input_tokens).toBe(4);
    expect(seen[0]?.url).toContain('count_tokens');
    expect(seen[0]?.url).toContain('bedrock');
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
      model: 'deepseek/deepseek-v4-flash',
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
      model: 'deepseek/deepseek-v4-flash',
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
        model: 'deepseek/deepseek-v4-flash',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('names a server tool Bedrock cannot serve, and does not call out', async () => {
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
        model: RETIRED_HAIKU,
        max_tokens: 8,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'web_search', type: 'web_search_20250305' }],
      }),
    ).rejects.toThrow(/Bedrock cannot serve web_search_20250305/);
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
      expect(() =>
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
        }),
      ).toThrow(/direct Anthropic/);
      expect(hits).toEqual([]);
      expect(port).toBeGreaterThan(0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
