import { describe, expect, it } from 'vitest';
import {
  TASK_CLASSES,
  createRoutedClient,
  isFailoverError,
  resolveTaskFallback,
  resolveTaskRoute,
  triageEscalation,
  withProviderFailover,
} from './model-router.mjs';

const MESSAGE = {
  id: 'msg_test',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

function fail(status: number, type: string, message = 'nope', name = 'APIError') {
  const error = new Error(message);
  error.name = name;
  return Object.assign(error, { status, error: { error: { type, message } } });
}

describe('task routes default to today', () => {
  it('leaves every class on Anthropic, the caller model, and no fallback', () => {
    for (const taskClass of TASK_CLASSES) {
      expect(resolveTaskRoute(taskClass, {}, 'runtime')).toEqual({
        provider: 'anthropic',
        model: null,
        source: 'default',
      });
      expect(resolveTaskFallback(taskClass, {})).toBeNull();
    }
  });

  it('lets a per-class env beat the JSON table, and keeps the model id case', () => {
    const env = {
      MODEL_ROUTES: JSON.stringify({
        parent_reply: { route: 'bedrock:claude-sonnet-5-5', fallback: 'anthropic' },
      }),
      MODEL_ROUTE_PARENT_REPLY: 'anthropic:Claude-Sonnet',
    };
    expect(resolveTaskRoute('parent_reply', env)).toMatchObject({
      provider: 'anthropic',
      model: 'Claude-Sonnet',
      source: 'MODEL_ROUTE_PARENT_REPLY',
    });
    expect(resolveTaskFallback('parent_reply', env)).toEqual({
      provider: 'anthropic',
      model: null,
    });
  });

  it('reads the grader provider without pinning a model', () => {
    expect(
      resolveTaskRoute('eval_grader', { EVAL_GRADER_PROVIDER: 'gemini' }, 'eval'),
    ).toMatchObject({ provider: 'gemini', model: null, source: 'EVAL_GRADER_PROVIDER' });
    expect(
      resolveTaskRoute('parent_reply', { EVAL_GRADER_PROVIDER: 'gemini' }, 'runtime').provider,
    ).toBe('anthropic');
  });

  it('rejects an empty model id', () => {
    expect(() =>
      resolveTaskRoute('parent_reply', { MODEL_ROUTE_PARENT_REPLY: 'bedrock:' }),
    ).toThrow(/missing a model id/);
  });
});

describe('triage_relevance stays unwired', () => {
  it('does not escalate when nothing is configured', () => {
    expect(triageEscalation(0.1, {})).toEqual({ escalate: false, reason: 'unset' });
  });

  it('escalates only under the threshold, and only when a second route is set', () => {
    const env = {
      MODEL_ESCALATE_TRIAGE_RELEVANCE: 'anthropic:claude-sonnet-5-5',
      TRIAGE_RELEVANCE_MIN_CONFIDENCE: '0.7',
    };
    expect(triageEscalation(0.69, env)).toMatchObject({
      escalate: true,
      reason: 'below_threshold',
      route: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
    });
    expect(triageEscalation(0.7, env).escalate).toBe(false);
    expect(triageEscalation(0.1, { TRIAGE_RELEVANCE_MIN_CONFIDENCE: '0.7' })).toEqual({
      escalate: false,
      reason: 'no_escalate_route',
    });
  });

  it('reads the threshold from the JSON slot', () => {
    const env = {
      MODEL_ROUTES: JSON.stringify({
        triage_relevance: {
          route: 'anthropic',
          escalate: 'anthropic:claude-haiku-5-5',
          minConfidence: 0.4,
        },
      }),
    };
    expect(triageEscalation(0.2, env).escalate).toBe(true);
    expect(triageEscalation(0.4, env).escalate).toBe(false);
  });
});

describe('failover', () => {
  it('names billing, 403, 429, 5xx, and timeouts, and leaves a plain 400 or 401 alone', () => {
    expect(isFailoverError(fail(402, 'billing_error'))).toBe(true);
    expect(isFailoverError(fail(403, 'permission_error'))).toBe(true);
    expect(isFailoverError(fail(429, 'rate_limit_error'))).toBe(true);
    expect(isFailoverError(fail(500, 'api_error'))).toBe(true);
    expect(isFailoverError(fail(529, 'overloaded_error'))).toBe(true);
    expect(isFailoverError(fail(400, 'invalid_request_error', 'schema'))).toBe(false);
    expect(
      isFailoverError(fail(400, 'invalid_request_error', 'Your credit balance is too low')),
    ).toBe(true);
    expect(isFailoverError(fail(401, 'authentication_error'))).toBe(false);
    expect(
      isFailoverError(Object.assign(new Error('timed out'), { name: 'APIConnectionTimeoutError' })),
    ).toBe(true);
    expect(isFailoverError(Object.assign(new Error('stop'), { name: 'APIUserAbortError' }))).toBe(
      false,
    );
  });

  it('retries the same turn on the fallback and logs the class and provider', async () => {
    const logs: string[] = [];
    let fallbackCalls = 0;
    const wrapped = withProviderFailover(
      {
        messages: {
          create: async () => {
            throw fail(429, 'rate_limit_error');
          },
        },
      },
      {
        taskClass: 'parent_reply',
        from: 'anthropic',
        fallback: { provider: 'bedrock', model: 'claude-haiku-5-5' },
        log: (line: string) => logs.push(line),
        buildFallback: () => ({
          messages: {
            create: async (params: unknown) => {
              fallbackCalls += 1;
              const model = (params as { model?: string }).model;
              return { text: 'from-fallback', model };
            },
          },
        }),
      },
    );
    await expect(
      wrapped.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 8, messages: [] }),
    ).resolves.toEqual({ text: 'from-fallback', model: 'claude-haiku-5-5' });
    expect(fallbackCalls).toBe(1);
    expect(logs[0]).toContain('"class":"parent_reply"');
    expect(logs[0]).toContain('"provider":"anthropic"');
    expect(logs[0]).toContain('"fallback":"bedrock"');
  });

  it('does not send a server-side tool to a fallback that cannot run it', async () => {
    const original = fail(402, 'billing_error');
    let built = false;
    const wrapped = withProviderFailover(
      {
        messages: {
          create: async () => {
            throw original;
          },
        },
      },
      {
        taskClass: 'parent_reply',
        from: 'anthropic',
        fallback: { provider: 'bedrock', model: null },
        log: () => {},
        buildFallback: () => {
          built = true;
          return { messages: { create: async () => ({ ok: true }) } };
        },
      },
    );
    await expect(
      wrapped.messages.create({
        model: 'claude-haiku-5-5',
        tools: [{ name: 'web_search', type: 'web_search_20250305' }],
      }),
    ).rejects.toBe(original);
    expect(built).toBe(false);
  });

  it('lets the fallback error propagate', async () => {
    const wrapped = withProviderFailover(
      {
        messages: {
          create: async () => {
            throw fail(500, 'api_error');
          },
        },
      },
      {
        taskClass: 'eval_grader',
        from: 'anthropic',
        fallback: { provider: 'anthropic', model: null },
        log: () => {},
        buildFallback: () => ({
          messages: {
            create: async () => {
              throw fail(500, 'api_error', 'still down');
            },
          },
        }),
      },
    );
    await expect(wrapped.messages.create({ model: 'claude-haiku-5-5' })).rejects.toThrow(
      /still down/,
    );
  });
});

describe('createRoutedClient', () => {
  it('is the Anthropic client, with the caller model, when no route is set', async () => {
    const seen: { url: string; body: string }[] = [];
    const client = createRoutedClient({
      taskClass: 'parent_reply',
      apiKey: 'test-key',
      timeout: 1000,
      maxRetries: 0,
      env: {},
      fetch: async (input: string | URL | Request, init?: { body?: unknown }) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const body = typeof init?.body === 'string' ? init.body : '';
        seen.push({ url, body });
        return new Response(JSON.stringify(MESSAGE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await client.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 8,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(seen[0]?.url).toContain('api.anthropic.com');
    expect(JSON.parse(seen[0]?.body ?? '')).toMatchObject({ model: 'claude-haiku-5-5' });
  });

  it('refuses Gemini on a parent-facing class and does not call the network', () => {
    let called = false;
    expect(() =>
      createRoutedClient({
        taskClass: 'parent_reply',
        env: { MODEL_ROUTE_PARENT_REPLY: 'gemini', GEMINI_API_KEY: 'AQ.test' },
        fetch: async () => {
          called = true;
          throw new Error('fetch should not run');
        },
      }),
    ).toThrow(/eval_grader only/);
    expect(called).toBe(false);
  });

  it('names the OpenAI-compatible slot and does not call it', () => {
    let called = false;
    expect(() =>
      createRoutedClient({
        taskClass: 'background_classify_extract',
        env: {
          MODEL_ROUTE_BACKGROUND_CLASSIFY_EXTRACT: 'openai',
          OPENAI_COMPAT_BASE_URL: 'https://example.invalid/v1',
          OPENAI_COMPAT_MODEL: 'later',
        },
        fetch: async () => {
          called = true;
          throw new Error('fetch should not run');
        },
      }),
    ).toThrow(/not wired/);
    expect(called).toBe(false);
  });
});
